/**
 * The store public surface for `@ancientpantheon/khronoton-core/server`.
 *
 * Re-exports every store function/error/type the consumer drives, via relative
 * `.js`-suffixed paths (values with `export {…}`, types/interfaces with
 * `export type {…}`), so the emitted `.d.ts` stays fully erasable.
 *
 * Deliberately NOT re-exported from `./errors.js`: the tuning constants
 * `TICK_BATCH_LIMIT`, `MANUAL_BATCH_MIN`, `MANUAL_BATCH_MAX`,
 * `MANUAL_BATCH_INTERVAL_SECONDS`. Those names are already the public export at
 * `../seams.js` (the injectable `Config` defaults) and are surfaced by the
 * Phase-1 server barrel. The `./errors.js` copies exist only as the module-local
 * fallback backing `config?.<field> ?? <CONSTANT>`; re-exporting them here would
 * collide with the seams.ts source at the server barrel. seams.ts is the single
 * public source for those constants.
 */

// ── Typed errors (classes — values, not types) ───────────────────────────────
export {
  CodexCronotonValidationError,
  AutoGasGateError,
  TerminalCronotonError,
  ManualBatchActiveError,
  RunAlreadyInFlightError,
  LegAlreadySubmittedError,
  LegNotSubmittedError,
  StepAlreadyExistsError,
  RunLegAlreadyExistsError,
  RunStepMismatchError,
  RunAlreadyTerminalError,
} from "./errors.js";

// ── Pure mappers / gates ─────────────────────────────────────────────────────
export {
  rowToDefinition,
  stepRowToDefinition,
  rowExternalFireable,
  rowRuntimeArgKeys,
  assertAutoGasGate,
  assertGasPriceBufferAnu,
  manualBatchView,
} from "./mappers.js";

// ── Atomic claim + due selection + terminal/advance writes ───────────────────
export {
  fetchDueCodexCronotons,
  claimDueCodexCronoton,
  applyTerminalIntent,
  advanceRecurring,
} from "./claim.js";

// ── Fires: record / running / append / finalize / list / recover ─────────────
export {
  recordFire,
  createRunningFire,
  setFireJobId,
  appendFireTxKeys,
  finalizeFire,
  listFires,
  recoverFire,
} from "./fires.js";
export type { RecordFireInput, FireDep } from "./fires.js";

// ── Cronoton lifecycle: commit / read / find / list / edit / pause / resume / delete ─
export {
  commitCodexCronoton,
  getCodexCronoton,
  findCodexCronotonIdByServerResolver,
  listCodexCronotons,
  editCodexCronoton,
  pauseCodexCronoton,
  resumeCodexCronoton,
  deleteCodexCronoton,
} from "./cronoton.js";
export type { CommitCodexCronotonInput, EditCodexCronotonPatch } from "./cronoton.js";

// ── Manual-batch lifecycle: create / due-fetch / claim / cancel ──────────────
export {
  getManualBatch,
  getActiveManualBatchForCronoton,
  createManualBatch,
  fetchDueManualBatches,
  claimManualBatchFire,
  cancelManualBatch,
} from "./manual-batch.js";
export type { CreateManualBatchInput } from "./manual-batch.js";

// ── Fingerprint (Phase-1 pure helper, re-surfaced for Hub `store.ts` parity) ──
// The Hub exported `computeDefinitionFingerprint` FROM its store module; the
// store barrel is the single export site here (the Phase-1 server barrel drops
// its own direct fingerprint export in favor of this one to avoid a duplicate).
export { computeDefinitionFingerprint } from "../pure/fingerprint.js";

// ── Public observability: token toggle, by-token read, counts, health, projector ──
export {
  getCodexCronotonByPublicToken,
  setPublicObservable,
  getCronotonFireCounts,
  deriveCronotonHealth,
  toPublicCronotonView,
} from "./public.js";
export type {
  SetPublicObservableOpts,
  CronotonFireCounts,
  CronotonHealth,
  PublicCronotonView,
  PublicCronotonFireView,
  PublicCronotonFiresPage,
} from "./public.js";

// ── Chained-run step definitions: insert / list ──────────────────────────────
export { insertStep, listStepsForCronoton, getStepByIndex } from "./steps.js";
export type { InsertStepInput, CodexCronotonStepRow } from "./steps.js";

// ── Chained commit (parent + N steps + optional single-tx-first) ─────────────
export { commitChainedCronoton } from "./chain.js";
export type {
  CommitChainedCronotonInput,
  CommitChainStepInput,
  CommitChainSingleTxFirst,
} from "./chain.js";

// ── Chained runs + legs: create / read / leg lifecycle ────────────────────────
export {
  createRun,
  getRun,
  listRunLegs,
  listStrandedSubmittedLegs,
  listRunsForCronoton,
  insertRunLeg,
  claimLegForSubmit,
  releaseLegClaim,
  releaseExpiredLegClaims,
  markLegSubmitted,
  markLegConfirmed,
  markLegFailed,
  listInFlightRuns,
  advanceRunStep,
  markRunTerminal,
  bumpRunAttempt,
  touchRunDeadline,
} from "./runs.js";
export type { CreateRunInput, CodexCronotonRunRow, CodexCronotonRunLegRow } from "./runs.js";

// ── Step-to-step yield carry: upsert / read the per-run named-yield pool ─────
export { upsertYield, getYieldPool } from "./yields.js";
