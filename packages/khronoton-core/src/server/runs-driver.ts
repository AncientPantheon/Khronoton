/**
 * The non-blocking chained-run driver — executes Phase 2's pure `advanceRun`
 * decision function against the real store/chain, per
 * `docs/work/khronoton-chained-runs-phase-3/design.md` §D/§F.
 *
 * `driveRunOnce` is a SINGLE-RUN, loop-until-no-progress pass: it repeatedly
 * (1) reads the run + its current step + that step's legs, (2) calls the pure
 * `advanceRun` to decide what happens next, and (3) executes the returned
 * `RunAction`s against the store/executor — re-reading fresh state and
 * calling `advanceRun` again after every mutating action, stopping only once
 * a pass makes NO further store write (a `poll` that landed nothing new, a
 * `submit-leg` that failed, or the defensive `wait`), the run/step vanishes,
 * or an action throws.
 *
 * This internal looping is deliberate, not incidental: `advanceRun` itself
 * documents its own terminal-run check (step 1) as "defends against a driver
 * that calls advanceRun on a run it should have already stopped touching" —
 * i.e. the pure function already anticipates being re-invoked, within one
 * driver pass, on a run this SAME pass just terminalized. It is also the only
 * way to satisfy design.md §B's requirement that a freshly created run's step
 * 0 gets "planned-and-submitted" — i.e. both `replan-step` (build leg 0) AND
 * `submit-leg` (submit it) — within the SAME tick pass that created the run,
 * rather than waiting a full `tickIntervalMs` for the next
 * `advanceInFlightRunsOnce` pass to notice the freshly-built leg.
 *
 * `advanceInFlightRunsOnce` is the scheduler-facing sweep: every in-flight
 * run, one `driveRunOnce` each, same per-row isolation posture
 * `codexCronotonTickOnce` already applies (one run's failure never blocks the
 * others).
 *
 * Deliberately does NOT import anything from `./tick.js` or `./loop.js` —
 * both of those import FROM this module in a later wave of this same phase;
 * importing `TickCtx` here instead of declaring the structurally-compatible
 * `RunsDriverCtx` below would create a circular import.
 */

import type {
  ChainClient,
  ChainRuntime,
  Config,
  Database,
  KeyResolver,
  OnAudit,
  PythiaBroadcastResult,
} from "./seams.js";
import {
  CLAIM_LEASE_MS,
  DEFAULT_MAX_REPLAN_ATTEMPTS,
  DEFAULT_SUBMIT_CONCURRENCY,
  PYTHIA_BROADCAST_MAX_LEGS,
  PYTHIA_MAX_BATCH_ITEMS,
  RUN_STEP_DEADLINE_MS,
} from "./seams.js";
import { runWithBoundedConcurrency } from "./pure/bounded-concurrency.js";
import {
  advanceRunStep,
  bumpRunAttempt,
  getRun,
  getRunLegByReferenceTag,
  insertRunLeg,
  listInFlightRuns,
  listRunLegs,
  listStrandedSubmittedLegs,
  claimLegForSubmit,
  recoverExpiredBatchLeg,
  releaseExpiredLegClaims,
  releaseLegClaim,
  reviveStrandedLeg,
  markLegBuilt,
  markLegConfirmed,
  markLegFailed,
  markLegSubmitted,
  markRunTerminal,
  setLegBatchId,
  touchRunDeadline,
  type CodexCronotonRunLegRow,
  type CodexCronotonRunRow,
} from "./store/runs.js";
import { listStepsForCronoton, type CodexCronotonStepRow } from "./store/steps.js";
import { LegNotSubmittedError, RunLegAlreadyExistsError } from "./store/errors.js";
import { stepRowToDefinition } from "./store/mappers.js";
import { getYieldPool, upsertYield } from "./store/yields.js";
import {
  buildAndSignForDelivery,
  buildAndSignBatchForDelivery,
  executeCodexTransaction,
  hasPythiaBatchCapability,
  hasPythiaSimulateCapability,
  type BuildAndSignFailure,
  type BuildAndSignResult,
  type ExecutorCtx,
} from "./executor.js";
import { resolvePlannerFor, normalizePlannerResult } from "./planners/registry.js";
import { resolveSingleStepPayload } from "./pure/yields.js";
import { advanceRun, type LegState, type RunAction, type RunPolicy, type RunState } from "./pure/run-advance.js";
import { estimateStepDeadlineMs } from "./pure/step-deadline.js";
import type { CodexTxDefinition } from "./types.js";

/**
 * The injected context `driveRunOnce`/`advanceInFlightRunsOnce` run against —
 * a structural SUBSET of `tick.ts`'s `TickCtx` (same `db`/`runtime`/
 * `resolver`/`onAudit`/`config` shape, `TickCtx` just adds `resolveFireMode`
 * on top), so a real `TickCtx` satisfies this interface already and needs no
 * conversion at either of this phase's tick/loop call sites.
 */
export interface RunsDriverCtx {
  db: Database;
  runtime: ChainRuntime;
  resolver: KeyResolver;
  onAudit: OnAudit;
  config?: Partial<Config>;
}

/**
 * Thrown by `driveRunOnce` when a `mode: 'planner'` step names a
 * `planner_name` that `resolvePlannerFor` cannot resolve — e.g. a typo, or a
 * planner that genuinely hasn't been registered yet. The `StepPlanner`
 * registry itself (`planners/registry.ts`) and its real planners
 * (`ouronet.aqp-evict`/`ouronet.aqp-inject`/`ouronet.aqp-unstall`) are fully
 * built; this error reports an unresolved NAME against that registry, not a
 * missing registry mechanism.
 */
export class PlannerNotRegisteredError extends Error {
  constructor(plannerName: string) {
    super(`planner '${plannerName}' is not registered in the StepPlanner registry`);
    this.name = "PlannerNotRegisteredError";
  }
}

/**
 * This pass's per-step barrier deadline, `now + (config override ?? the
 * module default)` — optionally scaled by `legCount` via
 * `pure/step-deadline.ts`'s `estimateStepDeadlineMs` (docs/work/
 * aqp-evict-duplicate-legs/design.md's secondary fix) when the caller
 * already knows how many legs THIS generation actually has (a genuine
 * re-plan or a step's first entry, both AFTER the planner has returned).
 * Omitted (the two call sites that can't know a legCount yet —
 * `handleAdvanceStep`'s move to a brand-new, not-yet-planned step, and a
 * `mode:'single'` step's always-exactly-1-leg deadline) is byte-identical
 * to before this parameter existed.
 */
function computeStepDeadline(now: Date, ctx: RunsDriverCtx, legCount?: number): string {
  const baseDeadlineMs = ctx.config?.runStepDeadlineMs ?? RUN_STEP_DEADLINE_MS;
  const deadlineMs =
    legCount === undefined ? baseDeadlineMs : estimateStepDeadlineMs({ legCount, baseDeadlineMs });
  return new Date(now.getTime() + deadlineMs).toISOString();
}

/**
 * Parse a leg's stored `definition_json` and check its MINIMAL shape before
 * it is trusted enough to sign and submit as a real transaction. Today's
 * only writer (`handleReplanStep` → `stepRowToDefinition`) is type-checked
 * and always produces a well-formed value, so this never actually fires on
 * any path Phase 3 exercises — it exists because `insertRunLeg` is public
 * store API (not module-private), and Phase 4's planner registry will be
 * the next writer of `definition_json`. A shallow check (not a full schema
 * validator): non-empty `pactCode`, an array `signers`, an object
 * `gasPayer`/`config`. Throws a plain `Error` (caught by the caller) rather
 * than returning a sentinel, since every other parse failure in this layer
 * (a corrupt `schedule_config_json`, for example — see `store/claim.ts`) is
 * handled the same way: catch at the call site, never let `JSON.parse`'s
 * own exception or a malformed shape reach the signer.
 */
function parseLegDefinition(definitionJson: string): CodexTxDefinition {
  const parsed = JSON.parse(definitionJson) as unknown;
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("leg definition is not an object");
  }
  const def = parsed as Record<string, unknown>;
  if (typeof def.pactCode !== "string" || def.pactCode.length === 0) {
    throw new Error("leg definition is missing a non-empty pactCode");
  }
  if (!Array.isArray(def.signers)) {
    throw new Error("leg definition is missing a signers array");
  }
  if (typeof def.gasPayer !== "object" || def.gasPayer === null) {
    throw new Error("leg definition is missing a gasPayer object");
  }
  if (typeof def.config !== "object" || def.config === null) {
    throw new Error("leg definition is missing a config object");
  }
  return parsed as CodexTxDefinition;
}

/**
 * `submit-leg { legIndex }`: submit the already-`pending` leg at this index
 * (built by an earlier `replan-step` pass; `submit-leg` never builds a leg
 * itself). Returns `true` iff the leg flipped to `submitted` (a store write
 * happened) — a submit failure leaves the leg `pending` and returns `false`,
 * so the caller's loop stops rather than busy-retrying within this same pass;
 * the *next* `driveRunOnce` pass naturally re-selects the same still-pending
 * leg (design.md §F — no retry-counting write exists or is needed).
 *
 * CONCURRENCY (Phase 5 fix): before the chain submission
 * (`executeCodexTransaction`) is awaited, this now calls
 * `claimLegForSubmit` — a real claim-before-submit step, mirroring
 * `claim.ts`'s `claimDueCodexCronoton` idiom. Two concurrent callers racing
 * the same `pending` leg (e.g. `executeNow`'s chained-row branch invoking
 * `driveRunOnce` directly from an HTTP handler, racing the background
 * loop's own `advanceInFlightRunsOnce` sweep — both are public exports, and
 * only the LOOP's own pass sits behind `loop.ts`'s re-entrancy guard) can
 * never both win the claim, so at most one of them ever reaches the real
 * network call. A lost claim (the leg was already claimed/submitted by a
 * concurrent winner, or moved on since `stepLegs` was read) returns `false`
 * immediately — exactly like "wait", never a second submit. A submit
 * attempt that does not land releases the claim (`releaseLegClaim`) so a
 * LATER pass can still retry the still-`pending` leg, preserving the
 * existing no-retry-cap posture (design.md §F) unchanged.
 */
