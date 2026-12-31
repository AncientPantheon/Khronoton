/**
 * `runs-driver` tests — `driveRunOnce` + `advanceInFlightRunsOnce`, exercised
 * against a REAL in-memory better-sqlite3 DB (never a SQL-string mock),
 * mirroring `store/runs.test.ts`/`store/steps.test.ts`'s own `seedCronoton`
 * convention, plus a hand-built `ChainRuntime`/`KeyResolver` mock modeled on
 * `executor.test.ts`'s own fixtures (so `driveRunOnce`'s `submit-leg`
 * handling drives the REAL `executeCodexTransaction`, not a replaced one —
 * the only way to assert on `universalSignTransaction`/`client.submit` call
 * counts, which several cases below need).
 *
 * `driveRunOnce` loops internally until a pass makes no further store write
 * (see the module doc in `runs-driver.ts`), so a single call can carry a
 * freshly-created run all the way from "no legs yet" through "leg
 * submitted" — several cases below pin that multi-step-in-one-call behavior
 * directly.
 */
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installSchema } from "./schema.js";
import { insertStep } from "./store/steps.js";
import {
  claimLegForSubmit,
  createRun,
  getRun,
  insertRunLeg,
  listRunLegs,
  markLegSubmitted,
  markLegConfirmed,
  markLegFailed,
  advanceRunStep,
  bumpRunAttempt,
  releaseExpiredLegClaims,
  releaseLegClaim,
  setLegBatchId,
} from "./store/runs.js";
import { LegAlreadySubmittedError, RunAlreadyInFlightError, RunLegAlreadyExistsError } from "./store/errors.js";
import { getYieldPool, upsertYield } from "./store/yields.js";
import { YieldNotFoundError } from "./pure/yields.js";
import * as executorModule from "./executor.js";
import * as runAdvanceModule from "./pure/run-advance.js";
// Namespace import solely so `markLegBuilt` can be `vi.spyOn`'d (docs/work/
// khronoton-live-build-progress/design.md) — mirrors this file's existing
// `executorModule`/`runAdvanceModule` namespace-import-for-spying pattern,
// not a parallel reimplementation.
import * as runsStoreModule from "./store/runs.js";
import { AUTO_GAS_CEILING, CLAIM_LEASE_MS, DEFAULT_SUBMIT_CONCURRENCY, RUN_STEP_DEADLINE_MS } from "./seams.js";
import type { ChainClient, ChainRuntime, KeyResolver, OnAudit } from "./seams.js";
import { declareGasLimit } from "./pure/gas-declaration.js";

import {
  advanceInFlightRunsOnce,
  driveRunOnce,
  reconcileStrandedLegs,
  reconcileExpiredBatchLegs,
  PlannerNotRegisteredError,
} from "./runs-driver.js";
import type { RunsDriverCtx } from "./runs-driver.js";
import { getStepPlanner, registerStepPlanner } from "./planners/registry.js";
// Importing `evictPlanner` (rather than only `./planners/registry.js`)
// triggers evict.ts's own module-eval `registerStepPlanner("ouronet.aqp-evict",
// evictPlanner)` side effect for THIS test file — exactly as `server/index.ts`'s
// `export * from "./planners/evict.js"` line triggers it for a real consumer.
import { evictPlanner } from "./planners/evict.js";
// Same reasoning, same pattern, for `ouronet.aqp-unstall` — triggers
// unstall.ts's own `registerStepPlanner("ouronet.aqp-unstall", unstallPlanner)`
// side effect, so the end-to-end test below drives through the REAL planner,
// not a throwaway test stand-in.
import { unstallPlanner } from "./planners/unstall.js";
// Same reasoning, same pattern, for `ouronet.aqp-inject` — needed by the
// two-DIFFERENT-real-planners end-to-end test below (a confirmed HIGH
// cross-phase-review finding: no test anywhere drove a multi-step cronoton
// through two different real planners before).
import { injectPlanner } from "./planners/inject.js";
// Same reasoning, same pattern, for `ouronet.stoa-wrap` — needed by the
// real drain->wrap->inject yield-carry capstone test below (Wave 3's T5),
// so that test drives through the REAL registered planner, not a stand-in.
import { stoaWrapPlanner } from "./planners/stoa-wrap.js";

let db: Database.Database;

/** Raw-SQL-inserted `codex_cronotons` parent row, mirroring `store/runs.test.ts`'s own `seedCronoton` helper. */
function seedCronoton(id = "cc-1"): void {
  db.prepare(
    `INSERT INTO codex_cronotons
       (id, name, pact_code, config_json, gas_payer_json, signers_json,
        schedule_mode, schedule_config_json, status, next_fire_at, last_fire_at,
        created_at, modified_at, created_by, runtime_arg_keys)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    "n",
    "(code)",
    "{}",
    "{}",
    "[]",
    "every-n-minutes",
    JSON.stringify({ mode: "every-n-minutes", startDate: "2026-01-01T00:00:00.000Z", intervalMinutes: 60 }),
    "active",
    null,
    null,
    "t0",
    "t0",
    "op",
    null,
  );
}

const PUB_A = "aa".repeat(32);

/** A `mode:'single'` step whose definition the real executor can build/sign/submit without throwing. */
function insertSingleStep(codexCronotonId: string, stepIndex: number): void {
  insertStep(
    {
      codexCronotonId,
      stepIndex,
      mode: "single",
      pactCode: "(+ 1 1)",
      config: { chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: false, ttl: 600 },
      payload: {},
      gasPayer: { type: "gas-station", gasStationSignerKey: PUB_A },
      signers: [{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }],
    },
    { db },
  );
}

/** A `PlannedLeg`-shaped leg a registered test planner can return, mirroring `insertSingleStep`'s own leg shape. */
function makePlannedLeg(pactCode: string) {
  return {
    pactCode,
    config: { chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: false, ttl: 600 },
    payload: {},
    gasPayer: { type: "gas-station" as const, gasStationSignerKey: PUB_A },
    signers: [{ publicKey: PUB_A, capabilityMode: "pure" as const, capabilities: "" }],
  };
}

/** Same shape as {@link makePlannedLeg}, but `autoGasLimit: true` — drives the
 * Pythia batched-gas-sizing path (docs/work/pythia-simulate-batch-gas/
 * design.md) when `Config.pythiaSimulateBatchGas` is on and the resolved
 * client exposes `simulateBatch`. */
function makeAutoGasLeg(pactCode: string) {
  return {
    pactCode,
    config: { chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: true, ttl: 600 },
    payload: {},
    gasPayer: { type: "gas-station" as const, gasStationSignerKey: PUB_A },
    signers: [{ publicKey: PUB_A, capabilityMode: "pure" as const, capabilities: "" }],
  };
}

// ── mock ChainRuntime (modeled on executor.test.ts's own fixtures) ─────────
const dirtyRead = vi.fn();
const submit = vi.fn();
const listen = vi.fn();
const pollRequestKeys = vi.fn();
// Pythia batch-delivery surface (docs/work/pythia-batch-routing/design.md
// §4) — module-level, like every other client method above, so individual
// tests can attach (or deliberately omit) them from `currentClient` and
// assert on call counts either way.
const broadcast = vi.fn();
const openBatch = vi.fn();
const appendToBatch = vi.fn();
const finalizeBatch = vi.fn();
// Backs `reconcileExpiredBatchLegs`'s own tests below (docs/work/
// pythia-batch-recovery/design.md) — module-level like every other client
// method above, so individual tests can attach (or deliberately omit) it
// from `currentClient` and assert on call counts/arguments either way.
const getBatchStatus = vi.fn();
// Backs `reconcileStrandedLegs`'s mempool-membership second tier (docs/work/
// chainweb-330-stoa1-mempool-reaper/design.md) — module-level like every
// other client method above, so individual tests can attach (or
// deliberately omit) it from `currentClient` and assert on call
// counts/arguments either way.
const mempoolMember = vi.fn();
/** A `ChainClient` exposing the full Pythia batch-delivery surface alongside the base methods — `hasPythiaBatchCapability` requires both `openBatch` and `broadcast`. */
function makePythiaCapableClient(): ChainClient {
  return { dirtyRead, submit, listen, broadcast, openBatch, appendToBatch, finalizeBatch };
}
// `ChainClient.preflightRead`/`simulateBatch` — module-level, like every
// other client method above, backing the Pythia batched-gas-sizing tests
// (docs/work/pythia-simulate-batch-gas/design.md) below.
const preflightRead = vi.fn();
const simulateBatch = vi.fn();
/** A `ChainClient` exposing the full Pythia batch-delivery surface PLUS the batched gas-simulation surface (`simulateBatch`) and the per-leg AUTO-gas preflight (`preflightRead`) — `hasPythiaSimulateCapability` requires `simulateBatch`; an AUTO-gas leg's per-leg fallback path requires `preflightRead`. */
function makePythiaSimulateCapableClient(): ChainClient {
  return { ...makePythiaCapableClient(), preflightRead, simulateBatch };
}
let currentClient: ChainClient;
const createClient = vi.fn((..._a: unknown[]) => currentClient);
const universalSignTransaction = vi.fn();
const isSignedTransaction = vi.fn(() => true);
const getPactUrl = vi.fn((c: string) => `https://node/${c}`);
const calculateAutoGasLimit = vi.fn((g: number) => g * 2);
const anuToStoa = vi.fn((a: number) => a / 1e12);
const gasMeta = vi.fn(() => ({ creationTime: 1000, gasPrice: 0.001 }));

/** Every `setMeta({ gasLimit, ... })` call across every fake builder this file
 * creates — reset in `beforeEach` below. Lets the Pythia batched-gas-sizing
 * tests (cases (m)/(q)) assert on the ACTUAL calibrated gas limit each
 * AUTO-gas leg's rebuild used, the same way `executor.test.ts`'s own
 * `builderCalls` tracker does, without needing this file's fixed-hash
 * `createTransaction()` return value to vary per leg. */
let setMetaGasLimits: number[] = [];

function makeFakeBuilder() {
  const builder: Record<string, unknown> = {};
  builder.setMeta = (meta: { gasLimit: number }) => {
    setMetaGasLimits.push(meta.gasLimit);
    return builder;
  };
  builder.setNetworkId = () => builder;
  builder.addData = () => builder;
  builder.addSigner = () => builder;
  builder.createTransaction = () => ({ cmd: "{}", hash: "SIGNED-HASH", sigs: [] });
  return builder;
}
const fakePactBuilder = {
  get builder() {
    return { execution: () => makeFakeBuilder() };
  },
};

function makeRuntime(): ChainRuntime {
  return {
    Pact: fakePactBuilder,
    createClient,
    isSignedTransaction,
    universalSignTransaction,
    calculateAutoGasLimit,
    anuToStoa,
    gasMeta,
    getPactUrl,
    networkId: "stoa",
    namespace: "ouronet-ns",
    gasStationAccount: "c:GASSTATION",
  };
}

const getKeyPairByPublicKey = vi.fn();
const listCodexPubs = vi.fn(async () => new Set<string>());
function makeResolver(): KeyResolver {
  return { getKeyPairByPublicKey, listCodexPubs };
}

function makeCtx(over: Partial<RunsDriverCtx> = {}): RunsDriverCtx {
  return {
    db,
    runtime: makeRuntime(),
    resolver: makeResolver(),
    onAudit: vi.fn() as OnAudit,
    ...over,
  };
}

const NOW = new Date("2026-06-08T12:00:00.000Z");

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  installSchema(db);
  seedCronoton();

  vi.clearAllMocks();
  executorModule.__clearCeilingCacheForTests();
  setMetaGasLimits = [];
  currentClient = { dirtyRead, submit, listen };
  universalSignTransaction.mockResolvedValue({ cmd: "{}", hash: "SIGNED-HASH", sigs: [{ sig: "x" }] });
  isSignedTransaction.mockReturnValue(true);
  getKeyPairByPublicKey.mockResolvedValue({ publicKey: PUB_A, privateKey: "deadbeef", seedType: "koala" });
  dirtyRead.mockResolvedValue({ result: { status: "success", data: "OK" }, gas: 100 });
  submit.mockResolvedValue({ requestKey: "RK-1" });
  listen.mockResolvedValue({ result: { status: "success" }, reqKey: "RK-1" });
  // Default: every cmd is "delivered" with a distinct synthetic key, matching
  // the real PythiaBroadcastResult shape (docs/work/pythia-batch-routing/
  // design.md §4/addendum §B) — a test wanting a null/excludedByGas entry
  // overrides this per-test rather than relying on the shared default.
  broadcast.mockImplementation(async (cmds: unknown[]) => ({
    chainId: 0,
    requestKeys: cmds.map((_c, i) => `BROADCAST-RK-${i}`),
    excludedByGas: [],
    perSource: [],
  }));
  openBatch.mockResolvedValue({ batchId: "BATCH-1", chainId: "0" });
  appendToBatch.mockResolvedValue(undefined);
  finalizeBatch.mockResolvedValue({ total: 0 });
});

afterEach(() => {
  db.close();
  vi.restoreAllMocks(); // restores executeCodexTransaction when a test vi.spyOn's it
});

describe("driveRunOnce — a freshly created run's step 0 is planned AND submitted in one call", () => {
  it("builds leg 0 (replan-step) then submits it (submit-leg), ending with a submitted leg carrying a request_key", async () => {
    insertSingleStep("cc-1", 0);
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    await driveRunOnce(runId, NOW, makeCtx());

    const legs = listRunLegs(runId, { db });
    expect(legs).toHaveLength(1);
    expect(legs[0].status).toBe("submitted");
    expect(legs[0].request_key).toBe("RK-1");
    expect(legs[0].chain_id).toBe("0");

    expect(universalSignTransaction).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);

    const run = getRun(runId, { db });
    expect(run!.step_index).toBe(0);
    // `makeCtx()` passes no `runStepDeadlineMs` override, so the deadline is
    // fully determined: NOW + the default RUN_STEP_DEADLINE_MS, not just
    // "some non-null value" — pins the actual computeStepDeadline arithmetic.
    expect(run!.deadline_at).toBe(new Date(NOW.getTime() + RUN_STEP_DEADLINE_MS).toISOString());
  });

  it("(r) stamps built_at on the leg, coincident with (and no later than) submitted_at — handleSubmitLeg's monolithic build+submit path (docs/work/khronoton-live-build-progress/design.md)", async () => {
    insertSingleStep("cc-1", 0);
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    await driveRunOnce(runId, NOW, makeCtx());

    const legs = listRunLegs(runId, { db });
    expect(legs).toHaveLength(1);
    expect(legs[0].status).toBe("submitted");
    expect(legs[0].built_at).not.toBeNull();
    expect(legs[0].submitted_at).not.toBeNull();
    expect(legs[0].built_at! <= legs[0].submitted_at!).toBe(true);
  });
});

describe("driveRunOnce — concurrency fix (Phase 5): two callers racing the SAME pending leg never both submit", () => {
  it("only the first of two concurrent driveRunOnce calls on the same run actually calls submit — the second backs off via the lost claim", async () => {
    insertSingleStep("cc-1", 0);
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    // Pre-staged `pending` leg, bypassing the replan phase entirely — isolates
    // the SUBMIT race this fix closes (claimLegForSubmit, called synchronously
    // inside handleSubmitLeg before any `await`), not the (already-tested)
    // replan phase.
    insertRunLeg(
      {
        runId,
        stepIndex: 0,
        legIndex: 0,
        definitionJson: JSON.stringify({
          pactCode: "(+ 1 1)",
          config: { chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: false, ttl: 600 },
          payload: {},
          gasPayer: { type: "gas-station", gasStationSignerKey: PUB_A },
          signers: [{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }],
        }),
      },
      { db },
    );

    // Two concurrent drives of the SAME run — previously (before this fix)
    // both would have reached `executeCodexTransaction(..., "submit", ...)`
    // for the identical leg; this deliberately mirrors `executeNow`'s new
    // chained-row branch racing the background loop's own
    // `advanceInFlightRunsOnce` sweep (the real-world scenario this fix
    // closes), simulated here as two direct `driveRunOnce` callers rather
    // than standing up the full HTTP handler + loop.
    //
    // JS's run-to-first-`await` semantics guarantee the FIRST call's
    // synchronous claim (inside `handleSubmitLeg`, before `driveRunOnce`
    // ever yields) completes before the SECOND call's own synchronous
    // prefix runs — proving the claim, not timing luck, is what prevents
    // the double-submit (there is no `await` anywhere between either call's
    // entry and its own claim attempt).
    const p1 = driveRunOnce(runId, NOW, makeCtx());
    const p2 = driveRunOnce(runId, NOW, makeCtx());
    await Promise.all([p1, p2]);

    // Exactly ONE real chain submission happened — never two.
    expect(submit).toHaveBeenCalledTimes(1);
    expect(universalSignTransaction).toHaveBeenCalledTimes(1);

    const [leg] = listRunLegs(runId, { db });
    expect(leg.status).toBe("submitted");
    expect(leg.request_key).toBe("RK-1");
  });

  it("a losing claimant's driveRunOnce call still resolves cleanly (no thrown error, no double RunLegAlreadyExistsError-style exception)", async () => {
    insertSingleStep("cc-1", 0);
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    insertRunLeg(
      {
        runId,
        stepIndex: 0,
        legIndex: 0,
        definitionJson: JSON.stringify({
          pactCode: "(+ 1 1)",
          config: { chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: false, ttl: 600 },
          payload: {},
          gasPayer: { type: "gas-station", gasStationSignerKey: PUB_A },
          signers: [{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }],
        }),
      },
      { db },
    );

    await expect(
      Promise.all([driveRunOnce(runId, NOW, makeCtx()), driveRunOnce(runId, NOW, makeCtx())]),
    ).resolves.toBeDefined();
  });
});

describe("driveRunOnce — poll landing a success advances the barrier in the same call", () => {
  it("flips a submitted leg to confirmed and, being the last step, marks the run succeeded", async () => {
    insertSingleStep("cc-1", 0);
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    const legId = insertRunLeg(
      { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify({ pactCode: "(+ 1 1)" }) },
      { db },
    );
    markLegSubmitted(legId, { requestKey: "RK-SEED", chainId: "0" }, { db });

    pollRequestKeys.mockResolvedValue({ "RK-SEED": { result: { status: "success" } } });
    currentClient = { dirtyRead, submit, listen, pollRequestKeys };

    await driveRunOnce(runId, NOW, makeCtx());

    const [leg] = listRunLegs(runId, { db });
    expect(leg.status).toBe("confirmed");
    expect(getRun(runId, { db })!.status).toBe("succeeded");
    // The already-submitted leg must never be re-submitted.
    expect(submit).not.toHaveBeenCalled();
  });
});

describe("driveRunOnce — poll landing a failure fails the run (single-mode has no re-plan)", () => {
  it("flips the leg to failed and, since canReplan is false for mode:'single', fails the run in the same call — no second leg inserted", async () => {
    insertSingleStep("cc-1", 0);
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    const legId = insertRunLeg(
      { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify({ pactCode: "(+ 1 1)" }) },
      { db },
    );
    markLegSubmitted(legId, { requestKey: "RK-SEED", chainId: "0" }, { db });

    pollRequestKeys.mockResolvedValue({
      "RK-SEED": { result: { status: "failure", error: { message: "chain rejected" } } },
    });
    currentClient = { dirtyRead, submit, listen, pollRequestKeys };

    const onAudit = vi.fn();
    await driveRunOnce(runId, NOW, makeCtx({ onAudit }));

    const legs = listRunLegs(runId, { db });
    expect(legs).toHaveLength(1);
    expect(legs[0].status).toBe("failed");
    expect(getRun(runId, { db })!.status).toBe("failed");
    expect(onAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "codex_cronoton_run.failed", result: "failure" }),
    );
  });
});

describe("driveRunOnce — a submit failure leaves the leg pending and is retried on the NEXT pass, not this one", () => {
  it("first call: ok:false leaves the leg pending and audits a failure; second call: the same pending leg is re-submitted (executor called again)", async () => {
    insertSingleStep("cc-1", 0);
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    const executeSpy = vi
      .spyOn(executorModule, "executeCodexTransaction")
      .mockResolvedValue({ ok: false, mode: "submit", error: "preflight rejected" } as never);

    const onAudit = vi.fn();
    const ctx = makeCtx({ onAudit });

    await driveRunOnce(runId, NOW, ctx);

    let legs = listRunLegs(runId, { db });
    expect(legs).toHaveLength(1);
    expect(legs[0].status).toBe("pending");
    expect(legs[0].request_key).toBeNull();
    expect(onAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "codex_cronoton_run_leg.submit_failed", result: "failure" }),
    );
    expect(executeSpy).toHaveBeenCalledTimes(1);

    // Mock deliberately NOT reset — still returns ok:false, proving the
    // second pass genuinely retries rather than the test accidentally
    // observing a fresh success.
    await driveRunOnce(runId, NOW, ctx);

    legs = listRunLegs(runId, { db });
    expect(legs).toHaveLength(1); // still the same single leg, never duplicated
    expect(legs[0].status).toBe("pending");
    expect(executeSpy).toHaveBeenCalledTimes(2);
    expect(executeSpy.mock.calls[1][0]).toEqual(executeSpy.mock.calls[0][0]); // same definition
  });
});

describe("driveRunOnce — a passed barrier deadline fails the run (independent of leg-failure)", () => {
  it("flips the run straight to failed when now is past deadline_at, even though the leg itself never failed", async () => {
    insertSingleStep("cc-1", 0);
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    const legId = insertRunLeg(
      { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify({ pactCode: "(+ 1 1)" }) },
      { db },
    );
    markLegSubmitted(legId, { requestKey: "RK-SEED", chainId: "0" }, { db });
    advanceRunStep(runId, { fromStepIndex: 0, toStepIndex: 0, deadlineAt: "2020-01-01T00:00:00.000Z" }, { db });

    await driveRunOnce(runId, NOW, makeCtx());

    const legs = listRunLegs(runId, { db });
    expect(legs).toHaveLength(1);
    expect(legs[0].status).toBe("submitted"); // the leg itself was never touched
    expect(getRun(runId, { db })!.status).toBe("failed");
  });
});

