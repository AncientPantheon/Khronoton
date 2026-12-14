/**
 * `khronoton.fan` — a generic, fully reusable built-in step planner that
 * chunks a bound list into DISJOINT, FIXED-SIZE slices (the last slice may be
 * shorter) and emits one parallel leg per slice, each leg's payload carrying
 * its own slice under a configurable key, for a caller-supplied "fed-slice"
 * Pact call. See docs/work/scan-then-fan-builtins/design.md for the full
 * rationale — notably why this uses plain fixed-size chunking and NOT
 * `unstall.ts`'s gas-adaptive `splitPlan` prober: the handoff's own signature
 * (`fan(list, size)`) asks for caller-controlled sizing, a different,
 * already-served use case from `splitPlan`'s "I don't know how big a safe
 * batch is."
 *
 * `from` is typically a `{"$yield":"<name>"}` reference in the step's stored
 * `planner_params_json` — but by the time this planner runs, the engine's
 * existing `resolvePlannerFor` mechanism (`./registry.js`) has ALREADY
 * substituted the real stored value in place of that placeholder, so this
 * planner only ever sees a plain value here; no `$yield` handling needed.
 *
 * This planner never simulates/probes — it always fans, by design, since the
 * caller already chose to call `khronoton.fan` specifically wanting a
 * size-bounded split. No `executeCodexTransaction`/`dirtyReadPlan` needed.
 */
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

/** `fanPlanner`'s own `planner_params_json` shape, before validation. */
interface FanPlannerParams {
  from: unknown;
  size: unknown;
  pactCode: unknown;
  sliceParamName?: unknown;
  payload?: unknown;
}

/** `true` for a plain `{...}` object — not an array, not `null`, not a class instance of anything else. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Drives one `mode:'planner'` step registered under `khronoton.fan`:
 *
 * 1. Parse + validate `from`/`size`/`pactCode`/`sliceParamName`/`payload`
 *    from `step.planner_params_json`, each with its own explicit error.
 * 2. Read `config`/`gasPayer`/`signers` off the step row exactly like every
 *    other built-in planner; empty `signers` throws before any leg is built.
 * 3. An empty `from` returns `[]` immediately — the already-supported
 *    "nothing owed" shape the engine's barrier-check treats as vacuously
 *    cleared, no special handling needed beyond returning an empty array.
 * 4. Otherwise chunk `from` into consecutive slices of at most `size` items
 *    each (plain `Array.prototype.slice`, in order) and build one
 *    `PlannedLeg` per slice, differing only in `payload`.
 */
export const fanPlanner: StepPlanner = async (
  step: CodexCronotonStepRow,
  _ctx: PlannerCtx,
): Promise<PlannedLeg[]> => {
  const params = parseJson<Partial<FanPlannerParams>>(step.planner_params_json, {});

  const { from, size, pactCode, sliceParamName, payload } = params;

  if (!Array.isArray(from)) {
    throw new Error("khronoton.fan: planner_params_json.from must be an array");
  }

  if (!(typeof size === "number" && Number.isInteger(size) && size > 0)) {
    throw new Error("khronoton.fan: planner_params_json.size must be a positive integer");
  }

  if (typeof pactCode !== "string" || pactCode.length === 0) {
    throw new Error("khronoton.fan: planner_params_json.pactCode must be a non-empty string");
  }

  let resolvedSliceParamName = "slice";
  if (sliceParamName !== undefined) {
    if (typeof sliceParamName !== "string") {
      throw new Error("khronoton.fan: planner_params_json.sliceParamName must be a string if present");
    }
    resolvedSliceParamName = sliceParamName;
  }

  let basePayload: Record<string, unknown> = {};
  if (payload !== undefined) {
    if (!isPlainObject(payload)) {
      throw new Error("khronoton.fan: planner_params_json.payload must be an object if present");
    }
    basePayload = payload;
  }

  const config = parseJson<CodexTxConfig>(step.config_json, {} as CodexTxConfig);
  const gasPayer = parseJson<CodexGasPayer>(step.gas_payer_json, { type: "gas-station" });
  const signers = parseJson<CodexSigner[]>(step.signers_json, []);
  if (signers.length === 0) {
    throw new Error("khronoton.fan: step.signers_json must have at least one signer");
  }

  if (from.length === 0) {
    return [];
  }

  const legs: PlannedLeg[] = [];
  for (let start = 0; start < from.length; start += size) {
    const slice = from.slice(start, start + size);
    legs.push({
      pactCode,
      config,
      payload: { ...basePayload, [resolvedSliceParamName]: slice },
      gasPayer,
      signers,
    });
  }
  return legs;
};

registerStepPlanner("khronoton.fan", fanPlanner);