async function handleSubmitLeg(
  legIndex: number,
  run: CodexCronotonRunRow,
  stepLegs: readonly CodexCronotonRunLegRow[],
  now: Date,
  ctx: RunsDriverCtx,
): Promise<boolean> {
  const leg = stepLegs.find((l) => l.leg_index === legIndex);
  if (!leg) {
    // Defensive — should never happen, since every submit-leg action targets
    // a pending leg advanceRun itself selected from the very legs array this
    // function passed it.
    await ctx.onAudit({
      action: "codex_cronoton_run_leg.not_found",
      result: "failure",
      targetKind: "codex_cronoton_run",
      targetId: run.id,
      detail: { codexCronotonId: run.codex_cronoton_id, stepIndex: run.step_index, legIndex },
    });
    return false;
  }

  let definition: CodexTxDefinition;
  try {
    definition = parseLegDefinition(leg.definition_json);
  } catch (err) {
    // Malformed/invalid stored definition — never hand this to the signer.
    // Leaves the leg `pending` (same posture as a submit failure below): no
    // request key was ever derived, so nothing unsafe happened, and this is
    // deterministic (retrying will fail the same way every pass) — but
    // Phase 3 has no retry-cap mechanism (see design.md's Out of scope), so
    // an operator noticing the repeated audit event is the backstop today.
    await ctx.onAudit({
      action: "codex_cronoton_run_leg.invalid_definition",
      result: "failure",
      targetKind: "codex_cronoton_run_leg",
      targetId: leg.id,
      detail: {
        runId: run.id,
        stepIndex: run.step_index,
        legIndex,
        error: err instanceof Error ? err.message : String(err),
      },
    });
    return false;
  }

  // This exact token is the fencing value threaded through both follow-up
  // calls below (docs/work/khronoton-stale-claim-recovery/design.md) — if
  // `releaseExpiredLegClaims` frees THIS claim out from under a merely-slow
  // (not crashed) call before it gets here, a DIFFERENT caller's own token
  // will already be stamped on the row by then, and both `markLegSubmitted`
  // and `releaseLegClaim` below will correctly no-op/reject rather than
  // clobber that other caller's live claim.
  const claimedAt = now.toISOString();
  const claimed = claimLegForSubmit(leg.id, claimedAt, { db: ctx.db });
  if (!claimed) {
    // Lost the race: a concurrent caller already claimed (or submitted, or
    // otherwise moved on) this exact leg since `stepLegs` was read. Back off
    // silently — this pass makes no progress on this leg, exactly like
    // "wait" — never a second submit attempt.
    return false;
  }

  const result = await executeCodexTransaction(definition, "submit", {
    runtime: ctx.runtime,
    resolver: ctx.resolver,
    config: ctx.config,
  });

  if (result.ok && result.requestKey && result.chainId) {
    markLegBuilt(leg.id, claimedAt, { db: ctx.db });
    markLegSubmitted(leg.id, { requestKey: result.requestKey, chainId: result.chainId, claimedAt }, { db: ctx.db });
    return true;
  }

  // Release the claim so a LATER pass can still retry this still-`pending`
  // leg — the existing no-retry-cap posture (design.md §F) is unchanged; only
  // the CONCURRENT-double-submit window this claim closes is new. Fenced by
  // `claimedAt`: if this call's own claim was stolen by the lease sweep
  // while the submit above was still resolving, this becomes a safe no-op
  // instead of wiping out the new claimant's own live claim.
  releaseLegClaim(leg.id, claimedAt, { db: ctx.db });

  await ctx.onAudit({
    action: "codex_cronoton_run_leg.submit_failed",
    result: "failure",
    targetKind: "codex_cronoton_run_leg",
    targetId: leg.id,
    detail: { runId: run.id, stepIndex: run.step_index, legIndex, error: result.error },
  });
  return false;
}

/**
 * `poll {}`: one `pollRequestKeys` call per distinct chain for every
 * `submitted` leg of the current step (Phase 0's "one request per chain per
 * tick" contract). Returns `true` iff at least one leg landed (confirmed or
 * failed) this pass.
 */
async function handlePoll(
  stepLegs: readonly CodexCronotonRunLegRow[],
  step: CodexCronotonStepRow,
  ctx: RunsDriverCtx,
): Promise<boolean> {
  const submitted = stepLegs.filter(
    (l): l is CodexCronotonRunLegRow & { request_key: string; chain_id: string } =>
      l.status === "submitted" && l.request_key != null && l.chain_id != null,
  );
  if (submitted.length === 0) return false;

  const byChain = new Map<string, Array<CodexCronotonRunLegRow & { request_key: string; chain_id: string }>>();
  for (const leg of submitted) {
    const group = byChain.get(leg.chain_id) ?? [];
    group.push(leg);
    byChain.set(leg.chain_id, group);
  }

  let mutated = false;
  for (const [chainId, legsForChain] of byChain) {
    const client = ctx.runtime.createClient(ctx.runtime.getPactUrl(chainId));
    const polled =
      (await client.pollRequestKeys?.(legsForChain.map((l) => l.request_key), chainId)) ?? {};
    for (const leg of legsForChain) {
      const landed = polled[leg.request_key];
      if (!landed) continue; // still pending — absent key means "not landed yet"
      if (landed.result.status === "success") {
        markLegConfirmed(leg.id, { db: ctx.db });
        if (step.mode === "single" && step.yield_as) {
          // The only way a plain hand-written Pact call (no JS-side planner
          // runs for it) can contribute a yield: capture the real on-chain
          // return value the moment this step's one leg CONFIRMS. `data` is
          // not declared on `ListenResult.result`'s own narrow type (only
          // `status`/`error` are), since most callers never need it — cast
          // locally rather than widening that shared seam type for this one
          // reader.
          upsertYield(
            {
              runId: leg.run_id,
              name: step.yield_as,
              value: (landed.result as { data?: unknown }).data,
              stepIndex: step.step_index,
            },
            { db: ctx.db },
          );
        }
      } else {
        markLegFailed(
          leg.id,
          { errorMessage: landed.result.error?.message ?? "transaction failed on-chain" },
          { db: ctx.db },
        );
      }
      mutated = true;
    }
  }
  return mutated;
}

/**
 * `advance-step {}`: the barrier for the current step is met. Terminal
 * (`succeeded`) if this was the last step, else move `step_index` forward and
 * reset `attempt`/stamp a fresh deadline for the next step. Always a store
 * write.
 */
function handleAdvanceStep(run: CodexCronotonRunRow, now: Date, ctx: RunsDriverCtx): boolean {
  if (run.step_index + 1 >= run.step_count) {
    markRunTerminal(run.id, "succeeded", { db: ctx.db });
  } else {
    advanceRunStep(
      run.id,
      { fromStepIndex: run.step_index, toStepIndex: run.step_index + 1, deadlineAt: computeStepDeadline(now, ctx) },
      { db: ctx.db },
    );
  }
  return true;
}

/**
 * `replan-step { reason }`: as of Phase 4.1, `driveRunOnce` sets
 * `canReplan: step.mode === "planner"`, so this action is reached in TWO
 * distinct situations, both handled here — a step's very first entry
 * (`advanceRun`'s "no legs yet" branch, no prior legs for this step) and a
 * genuine re-plan after a leg failure (`replanOrFail`, prior legs for this
 * step already exist). The `isReplan` check below distinguishes them: a
 * `mode: 'planner'` step looks its `planner_name` up in Phase 4's
 * `StepPlanner` registry and calls it to produce this pass's legs — UNLESS
 * this step already has an open (`pending`/`submitted`) leg from any prior
 * generation, in which case the planner is never called at all this pass;
 * see the `existingStepLegsBeforePlan`/`isStepBarrierCleared` guard below
 * (docs/work/aqp-evict-duplicate-legs/design.md), which exists to stop a
 * genuine re-plan from re-deriving and inserting a second generation of
 * legs for rewards a still-in-flight first generation hasn't finished
 * submitting yet. Zero legs
 * does NOT mean "treat this like a cleared barrier" — a review finding
 * (docs/work/zero-legs-replan-strands-legs/design.md) caught an earlier
 * version doing exactly that and stranding a step's own still-`submitted`
 * legs; `handleReplanStepInner`'s zero-legs branch below mirrors
 * `advanceRun`'s own barrier predicate explicitly instead — on a
 * genuine re-plan, the new legs land at a bumped `attempt` generation and a
 * fresh `leg_index` range (never colliding with the prior generation's now-
 * failed legs), and the run's `attempt` counter and step deadline are
 * advanced directly rather than through `advanceRunStep` (whose own
 * attempt-reset side effect would otherwise silently undo the bump — see
 * design.md §A and `store/runs.ts`'s `touchRunDeadline` doc comment); a
 * `mode: 'single'` step builds its one fixed leg from the step row and stamps
 * this step's first deadline (single-mode steps never set `canReplan`, so
 * `isReplan` is always `false` on this branch). Always a store write (or a
 * throw).
 *
 * CRITICAL, cross-phase-review-found fix (NARROWLY SCOPED — a first
 * version of this fix wrapped EVERY call unconditionally and was itself
 * found, on the SAME review's own terminal pass, to introduce two new
 * regressions; both are explained below, not just the original bug):
 *
 * The original bug: a step whose CURRENT generation has NEVER had a
 * single leg (`stepHasAnyLegs` below, `false`) is the ONLY situation
 * `advanceRun`'s "no legs yet" decision (step 2, pure/run-advance.ts) can
 * reach — and that decision is checked UNCONDITIONALLY, before its OWN
 * deadline-exceeded check (step 4), REGARDLESS of whether `deadline_at`
 * happens to already be set. So if the planner lookup/call (or, for
 * `mode:'single'`, `stepRowToDefinition`) throws EVERY time before ever
 * successfully inserting this step's first leg, `legs.length` stays `0`
 * forever and `advanceRun` can NEVER reach its own deadline/attempt-budget
 * recovery machinery — not just on a run's absolute first step, but on
 * ANY step whose planner never manages one successful plan. Nothing else
 * in this codebase can terminalize such a run (no exposed handler, no
 * cron); left unguarded, it permanently occupies its cronoton's self-block
 * slot (`schema.ts`'s partial unique index).
 *
 * Regression #1 (HIGH) an unconditional catch introduced: a GENUINE
 * re-plan (`stepHasAnyLegs === true` — this step already built at least
 * one PRIOR leg; `replanOrFail`'s own `maxReplanAttempts` budget already
 * decided this attempt was worth making) throwing must NOT be
 * terminalized here — that would silently zero out the retry budget
 * `maxReplanAttempts`/`replanOrFail` exist to grant. Letting it propagate
 * exactly as before this fix (isolated by `advanceInFlightRunsOnce`,
 * retried or genuinely exhausted by the NEXT pass's own deadline/attempt
 * check) is correct; only the `stepHasAnyLegs === false` case ever needed
 * protection, because only it has no OTHER recovery path at all.
 *
 * Regression #2 (CRITICAL) an unconditional catch introduced: TWO
 * concurrent `driveRunOnce` callers (e.g. `executeNow`'s HTTP-triggered
 * call racing the background loop's own sweep — `store/runs.ts`'s own doc
 * comment names this exact scenario) can both reach a step's first entry
 * and race on `insertRunLeg`; the loser gets `RunLegAlreadyExistsError`
 * while the WINNER is concurrently making real progress. Terminalizing
 * the LOSER's run would incorrectly fail a run that is actually
 * succeeding via the winner's write — `RunLegAlreadyExistsError` is
 * therefore never terminalized here either, regardless of
 * `stepHasAnyLegs`.
 */
