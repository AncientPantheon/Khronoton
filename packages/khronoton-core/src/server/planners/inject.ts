/**
 * `ouronet.aqp-inject` — the "Inject Reward" step planner, ported from
 * OuronetUI's `fvtOwnerSpecs.tsx` (`INJECT_FINALIZE`) and `aqpConsumerSpecs.tsx`
 * (`INJECT_FVT`, the real inline-repair entrypoint — it does NOT live in
 * `fvtOwnerSpecs.tsx` despite the similar naming) — a different workspace
 * entirely: `OuroborosNetwork/daimons/OuronetUI`. See design.md's §D for the
 * original two-leg port rationale, now superseded (below).
 *
 * UPDATED FOR OURONET V80 (docs/work/v80-planner-surface/design.md): V80
 * collapsed FIVE AQP-FVT inject-family entrypoints into ONE —
 * `AQP-FVT|CC_Inject`, `C_InjectCurrent`, `CCp_InjectFixChunk`,
 * `CC_InjectFinalize`, `CCp_UnstaleAll`, and `MTX-AQP|2|CC_Inject` all became
 * `AQP-FVT|C_Inject` (identical argument list to the old `CC_Inject`:
 * `patron executor fvt-id reward-dptf-id amount`). The planner's OLD
 * two-candidate shape existed specifically to decide, each pass, between a
 * cheap "finalize" path (valid only once a preceding `ouronet.aqp-unstall`
 * step had already repaired every stale member in slices) and a heavier
 * inline-repair fallback — V80 made that decision moot: there is only ONE
 * entrypoint left, and nothing left to page over (`ouronet.aqp-unstall`'s
 * own staleness-repair target is now structurally impossible to reach,
 * per that planner's own doc comment). This planner now simulates and
 * returns exactly ONE `C_Inject` leg, unconditionally — never a decision
 * between two candidates, never a same-step fan-out (unchanged from before:
 * `C_Inject`'s cost is still driven by an inline loop running INSIDE one
 * atomic Pact transaction, with no on-chain entrypoint splitting it into
 * independent legs the way `URHC_BuildEvictPlans` hands `evictPlanner` a
 * ready-made array).
 *
 * Deliberately NOT referenced here, and not a rename of anything above —
 * `AQP-FVT|C_InjectStream` (linear vesting, 1h-365d duration) is a genuinely
 * NEW, separate entrypoint V80 also introduced; this planner has no linear-
 * vesting use case today and does not touch it.
 *
 * Talos routing (docs/work/aqp-planners-talos-routing/design.md, still
 * accurate post-V80): `AQP-FVT|C_Inject` is a core entrypoint called
 * directly, which fails BOTH of Ouronet's client-call gates (no calling
 * module on a direct exec, and the exec code's prefix is absent from
 * `GAS_PAYER`'s payable-module whitelist). `TS02-C3` (Talos) is the only
 * client-reachable path — `AQP-FVT|C_Inject`, with the `|` part of the
 * literal function name, not a namespace separator. Signature is identical
 * to the old `CC_Inject`; this is a path change only. There is no plan read
 * here to also fix (unlike `unstall.ts`/`evict.ts`): the one candidate leg
 * below is a REAL future write transaction being simulated before it is
 * ever submitted, which correctly stays on `executeCodexTransaction`/
 * `preflightRead` — it genuinely needs gas-sponsorship measurement, unlike
 * a pure on-chain plan read.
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

/**
 * @deprecated Dead code as of Ouronet V80 (docs/work/v80-planner-surface/
 * design.md) — kept EXPORTED ONLY for backward API compatibility (removing
 * a public class is itself a breaking change this release deliberately
 * avoids; see that design doc's own versioning discussion). `injectPlanner`
 * below NEVER throws this anymore and never will again: V80 collapsed the
 * two-candidate `CC_InjectFinalize`/`CC_Inject` shape this error existed to
 * react to into a single `C_Inject` entrypoint with no fallback to react
 * TO, and separately, the `ouronet.aqp-unstall` step this error used to
 * recommend inserting no longer repairs anything reachable (its own target
 * staleness is now structurally impossible — see `unstall.ts`'s own doc).
 * A `catch (e) { if (e instanceof InjectRequiresUnstallError) ... }` site
 * in a consumer is now permanently dead code too, but keeping the class
 * importable means that consumer code does not need to change on THIS
 * upgrade. Originally: thrown when `CC_InjectFinalize` failed (stale
 * present users remained) AND the heavier `CC_Inject` fallback was ALSO
 * refused specifically for exceeding the gas ceiling, as a distinguishable
 * signal to insert an `ouronet.aqp-unstall` step before this one.
 */