describe("driveRunOnce — mode:'planner' routes through the real registry", () => {
  it("throws PlannerNotRegisteredError rather than building a leg from a step with no pact_code", async () => {
    insertStep(
      { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "test-planner" },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    await expect(driveRunOnce(runId, NOW, makeCtx())).rejects.toThrow(PlannerNotRegisteredError);
  });

  it("a registered planner returning 2 legs ends with exactly 2 submitted legs, both signed and submitted", async () => {
    registerStepPlanner("rd-test-returns-n", async () => [
      makePlannedLeg("(+ 1 1)"),
      makePlannedLeg("(+ 2 2)"),
    ]);
    insertStep(
      { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "rd-test-returns-n" },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    await driveRunOnce(runId, NOW, makeCtx());

    const legs = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
    expect(legs).toHaveLength(2);
    expect(legs[0].leg_index).toBe(0);
    expect(legs[0].status).toBe("submitted");
    expect(legs[1].leg_index).toBe(1);
    expect(legs[1].status).toBe("submitted");
    expect(universalSignTransaction).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("a registered planner returning zero legs on the ONLY step is treated like a cleared barrier — run succeeds with no legs ever inserted", async () => {
    registerStepPlanner("rd-test-returns-zero", async () => []);
    insertStep(
      { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "rd-test-returns-zero" },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    await driveRunOnce(runId, NOW, makeCtx());

    expect(getRun(runId, { db })!.status).toBe("succeeded");
    expect(listRunLegs(runId, { db })).toHaveLength(0);
  });

  it("the same zero-legs planner on a 2-step run advances step_index to 1 (not terminal), leaving zero legs for step 0", async () => {
    registerStepPlanner("rd-test-returns-zero", async () => []);
    insertStep(
      { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "rd-test-returns-zero" },
      { db },
    );
    insertSingleStep("cc-1", 1);
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 2 }, { db });

    await driveRunOnce(runId, NOW, makeCtx());

    const run = getRun(runId, { db });
    expect(run!.step_index).toBe(1);
    expect(run!.status).not.toBe("succeeded");
    expect(run!.status).not.toBe("failed");
    expect(listRunLegs(runId, { db }).filter((l) => l.step_index === 0)).toHaveLength(0);
  });

  it("the registered planner receives the exact step row and a ctx carrying runtime/resolver/config", async () => {
    const plannerSpy = vi.fn(async () => []);
    registerStepPlanner("rd-test-returns-n", plannerSpy);
    insertStep(
      { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "rd-test-returns-n" },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    const configOverride = { maxReplanAttempts: 7 };
    await driveRunOnce(runId, NOW, makeCtx({ config: configOverride }));

    expect(plannerSpy).toHaveBeenCalledWith(
      expect.objectContaining({ planner_name: "rd-test-returns-n" }),
      expect.objectContaining({
        runtime: expect.anything(),
        resolver: expect.anything(),
        config: configOverride,
      }),
    );
  });
});

describe("driveRunOnce — reference tags (docs/work/pythia-batch-routing)", () => {
  it("a registered planner's fan-out legs each get a reference_tag of cronoton-<cronotonId>-run-<runId>-tx-<legIndex>, so Pythia's expiredUndelivered batch-status entries can later be mapped back to the exact leg", async () => {
    registerStepPlanner("rd-test-returns-n-reftag", async () => [
      makePlannedLeg("(+ 1 1)"),
      makePlannedLeg("(+ 2 2)"),
      makePlannedLeg("(+ 3 3)"),
    ]);
    insertStep(
      { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "rd-test-returns-n-reftag" },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    await driveRunOnce(runId, NOW, makeCtx());

    const run = getRun(runId, { db })!;
    const legs = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
    expect(legs).toHaveLength(3);
    for (const leg of legs) {
      expect(leg.reference_tag).toBe(`cronoton-${run.codex_cronoton_id}-run-${run.id}-tx-${leg.leg_index}`);
    }
  });

  it("a mode:'single' step's one leg still has reference_tag === null (the fan-out-only tag format never applies to the single-leg path)", async () => {
    insertSingleStep("cc-1", 0);
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    await driveRunOnce(runId, NOW, makeCtx());

    const legs = listRunLegs(runId, { db });
    expect(legs).toHaveLength(1);
    expect(legs[0].reference_tag).toBeNull();
  });
});

describe("driveRunOnce — generation-scoped re-plan after a genuine leg failure", () => {
  it("a leg fails, genuinely re-plans into a NEW leg generation (different leg_index, attempt bumped), and the run still reaches succeeded despite the old failed leg remaining in the table", async () => {
    const plannerSpy = vi
      .fn()
      .mockResolvedValueOnce([makePlannedLeg("(+ 1 1)")])
      .mockResolvedValueOnce([makePlannedLeg("(+ 2 2)")]);
    registerStepPlanner("rd-test-replan-ok", plannerSpy);
    insertStep(
      { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "rd-test-replan-ok" },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    const ctx = makeCtx({ config: { maxReplanAttempts: 3 } });

    // Pass 1: no pollRequestKeys wired on currentClient yet, so the internal
    // loop plans leg 0 (planner call #1) and submits it, then stops (a poll
    // that lands nothing new makes no progress).
    submit.mockResolvedValueOnce({ requestKey: "RK-1" }).mockResolvedValueOnce({ requestKey: "RK-2" });
    await driveRunOnce(runId, NOW, ctx);

    let legs = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
    expect(legs).toHaveLength(1);
    expect(legs[0].leg_index).toBe(0);
    expect(legs[0].status).toBe("submitted");
    expect(plannerSpy).toHaveBeenCalledTimes(1);

    // Pass 2: wire pollRequestKeys to fail leg 0's request key but succeed
    // leg 1's (the NEW generation's) request key — keyed by request key
    // string, not call order, so this is robust regardless of how many
    // internal loop iterations each real pass takes.
    pollRequestKeys.mockImplementation(async (keys: string[]) => {
      const out: Record<string, { result: { status: string; error?: { message: string } } }> = {};
      for (const k of keys) {
        out[k] =
          k === "RK-1"
            ? { result: { status: "failure", error: { message: "chain rejected" } } }
            : { result: { status: "success" } };
      }
      return out;
    });
    currentClient = { dirtyRead, submit, listen, pollRequestKeys };

    await driveRunOnce(runId, NOW, ctx);

    legs = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
    expect(legs).toHaveLength(2);
    expect(legs[0].leg_index).toBe(0);
    expect(legs[0].status).toBe("failed");
    expect(legs[0].attempt).toBe(0);
    expect(legs[1].leg_index).toBe(1);
    expect(legs[1].status).toBe("confirmed");
    expect(legs[1].attempt).toBe(1);
    expect(plannerSpy).toHaveBeenCalledTimes(2);

    const run = getRun(runId, { db });
    expect(run!.attempt).toBe(1);
    expect(run!.status).toBe("succeeded");
  });

  it("the same scenario repeated until maxReplanAttempts is exhausted ends in a real fail-run, not an infinite loop or a thrown RunLegAlreadyExistsError", async () => {
    let plannerCalls = 0;
    const plannerSpy = vi.fn(async () => {
      plannerCalls += 1;
      return [makePlannedLeg(`(+ ${plannerCalls} ${plannerCalls})`)];
    });
    registerStepPlanner("rd-test-replan-exhaust", plannerSpy);
    insertStep(
      { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "rd-test-replan-exhaust" },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    const ctx = makeCtx({ config: { maxReplanAttempts: 1 } });

    // Every submitted leg's poll reports failure, no matter its request key —
    // every attempt genuinely fails, forcing maxReplanAttempts to exhaust.
    pollRequestKeys.mockResolvedValue({
      "RK-1": { result: { status: "failure", error: { message: "chain rejected" } } },
    });
    currentClient = { dirtyRead, submit, listen, pollRequestKeys };

    // Pass 1: plans + submits leg 0 (planner call #1), no poll progress yet
    // (pollRequestKeys IS wired this time, but nothing was submitted before
    // this pass's own submit — the internal loop still polls once more
    // within this same call, landing the failure and re-planning immediately).
    await expect(driveRunOnce(runId, NOW, ctx)).resolves.toBeUndefined();

    const legs = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
    // Never a thrown RunLegAlreadyExistsError, and every generation landed at
    // a distinct leg_index.
    const legIndexes = legs.map((l) => l.leg_index);
    expect(new Set(legIndexes).size).toBe(legIndexes.length);

    const run = getRun(runId, { db });
    expect(run!.status).toBe("failed");
    expect(run!.attempt).toBe(1);
    // With maxReplanAttempts:1, replanOrFail's `run.attempt < policy.maxReplanAttempts`
    // guard permits exactly ONE replan (attempt 0 -> 1) before the second
    // failure exhausts it — exactly 2 planner calls, not "2 or more". A
    // guard off-by-one (e.g. `<=` instead of `<`) would let a 3rd planner
    // call through and still satisfy a looser `>= 2` assertion.
    expect(plannerSpy.mock.calls.length).toBe(2);
  });
});

describe("driveRunOnce — end-to-end with the real registered ouronet.aqp-evict planner", () => {
  /** A `mode:'planner'` step wired to the REAL `ouronet.aqp-evict` planner — mirrors `insertSingleStep`'s own leg-shape fixtures, since `evictPlanner` reads `signers_json`/`gas_payer_json`/`config_json` off this same step row. */
  function insertEvictStep(fvtId: string, patronAccount: string): void {
    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 0,
        mode: "planner",
        plannerName: "ouronet.aqp-evict",
        plannerParams: { fvtId, patronAccount, executor: "Ѻ.executor-e2e" },
        config: { chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: false, ttl: 600 },
        payload: {},
        gasPayer: { type: "gas-station", gasStationSignerKey: PUB_A },
        signers: [{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }],
      },
      { db },
    );
  }

  it("the name 'ouronet.aqp-evict' resolves to the exact evictPlanner function imported above — proving this file's import triggered the real self-registration, not a test stand-in", () => {
    expect(getStepPlanner("ouronet.aqp-evict")).toBe(evictPlanner);
  });

  it("a single-entry plan under the gas ceiling drives through handleReplanStep -> submit-leg and ends with exactly one submitted leg built from CC_FullEvictRewards", async () => {
    insertEvictStep("fvt-e2e", "k:patron-e2e");
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    dirtyRead
      .mockResolvedValueOnce({
        result: {
          status: "success",
          data: [{ beneficiary: "k:ben-1", "score-entity-type": { int: 1 }, "score-entity-id": "se-1", "reward-dptf-id": "dptf-1" }],
        },
      })
      // Under AUTO_GAS_CEILING (2_000_000) — the full-evict probe succeeds.
      .mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 50_000 });

    await driveRunOnce(runId, NOW, makeCtx());

    const legs = listRunLegs(runId, { db });
    expect(legs).toHaveLength(1);
    expect(legs[0].status).toBe("submitted");
    const definition = JSON.parse(legs[0].definition_json) as {
      pactCode: string;
      payload: Record<string, unknown>;
    };
    // fvtId/patronAccount/executor flow through `payload` (env-data), never
    // string-concatenated into `pactCode` itself — see planners/evict.ts.
    expect(definition.pactCode).toContain("CC_FullEvictRewards");
    expect(definition.pactCode).not.toContain("fvt-e2e");
    expect(definition.payload).toEqual({
      patron: "k:patron-e2e",
      executor: "Ѻ.executor-e2e",
      "fvt-id": "fvt-e2e",
    });
  });

  it("a 3-entry plan whose full-evict probe reports gas over the ceiling fans out to 3 submitted legs, then confirms and clears the barrier once polled", async () => {
    insertEvictStep("fvt-e2e-3", "k:patron-e2e-3");
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    const plan = [
      { beneficiary: "k:ben-1", "score-entity-type": { int: 1 }, "score-entity-id": "se-1", "reward-dptf-id": "dptf-1" },
      { beneficiary: "k:ben-2", "score-entity-type": { int: 3 }, "score-entity-id": "se-2", "reward-dptf-id": "dptf-2" },
      { beneficiary: "k:ben-3", "score-entity-type": { int: 1 }, "score-entity-id": "se-3", "reward-dptf-id": "dptf-3" },
    ];
    // The UNWRAPPED expectation each leg's payload must carry — proves
    // normalization actually strips the `{int:n}` wrapper, matching
    // evict.test.ts's own equivalent fixture.
    const expectedScoreEntityType = [1, 3, 1];
    dirtyRead
      .mockResolvedValueOnce({ result: { status: "success", data: plan } })
      // Over AUTO_GAS_CEILING (2_000_000) — triggers runSimulate's own
      // gasUsed > ceiling "refuse unmineable" branch, the fan-out signal.
      .mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 3_000_000 });

    await driveRunOnce(runId, NOW, makeCtx());

    let legs = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
    expect(legs).toHaveLength(3);
    legs.forEach((leg, i) => {
      expect(leg.status).toBe("submitted");
      const definition = JSON.parse(leg.definition_json) as {
        pactCode: string;
        payload: Record<string, unknown>;
      };
      // Per-leg values flow through `payload` (env-data), never
      // string-concatenated into `pactCode` — see planners/evict.ts.
      expect(definition.pactCode).toContain("C_EvictSingleReward");
      expect(definition.pactCode).not.toContain(plan[i].beneficiary);
      expect(definition.payload).toEqual({
        patron: "k:patron-e2e-3",
        executor: "Ѻ.executor-e2e",
        "fvt-id": "fvt-e2e-3",
        beneficiary: plan[i].beneficiary,
        "score-entity-type": expectedScoreEntityType[i],
        "score-entity-id": plan[i]["score-entity-id"],
        "reward-dptf-id": plan[i]["reward-dptf-id"],
      });
    });
    // 4, not 3: the planner's own `full-evict` simulate probe signs too, on
    // top of the 3 real `submit`-mode signs — only `client.submit` itself
    // (the actual chain broadcast) is 3. The plan-read (`URHC_BuildEvictPlans`)
    // does NOT sign at all anymore: it goes through `dirtyReadPlan` (an
    // unsigned, zero-signer `dirtyRead`), not `executeCodexTransaction`/
    // `signTransaction` — see docs/work/aqp-planners-talos-routing/design.md.
    expect(universalSignTransaction).toHaveBeenCalledTimes(4);
    expect(submit).toHaveBeenCalledTimes(3);

    // Poll all three as landed, then one more pass clears the barrier —
    // matching this file's existing poll-then-advance test pattern.
    pollRequestKeys.mockResolvedValue({ "RK-1": { result: { status: "success" } } });
    currentClient = { dirtyRead, submit, listen, pollRequestKeys };

    await driveRunOnce(runId, NOW, makeCtx());

    legs = listRunLegs(runId, { db });
    expect(legs.every((l) => l.status === "confirmed")).toBe(true);
    expect(getRun(runId, { db })!.status).toBe("succeeded");
  });

  it("a genuine (non-gas) full-evict probe failure propagates through the REAL evictPlanner all the way to advanceInFlightRunsOnce's erroredIds, never silently treated as 'needs splitting'", async () => {
    insertEvictStep("fvt-e2e-fail", "k:patron-e2e-fail");
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    dirtyRead
      .mockResolvedValueOnce({
        result: {
          status: "success",
          data: [{ beneficiary: "k:ben-1", "score-entity-type": { int: 1 }, "score-entity-id": "se-1", "reward-dptf-id": "dptf-1" }],
        },
      })
      // A genuine chain-level/Pact-execution failure — no numeric `gasUsed`
      // on this result, so `evictPlanner` must rethrow, not fan out.
      .mockResolvedValueOnce({ result: { status: "failure", error: { message: "some other real Pact error" } } });

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await advanceInFlightRunsOnce(NOW, makeCtx());

    expect(result.erroredIds).toEqual([runId]);
    expect(result.drivenIds).toEqual([]);
    expect(consoleError).toHaveBeenCalled();
    expect(listRunLegs(runId, { db })).toHaveLength(0);
    expect(submit).not.toHaveBeenCalled();
  });
});

describe("driveRunOnce — a 2-step run chains TWO DIFFERENT real registered planners end-to-end (regression test for a confirmed HIGH tests-coverage finding: no test anywhere drove a multi-step cronoton through two different real planners before)", () => {
  it("step 0 (ouronet.aqp-evict) and step 1 (ouronet.aqp-inject) each plan/build/submit/confirm their own leg in the correct sequence, and the run only succeeds once BOTH steps' barriers clear", async () => {
    expect(getStepPlanner("ouronet.aqp-inject")).toBe(injectPlanner);

    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 0,
        mode: "planner",
        plannerName: "ouronet.aqp-evict",
        plannerParams: { fvtId: "fvt-chain", patronAccount: "k:patron-chain", executor: "Ѻ.executor-chain-evict" },
        config: { chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: false, ttl: 600 },
        payload: {},
        gasPayer: { type: "gas-station", gasStationSignerKey: PUB_A },
        signers: [{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }],
      },
      { db },
    );
    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 1,
        mode: "planner",
        plannerName: "ouronet.aqp-inject",
        plannerParams: { fvtId: "fvt-chain", patronAccount: "k:patron-chain", executor: "Ѻ.executor-chain", rewardDptfId: "dptf-chain", amount: "5.0" },
        config: { chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: false, ttl: 600 },
        payload: {},
        gasPayer: { type: "gas-station", gasStationSignerKey: PUB_A },
        signers: [{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }],
      },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 2 }, { db });

    // Pass 1 — step 0 (evict): plan-read (one entry) then the full-evict
    // probe succeeds comfortably under the gas ceiling -> exactly one leg,
    // submitted. Step 1 (inject) never starts: the barrier isn't cleared yet.
    dirtyRead
      .mockResolvedValueOnce({
        result: {
          status: "success",
          data: [{ beneficiary: "k:ben-chain", "score-entity-type": { int: 1 }, "score-entity-id": "se-chain", "reward-dptf-id": "dptf-1" }],
        },
      })
      .mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 50_000 });

    await driveRunOnce(runId, NOW, makeCtx());

    let legs = listRunLegs(runId, { db }).sort((a, b) => a.step_index - b.step_index);
    expect(legs).toHaveLength(1);
    expect(legs[0].step_index).toBe(0);
    expect(legs[0].status).toBe("submitted");
    expect(getRun(runId, { db })!.step_index).toBe(0);

    // Pass 2 — polling confirms step 0's leg, clearing its barrier and
    // advancing to step 1, whose planner (inject) runs its own (post-V80)
    // single `C_Inject` probe (succeeds) and submits its own leg — and
    // since `pollRequestKeys` is ALREADY mocked to report success before
    // this call starts, `driveRunOnce`'s own internal "drive as far as it
    // will synchronously go" loop keeps going: it polls step 1's
    // just-submitted leg too, confirms it, and — step 1 being the LAST
    // step — the run succeeds, ALL within this one call.
    pollRequestKeys.mockResolvedValue({ "RK-1": { result: { status: "success" } } });
    currentClient = { dirtyRead, submit, listen, pollRequestKeys };
    dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 50_000 });

    await driveRunOnce(runId, NOW, makeCtx());

    legs = listRunLegs(runId, { db }).sort((a, b) => a.step_index - b.step_index);
    expect(legs).toHaveLength(2);
    expect(legs[0].step_index).toBe(0);
    expect(legs[0].status).toBe("confirmed");
    expect(legs[1].step_index).toBe(1);
    expect(legs[1].status).toBe("confirmed");
    const injectDef = JSON.parse(legs[1].definition_json) as { pactCode: string; payload: Record<string, unknown> };
    expect(injectDef.pactCode).toContain("C_Inject");
    // See khronoton-builtins-integration.test.ts for why this pairs with a
    // .not.toContain("CC_Inject") — plain .toContain is substring-ambiguous
    // against the pre-V80 entrypoint name; the authoritative exact-string
    // regression guard lives in inject.test.ts.
    expect(injectDef.pactCode).not.toContain("CC_Inject");
    expect(injectDef.payload).toEqual({
      patron: "k:patron-chain",
      executor: "Ѻ.executor-chain",
      "fvt-id": "fvt-chain",
      "reward-dptf-id": "dptf-chain",
      amount: "5.0",
    });
    expect(getRun(runId, { db })!.step_index).toBe(1);
    expect(getRun(runId, { db })!.status).toBe("succeeded");
  });
});