async function handleReplanStep(
  run: CodexCronotonRunRow,
  step: CodexCronotonStepRow,
  allRunLegs: readonly CodexCronotonRunLegRow[],
  now: Date,
  ctx: RunsDriverCtx,
): Promise<boolean> {
  const stepHasAnyLegs = allRunLegs.some((l) => l.step_index === run.step_index);
  try {
    return await handleReplanStepInner(run, step, allRunLegs, now, ctx);
  } catch (err) {
    if (stepHasAnyLegs || err instanceof RunLegAlreadyExistsError) {
      // Regression #1 / #2 guards (see doc comment above) — let it
      // propagate exactly as before this fix, isolated by
      // `advanceInFlightRunsOnce`, never terminalized here.
      throw err;
    }
    // This step's CURRENT generation has never had a single leg — the
    // ONLY case with no other recovery path at all (see doc comment).
    const reason = `replan-step threw: ${err instanceof Error ? err.message : String(err)}`;
    await handleFailRun(run, reason, ctx);
    throw err;
  }
}

/**
 * A `submitted` leg whose own declared `ttl` (seconds, from its stored
 * `definition_json.config.ttl`) has elapsed since `submitted_at` can
 * MATHEMATICALLY never land — Chainweb itself rejects an expired command at
 * mine time, it is not merely "slow." Used ONLY to bound
 * `handleReplanStepInner`'s zero-new-legs branch below: a `pending` leg
 * (never even submitted) is NEVER considered unrecoverable this way —
 * `handleSubmitLeg`'s own "no retry cap" design already accepts that a
 * perpetually-failing submission loops forever with a human operator as the
 * backstop (see its own doc comment), and this check must not change that
 * just because the step happens to ALSO be driven through this branch.
 * Returns `false` (never assume expired) if the stored definition can't be
 * parsed — `parseLegDefinition`'s own throw is for the submit path's
 * benefit, not this one's.
 */
function isLegUnrecoverable(leg: CodexCronotonRunLegRow, now: Date): boolean {
  if (leg.status !== "submitted" || !leg.submitted_at) return false;
  try {
    const def = parseLegDefinition(leg.definition_json);
    const ttlMs = def.config.ttl * 1000;
    return now.getTime() - new Date(leg.submitted_at).getTime() > ttlMs;
  } catch {
    return false;
  }
}

/**
 * A step's barrier is "no leg this step has EVER produced, across EVERY
 * attempt generation, is still OPEN (`pending` or `submitted`)" —
 * deliberately NOT attempt-filtered the way `driveRunOnce`'s own
 * `stepLegs` (fed to the pure `advanceRun`) is, and deliberately NOT
 * `every(l.status === "confirmed")` either: a `failed` leg is terminal,
 * EXPECTED debris, not an orphan. A failed leg is exactly what triggers a
 * genuine re-plan in the first place (`advanceRun`'s steps 5/6) — by the
 * time a NEWER generation exists (or the SAME generation's planner looked
 * at live state and decided no further legs are needed), that failed leg
 * has already done its job of causing the re-plan; it must never again
 * block the step from ever advancing, or a run that legitimately recovers
 * from a single failed leg (every other leg confirmed, the registered
 * planner's own authority says nothing more is owed) would hang open
 * forever. Only a `pending`/`submitted` leg — one that never got a chance
 * to resolve at all — represents the stranding risk this whole fix exists
 * to close; this mirrors the handoff's own original framing
 * (`inflight = status is 'submitted' or 'pending'`) rather than the
 * stricter, INCORRECT "all confirmed" an earlier version of this fix used
 * (caught by a review finding: it broke every genuine-re-plan-after-a-
 * failure scenario once wired into `executeAction`'s `"advance-step"`
 * case below, since an old generation's `failed` leg can never become
 * `confirmed`). `[].every(...)` is vacuously `true` (nothing owed from
 * the start, unchanged original behavior for a step that has never
 * produced a leg). Shared by `handleReplanStepInner`'s zero-new-legs
 * branch below AND `executeAction`'s `"advance-step"` case — see that
 * case's own doc comment for why a SECOND, independent check is needed
 * there too.
 */
function isStepBarrierCleared(existingStepLegs: readonly CodexCronotonRunLegRow[]): boolean {
  return existingStepLegs.every((l) => l.status === "confirmed" || l.status === "failed");
}

/**
 * When a step's barrier (see {@link isStepBarrierCleared}) is NOT cleared,
 * this is the shared remediation both call sites named on that function's
 * own doc comment fall back to instead of advancing: submit any `pending`
 * leg of the CURRENT attempt generation (never got a chance to submit —
 * see handleReplanStepInner's own doc comment for why), poll every
 * `submitted` leg of ANY generation (healing a stranded-in-an-OLDER-
 * generation leg too — polling only ever READS real on-chain state for a
 * request key that already exists, so it can never create duplicate
 * work), and fail the run outright if every leg still open afterward is
 * TTL-unrecoverable (see `isLegUnrecoverable`'s own doc — a `pending` leg
 * is NEVER considered this way).
 *
 * Deliberately `leg.attempt === run.attempt` gates ONLY the submit side —
 * a review finding (docs/work/zero-legs-replan-strands-legs/design.md's
 * "cross-generation orphans") flagged that submitting an OLDER
 * generation's own orphaned `pending` leg (left behind mid-step by a
 * genuine re-plan triggered by a SIBLING leg failing — this leg never got
 * a submit attempt at all before its own generation was superseded) could
 * duplicate work a planner that re-derives its plan from live on-chain
 * state (e.g. `ouronet.aqp-evict`) has already independently covered in
 * the CURRENT generation. Leaving such an orphan un-resubmitted holds the
 * run open forever instead (a human-operator-backstop case, same posture
 * as `handleSubmitLeg`'s own "no retry cap" design) — never silently
 * stranding it, which is exactly the "7 pending" half of the original
 * incident report.
 *
 * Returns whether this call made any REAL mutation — a fresh submit, a
 * poll landing something, or a fail-run write — NEVER unconditionally
 * `true`. Both callers rely on this to decide whether to keep looping
 * (`driveRunOnce`'s own outer loop): reporting progress that didn't
 * actually happen would re-invoke the planner (or re-check the barrier) in
 * a tight synchronous loop with nothing new to show for it.
 */
async function settleNonTerminalStepLegs(
  run: CodexCronotonRunRow,
  step: CodexCronotonStepRow,
  existingStepLegs: readonly CodexCronotonRunLegRow[],
  now: Date,
  ctx: RunsDriverCtx,
): Promise<boolean> {
  let progressed = false;
  for (const leg of existingStepLegs) {
    if (leg.status === "pending" && leg.attempt === run.attempt) {
      if (await handleSubmitLeg(leg.leg_index, run, existingStepLegs, now, ctx)) progressed = true;
    }
  }
  if (await handlePoll(existingStepLegs, step, ctx)) progressed = true;

  // Re-read fresh — the submit/poll above may have just changed some leg's
  // status.
  const refreshed = listRunLegs(run.id, { db: ctx.db }).filter((l) => l.step_index === run.step_index);
  const stillOpen = refreshed.filter((l) => l.status !== "confirmed" && l.status !== "failed");
  if (stillOpen.length > 0 && stillOpen.every((l) => isLegUnrecoverable(l, now))) {
    return handleFailRun(run, "a submitted leg's own ttl elapsed without ever landing on-chain", ctx);
  }

  return progressed;
}