export class InjectRequiresUnstallError extends Error {
  constructor(fvtId: string) {
    super(
      `ouronet.aqp-inject: CC_InjectFinalize failed and CC_Inject was refused for exceeding the gas ceiling for fvt-id ${JSON.stringify(fvtId)} — insert an ouronet.aqp-unstall step before this one in the chain to repair staleness in slices first`,
    );
    this.name = "InjectRequiresUnstallError";
  }
}

/** `injectPlanner`'s own `planner_params_json` shape. */
interface InjectPlannerParams {
  fvtId: string;
  patronAccount: string;
  /**
   * A glyph Ouronet account (`Ѻ.…`/`Σ.…`), NEVER a native `k:` account — this
   * is the DPTF-debited token source `C_Inject` (the post-V80 collapse of
   * `CC_Inject`/`CC_InjectFinalize`, among others) names
   * `executor` (confirmed against `04_RPS.pact`'s `XI_FvtInjectCore`:
   * `(ref-TFT::C_Transfer patron injector AQP|SC_NAME reward-dptf-id amount
   * true)`, where `injector` is the inject's own `executor`). DPTF balances
   * are keyed by `(token-id, Ouronet glyph account)`, so a `k:` account has
   * no DPTF balance row and the transfer always reverts. Previously derived
   * (incorrectly) from the step's own first signer's public key — the
   * signer still proves ownership/guard of this glyph account at sign time,
   * but is never the SOURCE of the account string itself.
   */
  executor: string;
  rewardDptfId: string;
  /**
   * A STRING, not a JS `number` — real money moved out of `executor`'s
   * custody (`XI_FvtInjectCore`/`XE_FvtInjectCore` debit exactly `amount`
   * tokens). Kept as a string specifically to avoid floating-point precision
   * loss before Pact's own `read-decimal` interprets it on-chain.
   */
  amount: string;
}

/**
 * Drives one `mode:'planner'` step registered under `ouronet.aqp-inject`:
 *
 * 1. Parse `fvtId`/`patronAccount`/`executor`/`rewardDptfId`/`amount` from
 *    `step.planner_params_json`. `executor` is a required glyph Ouronet
 *    account, rejected if empty or `k:`-prefixed (see
 *    `InjectPlannerParams.executor`'s own doc for why).
 * 2. Build the SINGLE `C_Inject` candidate leg and simulate it — a
 *    successful simulate → exactly that one leg. Post-V80
 *    (docs/work/v80-planner-surface/design.md), there is no second
 *    candidate to fall back to: unconditional, never a decision between
 *    two entrypoints.
 * 3. A failed simulate — for ANY reason, gas-related or not — rethrows a
 *    plain `Error` with the real simulate failure message. Never fans out
 *    within this one step, never silently succeeds, and never throws
 *    `InjectRequiresUnstallError` (dead as of V80 — see that class's own
 *    `@deprecated` doc).
 */
