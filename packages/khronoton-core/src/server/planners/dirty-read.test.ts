/**
 * `khronoton.dirty-read` planner tests (`docs/work/scan-then-fan-builtins/
 * design.md`) — covers the two call shapes the task's own harness guidance
 * calls for:
 *
 * - Tests 1-2 drive a REAL `driveRunOnce` call against an in-memory
 *   better-sqlite3 DB (mirroring `runs-driver.test.ts`'s own yield-carry
 *   harness), proving the planner's zero-legs + yield return value actually
 *   lands in the run's yield pool end-to-end, including `unwrapPactJson`
 *   genuinely running inside this planner's own code path (not just unit-
 *   tested in isolation on `pure/unwrap-pact-int.ts`).
 * - Tests 3-6 call `dirtyReadPlanner` directly (mirroring `evict.test.ts`'s
 *   own unit-test style), isolating validation/chain-id-resolution/payload-
 *   default behavior from the full driver machinery.
 *
 * Both styles share the same mocked `ChainRuntime`/`KeyResolver` fixture,
 * modeled on `runs-driver.test.ts`'s/`evict.test.ts`'s own `makeRuntime`/
 * `makeResolver`.
 */
import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { installSchema } from "../schema.js";
import { insertStep } from "../store/steps.js";
import type { CodexCronotonStepRow } from "../store/steps.js";
import { createRun, getRun, listRunLegs } from "../store/runs.js";
import { getYieldPool } from "../store/yields.js";
import { driveRunOnce } from "../runs-driver.js";
import type { RunsDriverCtx } from "../runs-driver.js";
import type { ChainClient, ChainRuntime, KeyResolver, OnAudit } from "../seams.js";
import type { PlannerCtx } from "./registry.js";
import { dirtyReadPlanner } from "./dirty-read.js";

// ── mock ChainRuntime (modeled on runs-driver.test.ts's/evict.test.ts's own fixtures) ──
const dirtyRead = vi.fn();
const submit = vi.fn();
const listen = vi.fn();
let currentClient: ChainClient;
const createClient = vi.fn((..._a: unknown[]) => currentClient);
const universalSignTransaction = vi.fn();
const isSignedTransaction = vi.fn(() => true);
const getPactUrl = vi.fn((c: string) => `https://node/${c}`);
const calculateAutoGasLimit = vi.fn((g: number) => g * 2);
const anuToStoa = vi.fn((a: number) => a / 1e12);
const gasMeta = vi.fn(() => ({ creationTime: 1000, gasPrice: 0.001 }));

function makeFakeBuilder() {
  const builder: Record<string, unknown> = {};
  builder.setMeta = () => builder;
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
  } as unknown as ChainRuntime;
}

const getKeyPairByPublicKey = vi.fn();
const listCodexPubs = vi.fn(async () => new Set<string>());
function makeResolver(): KeyResolver {
  return { getKeyPairByPublicKey, listCodexPubs };
}

function makePlannerCtx(): PlannerCtx {
  return { runtime: makeRuntime(), resolver: makeResolver() };
}

/** A `mode:'planner'` step row targeting `khronoton.dirty-read`, mirroring `evict.test.ts`'s own `makeStepRow`. */
function makeStepRow(over: Partial<CodexCronotonStepRow> = {}): CodexCronotonStepRow {
  return {
    id: "step-1",
    codex_cronoton_id: "cc-1",
    step_index: 0,
    mode: "planner",
    pact_code: null,
    config_json: JSON.stringify({ chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: false, ttl: 600 }),
    payload_json: null,
    gas_payer_json: null,
    signers_json: null,
    planner_name: "khronoton.dirty-read",
    planner_params_json: JSON.stringify({ pactCode: "(my-module.scan)" }),
    yield_as: "stale",
    idempotent: 0,
    created_at: "t0",
    modified_at: "t0",
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  currentClient = { dirtyRead, submit, listen };
  dirtyRead.mockResolvedValue({ result: { status: "success", data: "OK" } });
});