describe("driveRunOnce — end-to-end: ouronet.aqp-unstall fans out, one batch fails, and the REAL planner's re-plan uses a fresh leg generation", () => {
  /** A `mode:'planner'` step row wired to the REAL `ouronet.aqp-unstall` planner — mirrors `insertEvictStep`'s own leg-shape fixtures, since `unstallPlanner` reads `signers_json`/`gas_payer_json`/`config_json`/`planner_params_json` off this same step row. */
  function insertUnstallStep(fvtId: string, patronAccount: string, rewardDptfId: string): void {
    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 0,
        mode: "planner",
        plannerName: "ouronet.aqp-unstall",
        plannerParams: { fvtId, patronAccount, rewardDptfId },
        config: { chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: false, ttl: 600 },
        payload: {},
        gasPayer: { type: "gas-station", gasStationSignerKey: PUB_A },
        signers: [{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }],
      },
      { db },
    );
  }

  it("a 4-user stale list fans out into 2 batches, one batch's leg fails, the REAL unstallPlanner re-plans with a fresh leg generation for just the failed batch's users, and the run succeeds", async () => {
    expect(getStepPlanner("ouronet.aqp-unstall")).toBe(unstallPlanner); // this file's import triggered the real self-registration, not a test stand-in

    insertUnstallStep("fvt-unstall-e2e", "k:patron-unstall-e2e", "dptf-unstall-e2e");
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    // `getBlockGasLimit`, NOT `ctx.config.autoGasCeiling`, is what decouples
    // the EXECUTOR's own per-probe refusal ceiling (`executor.ts`'s
    // `resolveCeiling`, which DOES consult it) from `unstallPlanner`'s own
    // split-sizing ceiling (`ctx.config?.autoGasCeiling ?? AUTO_GAS_CEILING` —
    // design.md §B's explicitly-scoped-down static ceiling, which never
    // consults it). Without this, a 4-item sample probed over
    // AUTO_GAS_CEILING would be REFUSED by the executor itself before
    // `measureSize` ever got to MODEL a multi-batch split (the whole 4-user
    // selection IS the sample when n <= split-plan.ts's SAMPLE_SIZE of 64 —
    // a refused sample is `measureSize`'s own "could not be simulated"
    // failure, not a split signal). A real, live chain client reporting a
    // high block gas limit while this planner still deliberately plans
    // against the lower static ceiling is exactly the asymmetry design.md
    // §B documents.
    const getBlockGasLimit = vi.fn(async () => 10_000_000);
    currentClient = { dirtyRead, submit, listen, getBlockGasLimit };

    // Stale read: 4 users. splitPlan's sizing probes: one item (400_000 gas),
    // then the WHOLE 4-item selection as the "sample" (SAMPLE_SIZE=64 > 4, so
    // sampleN === n) at 2_400_000 gas — over unstallPlanner's own 2_000_000
    // (AUTO_GAS_CEILING) ceiling (so NOT fitsInOne) but under the mocked
    // 10_000_000 executor ceiling (so the probe itself is not refused,
    // letting measureSize model a split instead of failing outright). The
    // modeled capacity lands on 2, confirmed by probing the first evenSplit
    // batch (2 users) at 1_800_000 gas — under both ceilings, confirmed
    // immediately, no shrink/growth probe needed.
    dirtyRead
      .mockResolvedValueOnce({ result: { status: "success", data: ["k:u0", "k:u1", "k:u2", "k:u3"] } })
      .mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 400_000 })
      .mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 2_400_000 })
      .mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 1_800_000 });
    submit.mockResolvedValueOnce({ requestKey: "RK-BATCH-1" }).mockResolvedValueOnce({ requestKey: "RK-BATCH-2" });

    await driveRunOnce(runId, NOW, makeCtx());

    let legs = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
    expect(legs).toHaveLength(2);
    expect(legs[0].status).toBe("submitted");
    expect(legs[1].status).toBe("submitted");
    expect(legs[0].attempt).toBe(0);
    expect(legs[1].attempt).toBe(0);
    const firstBatchUsers = (JSON.parse(legs[0].definition_json) as { payload: { users: string[] } }).payload.users;
    const secondBatchUsers = (JSON.parse(legs[1].definition_json) as { payload: { users: string[] } }).payload.users;
    expect(firstBatchUsers).toEqual(["k:u0", "k:u1"]);
    expect(secondBatchUsers).toEqual(["k:u2", "k:u3"]);
    const originalFailedLegIndex = legs[0].leg_index;
    const failedRequestKey = legs[0].request_key!;

    // The first batch's leg fails; the second's succeeds — a genuine,
    // independent-slice failure (design.md §C: `Cp_FvtFixSlice` is
    // parallel-safe, order-independent), triggering `replanOrFail`'s
    // `canReplan:true` path once both legs resolve (`run-advance.ts` step 6).
    // Keyed by request-key string, not call order or count, so this is
    // robust regardless of how many internal loop iterations this pass takes
    // — mirrors the generation-scoped re-plan tests' own pollRequestKeys
    // fixture above.
    pollRequestKeys.mockImplementation(async (keys: string[]) => {
      const out: Record<string, { result: { status: string; error?: { message: string } } }> = {};
      for (const k of keys) {
        out[k] =
          k === failedRequestKey
            ? { result: { status: "failure", error: { message: "chain rejected" } } }
            : { result: { status: "success" } };
      }
      return out;
    });
    currentClient = { dirtyRead, submit, listen, pollRequestKeys, getBlockGasLimit };

    // The re-plan's own `URH_FvtStalePresentUsers` re-read: only the 2 users
    // from the FAILED batch are still stale (the other batch already
    // landed). n=2 now, so the sample probe covers the whole (new, smaller)
    // selection — both well under the ceiling — so `fitsInOne` short-
    // circuits to exactly ONE new leg, no confirm/growth probe needed.
    dirtyRead
      .mockResolvedValueOnce({ result: { status: "success", data: ["k:u0", "k:u1"] } })
      .mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 500_000 })
      .mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 900_000 });
    submit.mockResolvedValueOnce({ requestKey: "RK-REPLAN" });

    await driveRunOnce(runId, NOW, makeCtx());

    legs = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
    expect(legs).toHaveLength(3);
    const newLeg = legs.find((l) => l.attempt === 1);
    expect(newLeg).toBeDefined();
    expect(newLeg!.status).toBe("confirmed");
    expect(newLeg!.leg_index).not.toBe(originalFailedLegIndex); // fresh generation, never collides on legIndex
    const newLegUsers = (JSON.parse(newLeg!.definition_json) as { payload: { users: string[] } }).payload.users;
    expect(newLegUsers).toEqual(["k:u0", "k:u1"]);

    const run = getRun(runId, { db });
    expect(run!.attempt).toBe(1); // exactly one bump
    expect(run!.status).toBe("succeeded"); // the only step — barrier cleared despite the old failed leg remaining in the table
  });
});

describe("driveRunOnce — defensive branches", () => {
  it("a run id that doesn't exist (vanished between listInFlightRuns and this call) is a pure no-op", async () => {
    const onAudit = vi.fn();
    await driveRunOnce("does-not-exist", NOW, makeCtx({ onAudit }));

    expect(onAudit).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("a run whose current step_index has no matching codex_cronoton_steps row fails loudly rather than looping forever", async () => {
    // Insert step 0 only, but create the run for a stepCount that implies a
    // step 1 exists — then advance the run to step_index 1, where no step
    // row was ever written, mirroring a steps-deleted-out-from-under-a-live-
    // run scenario.
    insertSingleStep("cc-1", 0);
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 2 }, { db });
    advanceRunStep(runId, { fromStepIndex: 0, toStepIndex: 1, deadlineAt: null }, { db });

    const onAudit = vi.fn();
    await driveRunOnce(runId, NOW, makeCtx({ onAudit }));

    expect(getRun(runId, { db })!.status).toBe("failed");
    expect(onAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "codex_cronoton_run.step_missing",
        result: "failure",
        targetKind: "codex_cronoton_run",
        targetId: runId,
      }),
    );
    expect(submit).not.toHaveBeenCalled();
  });

  it("a submit-leg action whose legIndex isn't present in stepLegs audits not_found and makes no progress, rather than throwing or submitting the wrong leg", async () => {
    // Force the "should never happen" branch: advanceRun's own decision
    // logic would never pick a legIndex absent from the legs array it was
    // given, so the only way to exercise this defensive guard is to stub
    // the pure decision function itself for one call (mirrors this file's
    // existing executorModule spy pattern for the submit-failure test).
    insertSingleStep("cc-1", 0);
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    insertRunLeg(
      {
        runId,
        stepIndex: 0,
        legIndex: 0,
        definitionJson: JSON.stringify({
          pactCode: "(+ 1 1)",
          config: { chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: false, ttl: 600 },
          payload: {},
          gasPayer: { type: "gas-station", gasStationSignerKey: PUB_A },
          signers: [{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }],
        }),
      },
      { db },
    );

    const advanceRunSpy = vi
      .spyOn(runAdvanceModule, "advanceRun")
      .mockReturnValueOnce([{ kind: "submit-leg", legIndex: 99 }]);

    const onAudit = vi.fn();
    await driveRunOnce(runId, NOW, makeCtx({ onAudit }));

    expect(onAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "codex_cronoton_run_leg.not_found",
        result: "failure",
        targetKind: "codex_cronoton_run",
        targetId: runId,
        detail: expect.objectContaining({ legIndex: 99 }),
      }),
    );
    expect(submit).not.toHaveBeenCalled();
    // The real leg at index 0 was never touched by the bogus action.
    expect(listRunLegs(runId, { db })[0]?.status).toBe("pending");
    advanceRunSpy.mockRestore();
  });
});

describe("driveRunOnce — parseLegDefinition rejects a malformed stored definition before it ever reaches the signer", () => {
  it("a pending leg with no pactCode is never submitted; stays pending and audits invalid_definition", async () => {
    insertSingleStep("cc-1", 0);
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    // Inserted directly (not via replan-step's stepRowToDefinition), so this
    // leg already exists and is 'pending' before driveRunOnce ever runs —
    // advanceRun's step 7 picks it for submit-leg exactly as it would any
    // other pending leg, routing it into handleSubmitLeg/parseLegDefinition.
    insertRunLeg(
      {
        runId,
        stepIndex: 0,
        legIndex: 0,
        definitionJson: JSON.stringify({ signers: [], gasPayer: {}, config: {} }), // no pactCode
      },
      { db },
    );

    const onAudit = vi.fn();
    await driveRunOnce(runId, NOW, makeCtx({ onAudit }));

    const legs = listRunLegs(runId, { db });
    expect(legs).toHaveLength(1);
    expect(legs[0].status).toBe("pending");
    expect(legs[0].request_key).toBeNull();
    expect(submit).not.toHaveBeenCalled();
    expect(universalSignTransaction).not.toHaveBeenCalled();
    expect(onAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "codex_cronoton_run_leg.invalid_definition",
        result: "failure",
        targetKind: "codex_cronoton_run_leg",
        targetId: legs[0].id,
      }),
    );
  });

  it("a non-array signers field is rejected the same way (one more shape violation, proving the gate isn't just checking pactCode)", async () => {
    insertSingleStep("cc-1", 0);
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    insertRunLeg(
      {
        runId,
        stepIndex: 0,
        legIndex: 0,
        definitionJson: JSON.stringify({ pactCode: "(+ 1 1)", signers: "not-an-array", gasPayer: {}, config: {} }),
      },
      { db },
    );

    const onAudit = vi.fn();
    await driveRunOnce(runId, NOW, makeCtx({ onAudit }));

    expect(listRunLegs(runId, { db })[0]?.status).toBe("pending");
    expect(submit).not.toHaveBeenCalled();
    expect(onAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "codex_cronoton_run_leg.invalid_definition", result: "failure" }),
    );
  });
});

describe("driveRunOnce — a genuine planner throw on a run's FIRST pass terminalizes the run instead of leaving it stuck forever", () => {
  it("marks the run 'failed', audits codex_cronoton_run.failed, and re-throws — matching the CRITICAL cross-phase-review fix in handleReplanStep", async () => {
    registerStepPlanner("rd-test-throws-on-first-pass", async () => {
      throw new Error("genuine planner failure, e.g. a malformed planner_params_json");
    });
    insertStep(
      { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "rd-test-throws-on-first-pass" },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    const onAudit = vi.fn();

    // Before the fix: this run's deadline_at was NEVER stamped (the throw
    // happens before the success path that would stamp it), so it stayed
    // 'planning' forever — advanceRun's deadline-exceeded recovery branch
    // is gated on deadlineAt != null and could never engage.
    await expect(driveRunOnce(runId, NOW, makeCtx({ onAudit }))).rejects.toThrow(
      /genuine planner failure/,
    );

    const run = getRun(runId, { db });
    expect(run!.status).toBe("failed");
    expect(onAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "codex_cronoton_run.failed",
        result: "failure",
        targetId: runId,
      }),
    );
    // The self-block slot (schema.ts's partial unique index) is genuinely
    // freed — a new run for the SAME cronoton can be created immediately,
    // not just "errored" in a way that still blocks future runs.
    expect(() => createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db })).not.toThrow();
  });

  it("an unregistered planner_name (PlannerNotRegisteredError) on a run's first pass is terminalized the same way", async () => {
    insertStep(
      { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "rd-test-never-registered" },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    await expect(driveRunOnce(runId, NOW, makeCtx())).rejects.toThrow(PlannerNotRegisteredError);

    expect(getRun(runId, { db })!.status).toBe("failed");
  });

  it("REGRESSION GUARD #1 (HIGH, found by this same review's own terminal pass): a throw during a GENUINE re-plan (this step already has a prior leg; the barrier-recovery machinery already decided this attempt was worth making) is NEVER terminalized here — it must propagate so the next pass's own deadline/maxReplanAttempts budget governs recovery, not this catch", async () => {
    let plannerCalls = 0;
    const plannerSpy = vi.fn(async () => {
      plannerCalls += 1;
      if (plannerCalls === 1) return [makePlannedLeg("(+ 1 1)")];
      throw new Error("transient chain hiccup during re-plan");
    });
    registerStepPlanner("rd-test-throws-on-replan", plannerSpy);
    insertStep(
      { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "rd-test-throws-on-replan" },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    // Every poll reports failure, forcing a genuine re-plan attempt within
    // this SAME driveRunOnce call (parallel-mode, one failed leg, fully
    // resolved -> replanOrFail -> replan-step, since attempt 0 < the
    // default maxReplanAttempts).
    pollRequestKeys.mockResolvedValue({
      "RK-1": { result: { status: "failure", error: { message: "chain rejected" } } },
    });
    currentClient = { dirtyRead, submit, listen, pollRequestKeys };

    await expect(driveRunOnce(runId, NOW, makeCtx())).rejects.toThrow(/transient chain hiccup/);

    const run = getRun(runId, { db });
    // NOT terminalized, and attempt NOT bumped (the bump only happens
    // AFTER a successful re-plan, which never occurred here) — the retry
    // budget `maxReplanAttempts` grants is fully intact for the next pass.
    expect(run!.status).not.toBe("failed");
    expect(run!.attempt).toBe(0);
    expect(plannerCalls).toBe(2);
  });

  it("REGRESSION GUARD #2 (CRITICAL, found by this same review's own terminal pass): a RunLegAlreadyExistsError (a concurrent caller already won this exact leg-index race) is NEVER terminalized here, even on a step's first entry — the concurrent winner is making real progress and the run must not be incorrectly failed", async () => {
    let concurrentRunId = "";
    registerStepPlanner("rd-test-concurrent-race", async () => {
      // Simulates a DIFFERENT concurrent `driveRunOnce` caller's leg
      // landing for this exact run/step/attempt slot, between THIS call's
      // own (now-stale) `allRunLegs` read and its own `insertRunLeg`
      // write below — e.g. `executeNow`'s HTTP-triggered call racing the
      // background loop's own sweep, the exact scenario `store/runs.ts`'s
      // own module doc names.
      insertRunLeg({ runId: concurrentRunId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
      return [makePlannedLeg("(+ 1 1)")];
    });
    insertStep(
      { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "rd-test-concurrent-race" },
      { db },
    );
    concurrentRunId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    await expect(driveRunOnce(concurrentRunId, NOW, makeCtx())).rejects.toThrow(RunLegAlreadyExistsError);

    // NOT terminalized — the "concurrent winner" already landed a real
    // leg for this run; incorrectly failing it here would discard
    // progress that is genuinely happening.
    expect(getRun(concurrentRunId, { db })!.status).not.toBe("failed");
  });
});

describe("advanceInFlightRunsOnce — per-run isolation", () => {
  it("a planner-mode run's throw does not block a second, healthy run from driving to completion", async () => {
    seedCronoton("cc-2");

    insertStep(
      { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "test-planner" },
      { db },
    );
    const firstRunId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    insertSingleStep("cc-2", 0);
    const secondRunId = createRun({ codexCronotonId: "cc-2", stepCount: 1 }, { db });

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await advanceInFlightRunsOnce(NOW, makeCtx());

    expect(result).toEqual({ drivenIds: [secondRunId], erroredIds: [firstRunId] });
    expect(consoleError).toHaveBeenCalled();
    expect(listRunLegs(secondRunId, { db })[0]?.status).toBe("submitted");

    // Regression test for a CRITICAL cross-phase-review finding: the first
    // run's throw happened on its VERY FIRST pass (no legs yet, deadline_at
    // still null) — before this fix, nothing ever terminalized it, so it
    // sat in 'planning' forever, permanently occupying cc-1's self-block
    // slot (schema.ts's partial unique index). Confirm it's actually
    // terminal now, and that a NEW run can be created for the SAME
    // cronoton afterward (the self-block slot is genuinely freed, not just
    // "errored" in a way that still blocks future runs).
    expect(getRun(firstRunId, { db })!.status).toBe("failed");
    expect(() => createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db })).not.toThrow();
  });

  it("excludeRunIds skips the named run entirely — no store write, not counted in drivenIds or erroredIds", async () => {
    seedCronoton("cc-2");

    insertSingleStep("cc-1", 0);
    const excludedRunId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    insertSingleStep("cc-2", 0);
    const includedRunId = createRun({ codexCronotonId: "cc-2", stepCount: 1 }, { db });

    const result = await advanceInFlightRunsOnce(NOW, makeCtx(), new Set([excludedRunId]));

    expect(result).toEqual({ drivenIds: [includedRunId], erroredIds: [] });
    // The excluded run was never touched: still no legs, still 'planning'.
    expect(listRunLegs(excludedRunId, { db })).toHaveLength(0);
    expect(getRun(excludedRunId, { db })!.status).toBe("planning");
    // The included run WAS driven (this is the control, proving the skip is
    // specific to the excluded id, not a blanket no-op).
    expect(listRunLegs(includedRunId, { db })[0]?.status).toBe("submitted");
  });
});