async function handleReplanStepInner(
  run: CodexCronotonRunRow,
  step: CodexCronotonStepRow,
  allRunLegs: readonly CodexCronotonRunLegRow[],
  now: Date,
  ctx: RunsDriverCtx,
): Promise<boolean> {
  if (step.mode === "planner") {
    // CRITICAL, cross-phase-review-found fix (docs/work/
    // aqp-evict-duplicate-legs/design.md): never ask the planner to
    // re-derive its plan while this step already has legs AND they are
    // not ALL terminal yet (`isStepBarrierCleared`, shipped in 0.31.0's
    // stranding fix). A planner like `ouronet.aqp-evict` re-reads LIVE
    // on-chain state on every call — if a prior generation's tail is
    // still `submitted` (honestly mining, NOT stuck), that live read
    // still sees the claim as outstanding and "honestly" returns it
    // again, producing a DUPLICATE leg once the original lands too (the
    // original confirms; the duplicate's own on-chain idempotency guard
    // then aborts it, e.g. AQP-EVCT's "Nothing to evict" — wasted gas and
    // a noisy red transaction, confirmed in production on
    // `VaultRewardsEvictor`). The ONLY trigger that can reach a genuine
    // re-plan with something still `pending`/`submitted` is the
    // deadline-exceeded path (`pure/run-advance.ts` step 4) — a
    // leg-failure-triggered re-plan (steps 5/6) only ever fires once
    // every leg has ALREADY reached a terminal status, so this guard is a
    // pure no-op for every leg-failure scenario (confirmed by the
    // existing "generation-scoped re-plan after a genuine leg failure"
    // and "unstall fans out, one batch fails" tests, both unaffected).
    // Falling back to `settleNonTerminalStepLegs` here — submit any
    // current-generation `pending` leg, poll every `submitted` leg of any
    // generation, TTL-fail the run outright if something is genuinely
    // lost — defers the actual re-plan to a LATER pass, once this
    // generation has fully settled and a fresh planner read can never
    // again "honestly" re-claim anything still outstanding. This makes
    // the zero-new-legs branch's own barrier check below provably
    // always-true by the time it's reached (the planner is never called
    // unless the barrier was already clear, or the step has no legs
    // yet) — kept in place anyway, UNCHANGED, as a defensive invariant
    // assertion rather than removed, so a future change to THIS guard
    // can't silently reopen the original 0.31.0 stranding bug without
    // ALSO tripping that still-live second check.
    const existingStepLegsBeforePlan = allRunLegs.filter((l) => l.step_index === run.step_index);
    if (existingStepLegsBeforePlan.length > 0 && !isStepBarrierCleared(existingStepLegsBeforePlan)) {
      return settleNonTerminalStepLegs(run, step, existingStepLegsBeforePlan, now, ctx);
    }

    // Resolve any `{"$yield": "<name>"}` placeholder in this step's
    // `planner_params_json` against the run's yield pool BEFORE the planner
    // ever runs — a step with no `$yield` references anywhere resolves
    // against this SAME pool (always `{}` for such a step) byte-identical
    // to before this feature existed.
    const pool = getYieldPool(run.id, { db: ctx.db });
    const resolved = resolvePlannerFor(step, ctx, pool);
    if (!resolved) {
      throw new PlannerNotRegisteredError(step.planner_name ?? "(unnamed)");
    }
    const rawResult = await resolved.planner(resolved.resolvedStep, resolved.plannerCtx);
    const normalized = normalizePlannerResult(rawResult);
    const legs = normalized.legs;
    if (legs.length === 0) {
      // The planner decided it has no MORE work this pass — but that is
      // NOT the same thing as "this step's barrier is cleared." A review
      // finding (see docs/work/zero-legs-replan-strands-legs/design.md)
      // caught this branch advancing/succeeding the run unconditionally
      // even when the step's OWN previously-created legs had not ALL
      // reached a terminal status yet — e.g. a parallel step's tail legs,
      // already landed on-chain, just not yet poll-confirmed, left
      // permanently `submitted` forever once the run moved on. "Planner has
      // no more work" AND "every existing leg of this step is terminal"
      // must BOTH hold before advancing.
      if (normalized.yield !== undefined && step.yield_as) {
        // A review finding caught an EARLIER version returning here before
        // ever reaching this write, silently discarding a yield a planner
        // reported alongside zero legs (e.g. "I confirmed there's nothing
        // to do, and here's the value that proves it") — the yield is just
        // as real whether or not the barrier can clear THIS pass.
        upsertYield(
          { runId: run.id, name: step.yield_as, value: normalized.yield, stepIndex: run.step_index },
          { db: ctx.db },
        );
      }

      // NOTE: thanks to the upfront guard above (docs/work/
      // aqp-evict-duplicate-legs/design.md), this check is now PROVABLY
      // always `true` by the time it's reached: `existingStepLegsBeforePlan`
      // and `existingStepLegs` are the identical set (nothing mutates run
      // legs between them — the planner call in between is a pure read on
      // OUR side), so reaching this line means the upfront guard either
      // saw an empty set or already confirmed the barrier was cleared.
      // Kept as a live, unchanged defensive invariant assertion rather
      // than removed — see the upfront guard's own doc comment for why.
      const existingStepLegs = allRunLegs.filter((l) => l.step_index === run.step_index);
      if (isStepBarrierCleared(existingStepLegs)) {
        // Either genuinely zero legs ever (nothing owed from the start),
        // or every leg this step ever produced, across every generation,
        // has already confirmed or failed.
        return handleAdvanceStep(run, now, ctx);
      }

      // Non-terminal work remains across SOME generation of this step's
      // legs — see `settleNonTerminalStepLegs`'s own doc comment for the
      // full reasoning (submit-gated to the CURRENT generation only, poll
      // + TTL-fail span every generation).
      return settleNonTerminalStepLegs(run, step, existingStepLegs, now, ctx);
    }

    // Every generation of this step's legs, NOT attempt-filtered — unlike
    // `driveRunOnce`'s own `stepLegs` (which only ever sees the CURRENT
    // generation for the barrier/submit/poll decision), a re-plan needs to
    // see every PRIOR generation's `leg_index` values too, to compute a new
    // one that can never collide with the unique `(run_id, step_index,
    // leg_index)` index — see design.md §A. Filtered from `allRunLegs`,
    // the SAME query `driveRunOnce` already issued this outer iteration —
    // no second `listRunLegs` round-trip for the same run (a confirmed LOW
    // performance finding this fix closes).
    const allStepLegs = allRunLegs.filter((l) => l.step_index === run.step_index);
    const isReplan = allStepLegs.length > 0;
    const newAttempt = isReplan ? run.attempt + 1 : run.attempt;
    const startLegIndex = isReplan ? Math.max(...allStepLegs.map((l) => l.leg_index)) + 1 : 0;

    // Leg inserts run BEFORE the attempt bump / deadline touch / yield
    // write, not after — a review finding caught that writing those first
    // let a concurrent loser (two `driveRunOnce` callers racing this exact
    // step generation, per this function's own doc comment above) commit
    // its own `bumpRunAttempt`/`touchRunDeadline`/`upsertYield` calls even
    // though `insertRunLeg` below then throws `RunLegAlreadyExistsError`
    // for THAT caller specifically, meaning only the OTHER (winning)
    // caller's legs actually get submitted. A SECOND review pass (after the
    // yield-ordering fix alone had already landed) caught that
    // `bumpRunAttempt`/`touchRunDeadline` had been left in their ORIGINAL,
    // still-unguarded position — a losing racer was still silently burning
    // through `maxReplanAttempts` roughly twice as fast as the configured
    // budget, racing ahead of `insertRunLeg`'s own loss detection.
    // Inserting legs FIRST means a losing caller never reaches ANY of the
    // three writes below — each one is only ever persisted by whichever
    // caller's legs genuinely won the race.
    legs.forEach((leg, i) => {
      insertRunLeg(
        {
          runId: run.id,
          stepIndex: run.step_index,
          legIndex: startLegIndex + i,
          definitionJson: JSON.stringify(leg),
          attempt: newAttempt,
          // docs/work/pythia-batch-routing/design.md §3 — generated once, at
          // leg-creation time, ONLY for the fan-out path (never the
          // `mode:'single'` leg below, which can never go through Pythia's
          // batch surface), so a later `expiredUndelivered` batch-status
          // entry can be mapped back to the exact leg that needs rebuilding.
          referenceTag: `cronoton-${run.codex_cronoton_id}-run-${run.id}-tx-${startLegIndex + i}`,
        },
        { db: ctx.db },
      );
    });

    if (isReplan) {
      // `bumpRunAttempt` + `touchRunDeadline`, NEVER `advanceRunStep`, for a
      // genuine re-plan: `advanceRunStep` unconditionally resets `attempt`
      // back to 0 as part of its contract, which would silently undo the
      // bump on every re-plan and turn `maxReplanAttempts` into dead config
      // (an infinite retry loop with no error ever surfacing) — see
      // `store/runs.ts`'s `touchRunDeadline` doc and design.md §A.
      //
      // `legs.length` scales this NEW generation's own deadline (docs/work/
      // aqp-evict-duplicate-legs/design.md's secondary fix) — a small
      // re-plan is byte-identical to before (scaling floors at the base
      // deadline), but a large one gets a deadline sized to its own
      // measured submission cost, reducing how often the upfront
      // duplicate-prevention guard above needs to defer at all.
      bumpRunAttempt(run.id, { db: ctx.db });
      touchRunDeadline(run.id, computeStepDeadline(now, ctx, legs.length), { db: ctx.db });
    }

    if (normalized.yield !== undefined && step.yield_as) {
      // A planner that yields on a step with no `yield_as` set simply has
      // that value discarded here — the leg-building itself still
      // succeeded, so this is not an error, just nothing to carry forward.
      upsertYield(
        { runId: run.id, name: step.yield_as, value: normalized.yield, stepIndex: run.step_index },
        { db: ctx.db },
      );
    }

    if (!isReplan) {
      // First entry (no legs existed yet) — byte-identical in final effect
      // to before for a small/non-fanning step: stamp this step's first
      // deadline (and the no-op `attempt = 0` reset `advanceRunStep` always
      // performs, matching the `attempt: 0` every leg above was just
      // inserted with), now ALSO scaled by `legs.length` for the exact
      // same reason the genuine-re-plan branch above is — a step's very
      // first fan-out can be just as large as a later one.
      advanceRunStep(
        run.id,
        {
          fromStepIndex: run.step_index,
          toStepIndex: run.step_index,
          deadlineAt: computeStepDeadline(now, ctx, legs.length),
        },
        { db: ctx.db },
      );
    }
    return true;
  }

  // Same yield-reference resolution as the planner branch above, applied to
  // the stored `payload_json` instead of `planner_params_json` — via the
  // SAME shared `resolveSingleStepPayload` helper `handlers/steps.ts` uses,
  // not a parallel reimplementation (a review finding caught the two call
  // sites independently re-deriving the identical sequence).
  const pool = getYieldPool(run.id, { db: ctx.db });
  const resolvedStep = resolveSingleStepPayload(step, pool);
  const definition = stepRowToDefinition(resolvedStep);
  insertRunLeg(
    { runId: run.id, stepIndex: run.step_index, legIndex: 0, definitionJson: JSON.stringify(definition) },
    { db: ctx.db },
  );
  advanceRunStep(
    run.id,
    { fromStepIndex: run.step_index, toStepIndex: run.step_index, deadlineAt: computeStepDeadline(now, ctx) },
    { db: ctx.db },
  );
  return true;
}

/**
 * `fail-run { reason }`: terminalize the run as `failed` and audit the
 * reason (not persisted on the run row itself — no such column exists; see
 * design.md's "Out of scope"). Always a store write.
 */
async function handleFailRun(run: CodexCronotonRunRow, reason: string, ctx: RunsDriverCtx): Promise<boolean> {
  markRunTerminal(run.id, "failed", { db: ctx.db });
  await ctx.onAudit({
    action: "codex_cronoton_run.failed",
    result: "failure",
    targetKind: "codex_cronoton_run",
    targetId: run.id,
    detail: { codexCronotonId: run.codex_cronoton_id, stepIndex: run.step_index, reason },
  });
  return true;
}