describe("dirtyReadPlanner — direct unit tests (evict.test.ts style)", () => {
  it("rejects before ever calling the chain when step.yield_as is not set — a dirty read with nowhere to store its result is always a configuration mistake", async () => {
    const step = makeStepRow({ yield_as: null });

    await expect(dirtyReadPlanner(step, makePlannerCtx())).rejects.toThrow(
      /step\.yield_as must be set/,
    );
    expect(dirtyRead).not.toHaveBeenCalled();
  });

  it("rejects when the underlying dirty read fails, surfacing the real chain error message, and does not return a yield", async () => {
    dirtyRead.mockResolvedValueOnce({
      result: { status: "failure", error: { message: "boom" } },
    });
    const step = makeStepRow();

    await expect(dirtyReadPlanner(step, makePlannerCtx())).rejects.toThrow(/boom/);
  });

  it("uses the explicit planner_params_json.chainId over the step's own config_json.chainId when both are present", async () => {
    const step = makeStepRow({
      config_json: JSON.stringify({ chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: false, ttl: 600 }),
      planner_params_json: JSON.stringify({ pactCode: "(my-module.scan)", chainId: "7" }),
    });

    await dirtyReadPlanner(step, makePlannerCtx());

    // dirtyReadPlan resolves chain id into `runtime.getPactUrl(chainId)`,
    // consumed by `runtime.createClient(...)` — asserting on `getPactUrl`'s
    // own call arg is the direct, stable observation point (see
    // `executor.ts`'s `dirtyReadPlan`: `runtime.createClient(runtime.getPactUrl(chainId))`).
    expect(getPactUrl).toHaveBeenCalledWith("7");
  });

  it("defaults payload to {} when planner_params_json omits it, and the read still succeeds with the step's own yield", async () => {
    const step = makeStepRow({
      planner_params_json: JSON.stringify({ pactCode: "(my-module.scan)" }),
    });

    const outcome = await dirtyReadPlanner(step, makePlannerCtx());

    expect(outcome).toEqual({ legs: [], yield: "OK" });
  });
});

describe("driveRunOnce — khronoton.dirty-read, end-to-end against a real in-memory DB", () => {
  let db: Database.Database;

  /** Raw-SQL-inserted `codex_cronotons` parent row, mirroring `runs-driver.test.ts`'s own `seedCronoton` helper. */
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

  function makeDriverCtx(): RunsDriverCtx {
    return { db, runtime: makeRuntime(), resolver: makeResolver(), onAudit: vi.fn() as OnAudit };
  }

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    installSchema(db);
    seedCronoton();
  });

  it("test 1: a plain-array dirty read writes the unwrapped array into the yield pool under yield_as, with zero legs and the run succeeding", async () => {
    dirtyRead.mockResolvedValueOnce({
      result: { status: "success", data: ["user-a", "user-b"] },
    });
    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 0,
        mode: "planner",
        plannerName: "khronoton.dirty-read",
        plannerParams: { pactCode: "(my-module.scan)" },
        yieldAs: "stale",
      },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    await driveRunOnce(runId, new Date("2026-06-08T12:00:00.000Z"), makeDriverCtx());

    expect(getYieldPool(runId, { db })).toEqual({ stale: ["user-a", "user-b"] });
    expect(listRunLegs(runId, { db }).filter((leg) => leg.step_index === 0)).toHaveLength(0);
    expect(getRun(runId, { db })!.status).toBe("succeeded");
  });

  it("test 2: a mocked dirty-read response containing Pact's {int:n} encoding is unwrapped before being stored in the yield pool, proving unwrapPactJson is wired into this planner's own code path", async () => {
    dirtyRead.mockResolvedValueOnce({
      result: { status: "success", data: { count: { int: 3 }, items: ["a", "b"] } },
    });
    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 0,
        mode: "planner",
        plannerName: "khronoton.dirty-read",
        plannerParams: { pactCode: "(my-module.scan)" },
        yieldAs: "stale",
      },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    await driveRunOnce(runId, new Date("2026-06-08T12:00:00.000Z"), makeDriverCtx());

    expect(getYieldPool(runId, { db })).toEqual({ stale: { count: 3, items: ["a", "b"] } });
  });

  it("test 3: a failing dirty read propagates its error through driveRunOnce and never writes a yield", async () => {
    dirtyRead.mockResolvedValueOnce({
      result: { status: "failure", error: { message: "boom" } },
    });
    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 0,
        mode: "planner",
        plannerName: "khronoton.dirty-read",
        plannerParams: { pactCode: "(my-module.scan)" },
        yieldAs: "stale",
      },
      { db },
    );
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });

    // A planner throw on this step's very first (never-yet-legged) attempt
    // is terminalized by `handleReplanStep`'s own no-other-recovery-path
    // guard AND rethrown — mirroring the exact propagation
    // `PlannerNotRegisteredError` already gets, per `runs-driver.ts`'s own
    // doc comment above `handleReplanStep`.
    await expect(
      driveRunOnce(runId, new Date("2026-06-08T12:00:00.000Z"), makeDriverCtx()),
    ).rejects.toThrow(/boom/);

    expect(getRun(runId, { db })!.status).toBe("failed");
    expect(getYieldPool(runId, { db })).not.toHaveProperty("stale");
  });
});