describe("driveRunOnce — step-to-step yield carry (docs/work/khronoton-step-yield-carry)", () => {
  it("a mode:'planner' step with yield_as writes its planner's returned yield into the pool, and a LATER mode:'planner' step's {\"$yield\":...} placeholder resolves to that exact value before its own planner is invoked", async () => {
    registerStepPlanner("rd-yield-producer", async () => ({
      legs: [makePlannedLeg("(+ 1 1)")],
      yield: "123.45",
    }));
    registerStepPlanner("rd-yield-consumer", async (step) => {
      const params = JSON.parse(step.planner_params_json ?? "{}") as { amount?: unknown };
      return [{ ...makePlannedLeg("(+ 2 2)"), payload: { amount: params.amount } }];
    });
    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 0,
        mode: "planner",
        plannerName: "rd-yield-producer",
        yieldAs: "drainedAmount",
      },
      { db },
    );
    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 1,
        mode: "planner",
        plannerName: "rd-yield-consumer",
        plannerParams: { amount: { $yield: "drainedAmount" } },
      },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 2 }, { db });

    submit.mockResolvedValue({ requestKey: "RK-1" });
    pollRequestKeys.mockResolvedValue({ "RK-1": { result: { status: "success" } } });
    currentClient = { dirtyRead, submit, listen, pollRequestKeys };

    await driveRunOnce(runId, NOW, makeCtx());

    expect(getRun(runId, { db })!.status).toBe("succeeded");
    const legs = listRunLegs(runId, { db }).sort((a, b) => a.step_index - b.step_index);
    expect(legs).toHaveLength(2);
    const step1Definition = JSON.parse(legs[1].definition_json) as { payload: { amount: unknown } };
    // The literal resolved value, never the placeholder text.
    expect(step1Definition.payload.amount).toBe("123.45");
    expect(legs[1].definition_json).not.toContain("$yield");
  });

  it("a mode:'single' step with yield_as captures the confirmed leg's real on-chain return value under that name, readable by a later step's {\"$yield\":...} placeholder", async () => {
    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 0,
        mode: "single",
        pactCode: "(+ 1 1)",
        config: { chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: false, ttl: 600 },
        payload: {},
        gasPayer: { type: "gas-station", gasStationSignerKey: PUB_A },
        signers: [{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }],
        yieldAs: "collected",
      },
      { db },
    );
    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 1,
        mode: "single",
        pactCode: "(+ 1 1)",
        config: { chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: false, ttl: 600 },
        payload: { amount: { $yield: "collected" } },
        gasPayer: { type: "gas-station", gasStationSignerKey: PUB_A },
        signers: [{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }],
      },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 2 }, { db });

    submit.mockResolvedValue({ requestKey: "RK-1" });
    pollRequestKeys.mockResolvedValue({ "RK-1": { result: { status: "success", data: 77 } } });
    currentClient = { dirtyRead, submit, listen, pollRequestKeys };

    await driveRunOnce(runId, NOW, makeCtx());

    expect(getRun(runId, { db })!.status).toBe("succeeded");
    expect(getYieldPool(runId, { db })).toEqual({ collected: 77 });
    const legs = listRunLegs(runId, { db }).sort((a, b) => a.step_index - b.step_index);
    const step1Definition = JSON.parse(legs[1].definition_json) as { payload: { amount: unknown } };
    expect(step1Definition.payload.amount).toBe(77);
  });

  it("a step referencing a yield name no earlier step ever produced throws YieldNotFoundError, propagating through the existing handleReplanStep catch (same path PlannerNotRegisteredError already uses) and terminalizing the run", async () => {
    registerStepPlanner("rd-test-missing-yield", async () => []);
    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 0,
        mode: "planner",
        plannerName: "rd-test-missing-yield",
        plannerParams: { amount: { $yield: "neverProduced" } },
      },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    await expect(driveRunOnce(runId, NOW, makeCtx())).rejects.toThrow(YieldNotFoundError);

    expect(getRun(runId, { db })!.status).toBe("failed");
  });

  it("a replanned step's second attempt overwrites the pool entry with its freshest value — nothing downstream ever observes the first, superseded attempt's value", async () => {
    const plannerSpy = vi
      .fn()
      .mockResolvedValueOnce({ legs: [makePlannedLeg("(+ 1 1)")], yield: "first" })
      .mockResolvedValueOnce({ legs: [makePlannedLeg("(+ 2 2)")], yield: "second" });
    registerStepPlanner("rd-test-yield-replan", plannerSpy);
    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 0,
        mode: "planner",
        plannerName: "rd-test-yield-replan",
        yieldAs: "x",
      },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    const ctx = makeCtx({ config: { maxReplanAttempts: 3 } });

    // Pass 1: plans + submits leg 0 (planner call #1, yields "first") — no
    // poll progress yet (pollRequestKeys not wired), so the pool already
    // shows "first" once this pass stops.
    submit.mockResolvedValueOnce({ requestKey: "RK-1" }).mockResolvedValueOnce({ requestKey: "RK-2" });
    await driveRunOnce(runId, NOW, ctx);

    expect(getYieldPool(runId, { db })).toEqual({ x: "first" });
    expect(plannerSpy).toHaveBeenCalledTimes(1);

    // Pass 2: leg 0 (RK-1) fails, forcing a genuine re-plan — the SAME
    // planner's second invocation returns a DIFFERENT yield value ("second").
    pollRequestKeys.mockImplementation(async (keys: string[]) => {
      const out: Record<string, { result: { status: string; error?: { message: string } } }> = {};
      for (const k of keys) {
        out[k] =
          k === "RK-1"
            ? { result: { status: "failure", error: { message: "chain rejected" } } }
            : { result: { status: "success" } };
      }
      return out;
    });
    currentClient = { dirtyRead, submit, listen, pollRequestKeys };

    await driveRunOnce(runId, NOW, ctx);

    expect(plannerSpy).toHaveBeenCalledTimes(2);
    // ONLY the second attempt's value is visible — never the first's,
    // superseded one.
    expect(getYieldPool(runId, { db })).toEqual({ x: "second" });
    expect(getRun(runId, { db })!.status).toBe("succeeded");
  });

  it("the REAL ouronet.stoa-wrap -> ouronet.aqp-inject chain genuinely carries wrap's amount into inject's amount (the motivating case), not independently re-probed or statically pre-set", async () => {
    expect(getStepPlanner("ouronet.stoa-wrap")).toBe(stoaWrapPlanner); // this file's import triggered the real self-registration, not a test stand-in

    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 0,
        mode: "planner",
        plannerName: "ouronet.stoa-wrap",
        plannerParams: { patronAccount: "k:patron-wrap-inject", amountOverride: "50.0" },
        config: { chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: false, ttl: 600 },
        payload: {},
        gasPayer: { type: "gas-station", gasStationSignerKey: PUB_A },
        signers: [{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }],
        yieldAs: "wrappedAmount",
      },
      { db },
    );
    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 1,
        mode: "planner",
        plannerName: "ouronet.aqp-inject",
        plannerParams: {
          fvtId: "fvt-wrap-inject",
          patronAccount: "k:patron-wrap-inject",
          executor: "Ѻ.executor-wrap-inject",
          rewardDptfId: "dptf-wrap-inject",
          amount: { $yield: "wrappedAmount" },
        },
        config: { chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: false, ttl: 600 },
        payload: {},
        gasPayer: { type: "gas-station", gasStationSignerKey: PUB_A },
        signers: [{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }],
      },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 2 }, { db });

    // Pass 1 — step 0 (stoa-wrap): amountOverride is set, so NO coin.get-balance
    // probe runs at all (Wave 1's T3) — build + submit leg 0 directly.
    await driveRunOnce(runId, NOW, makeCtx());

    let legs = listRunLegs(runId, { db }).sort((a, b) => a.step_index - b.step_index);
    expect(legs).toHaveLength(1);
    expect(legs[0].status).toBe("submitted");
    expect(getRun(runId, { db })!.step_index).toBe(0);
    expect(getYieldPool(runId, { db })).toEqual({ wrappedAmount: "50.0" });

    // Pass 2 — polling confirms step 0's leg, advancing to step 1, whose
    // planner_params_json's {"$yield":"wrappedAmount"} placeholder is
    // resolved to "50.0" BEFORE injectPlanner ever runs; its own (post-V80)
    // single `C_Inject` probe succeeds, so its leg is built/submitted/
    // confirmed all within this one call (driveRunOnce's own internal
    // "drive as far as it will synchronously go" loop).
    pollRequestKeys.mockResolvedValue({ "RK-1": { result: { status: "success" } } });
    currentClient = { dirtyRead, submit, listen, pollRequestKeys };
    dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 50_000 });

    await driveRunOnce(runId, NOW, makeCtx());

    legs = listRunLegs(runId, { db }).sort((a, b) => a.step_index - b.step_index);
    expect(legs).toHaveLength(2);
    expect(legs[0].status).toBe("confirmed");
    expect(legs[1].status).toBe("confirmed");
    const injectDef = JSON.parse(legs[1].definition_json) as { pactCode: string; payload: Record<string, unknown> };
    expect(injectDef.pactCode).toContain("C_Inject");
    // See khronoton-builtins-integration.test.ts for why this pairs with a
    // .not.toContain("CC_Inject") — plain .toContain is substring-ambiguous
    // against the pre-V80 entrypoint name; the authoritative exact-string
    // regression guard lives in inject.test.ts.
    expect(injectDef.pactCode).not.toContain("CC_Inject");
    // The exact motivating case: inject's amount genuinely carried from
    // wrap's actual used amount, not independently re-probed or statically
    // pre-set.
    expect(injectDef.payload.amount).toBe("50.0");
    expect(getRun(runId, { db })!.status).toBe("succeeded");
  });

  it("REGRESSION (terminal-pass finding): a planner returning { legs: [], yield } on a step with yield_as still persists the yield, even though the step's own barrier clears with zero legs", async () => {
    registerStepPlanner("rd-test-empty-legs-yield", async () => ({
      legs: [],
      yield: "nothing-to-drain-this-pass",
    }));
    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 0,
        mode: "planner",
        plannerName: "rd-test-empty-legs-yield",
        yieldAs: "drainResult",
      },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    await driveRunOnce(runId, NOW, makeCtx());

    // The step is trivially satisfied (zero legs, matching the existing
    // "nothing owed" convention) AND its reported yield is still readable —
    // before the fix, the early `return handleAdvanceStep(...)` for the
    // empty-legs case skipped the yield-write entirely.
    expect(getRun(runId, { db })!.status).toBe("succeeded");
    expect(getYieldPool(runId, { db })).toEqual({ drainResult: "nothing-to-drain-this-pass" });
  });

  it("REGRESSION (terminal-pass finding): a concurrent loser's yield is never written — the yield upsert only runs after this caller's OWN legs have actually been inserted, not before", async () => {
    let concurrentRunId = "";
    registerStepPlanner("rd-test-yield-race", async () => {
      // Simulates a DIFFERENT concurrent `driveRunOnce` caller having
      // already won this exact leg-index slot AND already recorded its
      // own (different) yield value — mirroring the existing
      // "REGRESSION GUARD #2" concurrent-race test's own simulation
      // pattern above, extended to also cover the yield pool.
      insertRunLeg({ runId: concurrentRunId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
      upsertYield({ runId: concurrentRunId, name: "x", value: "winning-value", stepIndex: 0 }, { db });
      return { legs: [makePlannedLeg("(+ 1 1)")], yield: "losing-value" };
    });
    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 0,
        mode: "planner",
        plannerName: "rd-test-yield-race",
        yieldAs: "x",
      },
      { db },
    );
    concurrentRunId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    await expect(driveRunOnce(concurrentRunId, NOW, makeCtx())).rejects.toThrow(RunLegAlreadyExistsError);

    // The losing caller's `insertRunLeg` throws BEFORE its own `upsertYield`
    // call is ever reached (legs are inserted first, per the fix) — the
    // pool must still show the concurrent winner's value, never the
    // loser's, regardless of which caller's planner invocation happened to
    // finish computing its yield last.
    expect(getYieldPool(concurrentRunId, { db })).toEqual({ x: "winning-value" });
  });

  it("REGRESSION (round-3 terminal-pass finding): a concurrent genuine-replan racer's bumpRunAttempt is never double-counted — the loser's insertRunLeg collision happens BEFORE its own bumpRunAttempt/touchRunDeadline calls, not after", async () => {
    let concurrentRunId = "";
    const plannerSpy = vi
      .fn()
      .mockResolvedValueOnce([makePlannedLeg("(+ 1 1)")]) // pass 1: plans leg 0 (first entry, not a replan)
      .mockImplementationOnce(async () => {
        // Pass 2 is a GENUINE re-plan for this caller too (a prior leg
        // already exists for this step) — simulate a DIFFERENT concurrent
        // `driveRunOnce` caller having already won this exact re-plan
        // generation: its own bumpRunAttempt + insertRunLeg already landed,
        // between THIS call's own (now-stale) allRunLegs read and this
        // call's insertRunLeg write below.
        bumpRunAttempt(concurrentRunId, { db });
        insertRunLeg(
          { runId: concurrentRunId, stepIndex: 0, legIndex: 1, definitionJson: "{}", attempt: 1 },
          { db },
        );
        return [makePlannedLeg("(+ 2 2)")];
      });
    registerStepPlanner("rd-test-attempt-race", plannerSpy);
    insertStep(
      { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "rd-test-attempt-race" },
      { db },
    );
    concurrentRunId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    const ctx = makeCtx({ config: { maxReplanAttempts: 3 } });

    // Pass 1: plans + submits leg 0 normally (first entry, isReplan=false).
    submit.mockResolvedValueOnce({ requestKey: "RK-1" });
    await driveRunOnce(concurrentRunId, NOW, ctx);
    expect(getRun(concurrentRunId, { db })!.attempt).toBe(0);

    // Pass 2: leg 0 fails on poll, forcing THIS caller into a genuine
    // re-plan (isReplan=true) — whose own planner invocation triggers the
    // simulated concurrent winner above, which collides on leg_index 1.
    pollRequestKeys.mockResolvedValue({
      "RK-1": { result: { status: "failure", error: { message: "chain rejected" } } },
    });
    currentClient = { dirtyRead, submit, listen, pollRequestKeys };

    await expect(driveRunOnce(concurrentRunId, NOW, ctx)).rejects.toThrow(RunLegAlreadyExistsError);

    // Only ONE bump ever happened — the simulated concurrent winner's,
    // executed inside the planner mock above. This (losing) caller's OWN
    // insertRunLeg call threw before it ever reached its own
    // bumpRunAttempt/touchRunDeadline calls, which now run strictly AFTER
    // the leg-insert loop. Before the fix, this caller's bump would have
    // already landed (making attempt 2), double-counting a single re-plan
    // generation and burning the maxReplanAttempts budget twice as fast.
    expect(getRun(concurrentRunId, { db })!.attempt).toBe(1);
  });
});

describe(
  "driveRunOnce — a zero-new-legs re-plan must NOT strand the step's own still-open legs (regression: a parallel planner step's barrier used to be bypassed entirely on this path, advancing/succeeding a run while a leg that had ALREADY LANDED on-chain — or never even got a chance to submit — was left stuck non-terminal forever)",
  () => {
    /** A planner-mode step whose real registered function the test controls per-call via `impl`. */
    function insertControlledPlannerStep(impl: () => Promise<{ legs: unknown[] }>): void {
      registerStepPlanner("rd-test-zero-legs-strand", impl as never);
      insertStep(
        { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "rd-test-zero-legs-strand" },
        { db },
      );
    }

    /** Forces advanceRun's NEXT call to return `replan-step`, then restores the real implementation — isolates THIS branch without needing to actually drive a full deadline-exceeded flow. */
    function forceOneReplanStep(): void {
      const real = runAdvanceModule.advanceRun;
      vi.spyOn(runAdvanceModule, "advanceRun").mockImplementationOnce(() => [
        { kind: "replan-step", reason: "test: forced" },
      ]);
      void real; // keep a reference alive for clarity; subsequent calls fall through to the real fn automatically (mockImplementationOnce)
    }

    it("defers (does not advance) when a submitted leg hasn't confirmed yet, but ADVANCES in the same call once polling confirms it landed", async () => {
      insertControlledPlannerStep(async () => ({ legs: [] }));
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(a)")) },
        { db },
      );
      insertRunLeg(
        { runId, stepIndex: 0, legIndex: 1, definitionJson: JSON.stringify(makePlannedLeg("(b)")) },
        { db },
      );
      const legs0 = listRunLegs(runId, { db });
      markLegSubmitted(legs0[0].id, { requestKey: "RK-A", chainId: "0" }, { db });
      markLegConfirmed(legs0[0].id, { db });
      markLegSubmitted(legs0[1].id, { requestKey: "RK-B", chainId: "0" }, { db });
      // leg 1 stays `submitted` — mined on-chain already, per the real bug
      // report, just never polled/recorded yet.

      pollRequestKeys.mockResolvedValue({ "RK-B": { result: { status: "success", data: "ok" } } });
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };
      forceOneReplanStep();

      await driveRunOnce(runId, NOW, makeCtx());

      const final = listRunLegs(runId, { db });
      expect(final.find((l) => l.leg_index === 1)!.status).toBe("confirmed");
      expect(getRun(runId, { db })!.status).toBe("succeeded");
    });

    it("makes NO progress and does NOT advance when the submitted leg is genuinely still pending on-chain (absent from the poll response) — the run stays open, never silently marked succeeded", async () => {
      insertControlledPlannerStep(async () => ({ legs: [] }));
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(a)")) },
        { db },
      );
      const legs0 = listRunLegs(runId, { db });
      markLegSubmitted(legs0[0].id, { requestKey: "RK-A", chainId: "0" }, { db });

      pollRequestKeys.mockResolvedValue({}); // nothing landed — absent key means still pending
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };
      forceOneReplanStep();

      await driveRunOnce(runId, NOW, makeCtx());

      expect(listRunLegs(runId, { db })[0].status).toBe("submitted");
      const run = getRun(runId, { db })!;
      expect(run.status).not.toBe("succeeded");
      expect(run.step_index).toBe(0);
    });

    it("gives a `pending` leg (never got a chance to submit, since the deadline-exceeded path reaches this branch BEFORE advanceRun's own submit-leg dispatch) its own submit attempt instead of silently advancing past it", async () => {
      insertControlledPlannerStep(async () => ({ legs: [] }));
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(a)")) },
        { db },
      );
      // leg 0 stays `pending` — never submitted.

      submit.mockResolvedValueOnce({ requestKey: "RK-NEW" });
      forceOneReplanStep();

      await driveRunOnce(runId, NOW, makeCtx());

      const leg = listRunLegs(runId, { db })[0];
      expect(leg.status).toBe("submitted");
      expect(leg.request_key).toBe("RK-NEW");
      // Submitted, not yet confirmed — the run must not have advanced.
      expect(getRun(runId, { db })!.status).not.toBe("succeeded");
    });

    it("fails the run outright — never defers forever — when a submitted leg's own ttl has elapsed since it was submitted and it still never appears in the poll response (mathematically can never land; Chainweb itself would reject an expired command)", async () => {
      insertControlledPlannerStep(async () => ({ legs: [] }));
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      insertRunLeg(
        {
          runId,
          stepIndex: 0,
          legIndex: 0,
          // ttl: 600s (10 minutes) — same shape `makePlannedLeg` uses.
          definitionJson: JSON.stringify(makePlannedLeg("(a)")),
        },
        { db },
      );
      const legs0 = listRunLegs(runId, { db });
      markLegSubmitted(legs0[0].id, { requestKey: "RK-LOST", chainId: "0" }, { db });
      // Backdate submitted_at well past the leg's own 600s ttl — the ONLY
      // way to control this precisely; `markLegSubmitted` stamps the real
      // wall clock, not the test's fixed `NOW`.
      db.prepare(`UPDATE codex_cronoton_run_legs SET submitted_at = ? WHERE id = ?`).run(
        new Date(NOW.getTime() - 2 * 60 * 60 * 1000).toISOString(), // 2h ago, vs. a 600s ttl
        legs0[0].id,
      );

      pollRequestKeys.mockResolvedValue({}); // never appears — truly lost, not just slow
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };
      forceOneReplanStep();

      await driveRunOnce(runId, NOW, makeCtx());

      expect(getRun(runId, { db })!.status).toBe("failed");
      // The leg itself is left exactly as observed (still `submitted`) —
      // this fails the RUN, it does not fabricate a leg-level verdict the
      // chain never actually gave.
      expect(listRunLegs(runId, { db })[0].status).toBe("submitted");
    });

    it("still advances normally when the planner returns zero legs and the step genuinely has no legs at all yet — unchanged 'nothing owed from the start' behavior", async () => {
      insertControlledPlannerStep(async () => ({ legs: [] }));
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      forceOneReplanStep();

      await driveRunOnce(runId, NOW, makeCtx());

      expect(getRun(runId, { db })!.status).toBe("succeeded");
      expect(listRunLegs(runId, { db })).toHaveLength(0);
    });

    it("REGRESSION GUARD against reintroducing an unconditional `return true`: against a REAL (not mocked) deadline-exceeded replanOrFail path, with a planner that keeps returning zero legs, the planner is invoked a BOUNDED number of times within one driveRunOnce call rather than spun forever", async () => {
      let plannerCallCount = 0;
      insertControlledPlannerStep(async () => {
        plannerCallCount += 1;
        if (plannerCallCount > 20) {
          // Fail fast rather than relying on vitest's own test timeout to
          // catch a reintroduced infinite loop — this IS the regression
          // this test exists to catch, made to fail loudly and quickly.
          throw new Error(
            "runaway loop: handleReplanStepInner's zero-legs branch is not reporting real progress",
          );
        }
        return { legs: [] };
      });
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(a)")) },
        { db },
      );
      const legs0 = listRunLegs(runId, { db });
      markLegSubmitted(legs0[0].id, { requestKey: "RK-STILL-INFLIGHT", chainId: "0" }, { db });
      // A REAL deadline-exceeded replanOrFail (pure/run-advance.ts step 4),
      // not the `forceOneReplanStep` mock the other tests in this block
      // use — this test exercises the actual production trigger path the
      // original incident report describes, end to end.
      db.prepare(`UPDATE codex_cronoton_runs SET deadline_at = ? WHERE id = ?`).run(
        new Date(NOW.getTime() - 60_000).toISOString(),
        runId,
      );

      pollRequestKeys.mockResolvedValue({}); // never appears — genuinely still pending, well within its own ttl
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };

      await driveRunOnce(runId, NOW, makeCtx());

      // UPDATED (docs/work/aqp-evict-duplicate-legs/design.md): a newer
      // upfront guard now intercepts this exact scenario BEFORE the
      // planner is ever consulted at all — a still-`submitted` leg from
      // the step's existing generation means `handleReplanStepInner`
      // defers via `settleNonTerminalStepLegs` immediately, never reaching
      // the planner call (nor the zero-legs branch below it) this pass at
      // all. `plannerCallCount` is therefore 0, not 1 — a STRONGER
      // invariant than this test originally pinned (the planner used to
      // be called once, harmlessly, before the zero-legs branch's own
      // barrier check deferred; now it is never called while anything is
      // still open, closing the live duplicate-leg risk a genuine re-plan
      // would otherwise have). The polling/no-progress/non-terminal
      // assertions below still hold, and the >20-call runaway counter
      // above still stands as a defensive fallback for the ORIGINAL
      // regression this test was built to catch, should some future
      // change bypass the upfront guard and fall through to the old path.
      expect(plannerCallCount).toBe(0);
      const run = getRun(runId, { db })!;
      expect(run.status).not.toBe("succeeded");
      expect(run.status).not.toBe("failed");
    });

    it("does NOT fail the run when only SOME of the step's still-open legs are past their own ttl — a merely-slow sibling must not be punished for an unrelated leg's genuinely-lost tx", async () => {
      insertControlledPlannerStep(async () => ({ legs: [] }));
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(a)")) },
        { db },
      );
      insertRunLeg(
        { runId, stepIndex: 0, legIndex: 1, definitionJson: JSON.stringify(makePlannedLeg("(b)")) },
        { db },
      );
      const legs0 = listRunLegs(runId, { db });
      markLegSubmitted(legs0[0].id, { requestKey: "RK-LOST", chainId: "0" }, { db });
      markLegSubmitted(legs0[1].id, { requestKey: "RK-FRESH", chainId: "0" }, { db });
      // leg 0: backdated well past its own 600s ttl — genuinely lost.
      db.prepare(`UPDATE codex_cronoton_run_legs SET submitted_at = ? WHERE id = ?`).run(
        new Date(NOW.getTime() - 2 * 60 * 60 * 1000).toISOString(),
        legs0[0].id,
      );
      // leg 1: submitted_at stays at the real "just now" wall-clock stamp
      // `markLegSubmitted` itself applied — comfortably inside its own ttl.

      pollRequestKeys.mockResolvedValue({}); // neither appears yet
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };
      forceOneReplanStep();

      await driveRunOnce(runId, NOW, makeCtx());

      const run = getRun(runId, { db })!;
      expect(run.status).not.toBe("failed");
      expect(run.status).not.toBe("succeeded");
      const final = listRunLegs(runId, { db });
      expect(final.find((l) => l.leg_index === 0)!.status).toBe("submitted");
      expect(final.find((l) => l.leg_index === 1)!.status).toBe("submitted");
    });

    it("does NOT give a fresh submit attempt to an OLDER generation's orphaned `pending` leg (left behind when a sibling leg's failure triggered a genuine re-plan before this leg ever got a chance to submit) — only polls it and blocks the barrier, never fires a possibly-redundant new transaction for work the CURRENT generation's planner may have already covered", async () => {
      let submitCalls = 0;
      insertControlledPlannerStep(async () => ({ legs: [] }));
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      // Generation 0: one leg that never got submitted at all (orphaned),
      // sitting at `attempt: 0` forever once the run moves to `attempt: 1`.
      insertRunLeg(
        {
          runId,
          stepIndex: 0,
          legIndex: 0,
          definitionJson: JSON.stringify(makePlannedLeg("(orphan)")),
          attempt: 0,
        },
        { db },
      );
      bumpRunAttempt(runId, { db }); // run.attempt is now 1 — generation 0 is superseded
      // Generation 1: the CURRENT generation's own leg, already confirmed —
      // its own barrier is cleared on its own.
      insertRunLeg(
        {
          runId,
          stepIndex: 0,
          legIndex: 1,
          definitionJson: JSON.stringify(makePlannedLeg("(current)")),
          attempt: 1,
        },
        { db },
      );
      const legs0 = listRunLegs(runId, { db });
      const currentLeg = legs0.find((l) => l.leg_index === 1)!;
      markLegSubmitted(currentLeg.id, { requestKey: "RK-CURRENT", chainId: "0" }, { db });
      markLegConfirmed(currentLeg.id, { db });

      submit.mockImplementation(async () => {
        submitCalls += 1;
        return { requestKey: `RK-NEW-${submitCalls}` };
      });
      pollRequestKeys.mockResolvedValue({}); // the orphan never appears in /poll either (it was never even submitted)
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };
      forceOneReplanStep();

      await driveRunOnce(runId, NOW, makeCtx());

      // The orphan was never given a submit attempt — no new transaction
      // fired for it.
      expect(submitCalls).toBe(0);
      const orphan = listRunLegs(runId, { db }).find((l) => l.leg_index === 0)!;
      expect(orphan.status).toBe("pending");
      // The run is held open (never silently advanced/succeeded past the
      // orphan) — the SAME "7 pending legs stranded" shape the original
      // incident report described, now surfaced as an open run rather than
      // a silently-succeeded one with a leg nobody will ever look at again.
      const run = getRun(runId, { db })!;
      expect(run.status).not.toBe("succeeded");
      expect(run.status).not.toBe("failed");

      // A review finding traced a DEEPER variant of this exact bug: once
      // `forceOneReplanStep`'s one-shot mock is spent, a SECOND, perfectly
      // ordinary `driveRunOnce` call (e.g. the next scheduler tick) would
      // reach the REAL `advanceRun`, whose own step-3 barrier check only
      // sees the CURRENT generation (already fully confirmed) and would
      // dispatch "advance-step" DIRECTLY — bypassing
      // `handleReplanStepInner`'s zero-legs branch entirely. Confirms the
      // fix to `executeAction`'s own "advance-step" case (the SAME
      // cross-generation barrier re-check) closes that door too.
      await driveRunOnce(runId, NOW, makeCtx());
      const second = getRun(runId, { db })!;
      expect(second.status).not.toBe("succeeded");
      expect(second.status).not.toBe("failed");
      expect(listRunLegs(runId, { db }).find((l) => l.leg_index === 0)!.status).toBe("pending");
    });
  },
);

