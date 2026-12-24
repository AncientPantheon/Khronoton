/**
 * `khronoton.fits` — a GENERIC "simulate a primary call; on a gas-refusal
 * simulate failure, plan a declared fallback call instead; any other
 * simulate failure rethrows" built-in. This generalizes what used to be
 * `injectPlanner`'s own `CC_InjectFinalize` → `CC_Inject` two-tier pattern
 * (see `inject.ts`'s own doc comment — Ouronet V80 later collapsed that
 * SPECIFIC pair into one entrypoint, `C_Inject`, removing the two-tier
 * shape from `injectPlanner` itself; this built-in's own GENERIC
 * two-arbitrary-calls shape is unaffected, since it names no Ouronet
 * member of its own) to two arbitrary caller-supplied Pact calls instead of
 * two hardcoded Ouronet entrypoints — see docs/work/scan-then-fan-builtins/
 * design.md's own `khronoton.fits` section.
 *
 * Shape: unlike the OLD `injectPlanner`, which owned the specific
 * `InjectRequiresUnstallError` signal for its caller to react to, this
 * planner has no domain knowledge of either call — it only ever reports
 * "primary failed for a genuine (non-gas) reason" or "fallback also failed"
 * as a plain `Error`, naming whichever call's own error message applies.
 */
import { executeCodexTransaction } from "../executor.js";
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

/** One candidate call in `fitsPlanner`'s own `planner_params_json` shape. */
interface FitsCallParams {
  pactCode: string;
  payload?: Record<string, unknown>;
}

/** `fitsPlanner`'s own `planner_params_json` shape. */
interface FitsPlannerParams {
  primary: FitsCallParams;
  fallback: FitsCallParams;
}

/** `true` iff `v` is a plain object (not `null`, not an array) with a
 * non-empty string `pactCode` — the only shape-validation `fitsPlanner`
 * trusts for either candidate call, same "trust the contract for anything
 * beyond shape" posture as `injectPlanner`'s own field checks. */
function hasPactCode(v: unknown): v is FitsCallParams {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    typeof (v as { pactCode?: unknown }).pactCode === "string" &&
    (v as { pactCode: string }).pactCode.length > 0
  );
}

/**
 * Drives one `mode:'planner'` step registered under `khronoton.fits`:
 *
 * 1. Parse `primary`/`fallback` (each `{ pactCode, payload? }`) from
 *    `step.planner_params_json`; reject BEFORE any simulate call if either
 *    is missing or malformed, naming exactly which field is wrong.
 * 2. Probe `primary` as one candidate leg; a successful simulate → exactly
 *    that one leg (the fallback is never even simulated).
 * 3. Else, only when the failure is specifically the executor's
 *    refuse-unmineable gas signal (a numeric `gasUsed` on the `{ok:false}`
 *    result) — probe `fallback` the same way; a successful simulate →
 *    exactly that one leg.
 * 4. Any other primary failure reason rethrows the primary's own error
 *    immediately, never trying the fallback. A fallback failure (for ANY
 *    reason — there is no third tier) rethrows the fallback's own error.
 */
export const fitsPlanner: StepPlanner = async (
  step: CodexCronotonStepRow,
  ctx: PlannerCtx,
): Promise<PlannedLeg[]> => {
  const params = parseJson<Partial<FitsPlannerParams>>(step.planner_params_json, {});
  if (!hasPactCode(params.primary)) {
    throw new Error(
      "khronoton.fits: planner_params_json.primary.pactCode must be a non-empty string",
    );
  }
  if (!hasPactCode(params.fallback)) {
    throw new Error(
      "khronoton.fits: planner_params_json.fallback.pactCode must be a non-empty string",
    );
  }
  const { primary, fallback } = params as FitsPlannerParams;

  const signers = parseJson<CodexSigner[]>(step.signers_json, []);
  if (signers.length === 0) {
    throw new Error("khronoton.fits: step.signers_json must have at least one signer");
  }

  const config = parseJson<CodexTxConfig>(step.config_json, {} as CodexTxConfig);
  const gasPayer = parseJson<CodexGasPayer>(step.gas_payer_json, { type: "gas-station" });

  const executorCtx = { runtime: ctx.runtime, resolver: ctx.resolver, config: ctx.config };

  const primaryLeg: PlannedLeg = {
    pactCode: primary.pactCode,
    config,
    payload: primary.payload ?? {},
    gasPayer,
    signers,
  };
  const primaryResult = await executeCodexTransaction(primaryLeg, "simulate", executorCtx);
  if (primaryResult.ok) {
    return [primaryLeg];
  }

  // A numeric `gasUsed` on the `{ok:false}` result is the executor's own
  // refuse-unmineable signal (see `evict.ts`'s/`inject.ts`'s own identical
  // branches) — any OTHER failure is a genuine chain/Pact error, and the
  // fallback is never tried for it.
  if (typeof primaryResult.gasUsed !== "number") {
    throw new Error(primaryResult.error ?? "khronoton.fits: primary call simulation failed");
  }

  const fallbackLeg: PlannedLeg = {
    pactCode: fallback.pactCode,
    config,
    payload: fallback.payload ?? {},
    gasPayer,
    signers,
  };
  const fallbackResult = await executeCodexTransaction(fallbackLeg, "simulate", executorCtx);
  if (fallbackResult.ok) {
    return [fallbackLeg];
  }

  // No third tier: any fallback failure, gas-related or not, rethrows the
  // fallback's own error.
  throw new Error(fallbackResult.error ?? "khronoton.fits: fallback call also failed simulation");
};

registerStepPlanner("khronoton.fits", fitsPlanner);