/**
 * Pythia-capable route for a collapsed batch of `submit-leg` actions
 * (docs/work/pythia-batch-routing/design.md §4), called instead of
 * `runWithBoundedConcurrency` when `driveRunOnce`'s own call site has already
 * confirmed the batch's chain supports `openBatch`/`broadcast` AND the batch
 * has more than one leg. Mirrors `handleSubmitLeg`'s own claim-before-build,
 * fencing-token, and release-on-failure invariants for every leg it touches,
 * one `claimedAt` reused for the whole batch (the same single-`now`-per-pass
 * pattern `driveRunOnce` already threads through everything else).
 *
 * (1) Claims every leg in the batch. (2) For every successfully-claimed leg,
 * SEQUENTIALLY (never concurrently — see design.md's "Out of scope": this
 * topic only reduces HTTP calls TO PYTHIA, not local build/sign latency)
 * parses its stored definition and calls `buildAndSignForDelivery` — a leg
 * whose parse or build/sign fails releases its own claim immediately and is
 * excluded from delivery entirely, auditing the SAME
 * `codex_cronoton_run_leg.submit_failed` event `handleSubmitLeg` emits on its
 * own submit failure, for parity. Never blocks the rest of the batch. (3) If
 * nothing survived, returns `false` — every claim was already released, there
 * is nothing left to deliver. (4) Delivers every surviving leg's signed
 * command in ONE call — `client.broadcast` for a batch of
 * {@link PYTHIA_BROADCAST_MAX_LEGS} (default) or fewer survivors, or the
 * `openBatch`/`appendToBatch`/`finalizeBatch` lifecycle above that (chunking
 * inside `appendToBatch` is the adapter's own concern). (5) `broadcast`'s own
 * response is read per-survivor — `requestKeys[i] === null` or `i` in
 * `excludedByGas` means that specific cmd was never actually delivered, and
 * its claim is released rather than marked submitted (verification spec
 * addendum §B); the batch lifecycle has no such per-item signal and marks
 * every survivor submitted, relying on the unchanged `pollRequestKeys` path
 * for real confirmation. A bookkeeping failure AFTER successful delivery
 * (phase 2) never releases a claim — only a delivery failure (phase 1) does.
 * (5) On delivery success, marks every surviving leg `submitted` with its own
 * locally-derived request key (plus `setLegBatchId` for the batch-lifecycle
 * path); on delivery failure, releases every surviving leg's claim instead,
 * leaving them `pending` for a later pass — never marking any of them
 * `submitted`. Never throws, matching `handleSubmitLeg`'s own never-throws
 * posture for a submit failure.
 */