describe(
  "driveRunOnce — a genuine re-plan (planner returns NEW legs) must NOT consult the planner while a prior generation still has an open leg (regression: VaultRewardsEvictor production incident — a slow-but-honest 144-leg fan blew its deadline mid-submission, the re-consulted ouronet.aqp-evict planner honestly re-read the still-unmined rewards as claimable, and the engine inserted a SECOND generation for them, duplicating work the original generation's tail still landed — wasted gas + a noisy red transaction, never fund loss, per docs/work/aqp-evict-duplicate-legs/design.md)",
  () => {
    /** A planner-mode step whose real registered function the test controls per-call via `impl`, counting calls so a test can assert it was never (or was genuinely) consulted. */
    function insertControlledReplanStep(impl: () => Promise<{ legs: unknown[] }>): void {
      registerStepPlanner("rd-test-duplicate-legs-guard", impl as never);
      insertStep(
        { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "rd-test-duplicate-legs-guard" },
        { db },
      );
    }

    /** Forces advanceRun's NEXT call to return `replan-step`, then restores the real implementation — isolates handleReplanStepInner's own upfront guard without needing to drive a full deadline-exceeded flow for every test. */
    function forceOneReplanStep(): void {
      vi.spyOn(runAdvanceModule, "advanceRun").mockImplementationOnce(() => [
        { kind: "replan-step", reason: "test: forced" },
      ]);
    }

    it("never calls the planner while the step's existing generation still has a `submitted` (not yet confirmed/failed) leg — no duplicate generation is ever inserted", async () => {
      let plannerCalls = 0;
      insertControlledReplanStep(async () => {
        plannerCalls += 1;
        // If called, this would "honestly" re-claim the same work — exactly
        // the production incident's own `evictPlanner` re-read behavior.
        return { legs: [makePlannedLeg("(duplicate-claim)")] };
      });
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(original-claim)")) },
        { db },
      );
      const legs0 = listRunLegs(runId, { db });
      markLegSubmitted(legs0[0].id, { requestKey: "RK-STILL-MINING", chainId: "0" }, { db });
      // Genuinely still in flight — mirrors the real incident's "honest,
      // slow, not stuck" tail leg exactly.

      pollRequestKeys.mockResolvedValue({}); // never appears in /poll yet — still mining, not lost
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };
      forceOneReplanStep();

      await driveRunOnce(runId, NOW, makeCtx());

      expect(plannerCalls).toBe(0); // never consulted — no chance to "honestly" duplicate
      const legs = listRunLegs(runId, { db });
      expect(legs).toHaveLength(1); // no second generation ever inserted
      expect(legs[0].status).toBe("submitted");
      expect(legs[0].attempt).toBe(0);
      const run = getRun(runId, { db })!;
      expect(run.attempt).toBe(0); // never bumped — no replan happened at all
      expect(run.status).not.toBe("succeeded");
      expect(run.status).not.toBe("failed");
    });

    it("DOES call the planner and perform a genuine re-plan once the prior generation's legs actually settle — the guard defers, it never blocks forever", async () => {
      // Two siblings in generation 0: one already `failed` (the eventual
      // replan's own real trigger, run-advance.ts step 6's "parallel, a
      // leg failed, once ALL resolved"), one still `submitted` (genuinely
      // in flight — the ONLY reason the upfront guard defers at all; a
      // SINGLE already-settled leg would just let the step advance/fail
      // outright with nothing left to re-plan, which is why this test
      // needs two legs, not one).
      let plannerCalls = 0;
      insertControlledReplanStep(async () => {
        plannerCalls += 1;
        return { legs: [makePlannedLeg("(fresh-claim)")] };
      });
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(already-failed)")) },
        { db },
      );
      insertRunLeg(
        { runId, stepIndex: 0, legIndex: 1, definitionJson: JSON.stringify(makePlannedLeg("(still-mining)")) },
        { db },
      );
      const legs0 = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
      markLegSubmitted(legs0[0].id, { requestKey: "RK-ALREADY-FAILED", chainId: "0" }, { db });
      markLegFailed(legs0[0].id, { errorMessage: "chain rejected" }, { db });
      markLegSubmitted(legs0[1].id, { requestKey: "RK-LANDS-NOW", chainId: "0" }, { db });

      // `driveRunOnce`'s own outer loop keeps iterating within this ONE
      // call as long as something progresses — so the whole sequence below
      // happens in a SINGLE call, not two: iteration 1 forces replan-step,
      // the upfront guard sees leg 1 still `submitted` (not cleared) and
      // defers via `settleNonTerminalStepLegs` instead of ever calling the
      // planner, whose poll resolves leg 1 to FAILURE too (not success) —
      // now BOTH legs are terminal, so the next iteration's REAL
      // `advanceRun` fires its own step 6 (parallel, a leg failed, all
      // resolved) — a genuine replan request the guard correctly lets
      // through this time, since `isStepBarrierCleared` is now true for
      // the all-failed generation — and the resulting new leg is submitted
      // + polled to confirmed, all within this same call.
      pollRequestKeys.mockImplementation(async (keys: string[]) => {
        const out: Record<string, { result: { status: string; error?: { message: string } } }> = {};
        for (const k of keys) {
          out[k] =
            k === "RK-FRESH"
              ? { result: { status: "success" } }
              : { result: { status: "failure", error: { message: "also rejected" } } };
        }
        return out;
      });
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };
      submit.mockResolvedValueOnce({ requestKey: "RK-FRESH" }); // the genuine replan's own new leg
      forceOneReplanStep();

      await driveRunOnce(runId, NOW, makeCtx());

      expect(plannerCalls).toBe(1); // consulted exactly once, only once nothing was left open
      const legs = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
      expect(legs).toHaveLength(3);
      expect(legs[0].status).toBe("failed");
      expect(legs[1].status).toBe("failed"); // settled by the guard's own poll, before any replan
      const newLeg = legs.find((l) => l.attempt === 1);
      expect(newLeg).toBeDefined();
      expect(newLeg!.status).toBe("confirmed");
      const run = getRun(runId, { db })!;
      expect(run.attempt).toBe(1); // genuinely bumped, exactly once
    });

    it("still allows a genuine re-plan triggered by a FAILED leg (steps 5/6's own trigger, where every leg is already terminal by construction) — the guard is a pure no-op for the existing leg-failure scenarios, unaffected by this fix", async () => {
      // This mirrors the pre-existing "generation-scoped re-plan after a
      // genuine leg failure" describe block's own first test, but scoped
      // here specifically to pin that the NEW upfront guard never fires
      // for a `failed` (not `submitted`/`pending`) prior-generation leg —
      // `isStepBarrierCleared` already treats `failed` as terminal/
      // acceptable, so `existingStepLegsBeforePlan.length > 0 &&
      // !isStepBarrierCleared(...)` is false here by construction.
      let plannerCalls = 0;
      insertControlledReplanStep(async () => {
        plannerCalls += 1;
        return { legs: [makePlannedLeg("(recovery-claim)")] };
      });
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(failed-claim)")) },
        { db },
      );
      const legs0 = listRunLegs(runId, { db });
      markLegSubmitted(legs0[0].id, { requestKey: "RK-REVERTS", chainId: "0" }, { db });
      markLegFailed(legs0[0].id, { errorMessage: "chain rejected" }, { db });

      forceOneReplanStep();
      await driveRunOnce(runId, NOW, makeCtx());

      expect(plannerCalls).toBe(1); // consulted immediately — the failed leg never blocks this
      const legs = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
      expect(legs).toHaveLength(2);
      expect(legs[0].status).toBe("failed");
      expect(legs[1].attempt).toBe(1);
      const run = getRun(runId, { db })!;
      expect(run.attempt).toBe(1);
    });

    it("scales the new generation's own barrier deadline by how many legs the genuine re-plan actually produced, floored at the step's configured base deadline for a small re-plan", async () => {
      insertControlledReplanStep(async () => {
        // 200 legs: 200 * 5000ms (DEFAULT_PER_LEG_SUBMIT_MS) * 2 (default
        // safety factor) = 2,000,000ms — well past the default 600_000ms
        // (10-minute) base deadline, exactly the scaling this test pins.
        return { legs: Array.from({ length: 200 }, (_, i) => makePlannedLeg(`(claim-${i})`)) };
      });
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(failed-claim)")) },
        { db },
      );
      const legs0 = listRunLegs(runId, { db });
      markLegSubmitted(legs0[0].id, { requestKey: "RK-REVERTS-2", chainId: "0" }, { db });
      markLegFailed(legs0[0].id, { errorMessage: "chain rejected" }, { db });

      forceOneReplanStep();
      await driveRunOnce(runId, NOW, makeCtx());

      const run = getRun(runId, { db })!;
      expect(run!.deadline_at).toBe(new Date(NOW.getTime() + 200 * 5000 * 2).toISOString());
    });

    it("does NOT scale a small genuine re-plan's deadline beyond the step's configured base — byte-identical to before this fix for the common case", async () => {
      insertControlledReplanStep(async () => ({ legs: [makePlannedLeg("(claim-0)")] }));
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(failed-claim)")) },
        { db },
      );
      const legs0 = listRunLegs(runId, { db });
      markLegSubmitted(legs0[0].id, { requestKey: "RK-REVERTS-3", chainId: "0" }, { db });
      markLegFailed(legs0[0].id, { errorMessage: "chain rejected" }, { db });

      forceOneReplanStep();
      await driveRunOnce(runId, NOW, makeCtx());

      const run = getRun(runId, { db })!;
      expect(run!.deadline_at).toBe(new Date(NOW.getTime() + RUN_STEP_DEADLINE_MS).toISOString());
    });

    it("scales a step's FIRST-ENTRY deadline too, when the planner's very first pass already fans out large", async () => {
      registerStepPlanner(
        "rd-test-first-entry-fan-deadline",
        (async () => ({ legs: Array.from({ length: 100 }, (_, i) => makePlannedLeg(`(claim-${i})`)) })) as never,
      );
      insertStep(
        { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "rd-test-first-entry-fan-deadline" },
        { db },
      );
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

      submit.mockResolvedValue({ requestKey: "RK-FIRST-ENTRY" });
      await driveRunOnce(runId, NOW, makeCtx());

      const run = getRun(runId, { db })!;
      // 100 * 5000ms * 2 = 1,000,000ms, past the 600_000ms default base.
      expect(run!.deadline_at).toBe(new Date(NOW.getTime() + 100 * 5000 * 2).toISOString());
    });
  },
);

describe(
  "executeAction's \"advance-step\" case — a DEEPER variant of the zero-legs stranding bug: advanceRun's own step-3 barrier (current generation only) must not advance a run past an OLDER generation's orphaned leg, reached WITHOUT ever going through handleReplanStepInner",
  () => {
    it("does NOT advance (and does not re-submit) when the CURRENT generation is fully confirmed but an OLDER generation left behind an orphaned `pending` leg — exercised via the REAL advanceRun, no forced mock", async () => {
      registerStepPlanner("rd-test-advance-step-barrier", async () => ({ legs: [] }));
      insertStep(
        { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "rd-test-advance-step-barrier" },
        { db },
      );
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      // Generation 0: one leg that never got submitted at all (orphaned).
      insertRunLeg(
        {
          runId,
          stepIndex: 0,
          legIndex: 0,
          definitionJson: JSON.stringify(makePlannedLeg("(orphan)")),
          attempt: 0,
        },
        { db },
      );
      bumpRunAttempt(runId, { db }); // run.attempt is now 1 — generation 0 is superseded
      // Generation 1: the CURRENT generation's own leg, already confirmed —
      // advanceRun's own step-3 barrier (attempt-filtered) sees ONLY this
      // leg and would, uncorrected, dispatch "advance-step" directly.
      insertRunLeg(
        {
          runId,
          stepIndex: 0,
          legIndex: 1,
          definitionJson: JSON.stringify(makePlannedLeg("(current)")),
          attempt: 1,
        },
        { db },
      );
      const legs0 = listRunLegs(runId, { db });
      const currentLeg = legs0.find((l) => l.leg_index === 1)!;
      markLegSubmitted(currentLeg.id, { requestKey: "RK-CURRENT", chainId: "0" }, { db });
      markLegConfirmed(currentLeg.id, { db });

      let submitCalls = 0;
      submit.mockImplementation(async () => {
        submitCalls += 1;
        return { requestKey: `RK-NEW-${submitCalls}` };
      });
      pollRequestKeys.mockResolvedValue({}); // the orphan was never submitted — nothing to poll for it
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };

      // No `forceOneReplanStep` here — the REAL, unmocked `advanceRun` runs
      // against `run.attempt === 1`'s own fully-confirmed generation,
      // which is exactly the condition that makes its pure step-3 barrier
      // check fire "advance-step" directly.
      await driveRunOnce(runId, NOW, makeCtx());

      expect(submitCalls).toBe(0); // the orphan never gets a fresh submit attempt
      const run = getRun(runId, { db })!;
      expect(run.status).not.toBe("succeeded");
      expect(run.status).not.toBe("failed");
      expect(listRunLegs(runId, { db }).find((l) => l.leg_index === 0)!.status).toBe("pending");
    });

    it("still advances normally (unchanged behavior) when the step has only ONE generation and it is fully confirmed", async () => {
      insertSingleStep("cc-1", 0);
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      const legId = insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(a)")) },
        { db },
      );
      markLegSubmitted(legId, { requestKey: "RK-1", chainId: "0" }, { db });
      markLegConfirmed(legId, { db });

      await driveRunOnce(runId, NOW, makeCtx());

      expect(getRun(runId, { db })!.status).toBe("succeeded");
    });
  },
);

describe(
  "stale leg-claim recovery (docs/work/khronoton-stale-claim-recovery/design.md) — a process crash strictly between a won claim and markLegSubmitted/releaseLegClaim must not permanently wedge the run",
  () => {
    /** Simulates the crash window: claims the leg (exactly like `handleSubmitLeg` does just before the real network call) but never follows up with `markLegSubmitted`/`releaseLegClaim` — leaving `status='pending'`, `claimed_at` set, long enough ago to be past `CLAIM_LEASE_MS`. */
    function simulateCrashedClaim(legId: string): void {
      claimLegForSubmit(legId, new Date(NOW.getTime() - CLAIM_LEASE_MS - 1_000).toISOString(), { db });
    }

    it("reclaims an expired claim on a parallel step's last open leg and re-submits it — the barrier clears and the run advances, with no replan and no duplicate leg (handoff scenario 1: deadline NOT yet exceeded)", async () => {
      let plannerCalls = 0;
      registerStepPlanner("rd-test-stale-claim-recovery-1", async () => {
        plannerCalls += 1;
        return { legs: [] };
      });
      insertStep(
        { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "rd-test-stale-claim-recovery-1" },
        { db },
      );
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db }); // no deadline set — never exceeded
      insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(already-confirmed)")) },
        { db },
      );
      const staleLegId = insertRunLeg(
        { runId, stepIndex: 0, legIndex: 1, definitionJson: JSON.stringify(makePlannedLeg("(crashed-mid-claim)")) },
        { db },
      );
      const legs0 = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
      markLegSubmitted(legs0[0].id, { requestKey: "RK-ALREADY", chainId: "0" }, { db });
      markLegConfirmed(legs0[0].id, { db });
      simulateCrashedClaim(staleLegId);

      submit.mockResolvedValueOnce({ requestKey: "RK-RECLAIMED-1" });
      pollRequestKeys.mockResolvedValue({ "RK-RECLAIMED-1": { result: { status: "success" } } });
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };

      await driveRunOnce(runId, NOW, makeCtx());

      expect(plannerCalls).toBe(0); // never re-consulted — the leg resubmits via the normal submit-leg path
      const legs = listRunLegs(runId, { db });
      expect(legs).toHaveLength(2); // no duplicate/second generation ever inserted
      expect(legs.find((l) => l.id === staleLegId)!.status).toBe("confirmed");
      expect(getRun(runId, { db })!.status).toBe("succeeded");
    });

    it("recovers the same way even when the step's barrier deadline has ALREADY passed at reclaim time — the existing aqp-evict-duplicate-legs guard defers to settleNonTerminalStepLegs, which resubmits the freshly-reclaimed leg without ever consulting the planner (handoff scenario 2, planner-mode)", async () => {
      let plannerCalls = 0;
      registerStepPlanner("rd-test-stale-claim-recovery-2", async () => {
        plannerCalls += 1;
        return { legs: [makePlannedLeg("(would-be-duplicate)")] };
      });
      insertStep(
        { codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName: "rd-test-stale-claim-recovery-2" },
        { db },
      );
      const runId = createRun(
        { codexCronotonId: "cc-1", stepCount: 1, deadlineAt: new Date(NOW.getTime() - 1_000).toISOString() },
        { db },
      ); // deadline already 1s in the past
      insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(already-confirmed)")) },
        { db },
      );
      const staleLegId = insertRunLeg(
        { runId, stepIndex: 0, legIndex: 1, definitionJson: JSON.stringify(makePlannedLeg("(crashed-mid-claim)")) },
        { db },
      );
      const legs0 = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
      markLegSubmitted(legs0[0].id, { requestKey: "RK-ALREADY-2", chainId: "0" }, { db });
      markLegConfirmed(legs0[0].id, { db });
      simulateCrashedClaim(staleLegId);

      submit.mockResolvedValueOnce({ requestKey: "RK-RECLAIMED-2" });
      pollRequestKeys.mockResolvedValue({ "RK-RECLAIMED-2": { result: { status: "success" } } });
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };

      await driveRunOnce(runId, NOW, makeCtx());

      expect(plannerCalls).toBe(0); // the upfront re-plan guard defers — the planner is never reached
      const legs = listRunLegs(runId, { db });
      expect(legs).toHaveLength(2); // no duplicate generation
      expect(legs.find((l) => l.id === staleLegId)!.status).toBe("confirmed");
      const run = getRun(runId, { db })!;
      expect(run.status).toBe("succeeded");
      expect(run.attempt).toBe(0); // never bumped — no replan happened at all
    });

    it("grants a `mode:'single'` step's one-and-only leg a short grace window when its stale claim is freed exactly as the deadline has already passed — it resubmits and succeeds instead of being failed outright for an operational artifact (handoff scenario 2, single-mode)", async () => {
      insertSingleStep("cc-1", 0);
      const runId = createRun(
        { codexCronotonId: "cc-1", stepCount: 1, deadlineAt: new Date(NOW.getTime() - 5_000).toISOString() },
        { db },
      ); // deadline already 5s in the past
      const legId = insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(reclaimed-single)")) },
        { db },
      );
      simulateCrashedClaim(legId);

      submit.mockResolvedValueOnce({ requestKey: "RK-SINGLE-RECLAIMED" });
      pollRequestKeys.mockResolvedValue({ "RK-SINGLE-RECLAIMED": { result: { status: "success" } } });
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };

      await driveRunOnce(runId, NOW, makeCtx());

      const run = getRun(runId, { db })!;
      expect(run.status).toBe("succeeded"); // NOT failed — the grace window gave it a real chance
      expect(listRunLegs(runId, { db })[0].status).toBe("confirmed");
    });

    it("does NOT grant any grace window when the leg's deadline passed for a reason OTHER than a stale claim — a mode:'single' step with a genuinely abandoned (never-claimed) pending leg still fails outright, exactly as before this fix", async () => {
      insertSingleStep("cc-1", 0);
      const runId = createRun(
        { codexCronotonId: "cc-1", stepCount: 1, deadlineAt: new Date(NOW.getTime() - 5_000).toISOString() },
        { db },
      );
      insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(never-claimed)")) },
        { db },
      ); // pending, claimed_at never set — not the stale-claim scenario at all

      await driveRunOnce(runId, NOW, makeCtx());

      expect(getRun(runId, { db })!.status).toBe("failed"); // unchanged pre-existing behavior
      expect(submit).not.toHaveBeenCalled();
    });

    it("leaves a claim younger than the lease completely untouched — a genuinely in-flight concurrent submit is never preempted", async () => {
      insertSingleStep("cc-1", 0);
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      const legId = insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(still-in-flight)")) },
        { db },
      );
      const recentClaim = new Date(NOW.getTime() - 5_000).toISOString(); // 5s ago, well within the 60s lease
      claimLegForSubmit(legId, recentClaim, { db });

      await driveRunOnce(runId, NOW, makeCtx());

      expect(submit).not.toHaveBeenCalled(); // claim held — no second submit attempt this pass
      expect(listRunLegs(runId, { db })[0].claimed_at).toBe(recentClaim);
    });

    it("fencing closes the real race a reviewer flagged: a merely-SLOW (not crashed) submit, reclaimed and resubmitted by a different caller before the slow one finally resolves, can never clobber the new claimant's own recorded submission", async () => {
      insertSingleStep("cc-1", 0);
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      const legId = insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(racing-leg)")) },
        { db },
      );

      // The ORIGINAL caller's own submit is slow — it never resolves until
      // the test says so, simulating a real in-flight network round-trip
      // rather than a crash.
      let resolveStaleSubmit!: (v: { requestKey: string }) => void;
      submit.mockImplementationOnce(
        () => new Promise<{ requestKey: string }>((resolve) => (resolveStaleSubmit = resolve)),
      );
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };

      const driveRunOncePromise = driveRunOnce(runId, NOW, makeCtx());
      // `driveRunOnce` is now suspended awaiting the stale submit above —
      // its own `claimLegForSubmit` call ran synchronously BEFORE that
      // await point, so the claim at `NOW` is already committed. Pump the
      // microtask queue until `submit` has actually been invoked (signing
      // itself awaits `universalSignTransaction` first), so `resolveStaleSubmit`
      // is guaranteed to be assigned before we use it below.
      for (let i = 0; i < 20 && submit.mock.calls.length === 0; i++) {
        await Promise.resolve();
      }
      expect(submit).toHaveBeenCalledTimes(1);

      // Simulate what a LATER driveRunOnce pass (a genuinely different
      // caller) does once the lease expires: free the stale claim, then
      // RE-CLAIM it — but its OWN submit is also still in flight, so
      // `status` stays genuinely 'pending' for now. This is the dangerous
      // ordering: if the stale caller's write below landed while `status`
      // were ALREADY 'submitted', the pre-existing (pre-fencing)
      // `WHERE status = 'pending'` guard alone would already reject it,
      // proving nothing new about the fencing check specifically.
      const laterNow = new Date(NOW.getTime() + CLAIM_LEASE_MS + 1_000);
      releaseExpiredLegClaims({ leaseMs: CLAIM_LEASE_MS, now: laterNow.toISOString(), runId }, { db: db });
      claimLegForSubmit(legId, laterNow.toISOString(), { db });
      expect(listRunLegs(runId, { db })[0].status).toBe("pending"); // still pending — new claimant hasn't submitted yet

      // NOW the original (stale) caller's own real network call finally
      // resolves — its submit genuinely reached the chain, it just took a
      // very long time to tell us. `status` is STILL 'pending' at this
      // exact instant, under the NEW claimant's token — only the fencing
      // check (not the status check) can catch what happens next.
      resolveStaleSubmit({ requestKey: "RK-STALE-CALLER" });

      // The stale caller's own `markLegSubmitted` call is fenced out —
      // surfaces as a thrown error for THIS pass (matching this function's
      // own documented "stopping... once an action throws" contract; a real
      // host sees this isolated per-run, e.g. via `advanceInFlightRunsOnce`'s
      // `erroredIds`), but critically does NOT corrupt the new claimant's
      // still-pending, still-claimed row.
      await expect(driveRunOncePromise).rejects.toThrow(LegAlreadySubmittedError);

      const midLeg = listRunLegs(runId, { db })[0];
      expect(midLeg.status).toBe("pending"); // untouched by the stale caller
      expect(midLeg.claimed_at).toBe(laterNow.toISOString()); // still the new claimant's own token
      expect(midLeg.request_key).toBeNull();

      // The new claimant's OWN submit now also resolves, completely
      // normally — its legitimate claim was never disturbed.
      markLegSubmitted(
        legId,
        { requestKey: "RK-NEW-CLAIMANT", chainId: "0", claimedAt: laterNow.toISOString() },
        { db },
      );

      const [leg] = listRunLegs(runId, { db });
      expect(leg.request_key).toBe("RK-NEW-CLAIMANT"); // never overwritten by the stale caller
      expect(leg.status).toBe("submitted");
    });

    it("a run wedged by a stale claim does not permanently suppress its cronoton's self-block: blocked while wedged, but a new run for the SAME cronoton can be created again once the reclaimed leg resolves and the run reaches a terminal status (handoff scenario 3)", async () => {
      insertSingleStep("cc-1", 0);
      const runId = createRun(
        { codexCronotonId: "cc-1", stepCount: 1, deadlineAt: new Date(NOW.getTime() - 5_000).toISOString() },
        { db },
      );
      const legId = insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(wedged)")) },
        { db },
      );
      simulateCrashedClaim(legId);

      // While wedged (before this driveRunOnce call fixes anything), the
      // self-block partial unique index already blocks a second run of the
      // same cronoton — this is the "silently suppresses the cronoton's next
      // fire" symptom from the handoff, confirmed directly rather than assumed.
      expect(() => createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db })).toThrow(
        RunAlreadyInFlightError,
      );

      submit.mockResolvedValueOnce({ requestKey: "RK-UNWEDGED" });
      pollRequestKeys.mockResolvedValue({ "RK-UNWEDGED": { result: { status: "success" } } });
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };
      await driveRunOnce(runId, NOW, makeCtx());

      expect(getRun(runId, { db })!.status).toBe("succeeded");
      // Self-block cleared — a fresh run for the SAME cronoton is no longer blocked.
      expect(() => createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db })).not.toThrow();
    });
  },
);

