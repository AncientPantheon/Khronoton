/**
 * `ouronet.aqp-evict` — the "Evict Rewards" step planner, ported from
 * OuronetUI's `EvictSection.tsx`/`evictSpecs.tsx`/`fvtChain.ts` (a different
 * workspace entirely: `OuroborosNetwork/daimons/OuronetUI`). See design.md's
 * §D for the full port rationale.
 *
 * Shape: one Pact *read* (`URHC_BuildEvictPlans`) computes the plan ON-CHAIN,
 * so this planner never decides leg count itself — it tries one transaction
 * (`CC_FullEvictRewards`) first and only fans out to one leg per plan entry
 * (`C_EvictSingleReward`) when that one transaction genuinely cannot fit the
 * block's gas ceiling (never on any OTHER simulate failure, which propagates
 * as a real error instead — see step 8 below).
 *
 * `executor` (docs/work/aqp-evict-executor-fix/design.md): a REQUIRED
 * `planner_params_json` field, a glyph Ouronet account, NEVER derived from
 * the step's signer — `AQP-FVT::UEV_ExecutorIzFvtOwner` (reached inside
 * both write entrypoints) enforces EXACT STRING EQUALITY against the FVT's
 * own glyph owner-konto, which a synthesized `k:<pubkey>` string can never
 * equal. Same bug class `injectPlanner`'s own `executor` param was fixed
 * for in 0.16.0; see `EvictPlannerParams.executor`'s own doc for the
 * on-chain evidence.
 *
 * Talos routing + read-vs-write split (docs/work/aqp-planners-talos-routing/
 * design.md): a direct `AQP-EVCT.*` exec fails BOTH of Ouronet's client-call
 * gates (no calling module on a direct exec, and the exec code's prefix is
 * absent from `GAS_PAYER`'s payable-module whitelist) — `TS02-C3` (Talos) is
 * the only client-reachable path, so both WRITE legs route through it. The
 * plan READ stays on `AQP-EVCT` directly (Talos has no reader), but executes
 * via `dirtyReadPlan` — an unsigned, zero-signer `dirtyRead`, never the
 * step's own AUTO-gas-eligible `executeCodexTransaction`/`preflightRead`
 * path, which would otherwise run the full buy-gas pipeline on a pure read.
 */
import { executeCodexTransaction, dirtyReadPlan } from "../executor.js";
import { estimateFanoutTtlSeconds } from "../pure/fanout-ttl.js";
import type { CodexCronotonStepRow } from "../store/steps.js";
import type { CodexGasPayer, CodexSigner, CodexTxConfig } from "../types.js";
import {
  registerStepPlanner,
  type PlannedLeg,
  type PlannerCtx,
  type StepPlanner,
} from "./registry.js";

/** Mirrors `store/mappers.ts`'s own one-line helper — duplicated locally per the plan rather than importing a private function from another module. */
function parseJson<T>(json: string | null, fallback: T): T {
  if (json == null) return fallback;
  return JSON.parse(json) as T;
}

/** `evictPlanner`'s own `planner_params_json` shape. */
interface EvictPlannerParams {
  fvtId: string;
  patronAccount: string;
  /**
   * A glyph Ouronet account (`Ѻ.…`/`Σ.…`), NEVER a native `k:` account — this
   * is the `evictor` argument `CC_FullEvictRewards`/`C_EvictSingleReward`
   * pass to `AQP-FVT::UEV_ExecutorIzFvtOwner`, which enforces EXACT STRING
   * EQUALITY against the FVT's own glyph owner-konto (`RPS::UR_FVT|OwnerKonto
   * fvt-id`) — confirmed live: every FVT's owner-konto is a glyph account,
   * never a `k:` account, so a synthesized `k:<pubkey>` string can
   * structurally never equal it. Mirrors `InjectPlannerParams.executor`'s
   * own 0.16.0 fix exactly (same bug class: a `k:` account where the
   * contract expects the FVT's glyph owner). Previously derived
   * (incorrectly) from the step's own first signer's public key — the
   * signer still proves ownership/guard of this glyph account at sign time,
   * but is never the SOURCE of the account string itself.
   */
  executor: string;
}

/**
 * ONE EVICTABLE REWARD LEG, as `URHC_BuildEvictPlans` emits it (decoded to
 * camelCase, field-for-field ported from `fvtChain.ts`'s own decoder — no
 * on-chain schema exists to typecheck against, matching the source's own
 * caveat). Only the fields `C_EvictSingleReward`'s args actually consume are
 * carried here; `poolId`/`claimable` are not args to either entrypoint.
 */
