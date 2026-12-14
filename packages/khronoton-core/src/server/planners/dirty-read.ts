/**
 * `khronoton.dirty-read` — the first of the "scan-then-fan" engine built-ins
 * (`docs/work/scan-then-fan-builtins/design.md`): runs an arbitrary Pact
 * expression at `/local` via the existing `dirtyReadPlan` helper (unsigned,
 * zero-signer, already used by `evict.ts`/`unstall.ts`/`inject.ts`'s own
 * plan reads — see `executor.ts`'s own doc for why a plan read must never
 * inherit the step's AUTO-gas config), recursively unwraps Pact's generic
 * `{"int": n}` integer encoding via `pure/unwrap-pact-int.ts`'s
 * `unwrapPactJson` (T1), and reports the result as a yield rather than any
 * legs — a generic "scan" step feeding a LATER step's `{"$yield":"<name>"}`
 * reference (e.g. `khronoton.fan`), never a transaction-producing step
 * itself.
 *
 * Deliberately does NO domain-specific key renaming (kebab-case ->
 * camelCase, etc.) — only Pact's generic integer encoding is unwrapped; a
 * consumer expecting a specific object shape handles that itself, same as
 * every existing planner already does for its own on-chain reads (see
 * design.md's "Out of scope").
 */
import { dirtyReadPlan } from "../executor.js";
import { unwrapPactJson } from "../pure/unwrap-pact-int.js";
import type { CodexCronotonStepRow } from "../store/steps.js";
import type { CodexTxConfig } from "../types.js";
import {
  registerStepPlanner,
  type PlannedLeg,
  type PlannerCtx,
  type StepPlanner,
} from "./registry.js";

/** Mirrors `planners/evict.ts`'s own one-line helper — duplicated locally per the plan rather than importing a private function from another module. */
function parseJson<T>(json: string | null, fallback: T): T {
  if (json == null) return fallback;
  return JSON.parse(json) as T;
}

/** `dirtyReadPlanner`'s own `planner_params_json` shape, pre-validation. */
interface DirtyReadPlannerParams {
  pactCode: unknown;
  payload?: unknown;
  chainId?: unknown;
}

/** True for a plain object — `typeof value === "object"`, non-null, non-array. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Drives one `mode:'planner'` step registered under `khronoton.dirty-read`:
 *
 * 1. `step.yield_as` must be set BEFORE any chain read is attempted — a
 *    dirty read with nowhere to store its result is always a configuration
 *    mistake, never a legitimate no-op.
 * 2. Parse/validate `planner_params_json`: `pactCode` a non-empty string,
 *    `payload` a plain object (defaulting to `{}` if absent), `chainId` a
 *    string if present (falling back to the step's own `config_json.chainId`
 *    otherwise).
 * 3. Run the read via `dirtyReadPlan` — never through
 *    `executeCodexTransaction`/`preflightRead`, which would otherwise run
 *    the full buy-gas pipeline on a pure read.
 * 4. A failed read is never "nothing to do" — it rethrows, carrying the
 *    chain's own error message.
 * 5. A successful read's data is passed through `unwrapPactJson` and
 *    returned as this pass's yield, alongside zero legs.
 */
export const dirtyReadPlanner: StepPlanner = async (
  step: CodexCronotonStepRow,
  ctx: PlannerCtx,
): Promise<{ legs: PlannedLeg[]; yield: unknown }> => {
  if (!step.yield_as) {
    throw new Error(
      "khronoton.dirty-read: step.yield_as must be set — a dirty read with nowhere to store its result is always a configuration mistake",
    );
  }

  const params = parseJson<Partial<DirtyReadPlannerParams>>(step.planner_params_json, {});

  if (typeof params.pactCode !== "string" || params.pactCode.length === 0) {
    throw new Error("khronoton.dirty-read: planner_params_json.pactCode must be a non-empty string");
  }
  const pactCode = params.pactCode;

  let payload: Record<string, unknown> = {};
  if (params.payload !== undefined) {
    if (!isPlainObject(params.payload)) {
      throw new Error("khronoton.dirty-read: planner_params_json.payload must be an object if present");
    }
    payload = params.payload;
  }

  let chainId: string;
  if (params.chainId !== undefined) {
    if (typeof params.chainId !== "string") {
      throw new Error("khronoton.dirty-read: planner_params_json.chainId must be a string if present");
    }
    chainId = params.chainId;
  } else {
    chainId = parseJson<CodexTxConfig>(step.config_json, {} as CodexTxConfig).chainId;
  }

  // A PURE read, never through `executeCodexTransaction`/`preflightRead` —
  // see `dirtyReadPlan`'s own doc for why a plan read must never inherit the
  // step's AUTO-gas config.
  const result = await dirtyReadPlan(ctx.runtime, chainId, pactCode, payload);
  if (!result.ok) {
    throw new Error(result.error ?? "khronoton.dirty-read: plan read failed");
  }

  return { legs: [], yield: unwrapPactJson(result.data) };
};

registerStepPlanner("khronoton.dirty-read", dirtyReadPlanner);