describe(
  "bounded-concurrent leg submission (docs/work/bounded-concurrent-leg-submission/design.md) — a parallel step's many pending legs submit with bounded concurrency instead of strictly one at a time",
  () => {
    /** Builds a parallel-mode step with `count` pre-inserted, never-submitted legs — the planner itself is never actually consulted (legs already exist, so `driveRunOnce`'s outer loop goes straight to submit/poll/advance, exactly like a genuine mid-fan-out resume). */
    function insertParallelStepWithLegs(plannerName: string, count: number): string {
      registerStepPlanner(plannerName, async () => ({ legs: [] }));
      insertStep({ codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName }, { db });
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      for (let i = 0; i < count; i++) {
        insertRunLeg(
          { runId, stepIndex: 0, legIndex: i, definitionJson: JSON.stringify(makePlannedLeg(`(leg-${i})`)) },
          { db },
        );
      }
      return runId;
    }

    /** A `submit` mock whose resolution the test controls explicitly — every call pushes a resolver instead of resolving immediately, so the test can pump exactly one wave at a time and assert on `submit.mock.calls.length` between waves. */
    function installControlledSubmit(): Array<() => void> {
      const resolvers: Array<() => void> = [];
      let counter = 0;
      submit.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolvers.push(() => {
              counter += 1;
              resolve({ requestKey: `RK-${counter}` });
            });
          }),
      );
      pollRequestKeys.mockImplementation(async (keys: string[]) =>
        Object.fromEntries(keys.map((k) => [k, { result: { status: "success" } }])),
      );
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };
      return resolvers;
    }

    it("never has more than submitConcurrency submit calls in flight at once, across multiple waves including a short final wave, and every leg eventually submits and confirms", async () => {
      const K = 13;
      const N = 4;
      const runId = insertParallelStepWithLegs("rd-test-bounded-concurrency-1", K);
      const resolvers = installControlledSubmit();

      const drivePromise = driveRunOnce(runId, NOW, makeCtx({ config: { submitConcurrency: N } }));

      let started = 0;
      while (started < K) {
        const expectedThisFar = Math.min(started + N, K);
        for (let i = 0; i < 50 && submit.mock.calls.length < expectedThisFar; i++) {
          await Promise.resolve();
        }
        // Never more than one wave's worth ahead of what's been resolved —
        // the bound held even transiently, not just in the final tally.
        expect(submit.mock.calls.length).toBe(expectedThisFar);
        const wave = resolvers.splice(0, resolvers.length);
        wave.forEach((resolve) => resolve());
        started += wave.length;
        await Promise.resolve();
      }

      await drivePromise;

      const legs = listRunLegs(runId, { db });
      expect(legs).toHaveLength(K);
      expect(legs.every((l) => l.status === "confirmed")).toBe(true);
      expect(submit).toHaveBeenCalledTimes(K);
      expect(getRun(runId, { db })!.status).toBe("succeeded");
    });

    it("defaults to DEFAULT_SUBMIT_CONCURRENCY (20) when submitConcurrency is omitted from config", async () => {
      const K = DEFAULT_SUBMIT_CONCURRENCY + 5; // enough to prove the pool reaches the REAL default, not some smaller accidental cap
      const runId = insertParallelStepWithLegs("rd-test-bounded-concurrency-default", K);
      const resolvers = installControlledSubmit();

      const drivePromise = driveRunOnce(runId, NOW, makeCtx()); // no submitConcurrency override at all

      let started = 0;
      while (started < K) {
        const expectedThisFar = Math.min(started + DEFAULT_SUBMIT_CONCURRENCY, K);
        for (let i = 0; i < 50 && submit.mock.calls.length < expectedThisFar; i++) {
          await Promise.resolve();
        }
        expect(submit.mock.calls.length).toBe(expectedThisFar);
        const wave = resolvers.splice(0, resolvers.length);
        wave.forEach((resolve) => resolve());
        started += wave.length;
        await Promise.resolve();
      }

      await drivePromise;
      expect(submit).toHaveBeenCalledTimes(K);
      expect(listRunLegs(runId, { db }).every((l) => l.status === "confirmed")).toBe(true);
    });

    it("clamps a zero/negative submitConcurrency UP to at least 1 — exactly one submit call in flight at a time, never zero concurrency (a hang) or unbounded", async () => {
      const K = 3;
      const runId = insertParallelStepWithLegs("rd-test-bounded-concurrency-clamp", K);
      const resolvers = installControlledSubmit();

      const drivePromise = driveRunOnce(runId, NOW, makeCtx({ config: { submitConcurrency: -5 } }));

      for (let wave = 0; wave < K; wave++) {
        for (let i = 0; i < 50 && submit.mock.calls.length <= wave; i++) {
          await Promise.resolve();
        }
        expect(submit.mock.calls.length).toBe(wave + 1); // exactly one more than the last wave, never two at once
        const toResolve = resolvers.splice(0, resolvers.length);
        expect(toResolve).toHaveLength(1); // only ever one pending at a time
        toResolve[0]();
        await Promise.resolve();
      }

      await drivePromise;
      expect(submit).toHaveBeenCalledTimes(K);
      expect(listRunLegs(runId, { db }).every((l) => l.status === "confirmed")).toBe(true);
    });
  },
);