export const injectPlanner: StepPlanner = async (
  step: CodexCronotonStepRow,
  ctx: PlannerCtx,
): Promise<PlannedLeg[]> => {
  const params = parseJson<Partial<InjectPlannerParams>>(step.planner_params_json, {});
  if (
    typeof params.fvtId !== "string" ||
    typeof params.patronAccount !== "string" ||
    typeof params.executor !== "string" ||
    typeof params.rewardDptfId !== "string" ||
    typeof params.amount !== "string"
  ) {
    throw new Error(
      "ouronet.aqp-inject: step.planner_params_json must have fvtId, patronAccount, executor, rewardDptfId, and amount strings",
    );
  }
  const { fvtId, patronAccount, executor, rewardDptfId, amount } = params;

  // `executor` must be a glyph Ouronet account, never a native `k:` account
  // — see `InjectPlannerParams.executor`'s own doc for the on-chain evidence.
  // Shape-only (non-empty, not `k:`-prefixed): this planner trusts the
  // contract for anything beyond that, same as every sibling planner's
  // "trust the contract" posture — there is no established glyph-account
  // format validator anywhere in this codebase to reuse, and inventing one
  // risks being wrong about the real charset.
  if (executor.length === 0 || executor.startsWith("k:")) {
    throw new Error(
      `ouronet.aqp-inject: executor must be a glyph Ouronet account (e.g. "Ѻ.…"/"Σ.…"), never empty or a native "k:" account (a "k:" account has no DPTF balance row and the inject would always revert) — got ${JSON.stringify(executor)}`,
    );
  }

  // Non-negative decimal format only — this rejects a malformed/negative
  // amount BEFORE it reaches a signed transaction, as cheap defense-in-depth
  // on top of the contract's own business-rule enforcement (which this
  // planner still trusts for anything beyond shape, same as `evictPlanner`'s
  // own "trust the contract" posture). Pact's `read-decimal` itself requires
  // a decimal literal (at least one digit on each side of a mandatory `.`),
  // so a bare integer string like "5" is intentionally also rejected here.
  if (!/^\d+\.\d+$/.test(amount)) {
    throw new Error(
      `ouronet.aqp-inject: amount must be a non-negative decimal string (e.g. "5.0"), got ${JSON.stringify(amount)}`,
    );
  }

  const signers = parseJson<CodexSigner[]>(step.signers_json, []);
  if (signers.length === 0) {
    throw new Error(
      "ouronet.aqp-inject: step.signers_json must have at least one signer (needed to build/sign a leg, and to prove ownership/guard of the executor glyph account at sign time — but no longer the source of the executor account string itself)",
    );
  }

  const config = parseJson<CodexTxConfig>(step.config_json, {} as CodexTxConfig);
  const gasPayer = parseJson<CodexGasPayer>(step.gas_payer_json, { type: "gas-station" });

  const executorCtx = { runtime: ctx.runtime, resolver: ctx.resolver, config: ctx.config };

  // `ouronet-ns.TS02-C3` — Talos, the one client-reachable path into the core
  // `AQP-FVT` entrypoints (see this module's own doc comment above for why a
  // direct `AQP-FVT.*` exec fails both of Ouronet's client-call gates). Built
  // from `ctx.runtime.namespace`, never hardcoded, so a consumer on a
  // different namespace isn't silently wrong. NOTE: `evictPlanner` routes
  // through the SAME `TS02-C3` module, just with `AQP-EVCT|`-prefixed members.
  const talos = `${ctx.runtime.namespace}.TS02-C3`;

  // Every value below flows through `payload` (env-data, `addData` per
  // `executor.ts`'s `buildTransaction`) and is read back with
  // `read-string`/`read-decimal` in `pactCode` — NEVER string-concatenated
  // into the Pact source itself, mirroring `evictPlanner`'s own
  // "no code-injection surface" guarantee (see that module's doc comment for
  // the vulnerability this closes).

  const payload = {
    patron: patronAccount,
    executor,
    "fvt-id": fvtId,
    "reward-dptf-id": rewardDptfId,
    amount,
  };

  // Post-V80: the ONE remaining candidate leg — no finalize/full-inject
  // pair to choose between anymore (see this module's own top doc comment).
  const injectLeg: PlannedLeg = {
    pactCode: `(${talos}.AQP-FVT|C_Inject (read-string "patron") (read-string "executor") (read-string "fvt-id") (read-string "reward-dptf-id") (read-decimal "amount"))`,
    config,
    payload,
    gasPayer,
    signers,
  };
  const injectResult = await executeCodexTransaction(injectLeg, "simulate", executorCtx);
  if (injectResult.ok) {
    return [injectLeg];
  }

  // Never fans out within this one step, never silently succeeds, and never
  // throws `InjectRequiresUnstallError` (dead as of V80 — no fallback left
  // to react to a gas refusal by trying). Always a plain `Error` with the
  // real simulate failure message, whatever the reason.
  throw new Error(injectResult.error ?? "C_Inject simulation failed");
};

registerStepPlanner("ouronet.aqp-inject", injectPlanner);