interface EvictLeg {
  beneficiary: string;
  scoreEntityType: number;
  scoreEntityId: string;
  rewardDptfId: string;
}

/**
 * Unwrap Pact's own integer encoding — `{"int": n}` — to a bare JS number.
 * Measured live against mainnet (block 798788): `URHC_BuildEvictPlans`'s
 * `score-entity-type` field is `{"int": 3}`, never a bare `3`. A bare
 * integer is also accepted defensively (in case a future contract revision
 * or a different reader ever emits one unwrapped), and a stringified `int`
 * (Pact's own encoding for integers too large for a JS safe integer) is
 * accepted too, though `score-entity-type` itself is never expected to need
 * that range. Returns `null` for anything else — including a non-integer
 * payload (`{"int": 1.5}`), which is never valid Pact integer encoding.
 */
function unwrapPactInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "object" && value !== null && "int" in (value as Record<string, unknown>)) {
    const inner = (value as Record<string, unknown>).int;
    if (typeof inner === "number" && Number.isInteger(inner)) return inner;
    if (typeof inner === "string" && /^-?\d+$/.test(inner)) return Number(inner);
  }
  return null;
}

/**
 * Normalise ONE chain-read plan entry into {@link EvictLeg}'s camelCase
 * shape, unwrapping Pact's own JSON encoding along the way — kebab-case
 * keys (`score-entity-type`, not `scoreEntityType`) and `{"int": n}` for
 * integers, confirmed live against mainnet (block 798788):
 *
 *   {"pool-id":"...","claimable":{"decimal":"1.114..."},
 *    "score-entity-type":{"int":3},"reward-dptf-id":"...",
 *    "beneficiary":"...","score-entity-id":"..."}
 *
 * The original validator here (`isWellFormedEvictLeg`) demanded camelCase
 * keys and a bare JS number — the WRONG shape entirely, matching neither
 * Pact's canonical JSON encoding nor this contract's real response. Every
 * non-empty plan the contract ever returned was rejected; only an EMPTY
 * array ever passed (`data.every(...)` is vacuously `true` on `[]`), which
 * is exactly why 5 of 13 steps in a real dry run looked healthy ("ok 0
 * legs") while this planner had never once accepted a real leg. This is a
 * LIVE CHAIN-READ response, not operator-configured `planner_params_json`
 * — nothing in this codebase (or, per the ported source's own caveat, the
 * `AQP-EVCT` contract) guarantees these fields are well-formed, so a bare
 * type assertion over `unknown` is not enough here either.
 *
 * `pool-id`/`claimable` are read-but-ignored (neither is an arg to
 * `CC_FullEvictRewards`/`C_EvictSingleReward`) — `claimable` specifically
 * must NEVER be parsed as a JS number even by a future caller that does
 * need it; it carries up to 24 decimal digits, well past `Number`'s safe
 * precision, so it would need to stay a string throughout.
 *
 * Returns `null` (never throws) for a malformed entry — the caller decides
 * how to report that across the whole plan at once.
 */
function normalizeEvictPlanEntry(value: unknown): EvictLeg | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  const beneficiary = raw.beneficiary;
  const scoreEntityType = unwrapPactInt(raw["score-entity-type"]);
  const scoreEntityId = raw["score-entity-id"];
  const rewardDptfId = raw["reward-dptf-id"];
  if (
    typeof beneficiary !== "string" ||
    scoreEntityType === null ||
    typeof scoreEntityId !== "string" ||
    typeof rewardDptfId !== "string"
  ) {
    return null;
  }
  return { beneficiary, scoreEntityType, scoreEntityId, rewardDptfId };
}