describe(
  "driveRunOnce — Pythia-capable batch routing (docs/work/pythia-batch-routing/design.md §4) — a collapsed submit-leg batch routes through client.broadcast/openBatch instead of per-leg submit, when the resolved client is capable and the batch has more than one leg",
  () => {
    /** Mirrors the bounded-concurrency describe's own `insertParallelStepWithLegs` helper (never consults the planner — legs already exist, driveRunOnce's outer loop goes straight to submit/poll/advance), extended with an optional per-leg `definitionJson` override so one leg in the batch can be made malformed. */
    function insertParallelStepWithLegs(
      plannerName: string,
      count: number,
      overrides: Record<number, { definitionJson?: string; referenceTag?: string }> = {},
    ): string {
      registerStepPlanner(plannerName, async () => ({ legs: [] }));
      insertStep({ codexCronotonId: "cc-1", stepIndex: 0, mode: "planner", plannerName }, { db });
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      for (let i = 0; i < count; i++) {
        const override = overrides[i];
        insertRunLeg(
          {
            runId,
            stepIndex: 0,
            legIndex: i,
            definitionJson: override?.definitionJson ?? JSON.stringify(makePlannedLeg(`(leg-${i})`)),
            referenceTag: override?.referenceTag,
          },
          { db },
        );
      }
      return runId;
    }

    it("(a) a step with 1 pending leg never calls broadcast/openBatch even when the resolved client exposes them (capability check requires batch.length > 1)", async () => {
      const runId = insertParallelStepWithLegs("rd-test-pythia-single-leg", 1);
      currentClient = makePythiaCapableClient();

      await driveRunOnce(runId, NOW, makeCtx());

      expect(broadcast).not.toHaveBeenCalled();
      expect(openBatch).not.toHaveBeenCalled();
      expect(submit).toHaveBeenCalledTimes(1);
      expect(listRunLegs(runId, { db })[0]?.status).toBe("submitted");
    });

    it("(b) a step with 5 pending legs and a Pythia-capable client calls broadcast exactly once with all 5 signed cmds/tags, never calls client.submit, and all 5 legs end up submitted with distinct request keys", async () => {
      const K = 5;
      const overrides = Object.fromEntries(
        Array.from({ length: K }, (_, i) => [i, { referenceTag: `tag-${i}` }]),
      );
      const runId = insertParallelStepWithLegs("rd-test-pythia-broadcast", K, overrides);
      currentClient = makePythiaCapableClient();
      // Distinct derived request keys (REQ-23's hash-of-signed-cmd derivation)
      // require a distinct `signed.hash` per leg — the file's own default
      // fixture returns a FIXED hash for every call, which is fine for every
      // OTHER test here (none of them assert distinctness), but this one
      // specifically does.
      let signCounter = 0;
      universalSignTransaction.mockImplementation(async () => {
        signCounter += 1;
        return { cmd: "{}", hash: `SIGNED-HASH-${signCounter}`, sigs: [{ sig: "x" }] };
      });

      await driveRunOnce(runId, NOW, makeCtx());

      expect(broadcast).toHaveBeenCalledTimes(1);
      const [cmds, referenceTags] = broadcast.mock.calls[0] as [unknown[], Array<string | undefined>];
      expect(cmds).toHaveLength(K);
      expect(referenceTags).toEqual(["tag-0", "tag-1", "tag-2", "tag-3", "tag-4"]);
      expect(submit).not.toHaveBeenCalled();

      const legs = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
      expect(legs).toHaveLength(K);
      expect(legs.every((l) => l.status === "submitted")).toBe(true);
      expect(new Set(legs.map((l) => l.request_key)).size).toBe(K);
    });

    it("(c) a step with 60 pending legs and a Pythia-capable client calls openBatch once, appendToBatch once, and finalizeBatch once with totalExpected === 60, and all 60 legs end up submitted with batch_id equal to the mocked openBatch's returned id", async () => {
      const K = 60;
      const runId = insertParallelStepWithLegs("rd-test-pythia-batch-lifecycle", K);
      currentClient = makePythiaCapableClient();
      openBatch.mockResolvedValue({ batchId: "BATCH-60", chainId: "0" });

      await driveRunOnce(runId, NOW, makeCtx());

      expect(openBatch).toHaveBeenCalledTimes(1);
      expect(openBatch).toHaveBeenCalledWith("0");
      expect(appendToBatch).toHaveBeenCalledTimes(1);
      expect(appendToBatch.mock.calls[0][0]).toBe("BATCH-60");
      expect((appendToBatch.mock.calls[0][1] as unknown[]).length).toBe(K);
      expect(finalizeBatch).toHaveBeenCalledTimes(1);
      expect(finalizeBatch).toHaveBeenCalledWith("BATCH-60", K);
      expect(broadcast).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();

      const legs = listRunLegs(runId, { db });
      expect(legs).toHaveLength(K);
      expect(legs.every((l) => l.status === "submitted")).toBe(true);
      expect(legs.every((l) => l.batch_id === "BATCH-60")).toBe(true);
    });

    it("(d) a step with 5 pending legs where ONE leg's stored definition_json is malformed still delivers the other 4 via one broadcast call, and the broken leg stays pending", async () => {
      const K = 5;
      const runId = insertParallelStepWithLegs("rd-test-pythia-one-broken-leg", K, {
        2: { definitionJson: "{not-valid-json" },
      });
      currentClient = makePythiaCapableClient();
      const onAudit = vi.fn();

      await driveRunOnce(runId, NOW, makeCtx({ onAudit }));

      expect(broadcast).toHaveBeenCalledTimes(1);
      const [cmds] = broadcast.mock.calls[0] as [unknown[]];
      expect(cmds).toHaveLength(K - 1);

      const legs = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
      expect(legs[2].status).toBe("pending");
      expect(legs[2].claimed_at).toBeNull();
      expect(legs.filter((l) => l.leg_index !== 2).every((l) => l.status === "submitted")).toBe(true);
      expect(onAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "codex_cronoton_run_leg.submit_failed",
          result: "failure",
          targetKind: "codex_cronoton_run_leg",
          targetId: legs[2].id,
        }),
      );
    });

    it("(e) a step with 5 pending legs whose mock broadcast rejects: all 5 legs stay pending with claimed_at cleared, broadcast was called exactly once, and none of them are submitted", async () => {
      const K = 5;
      const runId = insertParallelStepWithLegs("rd-test-pythia-broadcast-rejects", K);
      currentClient = makePythiaCapableClient();
      broadcast.mockRejectedValue(new Error("pythia broadcast failed"));

      await driveRunOnce(runId, NOW, makeCtx());

      expect(broadcast).toHaveBeenCalledTimes(1);
      const legs = listRunLegs(runId, { db });
      expect(legs).toHaveLength(K);
      expect(legs.every((l) => l.status === "pending")).toBe(true);
      expect(legs.every((l) => l.claimed_at === null)).toBe(true);
    });

    it("(f) a step with 5 pending legs and a client that does NOT expose openBatch/broadcast makes zero calls to any Pythia method, behaving exactly as today's per-leg submit path", async () => {
      const K = 5;
      const runId = insertParallelStepWithLegs("rd-test-pythia-incapable-client", K);
      // Deliberately the PLAIN client (same as every pre-existing test in
      // this file) — `broadcast`/`openBatch`/`appendToBatch`/`finalizeBatch`
      // exist as module-level spies (shared with the capable-client tests
      // above) but are never attached to `currentClient` here, so a call to
      // any of them would show up on these same shared spies.
      currentClient = { dirtyRead, submit, listen };

      await driveRunOnce(runId, NOW, makeCtx());

      expect(broadcast).not.toHaveBeenCalled();
      expect(openBatch).not.toHaveBeenCalled();
      expect(appendToBatch).not.toHaveBeenCalled();
      expect(finalizeBatch).not.toHaveBeenCalled();
      expect(submit).toHaveBeenCalledTimes(K);
      expect(listRunLegs(runId, { db }).every((l) => l.status === "submitted")).toBe(true);
    });

    it("(g) a broadcast response with a null requestKey at one index releases that leg's claim and audits the exclusion — a successful HTTP call does not mean every cmd was delivered; driveRunOnce's own outer loop then self-heals it via a single-leg retry within the SAME call, never silently losing it", async () => {
      const K = 5;
      const runId = insertParallelStepWithLegs("rd-test-pythia-null-requestkey", K);
      currentClient = makePythiaCapableClient();
      broadcast.mockImplementation(async (cmds: unknown[]) => ({
        chainId: 0,
        requestKeys: cmds.map((_c, i) => (i === 2 ? null : `RK-${i}`)),
        excludedByGas: [],
        perSource: [],
      }));
      const onAudit = vi.fn();
      const legsBefore = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);

      await driveRunOnce(runId, NOW, makeCtx({ onAudit }));

      // The exclusion itself: proven directly via the audit event, which
      // fires at the moment this leg's claim is released — independent of
      // whatever happens to it afterward.
      expect(onAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          targetKind: "codex_cronoton_run_leg",
          targetId: legsBefore[2].id,
          detail: expect.objectContaining({
            legIndex: 2,
            error: expect.stringContaining("did not deliver this cmd"),
          }),
        }),
      );
      // The broadcast call carried all 5 — leg 2's exclusion was Pythia's
      // own per-cmd signal, not something this function filtered out
      // beforehand.
      expect(broadcast).toHaveBeenCalledTimes(1);
      expect((broadcast.mock.calls[0][0] as unknown[]).length).toBe(K);
      // Self-healing: released means immediately re-claimable, so
      // driveRunOnce's own outer loop (within this SAME call) picks leg 2
      // up again as the only remaining pending leg (batch.length === 1,
      // falls to the existing single-submit path) and delivers it that way
      // — proving the exclusion is a genuine retry signal, never a silent
      // drop.
      expect(submit).toHaveBeenCalledTimes(1);
      const legsAfter = listRunLegs(runId, { db });
      expect(legsAfter.every((l) => l.status === "submitted")).toBe(true);
    });

    it("(h) a broadcast response listing an index in excludedByGas releases that leg's claim identically to a null requestKey, and it is likewise self-healed via a retry before driveRunOnce returns", async () => {
      const K = 4;
      const runId = insertParallelStepWithLegs("rd-test-pythia-excluded-by-gas", K);
      currentClient = makePythiaCapableClient();
      broadcast.mockImplementation(async (cmds: unknown[]) => ({
        chainId: 0,
        requestKeys: cmds.map((_c, i) => (i === 1 ? null : `RK-${i}`)),
        excludedByGas: [1],
        perSource: [],
      }));
      const onAudit = vi.fn();
      const legsBefore = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);

      await driveRunOnce(runId, NOW, makeCtx({ onAudit }));

      expect(onAudit).toHaveBeenCalledWith(
        expect.objectContaining({ targetKind: "codex_cronoton_run_leg", targetId: legsBefore[1].id }),
      );
      expect(submit).toHaveBeenCalledTimes(1); // the self-healing retry
      expect(listRunLegs(runId, { db }).every((l) => l.status === "submitted")).toBe(true);
    });

    it("(i) a bookkeeping failure AFTER successful delivery (markLegSubmitted throws for one already-delivered survivor, via a genuine concurrent claim-steal) does NOT release that leg's claim, and every OTHER survivor is still correctly marked submitted — the CRITICAL fix: delivery and bookkeeping have different failure semantics", async () => {
      const K = 3;
      const runId = insertParallelStepWithLegs("rd-test-pythia-post-delivery-bookkeeping-failure", K);
      currentClient = makePythiaCapableClient();
      // Simulate a genuine concurrent caller stealing leg #1's claim WHILE
      // the broadcast call is in flight (a real possibility this codebase's
      // own docs already describe — `executeNow` racing the background
      // loop, or the stale-claim-lease sweep) — done as a side effect
      // inside the mocked `broadcast` call itself, so it happens strictly
      // between this function's own `claimLegForSubmit` (phase 1, already
      // done by the time broadcast is called) and its `markLegSubmitted`
      // (phase 2, not yet reached). The exact fencing token this function
      // used is `NOW.toISOString()`; stealing the claim with a DIFFERENT
      // token means this function's own eventual `markLegSubmitted` call
      // for leg #1 will match zero rows and genuinely throw
      // `LegAlreadySubmittedError` — not a mocked throw, the real one.
      let stolenLegId: string | undefined;
      broadcast.mockImplementation(async (cmds: unknown[]) => {
        const legs = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
        stolenLegId = legs[1].id;
        releaseLegClaim(stolenLegId, NOW.toISOString(), { db });
        claimLegForSubmit(stolenLegId, "STOLEN-BY-CONCURRENT-CALLER", { db });
        return {
          chainId: 0,
          requestKeys: cmds.map((_c, i) => `RK-${i}`),
          excludedByGas: [],
          perSource: [],
        };
      });
      const onAudit = vi.fn();

      await driveRunOnce(runId, NOW, makeCtx({ onAudit }));

      const legs = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
      // The stolen leg: NOT released back to unclaimed (that would let a
      // later pass rebuild and redeliver an ALREADY-delivered transaction —
      // the exact double-submission this fix closes). Still carries the
      // CONCURRENT caller's own claim token, status still pending (its own
      // markLegSubmitted never ran either, since THIS function's call threw
      // for it) — ownership now belongs to whoever holds that token, not to
      // this function releasing it out from under them.
      expect(legs[1].status).toBe("pending");
      expect(legs[1].claimed_at).toBe("STOLEN-BY-CONCURRENT-CALLER");
      // The other two survivors: genuinely delivered AND correctly recorded.
      expect(legs[0].status).toBe("submitted");
      expect(legs[2].status).toBe("submitted");
      expect(onAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          targetKind: "codex_cronoton_run_leg",
          targetId: stolenLegId,
          detail: expect.objectContaining({
            error: expect.stringContaining("claim deliberately left in place, NOT released"),
          }),
        }),
      );
    });

    it("(j) a delivery failure (broadcast rejects) audits ONE event PER leg, correctly paired targetKind:'codex_cronoton_run_leg' with that leg's OWN id — not one malformed event naming the run's id", async () => {
      const K = 3;
      const runId = insertParallelStepWithLegs("rd-test-pythia-audit-pairing", K);
      currentClient = makePythiaCapableClient();
      broadcast.mockRejectedValue(new Error("pythia broadcast failed"));
      const onAudit = vi.fn();

      await driveRunOnce(runId, NOW, makeCtx({ onAudit }));

      const legs = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
      for (const leg of legs) {
        expect(onAudit).toHaveBeenCalledWith(
          expect.objectContaining({ targetKind: "codex_cronoton_run_leg", targetId: leg.id }),
        );
      }
      // Never the run's own id passed off as a leg id.
      expect(onAudit).not.toHaveBeenCalledWith(expect.objectContaining({ targetId: runId }));
    });

    it("(k) Config.pythiaBroadcastMaxLegs overrides the default 50-leg broadcast/batch threshold — set to 3, a 5-survivor batch routes through openBatch/appendToBatch/finalizeBatch instead of broadcast", async () => {
      const K = 5;
      const runId = insertParallelStepWithLegs("rd-test-pythia-broadcast-max-legs-override", K);
      currentClient = makePythiaCapableClient();
      openBatch.mockResolvedValue({ batchId: "BATCH-OVERRIDE", chainId: "0" });

      await driveRunOnce(runId, NOW, makeCtx({ config: { pythiaBroadcastMaxLegs: 3 } }));

      expect(broadcast).not.toHaveBeenCalled();
      expect(openBatch).toHaveBeenCalledTimes(1);
      expect(appendToBatch).toHaveBeenCalledTimes(1);
      expect(finalizeBatch).toHaveBeenCalledWith("BATCH-OVERRIDE", K);
      const legs = listRunLegs(runId, { db });
      expect(legs.every((l) => l.status === "submitted" && l.batch_id === "BATCH-OVERRIDE")).toBe(true);
    });

    it("(l) Config.pythiaMaxBatchItems refuses a survivor count over the configured cap BEFORE any delivery call — set to 3, a 4-survivor batch calls neither broadcast nor openBatch, every survivor's leg is released back to pending with claimed_at cleared, and onAudit fires once per survivor naming both the actual count and the limit", async () => {
      const K = 4;
      const runId = insertParallelStepWithLegs("rd-test-pythia-max-batch-items-over-limit", K);
      currentClient = makePythiaCapableClient();
      const onAudit = vi.fn();
      const legsBefore = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);

      await driveRunOnce(runId, NOW, makeCtx({ onAudit, config: { pythiaMaxBatchItems: 3 } }));

      expect(broadcast).not.toHaveBeenCalled();
      expect(openBatch).not.toHaveBeenCalled();
      expect(appendToBatch).not.toHaveBeenCalled();
      expect(finalizeBatch).not.toHaveBeenCalled();

      const legsAfter = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
      expect(legsAfter).toHaveLength(K);
      expect(legsAfter.every((l) => l.status === "pending")).toBe(true);
      expect(legsAfter.every((l) => l.claimed_at === null)).toBe(true);

      for (const leg of legsBefore) {
        expect(onAudit).toHaveBeenCalledWith(
          expect.objectContaining({
            action: "codex_cronoton_run_leg.submit_failed",
            result: "failure",
            targetKind: "codex_cronoton_run_leg",
            targetId: leg.id,
            detail: expect.objectContaining({
              legIndex: leg.leg_index,
              error: expect.stringMatching(/4.*3|3.*4/),
            }),
          }),
        );
      }
    });

    // The Pythia batched-gas-sizing path (docs/work/pythia-simulate-batch-gas/
    // design.md) — `Config.pythiaSimulateBatchGas`, gated independently of
    // Pythia delivery-batch capability (`broadcast`/`openBatch`, already
    // covered above), switches HOW an AUTO-gas leg's gas is sized before
    // signing: one `client.simulateBatch` call instead of N sequential
    // `client.preflightRead` calls. Every case below also exercises the
    // SAME broadcast delivery path proven above — only the build/sign step
    // changes.
    function expectedCalibratedGas(gasUsed: number): number {
      return declareGasLimit(
        {
          simulatedGas: gasUsed,
          // T1 (docs/work/pythia-manual-gas-batching/design.md) fixed
          // `buildAndSignGroup`'s own batched calibration call to
          // `simIncludesSize: false` (a `simulateBatch`-sourced gas figure
          // is a `preflight: false` reading, same as a dirty read — unlike
          // the single-leg `buildAndSignTransaction` AUTO-gas branch, which
          // genuinely calls `preflightRead` and correctly stays `true`).
          // Stale `true` here (pre-T1) made this test fail the instant T1
          // landed in `executor.ts` — not a T2 behavior change, just this
          // helper catching up to match.
          simIncludesSize: false,
          cmdBytes: Buffer.byteLength("{}", "utf8"), // this file's fake builder's fixed unsigned `tx.cmd`
          ed25519Signers: 1,
          ceiling: AUTO_GAS_CEILING,
        },
        (g) => calculateAutoGasLimit(g),
      ).gasLimit;
    }

    it("(m) pythiaSimulateBatchGas:true with a simulate-capable client and 3 AUTO-gas legs bypasses preflightRead entirely, calls simulateBatch, and all 3 legs end up submitted with distinct calibrated gas limits", async () => {
      const K = 3;
      const overrides = Object.fromEntries(
        Array.from({ length: K }, (_, i) => [i, { definitionJson: JSON.stringify(makeAutoGasLeg(`(leg-${i})`)) }]),
      );
      const runId = insertParallelStepWithLegs("rd-test-pythia-simulate-batch-auto-gas", K, overrides);
      currentClient = makePythiaSimulateCapableClient();
      const gasValues = [500, 5000, 50000];
      simulateBatch.mockImplementation(async (_chainId: string, cmds: unknown[]) =>
        cmds.map((_c, i) => ({ index: i, response: { result: { status: "success" }, gas: gasValues[i] } })),
      );

      await driveRunOnce(runId, NOW, makeCtx({ config: { pythiaSimulateBatchGas: true } }));

      expect(preflightRead).not.toHaveBeenCalled();
      expect(simulateBatch).toHaveBeenCalledTimes(1);
      const legs = listRunLegs(runId, { db });
      expect(legs).toHaveLength(K);
      expect(legs.every((l) => l.status === "submitted")).toBe(true);

      // The LAST 3 `setMeta` calls are each leg's CALIBRATED rebuild (the
      // first build, at the ceiling, happens before gas is known) — distinct
      // per leg, matching each leg's own distinct simulated gas value.
      const rebuildGasLimits = setMetaGasLimits.slice(-K);
      expect(rebuildGasLimits).toEqual(gasValues.map(expectedCalibratedGas));
      expect(new Set(rebuildGasLimits).size).toBe(K);
    });

    // (n) originally asserted the OPPOSITE of what follows: that an
    // all-manual-gas batch's `useBatchedSim` gate was correctly SKIPPED
    // (simulateBatch never called, dirtyRead called per leg) because
    // `useBatchedSim` required at least one AUTO-gas leg. That requirement
    // is the exact gap `docs/work/pythia-manual-gas-batching/design.md`
    // closes: now that T1 made `buildAndSignBatchForDelivery` correct for an
    // all-manual-gas input, gating the batched path behind "AUTO-gas present"
    // was a structural no-op for any manual-gas-only step (the handoff's own
    // `VaultRewardsEvictor` evict case). This is a DELIBERATE, EXPECTED
    // behavior change from this topic, not a regression — `simulateBatch` is
    // now called (not skipped) and `dirtyRead` is NOT called for this exact
    // input. Verified via revert-and-reproduce: with the old
    // `claimed.some((c) => c.definition.config.autoGasLimit) &&` conjunct
    // still in place, this test fails — `simulateBatch` is never called (0
    // calls) and `dirtyRead` is called 3 times instead, because the 3
    // manual-gas legs take the per-leg `buildAndSignForDelivery` branch, not
    // the batched one.
    it("(n) pythiaSimulateBatchGas:true with a batch of ONLY manual-gas legs NOW calls simulateBatch (not skipped), and dirtyRead is never called — the gap this topic closes", async () => {
      const K = 3;
      const runId = insertParallelStepWithLegs("rd-test-pythia-simulate-batch-manual-only", K);
      currentClient = makePythiaSimulateCapableClient();
      simulateBatch.mockImplementation(async (_chainId: string, cmds: unknown[]) =>
        cmds.map((_c, i) => ({ index: i, response: { result: { status: "success" } } })),
      );

      await driveRunOnce(runId, NOW, makeCtx({ config: { pythiaSimulateBatchGas: true } }));

      expect(simulateBatch).toHaveBeenCalledTimes(1);
      expect(dirtyRead).not.toHaveBeenCalled();
      const legs = listRunLegs(runId, { db });
      expect(legs.every((l) => l.status === "submitted")).toBe(true);
    });

    it("(n2) pythiaSimulateBatchGas:false (unset) with a batch of ONLY manual-gas legs and a simulate-capable client still takes the per-leg dirtyRead path — the flag itself (not just capability) gates the batched path, even post-fix", async () => {
      const K = 3;
      const runId = insertParallelStepWithLegs("rd-test-pythia-simulate-batch-manual-only-flag-off", K);
      currentClient = makePythiaSimulateCapableClient();

      await driveRunOnce(runId, NOW, makeCtx());

      expect(simulateBatch).not.toHaveBeenCalled();
      expect(dirtyRead).toHaveBeenCalledTimes(K);
      const legs = listRunLegs(runId, { db });
      expect(legs.every((l) => l.status === "submitted")).toBe(true);
    });

    it("(o) pythiaSimulateBatchGas:false (unset) with AUTO-gas legs and a simulate-capable client never calls simulateBatch, falling back to preflightRead per leg exactly as before this topic", async () => {
      const K = 3;
      const overrides = Object.fromEntries(
        Array.from({ length: K }, (_, i) => [i, { definitionJson: JSON.stringify(makeAutoGasLeg(`(leg-${i})`)) }]),
      );
      const runId = insertParallelStepWithLegs("rd-test-pythia-simulate-batch-flag-off", K, overrides);
      currentClient = makePythiaSimulateCapableClient();
      preflightRead.mockResolvedValue({ result: { status: "success" }, gas: 700 });

      await driveRunOnce(runId, NOW, makeCtx());

      expect(simulateBatch).not.toHaveBeenCalled();
      expect(preflightRead).toHaveBeenCalledTimes(K);
      const legs = listRunLegs(runId, { db });
      expect(legs.every((l) => l.status === "submitted")).toBe(true);
    });

    it("(p) pythiaSimulateBatchGas:true but client.simulateBatch is absent falls back to preflightRead per leg, identically to the flag being off", async () => {
      const K = 3;
      const overrides = Object.fromEntries(
        Array.from({ length: K }, (_, i) => [i, { definitionJson: JSON.stringify(makeAutoGasLeg(`(leg-${i})`)) }]),
      );
      const runId = insertParallelStepWithLegs("rd-test-pythia-simulate-batch-capability-absent", K, overrides);
      // Pythia-batch-capable (broadcast/openBatch) but NOT simulate-capable —
      // the capability check must gate the batched path independently of
      // the config flag.
      currentClient = { ...makePythiaCapableClient(), preflightRead };
      preflightRead.mockResolvedValue({ result: { status: "success" }, gas: 700 });

      await driveRunOnce(runId, NOW, makeCtx({ config: { pythiaSimulateBatchGas: true } }));

      expect(simulateBatch).not.toHaveBeenCalled();
      expect(preflightRead).toHaveBeenCalledTimes(K);
      const legs = listRunLegs(runId, { db });
      expect(legs.every((l) => l.status === "submitted")).toBe(true);
    });

    it("(q) one leg in an otherwise-AUTO-gas batch fails its simulate result, releasing and auditing ONLY that leg's claim while its siblings still end up submitted", async () => {
      const K = 3;
      const overrides = Object.fromEntries(
        Array.from({ length: K }, (_, i) => [i, { definitionJson: JSON.stringify(makeAutoGasLeg(`(leg-${i})`)) }]),
      );
      const runId = insertParallelStepWithLegs("rd-test-pythia-simulate-batch-partial-failure", K, overrides);
      currentClient = makePythiaSimulateCapableClient();
      // The failed leg self-heals via the SAME call's single-leg retry below
      // (batch.length === 1 at that point falls back to the per-leg
      // `preflightRead` path, not `simulateBatch` — see case (a)'s own
      // capability-gate precedent) — mocked so that retry succeeds too.
      preflightRead.mockResolvedValue({ result: { status: "success" }, gas: 700 });
      simulateBatch.mockImplementation(async (_chainId: string, cmds: unknown[]) =>
        cmds.map((_c, i) =>
          i === 1
            ? { index: i, response: { result: { status: "failure", error: { message: "simulated failure" } } } }
            : { index: i, response: { result: { status: "success" }, gas: 700 } },
        ),
      );
      const onAudit = vi.fn();
      const legsBefore = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);

      await driveRunOnce(runId, NOW, makeCtx({ onAudit, config: { pythiaSimulateBatchGas: true } }));

      expect(onAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "codex_cronoton_run_leg.submit_failed",
          result: "failure",
          targetKind: "codex_cronoton_run_leg",
          targetId: legsBefore[1].id,
        }),
      );
      const legsAfter = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
      // The failed leg's claim was released, and — since it's now the only
      // remaining pending leg — driveRunOnce's own outer loop self-heals it
      // within this SAME call via the single-leg submit path (preflightRead,
      // not simulateBatch, since batch.length === 1 at that point).
      expect(legsAfter.every((l) => l.status === "submitted")).toBe(true);
      expect(legsAfter[0].id).toBe(legsBefore[0].id);
      expect(legsAfter[2].id).toBe(legsBefore[2].id);
    });

    // `built_at` wiring (docs/work/khronoton-live-build-progress/design.md) —
    // `submitBatchViaPythia`'s two PASS 2 branches (non-batched per-leg loop,
    // batched `onLegBuilt` callback) each stamp `built_at` the instant a
    // leg's own build genuinely succeeds.
    it("(s) non-batched path: 3 legs, all succeed — built_at is stamped per-leg, each no later than its own submitted_at", async () => {
      const K = 3;
      const runId = insertParallelStepWithLegs("rd-test-pythia-built-at-nonbatched", K);
      // Pythia-batch-capable (so this still routes through
      // `submitBatchViaPythia`) but NOT simulate-capable, and no AUTO-gas
      // legs either — `useBatchedSim` stays false, so PASS 2 takes the
      // non-batched `buildAndSignForDelivery` loop, not the batched call.
      currentClient = makePythiaCapableClient();

      await driveRunOnce(runId, NOW, makeCtx());

      const legs = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
      expect(legs).toHaveLength(K);
      for (const leg of legs) {
        expect(leg.status).toBe("submitted");
        expect(leg.built_at).not.toBeNull();
        expect(leg.submitted_at).not.toBeNull();
        expect(leg.built_at! <= leg.submitted_at!).toBe(true);
      }
    });

    it("(t) batched AUTO-gas path: 3 legs, all succeed — built_at is stamped per-leg via the onLegBuilt callback (proven by markLegBuilt's own call count/arguments), not once for the whole group after buildAndSignBatchForDelivery returns", async () => {
      const K = 3;
      const overrides = Object.fromEntries(
        Array.from({ length: K }, (_, i) => [i, { definitionJson: JSON.stringify(makeAutoGasLeg(`(leg-${i})`)) }]),
      );
      const runId = insertParallelStepWithLegs("rd-test-pythia-built-at-batched", K, overrides);
      currentClient = makePythiaSimulateCapableClient();
      simulateBatch.mockImplementation(async (_chainId: string, cmds: unknown[]) =>
        cmds.map((_c, i) => ({ index: i, response: { result: { status: "success" }, gas: 700 } })),
      );
      const legsBefore = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
      const markLegBuiltSpy = vi.spyOn(runsStoreModule, "markLegBuilt");

      await driveRunOnce(runId, NOW, makeCtx({ config: { pythiaSimulateBatchGas: true } }));

      // The real property under test: markLegBuilt genuinely fired once PER
      // LEG, in leg order, via the callback — not once for the whole group
      // after the batched call resolved.
      expect(markLegBuiltSpy).toHaveBeenCalledTimes(K);
      expect(markLegBuiltSpy.mock.calls.map((call) => call[0])).toEqual(legsBefore.map((l) => l.id));

      const legs = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
      expect(legs).toHaveLength(K);
      for (const leg of legs) {
        expect(leg.status).toBe("submitted");
        expect(leg.built_at).not.toBeNull();
        expect(leg.submitted_at).not.toBeNull();
        expect(leg.built_at! <= leg.submitted_at!).toBe(true);
      }
    });

    it("(u) a leg whose build/parse FAILS (reusing case (d)'s malformed-definition fixture) never gets built_at stamped, while its succeeding siblings' built_at IS set", async () => {
      const K = 5;
      const runId = insertParallelStepWithLegs("rd-test-pythia-built-at-failure", K, {
        2: { definitionJson: "{not-valid-json" },
      });
      currentClient = makePythiaCapableClient();

      await driveRunOnce(runId, NOW, makeCtx());

      const legs = listRunLegs(runId, { db }).sort((a, b) => a.leg_index - b.leg_index);
      expect(legs[2].status).toBe("pending");
      expect(legs[2].built_at).toBeNull();
      expect(legs.filter((l) => l.leg_index !== 2).every((l) => l.built_at !== null)).toBe(true);
    });
  },
);