async function submitBatchViaPythia(
  batch: ReadonlyArray<Extract<RunAction, { kind: "submit-leg" }>>,
  run: CodexCronotonRunRow,
  stepLegs: readonly CodexCronotonRunLegRow[],
  now: Date,
  ctx: RunsDriverCtx,
): Promise<boolean> {
  const claimedAt = now.toISOString();

  interface Survivor {
    legId: string;
    legIndex: number;
    cmd: unknown;
    requestKey: string;
    chainId: string;
    client: ChainClient;
    referenceTag: string | null | undefined;
  }
  const survivors: Survivor[] = [];

  const auditSubmitFailed = (legId: string, legIndex: number, error: string) =>
    ctx.onAudit({
      action: "codex_cronoton_run_leg.submit_failed",
      result: "failure",
      targetKind: "codex_cronoton_run_leg",
      targetId: legId,
      detail: { runId: run.id, stepIndex: run.step_index, legIndex, error },
    });

  const executorCtx: ExecutorCtx = { runtime: ctx.runtime, resolver: ctx.resolver, config: ctx.config };

  // PASS 1 — claim + parse every leg in this batch. A leg that loses its
  // claim race, or whose stored definition fails to parse, is released and
  // audited immediately, exactly as before — only a successfully-claimed-
  // and-parsed leg survives into `claimed`, which PASS 2 below then builds
  // and signs (either per-leg or batched, depending on `useBatchedSim`).
  const claimed: Array<{ leg: CodexCronotonRunLegRow; definition: CodexTxDefinition }> = [];
  for (const action of batch) {
    const leg = stepLegs.find((l) => l.leg_index === action.legIndex);
    if (!leg) continue; // defensive — mirrors handleSubmitLeg's own not_found guard
    if (!claimLegForSubmit(leg.id, claimedAt, { db: ctx.db })) continue; // lost the race

    try {
      const definition = parseLegDefinition(leg.definition_json);
      claimed.push({ leg, definition });
    } catch (err) {
      releaseLegClaim(leg.id, claimedAt, { db: ctx.db });
      await auditSubmitFailed(leg.id, leg.leg_index, err instanceof Error ? err.message : String(err));
    }
  }

  // Batched-gas-sizing path (docs/work/pythia-simulate-batch-gas/design.md,
  // widened by docs/work/pythia-manual-gas-batching/design.md): reachable
  // whenever the flag is explicitly on and the resolved client is
  // simulate-capable — regardless of whether any claimed leg is AUTO-gas,
  // manual-gas, or a mix. The "at least one AUTO-gas leg" requirement that
  // used to gate this (removed here) made the flag a structural no-op for an
  // all-manual-gas batch (e.g. VaultRewardsEvictor's evict step, the handoff
  // behind this topic): `buildAndSignBatchForDelivery` now handles both gas
  // modes correctly in one combined `simulateBatch` call per chain group, so
  // a manual-gas-only batch benefits from batching too. Guarded against an
  // empty `claimed` array (every leg lost its claim race) so the capability
  // check below never runs against an undefined index.
  const useBatchedSim =
    claimed.length > 0 &&
    (ctx.config?.pythiaSimulateBatchGas ?? false) &&
    (await hasPythiaSimulateCapability(executorCtx, claimed[0]!.definition.config.chainId));

  // PASS 2 — build + sign every claimed leg, either via ONE batched
  // `buildAndSignBatchForDelivery` call (flag on AND capable — no longer
  // requires an AUTO-gas leg to be present, since
  // `buildAndSignBatchForDelivery` now handles an all-manual-gas batch
  // correctly too, see docs/work/pythia-manual-gas-batching/design.md) or
  // via today's unchanged per-leg `buildAndSignForDelivery` loop (the
  // literal pre-existing sequential
  // loop, just now building an outcome array instead of acting on each
  // result inline). Either branch produces one outcome per `claimed` entry,
  // in the same order, which the SAME per-leg step below then turns into a
  // released+audited failure or a pushed `survivor` — not duplicated
  // between the two branches.
  let built: Array<BuildAndSignResult | BuildAndSignFailure>;
  if (useBatchedSim) {
    built = await buildAndSignBatchForDelivery(
      claimed.map((c) => c.definition),
      executorCtx,
      (index: number) => markLegBuilt(claimed[index]!.leg.id, claimedAt, { db: ctx.db }),
    );
  } else {
    built = [];
    for (const { leg, definition } of claimed) {
      try {
        const result = await buildAndSignForDelivery(definition, executorCtx);
        built.push(result);
        // Gated on `requestKey` too, not just `ok` — the finalize loop
        // below treats `ok:true` with a `null` requestKey identically to a
        // build failure (releases the claim, audits `submit_failed`), so
        // `built_at` must agree (review-found consistency fix).
        if (result.ok && result.requestKey) markLegBuilt(leg.id, claimedAt, { db: ctx.db });
      } catch (err) {
        built.push({
          ok: false,
          chainId: definition.config.chainId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  for (let i = 0; i < claimed.length; i++) {
    const { leg } = claimed[i];
    const outcome = built[i];
    if (!outcome.ok || !outcome.requestKey) {
      releaseLegClaim(leg.id, claimedAt, { db: ctx.db });
      await auditSubmitFailed(
        leg.id,
        leg.leg_index,
        !outcome.ok ? outcome.error : "buildAndSignForDelivery did not derive a request key",
      );
      continue;
    }
    survivors.push({
      legId: leg.id,
      legIndex: leg.leg_index,
      cmd: outcome.signed,
      requestKey: outcome.requestKey,
      chainId: outcome.chainId,
      client: outcome.client,
      referenceTag: leg.reference_tag,
    });
  }

  if (survivors.length === 0) return false; // every claim already released above — nothing to deliver

  // BUILD-TIME batch-size refusal (docs/work/pythia-chunking-sizing-v2/
  // design.md §(e)): Pythia itself refuses a batch over this many items at
  // `append`/`finalize` with a 413 — checked here, BEFORE any delivery call
  // (`broadcast`/`openBatch`) is ever attempted, so an oversized fan-out
  // fails loudly and immediately rather than after real network round
  // trips, or silently. Checked before the `broadcastMaxLegs` branch below
  // (not inside the batch-lifecycle branch only) so the ordering is correct
  // by construction — in practice `PYTHIA_MAX_BATCH_ITEMS` (25,000) is
  // always far above `PYTHIA_BROADCAST_MAX_LEGS` (50), so this only ever
  // actually fires for the batch-lifecycle path today. Wave orchestration
  // (signing a NEW batch once an earlier one drains) is deliberately NOT
  // built here — declined for now, documented as the host's responsibility
  // per the design doc; a later pass simply retries these same survivors
  // once their claims are released below.
  const maxBatchItems = Math.max(1, ctx.config?.pythiaMaxBatchItems ?? PYTHIA_MAX_BATCH_ITEMS);
  if (survivors.length > maxBatchItems) {
    for (const s of survivors) {
      releaseLegClaim(s.legId, claimedAt, { db: ctx.db });
      await auditSubmitFailed(
        s.legId,
        s.legIndex,
        `Pythia batch refused locally: ${survivors.length} survivors exceeds the configured limit of ${maxBatchItems}`,
      );
    }
    return false;
  }

  // Every survivor shares one chainId/client (the batch's own capability
  // check already confirmed this before this function was ever called) — the
  // LAST one resolved is equally valid to deliver through, since each was
  // freshly created from the same chainId/runtime and is capability-
  // equivalent (see design.md §4).
  const { client, chainId } = survivors[survivors.length - 1];
  const cmds = survivors.map((s) => s.cmd);
  const referenceTags = survivors.map((s) => s.referenceTag ?? undefined);
  const broadcastMaxLegs = Math.max(1, ctx.config?.pythiaBroadcastMaxLegs ?? PYTHIA_BROADCAST_MAX_LEGS);

  // PHASE 1 — DELIVERY. A failure HERE means nothing was delivered at all
  // (the `broadcast` call itself rejected, or the batch lifecycle never
  // reached a successful `finalizeBatch`) — every survivor's claim is
  // released so a later pass retries them, exactly as before. Once this
  // phase resolves successfully, at least some of these transactions have
  // genuinely reached Pythia's custody/the fleet — a LATER failure (phase 2,
  // below) must never again release a claim wholesale, or a leg whose
  // transaction already landed would be rebuilt and redelivered as a real
  // double-submission. This split is the fix for a review-confirmed
  // CRITICAL finding: the original single try/catch wrapped BOTH delivery
  // AND the bookkeeping loop, so a `markLegSubmitted` throw on survivor #5
  // (e.g. a concurrent `driveRunOnce` caller or the stale-claim-lease sweep
  // racing this exact leg's claim — both real, already-documented
  // possibilities elsewhere in this file) released EVERY survivor's claim,
  // including ones already genuinely delivered by the one successful
  // `broadcast`/`finalizeBatch` call moments earlier.
  let delivery:
    | { kind: "broadcast"; result: PythiaBroadcastResult }
    | { kind: "batch"; batchId: string };
  try {
    if (survivors.length <= broadcastMaxLegs) {
      const result = await client.broadcast!(cmds, referenceTags);
      delivery = { kind: "broadcast", result };
    } else {
      const opened = await client.openBatch!(chainId);
      await client.appendToBatch!(opened.batchId, cmds, referenceTags);
      await client.finalizeBatch!(opened.batchId, cmds.length);
      delivery = { kind: "batch", batchId: opened.batchId };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    for (const s of survivors) {
      releaseLegClaim(s.legId, claimedAt, { db: ctx.db });
      await auditSubmitFailed(s.legId, s.legIndex, `Pythia delivery failed: ${message}`);
    }
    return false;
  }

  // PHASE 2 — BOOKKEEPING. Delivery has ALREADY happened (phase 1 above
  // succeeded) — recording it locally is now a separate concern with
  // different failure semantics. For `broadcast`, Pythia's own response is
  // authoritative per-cmd: `requestKeys[i] === null`, or `i` present in
  // `excludedByGas`, means that SPECIFIC cmd genuinely never reached a node
  // (verification spec addendum §B) — safe and correct to release THAT
  // leg's claim for a later pass to rebuild/retry, since nothing was
  // delivered for it specifically. Every delivered leg's own
  // `markLegSubmitted`/`setLegBatchId` failure is isolated per-leg, audited,
  // and its claim is deliberately left in place (never released) — mirrors
  // `handleSubmitLeg`'s own existing precedent of never releasing a claim
  // after a successful submit — and does not stop the loop from correctly
  // recording every OTHER survivor. The batch-lifecycle path (`kind:
  // "batch"`) has no per-item signal at all at this point (append/finalize
  // only ever return aggregate counts) — every survivor is recorded,
  // matching this design's existing reliance on the unchanged
  // `pollRequestKeys` path (against the real chain, not Pythia) for genuine
  // per-leg confirmation later.
  let progressed = false;
  for (let i = 0; i < survivors.length; i++) {
    const s = survivors[i];
    let notDelivered = false;
    let requestKey = s.requestKey;
    if (delivery.kind === "broadcast") {
      const fromPythia = delivery.result.requestKeys[i];
      const excluded = delivery.result.excludedByGas.includes(i);
      if (fromPythia == null || excluded) {
        notDelivered = true;
      } else {
        requestKey = fromPythia;
      }
    }
    if (notDelivered) {
      releaseLegClaim(s.legId, claimedAt, { db: ctx.db });
      await auditSubmitFailed(
        s.legId,
        s.legIndex,
        "Pythia broadcast did not deliver this cmd (null requestKey or excludedByGas) — never offered to, or rejected by, every reachable target",
      );
      continue;
    }
    try {
      markLegSubmitted(s.legId, { requestKey, chainId: s.chainId, claimedAt }, { db: ctx.db });
      if (delivery.kind === "batch") setLegBatchId(s.legId, delivery.batchId, { db: ctx.db });
      progressed = true;
    } catch (err) {
      await auditSubmitFailed(
        s.legId,
        s.legIndex,
        `delivered to Pythia but failed to record locally (claim deliberately left in place, NOT released, to avoid redelivering an already-delivered transaction): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return progressed;
}

/** Execute one `RunAction`, returning `true` iff it performed a store write. */
async function executeAction(
  action: RunAction,
  run: CodexCronotonRunRow,
  step: CodexCronotonStepRow,
  stepLegs: readonly CodexCronotonRunLegRow[],
  allRunLegs: readonly CodexCronotonRunLegRow[],
  now: Date,
  ctx: RunsDriverCtx,
): Promise<boolean> {
  switch (action.kind) {
    case "submit-leg":
      return handleSubmitLeg(action.legIndex, run, stepLegs, now, ctx);
    case "poll":
      return handlePoll(stepLegs, step, ctx);
    case "advance-step": {
      // `advanceRun`'s own step-3 barrier check (pure/run-advance.ts) only
      // ever sees the CURRENT attempt generation's legs — `stepLegs`,
      // exactly like `driveRunOnce` feeds it. That is correct for deciding
      // "is THIS generation's work done," but it has no way to know about
      // an OLDER generation's own orphaned, never-resolved leg (left
      // behind when a genuine re-plan bumped `attempt` — see
      // `settleNonTerminalStepLegs`'s own doc comment for how that
      // happens). A review finding traced a concrete case: a planner step
      // whose CURRENT generation is fully confirmed dispatches
      // "advance-step" DIRECTLY here, bypassing
      // `handleReplanStepInner`'s own (correctly widened) zero-legs-branch
      // barrier check entirely — silently succeeding the run while an
      // older generation's `pending` leg sits stranded forever, the exact
      // bug this whole fix exists to close, just reached by a different
      // door. Re-checking the SAME cross-generation barrier here before
      // ever calling `handleAdvanceStep` closes that door too.
      const existingStepLegs = allRunLegs.filter((l) => l.step_index === run.step_index);
      if (isStepBarrierCleared(existingStepLegs)) {
        return handleAdvanceStep(run, now, ctx);
      }
      return settleNonTerminalStepLegs(run, step, existingStepLegs, now, ctx);
    }
    case "replan-step":
      return handleReplanStep(run, step, allRunLegs, now, ctx);
    case "fail-run":
      return handleFailRun(run, action.reason, ctx);
    case "wait":
      return false;
  }
}

/**
 * Drive one run forward as far as it will synchronously go this pass — see
 * the module doc above for why this loops internally rather than making a
 * single `advanceRun` call. Returns once the run/current step vanishes (both
 * defensive no-ops) or a pass makes no further progress.
 */
export async function driveRunOnce(runId: string, now: Date, ctx: RunsDriverCtx): Promise<void> {
  const initialRun = getRun(runId, { db: ctx.db });
  if (!initialRun) return; // the run vanished between listInFlightRuns and this call

  // Stale leg-claim recovery (docs/work/khronoton-stale-claim-recovery/
  // design.md): free any of THIS run's claims that have outlived the lease
  // — i.e. a process crashed/restarted strictly between a won
  // `claimLegForSubmit` and either `markLegSubmitted` or `releaseLegClaim`
  // ever running. Scoped to `runId`, once per call, BEFORE the decision
  // loop below ever reads a leg's state — covers both this function's own
  // callers: `advanceInFlightRunsOnce`'s sweep (one `driveRunOnce` per
  // in-flight run already) and a direct HTTP-triggered call (`executeNow`),
  // with no second, redundant sweep needed in either caller.
  //
  // If this freed something AND the run's own barrier deadline has ALREADY
  // passed, grant a short grace extension before `advanceRun` is ever
  // called this pass — codifying the incident's own manual recovery ("push
  // the deadline FORWARD precisely to dodge the replan path") as an
  // automatic rule, narrowly scoped to exactly this situation. A
  // `mode:'planner'` step doesn't strictly need this (the existing
  // aqp-evict-duplicate-legs upfront guard already defers to
  // `settleNonTerminalStepLegs`, which resubmits the now-reclaimable leg
  // without ever reaching `replanOrFail`'s `canReplan`-gated choice) — but a
  // `mode:'single'` step has no such fallback: `policy.canReplan` is
  // `false`, so a passed deadline reaches `fail-run` immediately, with no
  // chance to retry a leg that is, in fact, now perfectly submittable. A run
  // stuck for any OTHER reason (nothing was just freed) gets no extra grace
  // and reaches `fail-run`/the existing TTL circuit breaker exactly as
  // before this fix.
  const leaseMs = ctx.config?.claimLeaseMs ?? CLAIM_LEASE_MS;
  const releasedCount = releaseExpiredLegClaims({ leaseMs, now: now.toISOString(), runId }, { db: ctx.db });
  if (releasedCount > 0) {
    const deadlinePassed =
      initialRun.deadline_at != null && now.getTime() > new Date(initialRun.deadline_at).getTime();
    if (deadlinePassed) {
      touchRunDeadline(runId, new Date(now.getTime() + leaseMs).toISOString(), { db: ctx.db });
    }
  }

  // Fetched ONCE for the whole call, not per inner-loop pass: a run's
  // parent cronoton_id is immutable for the run's lifetime, so its static
  // step definitions can never change mid-call either — a confirmed LOW
  // performance finding (this file's own `allRunLegs` hoist two lines below
  // already recognized and closed exactly this class of redundant re-query
  // for legs; the same re-query was still happening here for steps).
  const steps = listStepsForCronoton(initialRun.codex_cronoton_id, { db: ctx.db });

  for (;;) {
    const run = getRun(runId, { db: ctx.db });
    if (!run) return; // the run vanished since the last pass

    const step = steps.find((s) => s.step_index === run.step_index);
    if (!step) {
      // A run/step-definition mismatch (e.g. steps deleted out from under a
      // live run) must fail loudly, not loop forever.
      markRunTerminal(runId, "failed", { db: ctx.db });
      await ctx.onAudit({
        action: "codex_cronoton_run.step_missing",
        result: "failure",
        targetKind: "codex_cronoton_run",
        targetId: runId,
        detail: { codexCronotonId: run.codex_cronoton_id, stepIndex: run.step_index },
      });
      return;
    }

    // Fetched ONCE per outer iteration — `handleReplanStep` used to issue
    // its own independent `listRunLegs` query for the same run (a confirmed
    // LOW performance finding from a cross-phase review); it now reuses
    // this same result (filtered differently: by step_index only, across
    // every attempt generation, not just the current one — see its own
    // leg-index-collision-avoidance doc comment).
    const allRunLegs = listRunLegs(runId, { db: ctx.db });
    const stepLegs = allRunLegs.filter((l) => l.step_index === run.step_index && l.attempt === run.attempt);
    const legs: LegState[] = stepLegs.map((l) => ({ legIndex: l.leg_index, status: l.status }));

    const policy: RunPolicy = {
      stepMode: step.mode === "single" ? "serial" : "parallel",
      canReplan: step.mode === "planner",
      maxReplanAttempts: ctx.config?.maxReplanAttempts ?? DEFAULT_MAX_REPLAN_ATTEMPTS,
    };
    const runState: RunState = {
      status: run.status,
      stepIndex: run.step_index,
      stepCount: run.step_count,
      deadlineAt: run.deadline_at,
      attempt: run.attempt,
    };

    const actions = advanceRun(runState, legs, now, policy);

    // Bounded-concurrent leg submission (docs/work/
    // bounded-concurrent-leg-submission/design.md): a parallel step's
    // pending legs used to submit strictly one at a time here — real
    // production fan-outs (~500-750 legs) took ~1 hour to drain at
    // ~4.4s/leg (build/sign/gas-station/send) even though the chain's own
    // block capacity could absorb them far faster; the bottleneck was this
    // loop's own submission CADENCE, never confirmation or block space.
    // `advanceRun` itself only ever returns a HOMOGENEOUS `actions` array in
    // practice (every `submit-leg` for a parallel step's pending legs, OR a
    // single other-kind action — see `pure/run-advance.ts` step 7) — but
    // this collapses only a MAXIMAL CONTIGUOUS run of `submit-leg` actions
    // into one bounded-concurrency batch and still executes every OTHER
    // action kind one at a time, in order, exactly as before, so a future
    // change to `advanceRun` that mixes kinds in one array stays correct
    // too: a following non-submit action never starts until its preceding
    // submit batch has fully flushed.
    //
    // Per-leg safety is unaffected by running several `submit-leg` actions
    // concurrently: each targets a DISTINCT `legIndex` (a parallel step's
    // pending legs are independent by construction), so no two concurrent
    // calls ever race the SAME leg's `claimLegForSubmit` guard — the
    // existing claim-before-submit discipline (fenced by `claimedAt`, see
    // docs/work/khronoton-stale-claim-recovery/design.md) is the actual
    // correctness boundary here, completely unchanged by this. better-
    // sqlite3 is synchronous/single-threaded within one process, so the
    // concurrent `handleSubmitLeg` calls only ever actually interleave at
    // their own `await executeCodexTransaction(...)` network call — never
    // mid-DB-write.
    const submitConcurrency = Math.max(1, ctx.config?.submitConcurrency ?? DEFAULT_SUBMIT_CONCURRENCY);

    let progressed = false;
    let actionIndex = 0;
    while (actionIndex < actions.length) {
      const action = actions[actionIndex];
      if (action.kind === "submit-leg") {
        let batchEnd = actionIndex;
        while (batchEnd < actions.length && actions[batchEnd].kind === "submit-leg") batchEnd += 1;
        const batch = actions.slice(actionIndex, batchEnd) as Array<Extract<RunAction, { kind: "submit-leg" }>>;

        // Pythia-capable routing (docs/work/pythia-batch-routing/design.md
        // §4): a batch of more than one leg, all sharing one chain (every
        // leg of one step always does — design.md's documented assumption),
        // whose resolved `ChainClient` actually supports `openBatch`/
        // `broadcast`, routes through `submitBatchViaPythia` instead of one
        // bounded-concurrency pool of per-leg `submit` calls below. A
        // single-leg batch, an unresolvable chain id (e.g. the FIRST leg's
        // own stored definition is malformed), or a client lacking either
        // capability falls through to the EXISTING, unchanged
        // `runWithBoundedConcurrency` call — the only behavior-preserving
        // path for every caller that doesn't configure Pythia.
        let pythiaCapable = false;
        if (batch.length > 1) {
          const firstLeg = stepLegs.find((l) => l.leg_index === batch[0].legIndex);
          let batchChainId: string | undefined;
          try {
            batchChainId = firstLeg ? parseLegDefinition(firstLeg.definition_json).config.chainId : undefined;
          } catch {
            batchChainId = undefined;
          }
          if (batchChainId) {
            pythiaCapable = await hasPythiaBatchCapability(
              { runtime: ctx.runtime, resolver: ctx.resolver, config: ctx.config },
              batchChainId,
            );
          }
        }

        if (pythiaCapable) {
          if (await submitBatchViaPythia(batch, run, stepLegs, now, ctx)) progressed = true;
        } else {
          const results = await runWithBoundedConcurrency(batch, submitConcurrency, (batchedAction) =>
            executeAction(batchedAction, run, step, stepLegs, allRunLegs, now, ctx),
          );
          if (results.some(Boolean)) progressed = true;
        }
        actionIndex = batchEnd;
      } else {
        const mutated = await executeAction(action, run, step, stepLegs, allRunLegs, now, ctx);
        if (mutated) progressed = true;
        actionIndex += 1;
      }
    }
    if (!progressed) return;
  }
}

/** Result of one {@link advanceInFlightRunsOnce} sweep. */
export interface AdvanceRunsResult {
  /** Run ids successfully driven (possibly a no-op pass) this sweep. */
  drivenIds: string[];
  /** Run ids whose `driveRunOnce` call threw — isolated, not re-thrown. */
  erroredIds: string[];
}

/**
 * Sweep every in-flight run, driving each forward one `driveRunOnce` pass.
 * Per-run `try`/`catch` isolation — one run's thrown error (including
 * `PlannerNotRegisteredError`) never blocks the others — mirrors
 * `codexCronotonTickOnce`'s own per-row isolation posture.
 *
 * `excludeRunIds`, when given, skips those runs entirely this sweep. This
 * exists so `loop.ts` can pass the run ids `codexCronotonTickOnce` already
 * drove inline this SAME pass (design.md §B's "plan-and-submit step 0
 * within one tick pass," built by calling `driveRunOnce` directly from the
 * tick) — without it, a freshly created run would be driven twice in one
 * loop callback: once inline by the tick, once again by this sweep moments
 * later, doubling `pollRequestKeys` traffic for no benefit (the inline call
 * already drove it as far as it would synchronously go).
 */
export async function advanceInFlightRunsOnce(
  now: Date,
  ctx: RunsDriverCtx,
  excludeRunIds?: ReadonlySet<string>,
): Promise<AdvanceRunsResult> {
  const drivenIds: string[] = [];
  const erroredIds: string[] = [];

  const runs = listInFlightRuns({ db: ctx.db });
  for (const run of runs) {
    if (excludeRunIds?.has(run.id)) continue;
    try {
      await driveRunOnce(run.id, now, ctx);
      drivenIds.push(run.id);
    } catch (err) {
      console.error(`khronoton runs-driver: run ${run.id} errored while advancing`, err);
      erroredIds.push(run.id);
    }
  }

  return { drivenIds, erroredIds };
}

/**
 * Reconcile every STRANDED `submitted` leg (across ALL runs, any status —
 * see {@link listStrandedSubmittedLegs}) against the real on-chain result,
 * by `/poll`ing its own request key — the RECOMMENDED COMPANION to
 * `handleReplanStepInner`'s zero-new-legs fix (see
 * docs/work/zero-legs-replan-strands-legs/design.md): that fix prevents
 * this stranding going forward, but does nothing for a leg a run already
 * left stuck BEFORE the fix shipped, nor for any OTHER cause of the same
 * stuck-`submitted`-forever shape this package hasn't anticipated. A host
 * calls this on its own periodic cadence — this package does not wire one
 * itself, same posture as {@link codexCronotonTickOnce}/
 * {@link advanceInFlightRunsOnce}, both already host-driven.
 *
 * Deliberately does NOT write yields the way {@link handlePoll} does for a
 * live run's `mode:'single'` step — a leg stranded long enough to need
 * this sweep is, in practice, almost always under a run that has ALREADY
 * gone terminal, so there is no live yield pool left for a freshly
 * confirmed value to usefully join. Grouped per chain, mirroring
 * `handlePoll`'s own "one request per chain" shape, so reconciling many
 * stranded legs across many runs still costs at most one `pollRequestKeys`
 * call per distinct chain, not one per leg.
 *
 * SECOND TIER (docs/work/chainweb-330-stoa1-mempool-reaper/design.md):
 * `/poll` only ever reports a LANDED transaction, so a leg whose key comes
 * back absent is genuinely ambiguous — still in flight, or permanently
 * dead (dropped, never accepted, or TTL-expired before ever being
 * reported) — with no way for `/poll` alone to distinguish the two. Every
 * leg still absent after the `/poll` pass above is collected (per chain)
 * and, ONLY when `client.mempoolMember` exists this pass, checked ONCE per
 * chain against Chainweb 3.3.0-stoa1's `mempool/member` route. A client
 * lacking it sees byte-identical behavior to before this tier existed — the
 * still-absent legs are simply left alone, exactly like the original
 * `continue`. `"pending"` membership means the leg is genuinely still held
 * in the mempool — left untouched, no action. `"unknown"`/`"badlisted"`
 * both mean this specific transaction will never be mined (see
 * `ChainClient.mempoolMember`'s own doc comment for why both verdicts are
 * treated identically) — the EXACT SAME dual-outcome pattern
 * {@link reconcileExpiredBatchLegs} already established for the Pythia-
 * batch-expiry case: a still-live run gets its leg reset to `pending` via
 * {@link reviveStrandedLeg} for the next `driveRunOnce` pass to rebuild/
 * resign/resubmit (counted/audited only on a genuine revival — a lost race
 * is a silent no-op, matching `reviveStrandedLeg`'s own boolean return
 * semantics); an already-terminal run instead gets {@link markLegFailed}
 * directly (same {@link LegNotSubmittedError}-swallowing lost-race
 * handling, same "only audit when the write genuinely succeeded" gating a
 * prior review found and fixed for `reconcileExpiredBatchLegs` — not
 * repeated here).
 */
export async function reconcileStrandedLegs(
  ctx: RunsDriverCtx,
): Promise<{ confirmed: number; failed: number; revived: number }> {
  const stranded = listStrandedSubmittedLegs({ db: ctx.db });

  const byChain = new Map<
    string,
    Array<CodexCronotonRunLegRow & { request_key: string; chain_id: string }>
  >();
  for (const leg of stranded) {
    // The query itself already filters to `request_key IS NOT NULL`; the
    // `chain_id` check is defensive (a leg is always stamped both fields
    // together by `markLegSubmitted`, but never trust a DB read to match a
    // TS type's non-null promise without a runtime check).
    if (!leg.request_key || !leg.chain_id) continue;
    const group = byChain.get(leg.chain_id) ?? [];
    group.push(leg as CodexCronotonRunLegRow & { request_key: string; chain_id: string });
    byChain.set(leg.chain_id, group);
  }

  let confirmed = 0;
  let failed = 0;
  let revived = 0;
  for (const [chainId, legsForChain] of byChain) {
    const client = ctx.runtime.createClient(ctx.runtime.getPactUrl(chainId));
    const polled =
      (await client.pollRequestKeys?.(legsForChain.map((l) => l.request_key), chainId)) ?? {};
    const stillAbsent: typeof legsForChain = [];
    for (const leg of legsForChain) {
      const landed = polled[leg.request_key];
      if (!landed) {
        // Still absent from /poll — genuinely ambiguous on its own (see this
        // function's own doc comment); deferred to the mempool-membership
        // tier below instead of a bare `continue`.
        stillAbsent.push(leg);
        continue;
      }
      if (landed.result.status === "success") {
        markLegConfirmed(leg.id, { db: ctx.db });
        confirmed += 1;
      } else {
        markLegFailed(
          leg.id,
          { errorMessage: landed.result.error?.message ?? "transaction failed on-chain" },
          { db: ctx.db },
        );
        failed += 1;
      }
    }

    if (client.mempoolMember && stillAbsent.length > 0) {
      const membership = await client.mempoolMember(
        stillAbsent.map((l) => l.request_key),
        chainId,
      );
      for (const leg of stillAbsent) {
        const state = membership[leg.request_key];
        if (state !== "unknown" && state !== "badlisted") continue; // "pending" (or unreported) — genuinely still in flight

        const run = getRun(leg.run_id, { db: ctx.db });
        const runIsTerminal =
          !run || run.status === "succeeded" || run.status === "failed" || run.status === "abandoned";

        if (runIsTerminal) {
          let markedFailed = true;
          try {
            markLegFailed(
              leg.id,
              {
                errorMessage: `mempool reports this leg's transaction as ${state} (chainId ${chainId}) and its run already reached a terminal state`,
              },
              { db: ctx.db },
            );
          } catch (err) {
            if (!(err instanceof LegNotSubmittedError)) throw err;
            // Lost a race against something else between the lookup above
            // and this write — a safe no-op, matching
            // `reconcileExpiredBatchLegs`'s own lost-race handling. Must
            // NOT count as "failed" below, nor fire an audit for it.
            markedFailed = false;
          }
          if (markedFailed) {
            failed += 1;
            await ctx.onAudit({
              action: "codex_cronoton_run_leg.mempool_dead_on_terminal_run",
              result: "failure",
              targetKind: "codex_cronoton_run_leg",
              targetId: leg.id,
              detail: { runId: leg.run_id, stepIndex: leg.step_index, legIndex: leg.leg_index, chainId, membership: state },
            });
          }
        } else if (reviveStrandedLeg(leg.id, { db: ctx.db })) {
          revived += 1;
          await ctx.onAudit({
            action: "codex_cronoton_run_leg.mempool_revived",
            result: "success",
            targetKind: "codex_cronoton_run_leg",
            targetId: leg.id,
            detail: { runId: leg.run_id, stepIndex: leg.step_index, legIndex: leg.leg_index, chainId, membership: state },
          });
        }
        // `reviveStrandedLeg` returning `false` means something else (a
        // concurrent sweep call, or the ordinary chain-poll path) already
        // resolved this exact leg between the lookup above and this write —
        // already handled elsewhere this same instant, nothing further to do.
      }
    }
  }

  return { confirmed, failed, revived };
}

/**
 * Reconcile every `submitted` leg whose Pythia-custodied BATCH delivery has
 * genuinely EXPIRED while still in Pythia's own queue (docs/work/
 * pythia-batch-recovery/design.md) — the companion sweep to
 * {@link reconcileStrandedLegs} for the OTHER way a `submitted` leg can get
 * permanently stuck: Pythia's own custody is not the same thing as
 * "will eventually mine," and an item whose signed `ttl` lapses in its
 * queue is reported back as `expiredUndelivered` on that batch's status
 * read, never as a `pollRequestKeys` result (the transaction was never
 * actually offered to a node, so the real chain has nothing to confirm or
 * fail). A host calls this on its own periodic cadence — same host-driven
 * posture as {@link reconcileStrandedLegs}/{@link advanceInFlightRunsOnce},
 * this package does not wire one itself.
 *
 * (1) Reuses {@link listStrandedSubmittedLegs} (every `submitted` leg with a
 * request key, across ALL runs, including an already-terminal one),
 * filtered in-process to `batch_id != null` — no new store query for a
 * subset of the same rows. (2) Grouped by `batch_id` (every leg of one
 * batch shares one `chain_id`, the same invariant `submitBatchViaPythia`
 * already relies on), so `client.getBatchStatus` is called once per
 * distinct batch, mirroring {@link reconcileStrandedLegs}'s own "poll once
 * per chain, not once per leg" economy — here, "poll the batch, not the
 * keys." A batch is skipped entirely (no throw) if the resolved client
 * lacks `getBatchStatus` this pass (a host's chain-client config could
 * change between submit and now), and one batch's `getBatchStatus` failure
 * is isolated from every other batch's — a single Pythia outage must never
 * block reconciling every OTHER batch in the same sweep call. (3) Each
 * `expiredUndelivered` entry with a `referenceTag` is mapped back to its
 * leg via {@link getRunLegByReferenceTag}; an entry with no tag, or a tag
 * matching no known leg, is skipped silently — the spec's own documented
 * "never tagged" case, which can only arise from a foreign/pre-existing
 * tag-less batch item this package never created. The leg is RE-CHECKED at
 * this point to still be `submitted` under THIS SAME `batch_id` — it may
 * have already resolved via the ordinary `handlePoll`/chain-poll path, or
 * already been recovered by a previous, concurrent sweep call — the exact
 * same fencing discipline {@link releaseLegClaim}/`markLegSubmitted` already
 * apply elsewhere in this file. (4) Branches on the OWNING RUN's own
 * status, the one genuinely new decision this sweep introduces: a run
 * still live (`planning`/`awaiting`/`advancing`) gets its leg reset back to
 * `pending` via {@link recoverExpiredBatchLeg} — the exact inverse of
 * `markLegSubmitted`, plus the batch linkage — so the NEXT `driveRunOnce`
 * pass naturally re-claims it and calls `buildAndSignForDelivery` again, a
 * genuinely fresh transaction (new `creationTime`/`ttl`/hash, re-signed),
 * never the expired signed command; a run that is missing or already
 * terminal (`succeeded`/`failed`/`abandoned`) instead gets
 * {@link markLegFailed} — resetting to `pending` here would be actively
 * wrong, since nothing will ever drive a terminal run again
 * ({@link advanceInFlightRunsOnce} never revisits one), so the leg would sit
 * `pending` forever, inert and misleading. `markLegFailed`'s own
 * {@link LegNotSubmittedError} (thrown if the leg resolved via a totally
 * different race between the lookup above and this write) is swallowed as
 * a safe no-op — this file's existing posture elsewhere never lets a lost
 * race become an unhandled throw. Both outcomes are audited with a clear,
 * distinct action name (`codex_cronoton_run_leg.pythia_expired_recovered` /
 * `codex_cronoton_run_leg.pythia_expired_on_terminal_run`), matching the
 * existing `codex_cronoton_run_leg.submit_failed` naming convention.
 *
 * Deliberately does NOT write yields the way {@link handlePoll} does for a
 * live run's `mode:'single'` step, mirroring {@link reconcileStrandedLegs}'s
 * own same omission and reasoning — see its doc comment.
 */
export async function reconcileExpiredBatchLegs(
  ctx: RunsDriverCtx,
): Promise<{ recovered: number; failed: number }> {
  const strandedWithBatch = listStrandedSubmittedLegs({ db: ctx.db }).filter((l) => l.batch_id != null);

  const byBatch = new Map<string, CodexCronotonRunLegRow[]>();
  for (const leg of strandedWithBatch) {
    const batchId = leg.batch_id as string;
    const group = byBatch.get(batchId) ?? [];
    group.push(leg);
    byBatch.set(batchId, group);
  }

  let recovered = 0;
  let failed = 0;
  for (const [batchId, legsForBatch] of byBatch) {
    const chainId = legsForBatch[0].chain_id;
    if (!chainId) continue; // defensive — markLegSubmitted always sets both together

    const client = ctx.runtime.createClient(ctx.runtime.getPactUrl(chainId));
    if (!client.getBatchStatus) continue; // this pass's chain client doesn't support batch status reads

    let status;
    try {
      status = await client.getBatchStatus(batchId);
    } catch {
      // One batch's poll failure must never stop the sweep from
      // reconciling every OTHER batch in the same call.
      continue;
    }

    for (const entry of status.expiredUndelivered) {
      if (entry.referenceTag == null) continue;
      const leg = getRunLegByReferenceTag(entry.referenceTag, { db: ctx.db });
      if (!leg) continue; // foreign/stale tag — nothing to map it back to
      if (leg.status !== "submitted" || leg.batch_id !== batchId) continue; // already resolved/recovered elsewhere

      const run = getRun(leg.run_id, { db: ctx.db });
      const runIsTerminal = !run || run.status === "succeeded" || run.status === "failed" || run.status === "abandoned";

      if (runIsTerminal) {
        let markedFailed = true;
        try {
          markLegFailed(
            leg.id,
            {
              errorMessage: `Pythia reported this leg expired-undelivered (batch ${batchId}) after its run already reached a terminal state`,
            },
            { db: ctx.db },
          );
        } catch (err) {
          if (!(err instanceof LegNotSubmittedError)) throw err;
          // Lost a race against something else between the lookup above and
          // this write — treat exactly like every other lost race in this
          // file: a safe no-op, never an unhandled throw. Crucially, this
          // must NOT count as "recovered" below, matching
          // `recoverExpiredBatchLeg`'s own return-value gating on the other
          // branch — a lost race means nothing actually happened to this
          // leg, so neither the counter nor the audit trail may claim it did
          // (the exact "audit event mislabeling" class of bug a prior topic
          // in this project was review-flagged for).
          markedFailed = false;
        }
        if (markedFailed) {
          failed += 1;
          await ctx.onAudit({
            action: "codex_cronoton_run_leg.pythia_expired_on_terminal_run",
            result: "failure",
            targetKind: "codex_cronoton_run_leg",
            targetId: leg.id,
            detail: {
              runId: leg.run_id,
              stepIndex: leg.step_index,
              legIndex: leg.leg_index,
              batchId,
              referenceTag: entry.referenceTag,
            },
          });
        }
      } else if (recoverExpiredBatchLeg(leg.id, batchId, { db: ctx.db })) {
        recovered += 1;
        await ctx.onAudit({
          action: "codex_cronoton_run_leg.pythia_expired_recovered",
          result: "success",
          targetKind: "codex_cronoton_run_leg",
          targetId: leg.id,
          detail: {
            runId: leg.run_id,
            stepIndex: leg.step_index,
            legIndex: leg.leg_index,
            batchId,
            referenceTag: entry.referenceTag,
          },
        });
      }
      // `recoverExpiredBatchLeg` returning `false` means something else
      // (a concurrent sweep call, or the ordinary chain-poll path) already
      // resolved this exact leg between the fencing check above and this
      // write — already handled by someone/something else this same
      // instant, nothing further to do.
    }
  }

  return { recovered, failed };
}