/**
 * Drives one `mode:'planner'` step registered under `ouronet.aqp-evict`:
 *
 * 1. Parse `fvtId`/`patronAccount`/`executor` from `step.planner_params_json`.
 *    `executor` is a required glyph Ouronet account, rejected if empty or
 *    `k:`-prefixed (see `EvictPlannerParams.executor`'s own doc for why).
 * 2-3. Read the plan (`URHC_BuildEvictPlans`) via a simulate; a failed READ
 *      is never "needs splitting" — there is no plan to split.
 * 4-5. Zero plan entries → `[]` (handleReplanStep treats this as a cleared
 *      barrier — see design.md §C).
 * 6-7. Probe `CC_FullEvictRewards` as one candidate leg; a successful
 *      simulate → exactly that one leg.
 * 8. A failed probe is "needs splitting" ONLY when `runSimulate`'s own
 *    `gasUsed > ceiling` refuse-unmineable branch produced it (signaled by a
 *    numeric `gasUsed` on the `ok:false` result) — any OTHER failure
 *    rethrows as a genuine error, never silently treated as "needs
 *    splitting".
 * 9. Fan out: one `C_EvictSingleReward` leg per plan entry.
 */
export const evictPlanner: StepPlanner = async (
  step: CodexCronotonStepRow,
  ctx: PlannerCtx,
): Promise<PlannedLeg[]> => {
  const params = parseJson<Partial<EvictPlannerParams>>(step.planner_params_json, {});
  if (
    typeof params.fvtId !== "string" ||
    typeof params.patronAccount !== "string" ||
    typeof params.executor !== "string"
  ) {
    throw new Error(
      "ouronet.aqp-evict: step.planner_params_json must have fvtId, patronAccount, and executor strings",
    );
  }
  const { fvtId, patronAccount, executor } = params;

  // `executor` must be a glyph Ouronet account, never a native `k:` account
  // — see `EvictPlannerParams.executor`'s own doc for the on-chain evidence
  // (`AQP-FVT::UEV_ExecutorIzFvtOwner` enforces exact string equality
  // against the FVT's glyph owner-konto). Shape-only (non-empty, not
  // `k:`-prefixed), same posture as `injectPlanner`'s own identical guard —
  // this planner trusts the contract for anything beyond that.
  if (executor.length === 0 || executor.startsWith("k:")) {
    throw new Error(
      `ouronet.aqp-evict: executor must be a glyph Ouronet account (e.g. "Ѻ.…"/"Σ.…"), never empty or a native "k:" account (AQP-FVT::UEV_ExecutorIzFvtOwner enforces exact string equality against the FVT's glyph owner-konto, which a "k:" account can never equal) — got ${JSON.stringify(executor)}`,
    );
  }

  const signers = parseJson<CodexSigner[]>(step.signers_json, []);
  if (signers.length === 0) {
    throw new Error(
      "ouronet.aqp-evict: step.signers_json must have at least one signer (needed to build/sign a leg, and to prove ownership/guard of the executor glyph account at sign time — but no longer the source of the executor account string itself)",
    );
  }

  const config = parseJson<CodexTxConfig>(step.config_json, {} as CodexTxConfig);
  const gasPayer = parseJson<CodexGasPayer>(step.gas_payer_json, { type: "gas-station" });

  const executorCtx = { runtime: ctx.runtime, resolver: ctx.resolver, config: ctx.config };

  // `ouronet-ns.AQP-EVCT` — the CORE module's REAL, deployed, namespaced path
  // (confirmed against the ported source's own `fvtChain.ts` NS/EVCT
  // constants and its `(namespace "ouronet-ns")` on-chain declaration). Used
  // ONLY for the plan READ below (`URHC_BuildEvictPlans`) — Talos has no
  // reader to route a read through (see docs/work/aqp-planners-talos-routing/
  // design.md).
  const evct = `${ctx.runtime.namespace}.AQP-EVCT`;

  // The two WRITE legs below do NOT call `AQP-EVCT` directly — same two gates
  // `unstall.ts`'s own doc comment explains: no calling module on a direct
  // exec, and the exec code's prefix is absent from `GAS_PAYER`'s payable-
  // module whitelist (which only matches `"(ouronet-ns.TS"`, never
  // `"(ouronet-ns.AQP-EVCT."`). `TS02-C3` is Talos, the one client-reachable
  // path. The `|` in `AQP-EVCT|CC_FullEvictRewards`/`AQP-EVCT|C_EvictSingleReward`
  // is part of the literal function name, NOT a namespace separator.
  // Signatures are identical; this is a path change only.
  const talos = `${ctx.runtime.namespace}.TS02-C3`;

  // Every value below flows through `payload` (env-data, `addData` per
  // `executor.ts`'s `buildTransaction`) and is read back with
  // `read-string`/`read-integer` in `pactCode` — NEVER string-concatenated
  // into the Pact source itself, mirroring `pure/runtime-args.ts`'s own
  // "no code-injection surface" guarantee. This matters most for
  // `beneficiary`/`scoreEntityId`/`rewardDptfId`/`scoreEntityType` below,
  // which come from a LIVE CHAIN READ (`URHC_BuildEvictPlans`'s response),
  // not from operator-configured `planner_params_json` — nothing in this
  // codebase or (per the ported source's own caveat) the `AQP-EVCT`
  // contract guarantees those fields can't contain `"`/`(`/`)`.

  // A PURE read, never through `executeCodexTransaction`/`preflightRead` —
  // see `dirtyReadPlan`'s own doc for why a plan read must never inherit the
  // step's AUTO-gas config.
  const result = await dirtyReadPlan(
    ctx.runtime,
    config.chainId,
    `(${evct}.URHC_BuildEvictPlans (read-string "fvt-id"))`,
    { "fvt-id": fvtId },
  );
  if (!result.ok) {
    throw new Error(result.error ?? "evict plan read failed");
  }

  const data = result.data;
  if (!Array.isArray(data)) {
    throw new Error("ouronet.aqp-evict: URHC_BuildEvictPlans returned a non-array result");
  }
  const normalized = data.map(normalizeEvictPlanEntry);
  if (normalized.some((leg) => leg === null)) {
    throw new Error(
      "ouronet.aqp-evict: URHC_BuildEvictPlans returned a malformed plan entry (expected string beneficiary/score-entity-id/reward-dptf-id and a Pact-encoded {int:n} score-entity-type)",
    );
  }
  const legs = normalized as EvictLeg[];

  if (legs.length === 0) {
    return [];
  }

  const fullLeg: PlannedLeg = {
    pactCode: `(${talos}.AQP-EVCT|CC_FullEvictRewards (read-string "patron") (read-string "executor") (read-string "fvt-id"))`,
    config,
    payload: { patron: patronAccount, executor, "fvt-id": fvtId },
    gasPayer,
    signers,
  };
  const fullResult = await executeCodexTransaction(fullLeg, "simulate", executorCtx);
  if (fullResult.ok) {
    return [fullLeg];
  }

  if (typeof fullResult.gasUsed !== "number") {
    // A genuine chain-level/Pact-execution failure — never interpreted as
    // "needs splitting" (see the module doc's step 9 above).
    throw new Error(fullResult.error ?? "CC_FullEvictRewards simulation failed");
  }

  // Every leg of this fan-out is submitted within the SAME `driveRunOnce`
  // pass (`run-advance.ts`'s `advanceRun` returns one `submit-leg` action
  // per pending leg of a parallel step; the driver submits these with
  // BOUNDED concurrency — docs/work/bounded-concurrent-leg-submission/
  // design.md — never an unbounded `Promise.all` over the whole
  // generation), so all N legs' `creationTime` stamps land within the same
  // short window regardless of N, now tighter than before — submission is
  // fast, MINING is the slow part, and `ttl` counts from each leg's own
  // `creationTime`. A fixed step `ttl`
  // (sized for ONE transaction) silently drops this batch's tail once
  // total mining time exceeds it — see `pure/fanout-ttl.ts`'s own doc for
  // the full mechanism. Only the FAN-OUT legs need this: `fullLeg` above is
  // always exactly one transaction, never a multi-leg mining-duration
  // concern, so its `config.ttl` is untouched.
  const fanoutConfig: CodexTxConfig = {
    ...config,
    ttl: estimateFanoutTtlSeconds({ legCount: legs.length, baseTtlSeconds: config.ttl }),
  };

  return legs.map(
    (leg): PlannedLeg => ({
      pactCode: `(${talos}.AQP-EVCT|C_EvictSingleReward (read-string "patron") (read-string "executor") (read-string "fvt-id") (read-string "beneficiary") (read-integer "score-entity-type") (read-string "score-entity-id") (read-string "reward-dptf-id"))`,
      config: fanoutConfig,
      payload: {
        patron: patronAccount,
        executor,
        "fvt-id": fvtId,
        beneficiary: leg.beneficiary,
        "score-entity-type": leg.scoreEntityType,
        "score-entity-id": leg.scoreEntityId,
        "reward-dptf-id": leg.rewardDptfId,
      },
      gasPayer,
      signers,
    }),
  );
};

registerStepPlanner("ouronet.aqp-evict", evictPlanner);