describe(
  "reconcileStrandedLegs — the RECOMMENDED COMPANION sweep: heals data already stranded BEFORE the zero-new-legs fix shipped, or by any other cause",
  () => {
    it("confirms a stranded leg under an ALREADY-TERMINAL (succeeded) run, from a real /poll success — exactly the hand-healing the handoff's own report describes", async () => {
      insertSingleStep("cc-1", 0);
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      const legId = insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(a)")) },
        { db },
      );
      markLegSubmitted(legId, { requestKey: "RK-STRANDED", chainId: "0" }, { db });
      // The run is already terminal — `advanceInFlightRunsOnce`'s own
      // `listInFlightRuns` would never touch this again; the sweep is the
      // ONLY thing that can still heal it.
      db.prepare(`UPDATE codex_cronoton_runs SET status = 'succeeded' WHERE id = ?`).run(runId);

      pollRequestKeys.mockResolvedValue({ "RK-STRANDED": { result: { status: "success", data: "ok" } } });
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };

      const result = await reconcileStrandedLegs(makeCtx());

      // `revived: 0` added alongside `confirmed`/`failed` (docs/work/
      // chainweb-330-stoa1-mempool-reaper/design.md's additive return-shape
      // change) — this fixture's client has no `mempoolMember`, so the new
      // tier never runs.
      expect(result).toEqual({ confirmed: 1, failed: 0, revived: 0 });
      expect(listRunLegs(runId, { db })[0].status).toBe("confirmed");
      expect(getRun(runId, { db })!.status).toBe("succeeded"); // the run's own status is untouched
    });

    it("marks a stranded leg failed from a real /poll failure result, and leaves a leg absent from the poll response (still genuinely pending) untouched", async () => {
      insertSingleStep("cc-1", 0);
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      const failedLegId = insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(a)")) },
        { db },
      );
      markLegSubmitted(failedLegId, { requestKey: "RK-REVERTED", chainId: "0" }, { db });
      const stillPendingLegId = insertRunLeg(
        { runId, stepIndex: 0, legIndex: 1, definitionJson: JSON.stringify(makePlannedLeg("(b)")) },
        { db },
      );
      markLegSubmitted(stillPendingLegId, { requestKey: "RK-STILL-INFLIGHT", chainId: "0" }, { db });

      pollRequestKeys.mockResolvedValue({
        "RK-REVERTED": { result: { status: "failure", error: { message: "insufficient funds" } } },
        // "RK-STILL-INFLIGHT" absent — genuinely still pending on-chain.
      });
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };

      const result = await reconcileStrandedLegs(makeCtx());

      // `revived: 0` added (see the comment on this describe block's first
      // test) — no `mempoolMember` on this fixture's client.
      expect(result).toEqual({ confirmed: 0, failed: 1, revived: 0 });
      const legs = listRunLegs(runId, { db });
      expect(legs.find((l) => l.id === failedLegId)!.status).toBe("failed");
      expect(legs.find((l) => l.id === failedLegId)!.error_message).toBe("insufficient funds");
      expect(legs.find((l) => l.id === stillPendingLegId)!.status).toBe("submitted");
    });

    it("groups legs by chain, issuing at most one pollRequestKeys call per distinct chain, and ignores a `pending` leg (no request key) entirely", async () => {
      insertSingleStep("cc-1", 0);
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      const chain0LegId = insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(a)")) },
        { db },
      );
      markLegSubmitted(chain0LegId, { requestKey: "RK-C0", chainId: "0" }, { db });
      const chain1LegId = insertRunLeg(
        { runId, stepIndex: 0, legIndex: 1, definitionJson: JSON.stringify(makePlannedLeg("(b)")) },
        { db },
      );
      markLegSubmitted(chain1LegId, { requestKey: "RK-C1", chainId: "1" }, { db });
      // Never submitted — must never be polled (no request key to poll).
      insertRunLeg({ runId, stepIndex: 0, legIndex: 2, definitionJson: JSON.stringify(makePlannedLeg("(c)")) }, { db });

      pollRequestKeys.mockResolvedValue({
        "RK-C0": { result: { status: "success", data: "ok" } },
        "RK-C1": { result: { status: "success", data: "ok" } },
      });
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };

      const result = await reconcileStrandedLegs(makeCtx());

      // `revived: 0` added (see the comment on this describe block's first
      // test) — no `mempoolMember` on this fixture's client.
      expect(result).toEqual({ confirmed: 2, failed: 0, revived: 0 });
      expect(pollRequestKeys).toHaveBeenCalledTimes(2); // one per distinct chain
      expect(pollRequestKeys).toHaveBeenCalledWith(["RK-C0"], "0");
      expect(pollRequestKeys).toHaveBeenCalledWith(["RK-C1"], "1");
    });

    it("is a pure no-op (no poll call, {confirmed:0, failed:0, revived:0}) when nothing is stranded anywhere", async () => {
      const result = await reconcileStrandedLegs(makeCtx());

      expect(result).toEqual({ confirmed: 0, failed: 0, revived: 0 });
      expect(pollRequestKeys).not.toHaveBeenCalled();
    });

    // ── mempool-membership second tier (docs/work/chainweb-330-stoa1-mempool-reaper/design.md) ──

    /** Seeds a run with one `submitted` leg whose request key `pollRequestKeys` will report absent, mirroring this describe block's own fixture style. */
    function seedStillAbsentLeg(requestKey: string, codexCronotonId = "cc-1"): { runId: string; legId: string } {
      const runId = createRun({ codexCronotonId, stepCount: 1 }, { db });
      const legId = insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(a)")) },
        { db },
      );
      markLegSubmitted(legId, { requestKey, chainId: "0" }, { db });
      return { runId, legId };
    }

    it("revives a still-absent leg of a LIVE run back to pending when mempoolMember reports 'unknown', clearing request_key/chain_id/submitted_at/claimed_at, counting revived and auditing mempool_revived", async () => {
      const { runId, legId } = seedStillAbsentLeg("RK-UNKNOWN");
      pollRequestKeys.mockResolvedValue({}); // still absent from /poll
      mempoolMember.mockResolvedValue({ "RK-UNKNOWN": "unknown" });
      currentClient = { dirtyRead, submit, listen, pollRequestKeys, mempoolMember };
      const onAudit = vi.fn();

      const result = await reconcileStrandedLegs(makeCtx({ onAudit }));

      expect(result).toEqual({ confirmed: 0, failed: 0, revived: 1 });
      const [leg] = listRunLegs(runId, { db });
      expect(leg.status).toBe("pending");
      expect(leg.request_key).toBeNull();
      expect(leg.chain_id).toBeNull();
      expect(leg.submitted_at).toBeNull();
      expect(leg.claimed_at).toBeNull();
      expect(onAudit).toHaveBeenCalledWith(
        expect.objectContaining({ action: "codex_cronoton_run_leg.mempool_revived", targetId: legId }),
      );
    });

    it("treats a 'badlisted' membership verdict identically to 'unknown' — same revival outcome", async () => {
      const { runId, legId } = seedStillAbsentLeg("RK-BADLISTED");
      pollRequestKeys.mockResolvedValue({});
      mempoolMember.mockResolvedValue({ "RK-BADLISTED": "badlisted" });
      currentClient = { dirtyRead, submit, listen, pollRequestKeys, mempoolMember };
      const onAudit = vi.fn();

      const result = await reconcileStrandedLegs(makeCtx({ onAudit }));

      expect(result).toEqual({ confirmed: 0, failed: 0, revived: 1 });
      const [leg] = listRunLegs(runId, { db });
      expect(leg.status).toBe("pending");
      expect(leg.request_key).toBeNull();
      expect(leg.chain_id).toBeNull();
      expect(leg.submitted_at).toBeNull();
      expect(leg.claimed_at).toBeNull();
      expect(onAudit).toHaveBeenCalledWith(
        expect.objectContaining({ action: "codex_cronoton_run_leg.mempool_revived", targetId: legId }),
      );
    });

    it("marks a still-absent leg failed (never revived) when mempoolMember reports it dead AND its run has already reached a terminal state", async () => {
      const { runId, legId } = seedStillAbsentLeg("RK-DEAD-TERMINAL");
      db.prepare(`UPDATE codex_cronoton_runs SET status = 'succeeded' WHERE id = ?`).run(runId);
      pollRequestKeys.mockResolvedValue({});
      mempoolMember.mockResolvedValue({ "RK-DEAD-TERMINAL": "unknown" });
      currentClient = { dirtyRead, submit, listen, pollRequestKeys, mempoolMember };
      const onAudit = vi.fn();

      const result = await reconcileStrandedLegs(makeCtx({ onAudit }));

      expect(result).toEqual({ confirmed: 0, failed: 1, revived: 0 });
      const [leg] = listRunLegs(runId, { db });
      expect(leg.status).toBe("failed");
      expect(leg.error_message).toMatch(/mempool reports this leg's transaction as unknown/);
      expect(onAudit).toHaveBeenCalledWith(
        expect.objectContaining({ action: "codex_cronoton_run_leg.mempool_dead_on_terminal_run", targetId: legId }),
      );
    });

    it("leaves a still-absent leg untouched when mempoolMember reports it 'pending' (genuinely still held in the mempool)", async () => {
      const { runId } = seedStillAbsentLeg("RK-STILL-PENDING");
      pollRequestKeys.mockResolvedValue({});
      mempoolMember.mockResolvedValue({ "RK-STILL-PENDING": "pending" });
      currentClient = { dirtyRead, submit, listen, pollRequestKeys, mempoolMember };
      const onAudit = vi.fn();

      const result = await reconcileStrandedLegs(makeCtx({ onAudit }));

      expect(result).toEqual({ confirmed: 0, failed: 0, revived: 0 });
      const [leg] = listRunLegs(runId, { db });
      expect(leg.status).toBe("submitted"); // byte-identical to before — no write at all
      expect(leg.request_key).toBe("RK-STILL-PENDING");
      expect(onAudit).not.toHaveBeenCalled();
    });

    it("regression: a client lacking mempoolMember entirely behaves byte-identically to before this tier existed — the still-absent leg stays untouched, revived is always 0, mempoolMember is never referenced", async () => {
      const { runId } = seedStillAbsentLeg("RK-NO-MEMPOOL-MEMBER");
      pollRequestKeys.mockResolvedValue({});
      currentClient = { dirtyRead, submit, listen, pollRequestKeys }; // no mempoolMember this pass

      const result = await reconcileStrandedLegs(makeCtx());

      expect(result).toEqual({ confirmed: 0, failed: 0, revived: 0 });
      expect(mempoolMember).not.toHaveBeenCalled();
      const [leg] = listRunLegs(runId, { db });
      expect(leg.status).toBe("submitted");
    });

    it("a TxExpired-shaped /poll response (Chainweb 3.3.0-stoa1's own hasExpired synthesized CommandResult) flows through the EXISTING landed-but-failed branch with zero new code involved — proves this part of the design's ask needed no new logic at all", async () => {
      const { runId, legId } = seedStillAbsentLeg("RK-TTL-EXPIRED");
      pollRequestKeys.mockResolvedValue({
        "RK-TTL-EXPIRED": {
          result: {
            status: "failure",
            error: { message: "Transaction time-to-live has elapsed; it can no longer be mined." },
          },
        },
      });
      // No mempoolMember needed here at all — this leg already landed (as a
      // failure) per /poll, so it never even reaches the still-absent array.
      currentClient = { dirtyRead, submit, listen, pollRequestKeys };

      const result = await reconcileStrandedLegs(makeCtx());

      expect(result).toEqual({ confirmed: 0, failed: 1, revived: 0 });
      const [leg] = listRunLegs(runId, { db });
      expect(leg.status).toBe("failed");
      expect(leg.error_message).toBe("Transaction time-to-live has elapsed; it can no longer be mined.");
      expect(leg.id).toBe(legId);
      expect(mempoolMember).not.toHaveBeenCalled();
    });
  },
);

describe(
  "reconcileExpiredBatchLegs — rebuilds a leg whose Pythia-custodied batch delivery genuinely expired, per expiredUndelivered (docs/work/pythia-batch-recovery/design.md)",
  () => {
    /** Seeds a run with one `submitted` leg carrying `batch_id`/`reference_tag`, mirroring `store/runs.test.ts`'s own `recoverExpiredBatchLeg` fixture style. `codexCronotonId` defaults to the shared "cc-1" fixture, but a test seeding TWO distinct runs in one call must pass a second, distinct cronoton id — `createRun` enforces at most one non-terminal run per cronoton. */
    function seedSubmittedBatchLeg(
      batchId: string,
      referenceTag: string,
      codexCronotonId = "cc-1",
    ): { runId: string; legId: string } {
      const runId = createRun({ codexCronotonId, stepCount: 1 }, { db });
      const legId = insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(a)")), referenceTag },
        { db },
      );
      markLegSubmitted(legId, { requestKey: "RK-EXPIRED", chainId: "0" }, { db });
      setLegBatchId(legId, batchId, { db });
      return { runId, legId };
    }

    it("(a) recovers an expired-undelivered leg of a LIVE run back to pending, clearing request_key/chain_id/submitted_at/batch_id while leaving reference_tag unchanged, and audits pythia_expired_recovered", async () => {
      const { runId, legId } = seedSubmittedBatchLeg("BATCH-A", "RT-A");
      getBatchStatus.mockResolvedValue({
        batchId: "BATCH-A",
        chainId: "0",
        total: 1,
        finalized: true,
        queued: 0,
        placed: 0,
        mined: 0,
        expiredUndelivered: [{ index: 0, referenceTag: "RT-A" }],
      });
      currentClient = { dirtyRead, submit, listen, getBatchStatus };
      const onAudit = vi.fn();

      const result = await reconcileExpiredBatchLegs(makeCtx({ onAudit }));

      expect(result).toEqual({ recovered: 1, failed: 0 });
      const [leg] = listRunLegs(runId, { db });
      expect(leg.status).toBe("pending");
      expect(leg.request_key).toBeNull();
      expect(leg.chain_id).toBeNull();
      expect(leg.submitted_at).toBeNull();
      expect(leg.batch_id).toBeNull();
      expect(leg.reference_tag).toBe("RT-A");
      expect(onAudit).toHaveBeenCalledTimes(1);
      expect(onAudit).toHaveBeenCalledWith(
        expect.objectContaining({ action: "codex_cronoton_run_leg.pythia_expired_recovered", targetId: legId }),
      );
    });

    it("(b) flips the same leg to failed (never pending) when its owning run has already terminalized, and audits pythia_expired_on_terminal_run", async () => {
      const { runId, legId } = seedSubmittedBatchLeg("BATCH-B", "RT-B");
      db.prepare(`UPDATE codex_cronoton_runs SET status = 'failed' WHERE id = ?`).run(runId);
      getBatchStatus.mockResolvedValue({
        batchId: "BATCH-B",
        chainId: "0",
        total: 1,
        finalized: true,
        queued: 0,
        placed: 0,
        mined: 0,
        expiredUndelivered: [{ index: 0, referenceTag: "RT-B" }],
      });
      currentClient = { dirtyRead, submit, listen, getBatchStatus };
      const onAudit = vi.fn();

      const result = await reconcileExpiredBatchLegs(makeCtx({ onAudit }));

      expect(result).toEqual({ recovered: 0, failed: 1 });
      const [leg] = listRunLegs(runId, { db });
      expect(leg.status).toBe("failed");
      expect(leg.error_message).toBeTruthy();
      // Proves the terminal-run branch was taken DIRECTLY, never
      // "recovered-then-separately-failed": `recoverExpiredBatchLeg`'s own
      // reset clears these exact fields, and `markLegFailed` itself only
      // ever matches a still-`submitted` row — so these staying non-null is
      // the only way this leg could have reached `failed` here.
      expect(leg.request_key).toBe("RK-EXPIRED");
      expect(leg.chain_id).toBe("0");
      expect(leg.batch_id).toBe("BATCH-B");
      expect(onAudit).toHaveBeenCalledTimes(1);
      expect(onAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "codex_cronoton_run_leg.pythia_expired_on_terminal_run",
          targetId: legId,
        }),
      );
    });

    it("(c) two distinct batches each with one expired leg: getBatchStatus is called exactly once per distinct batchId, both legs recovered", async () => {
      seedCronoton("cc-2");
      seedSubmittedBatchLeg("BATCH-C1", "RT-C1");
      seedSubmittedBatchLeg("BATCH-C2", "RT-C2", "cc-2");
      getBatchStatus.mockImplementation(async (batchId: string) => ({
        batchId,
        chainId: "0",
        total: 1,
        finalized: true,
        queued: 0,
        placed: 0,
        mined: 0,
        expiredUndelivered: [{ index: 0, referenceTag: batchId === "BATCH-C1" ? "RT-C1" : "RT-C2" }],
      }));
      currentClient = { dirtyRead, submit, listen, getBatchStatus };

      const result = await reconcileExpiredBatchLegs(makeCtx());

      expect(result).toEqual({ recovered: 2, failed: 0 });
      expect(getBatchStatus).toHaveBeenCalledTimes(2);
      expect(getBatchStatus).toHaveBeenCalledWith("BATCH-C1");
      expect(getBatchStatus).toHaveBeenCalledWith("BATCH-C2");
    });

    it("(d) one batch's getBatchStatus call rejecting does not throw and does not block a second, healthy batch in the same sweep", async () => {
      seedCronoton("cc-2");
      seedSubmittedBatchLeg("BATCH-BAD", "RT-BAD");
      seedSubmittedBatchLeg("BATCH-GOOD", "RT-GOOD", "cc-2");
      getBatchStatus.mockImplementation(async (batchId: string) => {
        if (batchId === "BATCH-BAD") throw new Error("Pythia outage");
        return {
          batchId,
          chainId: "0",
          total: 1,
          finalized: true,
          queued: 0,
          placed: 0,
          mined: 0,
          expiredUndelivered: [{ index: 0, referenceTag: "RT-GOOD" }],
        };
      });
      currentClient = { dirtyRead, submit, listen, getBatchStatus };

      const result = await reconcileExpiredBatchLegs(makeCtx());

      expect(result).toEqual({ recovered: 1, failed: 0 });
      expect(getBatchStatus).toHaveBeenCalledTimes(2);
    });

    it("(e) no mutation when getBatchStatus reports an empty expiredUndelivered (still queued/placed, not expired)", async () => {
      const { runId } = seedSubmittedBatchLeg("BATCH-E", "RT-E");
      getBatchStatus.mockResolvedValue({
        batchId: "BATCH-E",
        chainId: "0",
        total: 1,
        finalized: true,
        queued: 1,
        placed: 0,
        mined: 0,
        expiredUndelivered: [],
      });
      currentClient = { dirtyRead, submit, listen, getBatchStatus };

      const result = await reconcileExpiredBatchLegs(makeCtx());

      expect(result).toEqual({ recovered: 0, failed: 0 });
      const [leg] = listRunLegs(runId, { db });
      expect(leg.status).toBe("submitted");
    });

    it("(f) a client lacking getBatchStatus entirely is skipped without throwing", async () => {
      seedSubmittedBatchLeg("BATCH-F", "RT-F");
      currentClient = { dirtyRead, submit, listen }; // no getBatchStatus this pass

      const result = await reconcileExpiredBatchLegs(makeCtx());

      expect(result).toEqual({ recovered: 0, failed: 0 });
    });

    it("(g) an expiredUndelivered entry whose referenceTag matches no known leg (a foreign/stale tag) is skipped silently, no throw, no audit", async () => {
      seedSubmittedBatchLeg("BATCH-G", "RT-G-REAL");
      getBatchStatus.mockResolvedValue({
        batchId: "BATCH-G",
        chainId: "0",
        total: 1,
        finalized: true,
        queued: 0,
        placed: 0,
        mined: 0,
        expiredUndelivered: [{ index: 0, referenceTag: "RT-G-FOREIGN" }],
      });
      currentClient = { dirtyRead, submit, listen, getBatchStatus };
      const onAudit = vi.fn();

      const result = await reconcileExpiredBatchLegs(makeCtx({ onAudit }));

      expect(result).toEqual({ recovered: 0, failed: 0 });
      expect(onAudit).not.toHaveBeenCalled();
    });

    it("(h) a submitted leg with NO batch_id at all never appears in any batch grouping — getBatchStatus is never called when no leg in the fixture set carries a batch_id", async () => {
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      const legId = insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(a)")) },
        { db },
      );
      markLegSubmitted(legId, { requestKey: "RK-NO-BATCH", chainId: "0" }, { db });
      currentClient = { dirtyRead, submit, listen, getBatchStatus };

      const result = await reconcileExpiredBatchLegs(makeCtx());

      expect(result).toEqual({ recovered: 0, failed: 0 });
      expect(getBatchStatus).not.toHaveBeenCalled();
    });

    it("(i) END-TO-END, review-found regression proof: a recovered leg is immediately re-claimable, and the VERY NEXT driveRunOnce call genuinely rebuilds and resubmits it with a fresh request key — not left inertly pending. Seeds through the REAL claim-then-submit path (claimLegForSubmit + a non-null claimedAt), matching production (handleSubmitLeg always supplies one), unlike this describe block's other fixtures which don't exercise claimed_at at all", async () => {
      insertSingleStep("cc-1", 0);
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      const legId = insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: JSON.stringify(makePlannedLeg("(a)")), referenceTag: "RT-E2E" },
        { db },
      );
      const claimedAt = NOW.toISOString();
      expect(claimLegForSubmit(legId, claimedAt, { db })).toBe(true);
      markLegSubmitted(legId, { requestKey: "RK-OLD-EXPIRED", chainId: "0", claimedAt }, { db });
      setLegBatchId(legId, "BATCH-E2E", { db });
      getBatchStatus.mockResolvedValue({
        batchId: "BATCH-E2E",
        chainId: "0",
        total: 1,
        finalized: true,
        queued: 0,
        placed: 0,
        mined: 0,
        expiredUndelivered: [{ index: 0, referenceTag: "RT-E2E" }],
      });
      currentClient = { dirtyRead, submit, listen, getBatchStatus };

      const recovery = await reconcileExpiredBatchLegs(makeCtx());
      expect(recovery).toEqual({ recovered: 1, failed: 0 });

      // The actual proof: claimed_at is cleared, so the leg is genuinely
      // re-claimable right now — NOT contingent on releaseExpiredLegClaims'
      // own, unrelated lease sweep ever running.
      const [recoveredLeg] = listRunLegs(runId, { db });
      expect(recoveredLeg.status).toBe("pending");
      expect(recoveredLeg.claimed_at).toBeNull();

      // Now drive the run exactly as production would on its next tick —
      // no manual claim/submit call, just the real driveRunOnce entrypoint.
      // `currentClient` still only exposes `getBatchStatus` alongside the
      // base three (no `broadcast`/`openBatch`), matching a single-leg step
      // which bypasses the Pythia capability check entirely regardless.
      await driveRunOnce(runId, NOW, makeCtx());

      expect(submit).toHaveBeenCalledTimes(1); // genuinely rebuilt and resubmitted, not skipped
      const [finalLeg] = listRunLegs(runId, { db });
      expect(finalLeg.status).toBe("submitted");
      expect(finalLeg.request_key).toBe("RK-1"); // the mock's default fresh key — NOT "RK-OLD-EXPIRED"
      expect(finalLeg.request_key).not.toBe("RK-OLD-EXPIRED");
    });
  },
);
