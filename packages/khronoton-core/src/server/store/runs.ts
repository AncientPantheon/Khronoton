/**
 * runs — the decision-free CRUD layer for `codex_cronoton_runs` +
 * `codex_cronoton_run_legs` (the RUNTIME state of a chained run, per
 * `docs/work/khronoton-chained-runs/design.md`'s Phase 1). No "is the
 * barrier met," "which legs are missing," or "has the deadline passed"
 * logic lives here — that's Phase 2's pure `advanceRun`, explicitly out of
 * scope for this layer.
 *
 * The self-blocking invariant (design §5.6) — a non-terminal run blocks a
 * NEW run of the SAME cronoton, but never a different one — is enforced by
 * `schema.ts`'s partial unique index
 * (`idx_codex_cronoton_runs_self_block ON codex_cronoton_runs(codex_cronoton_id)
 * WHERE status IN ('planning', 'awaiting', 'advancing')`), not by a
 * check-then-insert here. {@link createRun} lets the INSERT hit that index
 * directly — the racing-callers window is closed by the index itself, the
 * same posture `claim.ts`'s conditional UPDATE establishes for fires — and
 * catches the resulting UNIQUE-constraint `SqliteError` by code, re-throwing
 * the typed {@link RunAlreadyInFlightError} so no raw driver error escapes
 * the store layer.
 *
 * `markLegSubmitted`'s "never re-submit, only poll" invariant (design §5.3)
 * is enforced by a single conditional UPDATE (`WHERE status = 'pending'`)
 * that only a genuinely-pending leg can satisfy. A second attempt on an
 * already-submitted (or otherwise non-pending) leg matches zero rows and
 * throws {@link LegAlreadySubmittedError} instead of silently overwriting the
 * existing `request_key`.
 *
 * {@link claimLegForSubmit}/{@link releaseLegClaim} (Phase 5): a true
 * claim-BEFORE-submit step, now shared with `claim.ts`'s idiom — closing a
 * gap `markLegSubmitted` alone could not: `markLegSubmitted`'s guard runs
 * AFTER the real chain submission, so it only ever protected against a
 * SEQUENTIAL re-submission of a leg that already has a request key; it
 * could not stop two CONCURRENT callers from both reading the same
 * `pending` leg and both submitting to chain before either wrote
 * `markLegSubmitted`. `runs-driver.ts`'s `handleSubmitLeg` now calls
 * `claimLegForSubmit` immediately before the real network submit — exactly
 * one of any two concurrent callers racing the same leg can win that
 * conditional UPDATE, so at most one ever reaches the network call. This
 * was deferred during Phase 3 ("no such caller exists yet") until Phase 5's
 * `executeNow` fix made a genuine concurrent caller (an HTTP-triggered
 * `driveRunOnce` racing the background loop's own sweep) real.
 */
import { randomUUID } from "node:crypto";

import type { DbDep } from "../seams.js";
import {
  isUniqueConstraintError,
  LegAlreadySubmittedError,
  LegNotSubmittedError,
  RunAlreadyInFlightError,
  RunAlreadyTerminalError,
  RunLegAlreadyExistsError,
  RunStepMismatchError,
} from "./errors.js";

export interface CreateRunInput {
  codexCronotonId: string;
  stepCount: number;
  deadlineAt?: string;
  contextJson?: unknown;
}

export interface CodexCronotonRunRow {
  id: string;
  codex_cronoton_id: string;
  fire_id: string | null;
  status: "planning" | "awaiting" | "advancing" | "succeeded" | "failed" | "abandoned";
  step_index: number;
  step_count: number;
  started_at: string;
  modified_at: string;
  deadline_at: string | null;
  attempt: number;
  context_json: string | null;
}

export interface CodexCronotonRunLegRow {
  id: string;
  run_id: string;
  step_index: number;
  leg_index: number;
  status: "pending" | "submitted" | "confirmed" | "failed";
  request_key: string | null;
  chain_id: string | null;
  definition_json: string;
  error_message: string | null;
  submitted_at: string | null;
  confirmed_at: string | null;
  /** Set once by {@link markLegBuilt} when this leg's command has been built
   * and signed on a LIVE run (docs/work/khronoton-live-build-progress/
   * design.md); `null` until then. Never cleared once set. */
  built_at: string | null;
  attempt: number;
  /** Set by {@link claimLegForSubmit} while a submit attempt is in flight;
   * cleared by {@link releaseLegClaim} on a failed submit so a later pass
   * can retry. `null` whenever no submit is currently in flight for this
   * leg (the common case). */
  claimed_at: string | null;
  /** Set by {@link setLegBatchId} once this leg has been appended to an
   * open Pythia batch (docs/work/pythia-batch-store-model/design.md).
   * `null` for every leg that never goes through the batch path (the
   * common case). */
  batch_id: string | null;
  /** The string tag sent to Pythia for this leg, written once at
   * leg-creation time by {@link insertRunLeg} (docs/work/
   * pythia-batch-store-model/design.md) so topic 3's routing logic can map
   * an `expiredUndelivered` batch-status entry back to the exact leg that
   * needs rebuilding. `null` for every leg that never goes through the
   * batch path (the common case). */
  reference_tag: string | null;
}


/**
 * Insert a new run row. Lets the partial unique self-block index
 * (`schema.ts`) be the actual enforcement: a racing/overlapping INSERT for a
 * cronoton that already has a non-terminal run throws a UNIQUE-constraint
 * `SqliteError`, caught here and re-thrown as the typed
 * {@link RunAlreadyInFlightError} — never a raw driver error.
 */
export function createRun(input: CreateRunInput, dep: DbDep): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  try {
    dep.db
      .prepare(
        `INSERT INTO codex_cronoton_runs
           (id, codex_cronoton_id, step_count, started_at, modified_at, deadline_at, context_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.codexCronotonId,
        input.stepCount,
        now,
        now,
        input.deadlineAt ?? null,
        input.contextJson !== undefined ? JSON.stringify(input.contextJson) : null,
      );
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new RunAlreadyInFlightError(input.codexCronotonId);
    }
    throw error;
  }
  return id;
}

/** Read back one run row by id, or null if it doesn't exist. */
export function getRun(runId: string, dep: DbDep): CodexCronotonRunRow | null {
  const row = dep.db
    .prepare(`SELECT * FROM codex_cronoton_runs WHERE id = ?`)
    .get(runId) as CodexCronotonRunRow | undefined;
  return row ?? null;
}

/**
 * Every non-terminal run (`planning`/`awaiting`/`advancing`), ordered by
 * `modified_at` ascending — the read `advanceInFlightRunsOnce` polls every
 * pass to find which runs need driving forward. Uses the existing
 * `idx_codex_cronoton_runs_due` index (`schema.ts`), previously unused by
 * any store function.
 */
export function listInFlightRuns(dep: DbDep): CodexCronotonRunRow[] {
  return dep.db
    .prepare(
      `SELECT * FROM codex_cronoton_runs
        WHERE status IN ('planning', 'awaiting', 'advancing')
        ORDER BY modified_at ASC`,
    )
    .all() as CodexCronotonRunRow[];
}

/**
 * Paginated run history for a cronoton, newest-first by `started_at` —
 * mirrors `fires.ts`'s {@link listFires} exact pagination shape (`limit`
 * clamped to `[1,100]`, default `20`; `offset` clamped to `>=0`, default
 * `0`; a separate `COUNT(*)` query; `{rows, total}`-shaped return).
 */
export function listRunsForCronoton(
  codexCronotonId: string,
  params: { limit?: number; offset?: number } = {},
  dep: DbDep,
): { runs: CodexCronotonRunRow[]; total: number } {
  const db = dep.db;
  const limit = Math.min(Math.max(params.limit ?? 20, 1), 100);
  const offset = Math.max(params.offset ?? 0, 0);
  const runs = db
    .prepare(
      `SELECT * FROM codex_cronoton_runs
        WHERE codex_cronoton_id = ?
        ORDER BY started_at DESC LIMIT ? OFFSET ?`,
    )
    .all(codexCronotonId, limit, offset) as CodexCronotonRunRow[];
  const totalRow = db
    .prepare("SELECT COUNT(*) AS c FROM codex_cronoton_runs WHERE codex_cronoton_id = ?")
    .get(codexCronotonId) as { c: number } | undefined;
  return { runs, total: totalRow?.c ?? 0 };
}

/** Every leg for a run, ordered by (step_index, leg_index) ascending. */
export function listRunLegs(runId: string, dep: DbDep): CodexCronotonRunLegRow[] {
  return dep.db
    .prepare(
      `SELECT * FROM codex_cronoton_run_legs
        WHERE run_id = ?
        ORDER BY step_index ASC, leg_index ASC`,
    )
    .all(runId) as CodexCronotonRunLegRow[];
}

/**
 * Every leg sharing one Pythia `batch_id` (docs/work/
 * pythia-batch-store-model/design.md), ordered by (step_index, leg_index)
 * ascending — same ordering as {@link listRunLegs}. Backs topic 4's
 * recovery path, which needs every leg of a given batch to cross-reference
 * against that batch's own status read. An unknown/unused `batchId` returns
 * `[]`, never throws.
 */
export function listRunLegsByBatchId(batchId: string, dep: DbDep): CodexCronotonRunLegRow[] {
  return dep.db
    .prepare(
      `SELECT * FROM codex_cronoton_run_legs
        WHERE batch_id = ?
        ORDER BY step_index ASC, leg_index ASC`,
    )
    .all(batchId) as CodexCronotonRunLegRow[];
}

/**
 * The one leg row carrying a given `reference_tag` (docs/work/
 * pythia-batch-store-model/design.md), or `null` if none does. Backs topic
 * 4's recovery path: a recovered `expiredUndelivered` entry from a batch-
 * status response is matched back to its leg by the tag string itself,
 * never a batch-local array index. No `UNIQUE` index backs `reference_tag`
 * (see design doc) — the tag's own construction formula is already
 * naturally unique per leg, so at most one row is ever expected to match.
 */
export function getRunLegByReferenceTag(
  referenceTag: string,
  dep: DbDep,
): CodexCronotonRunLegRow | null {
  const row = dep.db
    .prepare(`SELECT * FROM codex_cronoton_run_legs WHERE reference_tag = ?`)
    .get(referenceTag) as CodexCronotonRunLegRow | undefined;
  return row ?? null;
}

/**
 * Every `submitted` leg that carries a request key, across ALL runs,
 * REGARDLESS of that run's own status — including a TERMINAL one. Backs
 * the reconciliation sweep (`runs-driver.ts`'s `reconcileStrandedLegs`):
 * a leg in this state has genuinely been submitted to the chain, so a
 * `/poll` against its own request key can resolve it either way
 * (confirmed/failed) independent of whatever the engine's own run-driving
 * logic decided to do with the run around it. A `pending` leg (no request
 * key yet) is never "stranded" in this sense — it never reached the chain
 * at all, so there is nothing for a chain poll to resolve.
 */
export function listStrandedSubmittedLegs(dep: DbDep): CodexCronotonRunLegRow[] {
  return dep.db
    .prepare(
      `SELECT * FROM codex_cronoton_run_legs
        WHERE status = 'submitted' AND request_key IS NOT NULL
        ORDER BY submitted_at ASC`,
    )
    .all() as CodexCronotonRunLegRow[];
}

/**
 * Write a leg row in `status='pending'` with no `request_key` — the
 * write-before-submit discipline (design, mirroring `tick.ts`'s
 * claim-before-fire one level down): a leg must exist before its
 * transaction is ever submitted, never after.
 *
 * Lets the unique index on `(run_id, step_index, leg_index)` (`schema.ts`)
 * be the actual enforcement, mirroring `createRun`/`insertStep`: a duplicate
 * slot insert throws a UNIQUE-constraint `SqliteError`, caught here and
 * re-thrown as the typed {@link RunLegAlreadyExistsError} — never a raw
 * driver error escaping the store layer.
 *
 * `input.referenceTag`, when given, is written into `reference_tag` at this
 * creation moment rather than later at submit time (docs/work/
 * pythia-batch-store-model/design.md) — the tag's own construction formula
 * only needs data already known the moment the leg row is first planned.
 * Omitted by every call site that predates this field (every existing
 * caller), leaving the column out of the INSERT entirely so it defaults to
 * `NULL`, byte-identical to today.
 */
export function insertRunLeg(
  input: {
    runId: string;
    stepIndex: number;
    legIndex: number;
    definitionJson: string;
    attempt?: number;
    referenceTag?: string;
  },
  dep: DbDep,
): string {
  const id = randomUUID();
  try {
    if (input.referenceTag !== undefined) {
      dep.db
        .prepare(
          `INSERT INTO codex_cronoton_run_legs
             (id, run_id, step_index, leg_index, definition_json, attempt, reference_tag)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.runId,
          input.stepIndex,
          input.legIndex,
          input.definitionJson,
          input.attempt ?? 0,
          input.referenceTag,
        );
    } else {
      dep.db
        .prepare(
          `INSERT INTO codex_cronoton_run_legs (id, run_id, step_index, leg_index, definition_json, attempt)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.runId,
          input.stepIndex,
          input.legIndex,
          input.definitionJson,
          input.attempt ?? 0,
        );
    }
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new RunLegAlreadyExistsError(input.runId, input.stepIndex, input.legIndex);
    }
    throw error;
  }
  return id;
}

/**
 * Claim a `pending` leg for submission, BEFORE the real chain call —
 * closing the concurrency gap `runs-driver.ts`'s `handleSubmitLeg` used to
 * defer (see its own doc comment history): the conditional `WHERE status =
 * 'pending' AND claimed_at IS NULL` is a true claim-before-submit step,
 * mirroring `claim.ts`'s `claimDueCodexCronoton` idiom one level down —
 * two concurrent callers racing the same `pending` leg can never BOTH win
 * this UPDATE, so at most one proceeds to the real network submit. Returns
 * `true` iff THIS call won the claim.
 *
 * KNOWN, ACCEPTED LIMITATION (not the same shape as `claimDueCodexCronoton`'s
 * one-shot claim — reviewed and deliberately left as a bounded tradeoff
 * rather than built out further here): this claim is a TWO-PHASE lease —
 * something must later call {@link markLegSubmitted} or
 * {@link releaseLegClaim} to make the leg claimable again. If the process
 * crashes (OOM-kill, hard restart) strictly between a won claim and either
 * of those two calls, the leg is stuck `pending` with `claimed_at` set
 * forever — `executeCodexTransaction`'s own documented "submit never
 * throws" contract (`executor.ts`) means no in-process `try`/`finally`
 * here could ever help (there is no exception to catch), and only a
 * genuine process-level crash reaches this window at all. The run still
 * recovers, just more slowly than before this fix: `advanceRun`'s
 * deadline-exceeded branch (`pure/run-advance.ts`) eventually re-plans
 * (bumping `attempt`, which excludes the orphaned leg from all future
 * barrier checks) or fails the run outright — bounded by
 * `RUN_STEP_DEADLINE_MS` (10 minutes by default) rather than "retry on the
 * very next pass" as it was before. The orphaned leg row itself is
 * permanently inert (never re-selected, never blocks anything else) —
 * harmless DB clutter, not a stuck run" — CORRECTED (docs/work/
 * khronoton-stale-claim-recovery/design.md): traced against the actual
 * recovery paths rather than trusted, this orphan is NOT harmless.
 * `isLegUnrecoverable` (`runs-driver.ts`)'s TTL circuit breaker only ever
 * considers a `submitted` leg — a `pending` one (orphaned or not) never
 * qualifies, so the run never fails outright. A `mode:'planner'` step's own
 * upfront re-plan guard (`docs/work/aqp-evict-duplicate-legs/design.md`)
 * correctly sees the orphan as still open and defers to
 * `settleNonTerminalStepLegs` instead of re-planning — but that function's
 * own `handleSubmitLeg` call hits this exact `claimLegForSubmit` guard every
 * single pass, which fails every time (the stale `claimed_at` never clears
 * itself). The run is genuinely, permanently wedged, and the self-block
 * index (`schema.ts`) then silently suppresses the cronoton's own next
 * scheduled fire for as long as the wedge persists. See
 * {@link releaseExpiredLegClaims} — the reconciliation sweep this doc
 * comment used to call "a legitimate future improvement... deserving its
 * own scoped design," now built, closing this gap.
 */
export function claimLegForSubmit(legId: string, claimedAt: string, dep: DbDep): boolean {
  const result = dep.db
    .prepare(
      `UPDATE codex_cronoton_run_legs
          SET claimed_at = ?
        WHERE id = ? AND status = 'pending' AND claimed_at IS NULL`,
    )
    .run(claimedAt, legId);
  return result.changes === 1;
}

/**
 * Release a claim taken by {@link claimLegForSubmit} after a submit attempt
 * that did NOT land (so the leg stays `pending` for a later pass to retry —
 * the existing "no retry-cap mechanism" posture, unchanged).
 *
 * `claimedAt` is a REQUIRED fencing token — the exact value the caller's own
 * `claimLegForSubmit` call won — checked via `WHERE claimed_at = ?`
 * (docs/work/khronoton-stale-claim-recovery/design.md). Originally
 * unconditional on the theory that "the caller already knows it won the
 * claim it's releasing, so there is no race to guard against here" — true
 * only as long as nothing else could ever clear/reassign `claimed_at` out
 * from under a still-live caller. {@link releaseExpiredLegClaims} makes that
 * no longer true: a caller whose submit attempt is merely SLOW (not
 * crashed) can have its claim freed by the lease sweep and re-claimed by a
 * genuinely different caller before this (slow) caller's own
 * `executeCodexTransaction` call finally resolves and reaches this
 * function. Without the fence, the stale caller's release would blindly
 * wipe out the NEW claimant's own currently-live claim — opening the door
 * to a THIRD caller claiming the same leg while the second is still
 * genuinely in flight, compounding the race rather than closing it. With
 * the fence, a stale caller's release matches zero rows (the row's
 * `claimed_at` no longer equals the stale caller's own token) and silently
 * no-ops — exactly as intended, since the new claimant's own claim must be
 * left completely untouched.
 *
 * Still does NOT cover `claimLegForSubmit`'s own documented crash-window
 * gap (a process crash strictly between the claim and this call, or
 * `markLegSubmitted`, never reaches ANY call that could release/fence
 * anything) — see {@link releaseExpiredLegClaims} for the sweep that closes
 * that one.
 */
export function releaseLegClaim(legId: string, claimedAt: string, dep: DbDep): void {
  dep.db
    .prepare(`UPDATE codex_cronoton_run_legs SET claimed_at = NULL WHERE id = ? AND claimed_at = ?`)
    .run(legId, claimedAt);
}

/**
 * Set a leg's `batch_id` unconditionally, once it has actually been
 * appended to an open Pythia batch (docs/work/pythia-batch-store-model/
 * design.md) — a later, separate moment from leg creation. Deliberately
 * NOT gated by any status transition the way {@link markLegSubmitted} gates
 * on `status = 'pending'`: `batch_id` is purely descriptive metadata for a
 * later poll/recovery read, never a correctness-bearing field anything else
 * contends on, so a plain setter is enough — no fencing token, no status
 * guard. A second call with a different `batchId` on the same leg
 * overwrites the first value.
 */
export function setLegBatchId(legId: string, batchId: string, dep: DbDep): void {
  dep.db
    .prepare(`UPDATE codex_cronoton_run_legs SET batch_id = ? WHERE id = ?`)
    .run(batchId, legId);
}

/**
 * {@link markLegSubmitted}'s inverse (docs/work/pythia-batch-recovery/
 * design.md) — resets a `submitted` leg whose Pythia-custodied batch
 * delivery genuinely expired back to `pending`, clearing `request_key`/
 * `chain_id`/`submitted_at`/`batch_id` so a later pass re-claims it and
 * builds + signs a brand-new transaction. The old signed command can never
 * be resent as-is: its `creationTime`/`ttl` are baked into the signed
 * payload, so recovery is always "rebuild and re-sign," never "resend" —
 * this function only ever clears the fields that make the leg claimable and
 * re-submittable again, never anything else.
 *
 * `reference_tag` is deliberately left UNCHANGED. Pythia treats tags as
 * opaque with no documented uniqueness requirement, so reusing the same tag
 * string against a later, different `batchId` is harmless; see design.md's
 * rationale.
 *
 * REVIEW-FOUND FIX: also clears `claimed_at`, which the original version of
 * this function left untouched. Every real `submitted` leg was claimed via
 * {@link claimLegForSubmit} before `markLegSubmitted` ever ran, and
 * `markLegSubmitted` deliberately never clears `claimed_at` itself (its own
 * doc comment: once `status` leaves `'pending'`, `claimed_at` is "irrelevant
 * for this leg forever" — true only as long as nothing ever moves `status`
 * BACK to `'pending'`, which is exactly what this function does). Without
 * this clear, a recovered leg would be `pending` with a stale non-null
 * `claimed_at` — failing {@link claimLegForSubmit}'s own `WHERE status =
 * 'pending' AND claimed_at IS NULL` guard, so it could not actually be
 * re-claimed until the UNRELATED `releaseExpiredLegClaims` lease sweep
 * happened to clear that stale claim on its own schedule. The design's own
 * promise — "the NEXT `driveRunOnce` pass naturally re-claims this
 * now-`pending` leg" — depends on this clear to actually be true
 * unconditionally, not merely true once a configurable lease window (whose
 * sizing this function has no relationship to at all) has separately
 * elapsed.
 *
 * The conditional `WHERE status = 'submitted' AND batch_id = ?` is a
 * fencing check in the same spirit as {@link releaseLegClaim}'s own
 * claimed-at token: both `status` and `batch_id` must still match the
 * caller's own view of the row at the moment of the write. This makes the
 * call safely no-op (returns `false`, zero rows touched) rather than
 * double-processing, for either of two legitimate races:
 *   - the leg already resolved via the ordinary `handlePoll`/chain-poll path
 *     (flipped to `confirmed` or `failed`) between Pythia reporting this
 *     batch's `expiredUndelivered` entry and this call running, or
 *   - the leg was already recovered by a previous, concurrent sweep call
 *     (its `batch_id` has already moved on to `null`, or to some later
 *     batch).
 * Returns `true` only when this call actually performed the reset.
 */
export function recoverExpiredBatchLeg(legId: string, batchId: string, dep: DbDep): boolean {
  const result = dep.db
    .prepare(
      `UPDATE codex_cronoton_run_legs
          SET status = 'pending', request_key = NULL, chain_id = NULL,
              submitted_at = NULL, batch_id = NULL, claimed_at = NULL
        WHERE id = ? AND status = 'submitted' AND batch_id = ?`,
    )
    .run(legId, batchId);
  return result.changes === 1;
}

/**
 * The GENERAL-PURPOSE sibling of {@link recoverExpiredBatchLeg}
 * (docs/work/chainweb-330-stoa1-mempool-reaper/design.md). That function is
 * specific to a Pythia-batch-expiry verdict (hence its `batch_id = ?` fence);
 * this one is for ANY stranded `submitted` leg a reconciliation sweep has
 * independently confirmed is mempool-dead — not landed per `/poll`, not held
 * per `mempoolMember` — regardless of whether it ever went through Pythia's
 * batch lifecycle at all. Same reset (`status -> 'pending'`, `request_key`/
 * `chain_id`/`submitted_at`/`batch_id`/`claimed_at` all `NULL`) for the same
 * reason {@link recoverExpiredBatchLeg} clears `claimed_at`: moving `status`
 * back to `'pending'` must restore {@link claimLegForSubmit}'s own invariant
 * (`status = 'pending' AND claimed_at IS NULL`) itself, not depend on the
 * unrelated `releaseExpiredLegClaims` lease sweep to do it later.
 *
 * The conditional `WHERE id = ? AND status = 'submitted'` deliberately omits
 * the `batch_id` fence {@link recoverExpiredBatchLeg} uses — this leg may or
 * may not have one; clearing `batch_id` unconditionally on revival is
 * harmless either way, matching that function's own existing choice to
 * always clear it. Returns `true` iff this call's own `WHERE` actually
 * matched a row (the same "lost a race" semantics {@link recoverExpiredBatchLeg}
 * already documents — e.g. the leg already resolved via the ordinary
 * `handlePoll` path, or a previous concurrent sweep call already revived it).
 */
export function reviveStrandedLeg(legId: string, dep: DbDep): boolean {
  const result = dep.db
    .prepare(
      `UPDATE codex_cronoton_run_legs
          SET status = 'pending', request_key = NULL, chain_id = NULL,
              submitted_at = NULL, batch_id = NULL, claimed_at = NULL
        WHERE id = ? AND status = 'submitted'`,
    )
    .run(legId);
  return result.changes === 1;
}

/**
 * Free any `pending` leg's `claimed_at` once it has been held at least
 * `leaseMs` (docs/work/khronoton-stale-claim-recovery/design.md) — the
 * reconciliation sweep {@link claimLegForSubmit}'s own doc comment named as
 * a future improvement. A leg whose claim is this old was, by construction,
 * claimed by a caller that never followed up with {@link markLegSubmitted}
 * or {@link releaseLegClaim} — almost always a process crash/restart
 * strictly between the won claim and either of those two calls, since a
 * normal submit attempt (success or failure) always resolves the lease
 * itself within one `executeCodexTransaction` round-trip, far short of the
 * lease.
 *
 * Conditional on `status = 'pending'`, mirroring {@link claimLegForSubmit}'s
 * own guard: once a leg leaves `pending`, `claimed_at` is already
 * permanently irrelevant to it (a non-pending leg can never be claimed
 * again), so there is nothing to free there — this never touches a
 * `submitted`/`confirmed`/`failed` leg's `claimed_at`, even if it happens to
 * still be set.
 *
 * Scoped to a single `runId` when given (the normal call shape — one
 * `driveRunOnce` call only ever needs to free ITS OWN run's stale claims);
 * global across every run when omitted. Returns the number of legs freed,
 * so a caller can decide whether to also grant a short deadline grace
 * window (see `runs-driver.ts`'s own call site for why).
 */
export function releaseExpiredLegClaims(
  params: { leaseMs: number; now: string; runId?: string },
  dep: DbDep,
): number {
  const cutoff = new Date(new Date(params.now).getTime() - params.leaseMs).toISOString();
  const runFilter = params.runId !== undefined ? ` AND run_id = ?` : ``;
  const args: unknown[] = [cutoff];
  if (params.runId !== undefined) args.push(params.runId);
  const result = dep.db
    .prepare(
      `UPDATE codex_cronoton_run_legs
          SET claimed_at = NULL
        WHERE status = 'pending' AND claimed_at IS NOT NULL AND claimed_at < ?${runFilter}`,
    )
    .run(...args);
  return result.changes;
}

/**
 * Flip a `pending` leg to `submitted`, stamping `request_key`/`chain_id`/
 * `submitted_at`. The conditional `WHERE status = 'pending'` is the
 * enforcement for "never re-submit, only poll": a leg that's already
 * `submitted` (or further along) matches zero rows, so a second call throws
 * {@link LegAlreadySubmittedError} instead of overwriting the existing key.
 * Does NOT clear `claimed_at` — once `status` leaves `'pending'`,
 * `claimLegForSubmit`'s own `WHERE status = 'pending'` guard already makes
 * `claimed_at` irrelevant for this leg forever (a non-pending leg can never
 * be claimed again), so there is nothing left to clean up.
 *
 * `input.claimedAt`, when given, is a FENCING TOKEN (docs/work/
 * khronoton-stale-claim-recovery/design.md) — the exact timestamp the
 * caller's own earlier {@link claimLegForSubmit} call won — added to the
 * WHERE clause as `AND claimed_at = ?`. Closes a real race
 * {@link releaseExpiredLegClaims} reopens on its own: a caller whose submit
 * attempt is merely SLOW (not crashed) can have its claim freed by the lease
 * sweep and re-claimed by a genuinely different caller; without the fence,
 * the ORIGINAL (stale) caller's own eventual `markLegSubmitted` would match
 * `WHERE status = 'pending'` just as validly as the NEW claimant's does,
 * silently overwriting the new claimant's `request_key` with the stale
 * caller's own — or, worse, both writes racing to be "the" recorded
 * submission for two DIFFERENT real on-chain transactions. With the token,
 * a stale caller whose claim was stolen matches zero rows (the row's
 * `claimed_at` has moved on to the new claimant's own token) and throws
 * {@link LegAlreadySubmittedError} exactly as if it had lost an ordinary
 * sequential race — it can never clobber the new claimant's write. Optional,
 * and omitted by every call site that predates this fencing (plain fixture
 * setup in tests, never a real claim-then-submit flow) to stay
 * byte-identical: {@link handleSubmitLeg} (`runs-driver.ts`), the only
 * production caller, always supplies it.
 */
export function markLegSubmitted(
  legId: string,
  input: { requestKey: string; chainId: string; claimedAt?: string },
  dep: DbDep,
): void {
  const fenceClause = input.claimedAt !== undefined ? ` AND claimed_at = ?` : ``;
  const args: unknown[] = [input.requestKey, input.chainId, new Date().toISOString(), legId];
  if (input.claimedAt !== undefined) args.push(input.claimedAt);
  const result = dep.db
    .prepare(
      `UPDATE codex_cronoton_run_legs
          SET status = 'submitted', request_key = ?, chain_id = ?, submitted_at = ?
        WHERE id = ? AND status = 'pending'${fenceClause}`,
    )
    .run(...args);
  if (result.changes !== 1) {
    throw new LegAlreadySubmittedError(legId);
  }
}

/**
 * Stamp `built_at`, once a leg's command has genuinely been built+signed on
 * a LIVE run (docs/work/khronoton-live-build-progress/design.md). Unlike
 * {@link markLegSubmitted}'s `WHERE status = 'pending'${fenceClause}` guard,
 * this is a plain, UNCONDITIONAL `UPDATE ... WHERE id = ?` — no status check,
 * no claim-token fence, no return value, and it never throws. This is
 * deliberate, not an oversight: `claimed_at` is a live fencing token other
 * code checks `claimed_at = <token>` against for race safety, so
 * `markLegSubmitted` MUST guard its write or risk two racing callers
 * clobbering each other. `built_at` never gates or races against anything —
 * nothing else ever reads it to decide what it may or may not do — so the
 * simplest possible write is also the correct one. An update against a
 * nonexistent `legId` is a harmless no-op (zero rows touched, no error),
 * matching this column's purely-observational, non-correctness-critical
 * role.
 */
export function markLegBuilt(legId: string, builtAt: string, dep: DbDep): void {
  dep.db.prepare("UPDATE codex_cronoton_run_legs SET built_at = ? WHERE id = ?").run(builtAt, legId);
}

/**
 * Flip a `submitted` leg to its `confirmed` terminal status, stamping
 * `confirmed_at`. The conditional `WHERE status = 'submitted'` is the
 * enforcement, mirroring `markLegSubmitted`'s own guard one level up: a leg
 * that was never submitted (still `pending`) or is already terminal
 * (`confirmed`/`failed`) cannot be silently flipped — a leg that never
 * reached the chain must never be treated as "funds moved," and an
 * already-terminal leg must never be overwritten.
 */
export function markLegConfirmed(legId: string, dep: DbDep): void {
  const result = dep.db
    .prepare(
      `UPDATE codex_cronoton_run_legs
          SET status = 'confirmed', confirmed_at = ?
        WHERE id = ? AND status = 'submitted'`,
    )
    .run(new Date().toISOString(), legId);
  if (result.changes !== 1) {
    throw new LegNotSubmittedError(legId);
  }
}

/**
 * Flip a `submitted` leg to its `failed` terminal status, stamping
 * `error_message`. Same guard as {@link markLegConfirmed} — a leg that was
 * never submitted or is already terminal cannot be silently flipped (in
 * particular, an already-`confirmed` leg can never be overwritten back to
 * `failed`, which would otherwise invite a caller to re-submit a leg whose
 * first attempt already landed on-chain).
 */
export function markLegFailed(
  legId: string,
  input: { errorMessage: string },
  dep: DbDep,
): void {
  const result = dep.db
    .prepare(
      `UPDATE codex_cronoton_run_legs
          SET status = 'failed', error_message = ?
        WHERE id = ? AND status = 'submitted'`,
    )
    .run(input.errorMessage, legId);
  if (result.changes !== 1) {
    throw new LegNotSubmittedError(legId);
  }
}

/**
 * Move a run from `fromStepIndex` to `toStepIndex`, resetting `attempt` to 0
 * and stamping a new `deadline_at`/`modified_at`. The trailing `WHERE ... AND
 * step_index = ?` is an optimistic-concurrency guard, mirroring
 * `markLegSubmitted`'s conditional-UPDATE-as-the-guard idiom one level up: if
 * another process already moved this run's step, this call's precondition is
 * stale and must fail loudly rather than overwrite it.
 *
 * Doubles as both "really advance to the next step" (`toStepIndex ===
 * fromStepIndex + 1`) and "stamp this step's first deadline without moving
 * it" (`toStepIndex === fromStepIndex`, used when a step's leg is first
 * planned) — one function, two callers, same guard.
 */
export function advanceRunStep(
  runId: string,
  input: { fromStepIndex: number; toStepIndex: number; deadlineAt: string | null },
  dep: DbDep,
): void {
  const result = dep.db
    .prepare(
      `UPDATE codex_cronoton_runs
          SET step_index = ?, attempt = 0, deadline_at = ?, modified_at = ?
        WHERE id = ? AND step_index = ?`,
    )
    .run(
      input.toStepIndex,
      input.deadlineAt,
      new Date().toISOString(),
      runId,
      input.fromStepIndex,
    );
  if (result.changes !== 1) {
    throw new RunStepMismatchError(runId, input.fromStepIndex);
  }
}

/**
 * Increment a run's `attempt` by one, stamping `modified_at`. Unconditional —
 * no precondition — incrementing is commutative regardless of caller
 * ordering, so there is no stale-view case to guard against the way
 * {@link advanceRunStep}'s `WHERE step_index = ?` must. This is the Phase-3
 * design anticipated (and correctly deferred, since nothing exercised it
 * yet — see `docs/work/khronoton-chained-runs-phase-3/design.md`'s §G): a
 * genuine re-plan (a `canReplan:true` step whose leg actually fails) bumps
 * `attempt` here INSTEAD OF going through `advanceRunStep`, specifically to
 * avoid `advanceRunStep`'s own unconditional `attempt = 0` reset undoing the
 * bump on every single re-plan.
 */
export function bumpRunAttempt(runId: string, dep: DbDep): void {
  dep.db
    .prepare(
      `UPDATE codex_cronoton_runs SET attempt = attempt + 1, modified_at = ? WHERE id = ?`,
    )
    .run(new Date().toISOString(), runId);
}

/**
 * Stamp a fresh `deadline_at`/`modified_at`, touching NOTHING else — in
 * particular, never `attempt` or `step_index`. Narrower than
 * {@link advanceRunStep} on purpose: `advanceRunStep` unconditionally resets
 * `attempt` to `0` as part of its contract, which is correct for a real
 * step-advance or a step's very first deadline stamp (`attempt` is already
 * `0` in both those cases) but WRONG immediately after {@link bumpRunAttempt}
 * has just incremented `attempt` for a genuine re-plan — calling
 * `advanceRunStep` there would silently reset the bump back to `0` on every
 * re-plan, making `replanOrFail`'s `attempt < maxReplanAttempts` check
 * permanently true and turning `maxReplanAttempts` into dead config (an
 * infinite retry loop with no error ever surfacing). No optimistic-
 * concurrency guard is needed here (unlike `advanceRunStep`'s
 * `WHERE step_index = ?`): this function never touches `step_index`, so
 * there is no stale-precondition case to guard against.
 */
export function touchRunDeadline(runId: string, deadlineAt: string | null, dep: DbDep): void {
  dep.db
    .prepare(
      `UPDATE codex_cronoton_runs SET deadline_at = ?, modified_at = ? WHERE id = ?`,
    )
    .run(deadlineAt, new Date().toISOString(), runId);
}

/**
 * Flip a non-terminal run to one of its terminal statuses
 * (`succeeded`/`failed`/`abandoned`), stamping `modified_at`. The conditional
 * `WHERE status NOT IN (...)` is the enforcement, mirroring
 * `markLegConfirmed`/`markLegFailed`'s own terminal guard one level down: a
 * run that's already terminal cannot be silently overwritten.
 */
export function markRunTerminal(
  runId: string,
  status: "succeeded" | "failed" | "abandoned",
  dep: DbDep,
): void {
  const result = dep.db
    .prepare(
      `UPDATE codex_cronoton_runs
          SET status = ?, modified_at = ?
        WHERE id = ? AND status NOT IN ('succeeded', 'failed', 'abandoned')`,
    )
    .run(status, new Date().toISOString(), runId);
  if (result.changes !== 1) {
    throw new RunAlreadyTerminalError(runId);
  }
}
