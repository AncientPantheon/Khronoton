/**
 * `khronoton-builtins-integration` — proves the worked example from
 * `docs/work/scan-then-fan-builtins/design.md` end-to-end: a real 3-step
 * chain using `khronoton.dirty-read` -> `khronoton.fan` -> the pre-existing
 * `ouronet.aqp-inject` (unmodified AS OF this topic — later updated for
 * Ouronet V80, docs/work/v80-planner-surface/design.md, collapsing its own
 * two-candidate shape to one; this test's own point, proving the
 * yield-carry mechanism rather than anything about `injectPlanner`'s
 * internal shape, is unaffected by that later change), driven through
 * `driveRunOnce` to a `succeeded` run — against a REAL in-memory
 * better-sqlite3 DB (never a
 * SQL-string mock), mirroring `runs-driver.test.ts`'s own harness
 * (`installSchema`, `Database(":memory:")`, `seedCronoton`, the
 * `makeRuntime`/`makeResolver`/`makeCtx` fixtures, and the same
 * `ChainClient` mock shape: `dirtyRead`/`submit`/`listen`/`pollRequestKeys`
 * all `vi.fn()`, wired into a mutable `currentClient` the injected
 * `createClient` always returns).
 *
 * Why this matters: none of the per-planner unit tests (`dirty-read.test.ts`,
 * `fan.test.ts`) drive more than one of the three new/existing planners
 * together through the real `driveRunOnce` engine — this is the ONLY test
 * that proves the yield actually flows from `khronoton.dirty-read`'s output,
 * through `khronoton.fan`'s `{"$yield":"stale"}` placeholder resolution
 * (`registry.ts`'s existing `resolvePlannerFor`, unmodified), into fanned
 * legs, and that the chain can still terminate through a THIRD, completely
 * unrelated, pre-existing planner (`ouronet.aqp-inject`) with no engine
 * change required.
 */
import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { installSchema } from "../schema.js";
import { insertStep } from "../store/steps.js";
import { createRun, getRun, listRunLegs } from "../store/runs.js";
import { getYieldPool } from "../store/yields.js";
import * as executorModule from "../executor.js";
import type { ChainClient, ChainRuntime, KeyResolver, OnAudit } from "../seams.js";

import { driveRunOnce } from "../runs-driver.js";
import type { RunsDriverCtx } from "../runs-driver.js";
import { getStepPlanner } from "./registry.js";
// Importing these three planners directly (rather than only
// `./registry.js`) triggers each module's own module-eval
// `registerStepPlanner(...)` side effect for THIS test file — exactly as
// `server/index.ts`'s `export * from "./planners/*.js"` lines trigger it for
// a real consumer. `injectPlanner` in particular is imported COMPLETELY
// UNMODIFIED — this test drives the real, existing planner, never a stand-in.
import { dirtyReadPlanner } from "./dirty-read.js";
import { fanPlanner } from "./fan.js";
import { injectPlanner } from "./inject.js";

let db: Database.Database;

/** Raw-SQL-inserted `codex_cronotons` parent row — mirrors `runs-driver.test.ts`'s own `seedCronoton` helper exactly, since that helper is module-local there and not exported. */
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

// ── mock ChainRuntime (modeled on runs-driver.test.ts's own fixtures) ──────
const dirtyRead = vi.fn();
const submit = vi.fn();
const listen = vi.fn();
const pollRequestKeys = vi.fn();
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

/** The shared `config_json`/`gas_payer_json`/`signers_json` fixture every step row below needs, mirroring `runs-driver.test.ts`'s own `insertSingleStep`/`insertEvictStep` fixtures. */
const STEP_CONFIG = { chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: false, ttl: 600 };
const STEP_GAS_PAYER = { type: "gas-station" as const, gasStationSignerKey: PUB_A };
const STEP_SIGNERS = [{ publicKey: PUB_A, capabilityMode: "pure" as const, capabilities: "" }];

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  installSchema(db);
  seedCronoton();

  vi.clearAllMocks();
  executorModule.__clearCeilingCacheForTests();
  currentClient = { dirtyRead, submit, listen };
  universalSignTransaction.mockResolvedValue({ cmd: "{}", hash: "SIGNED-HASH", sigs: [{ sig: "x" }] });
  isSignedTransaction.mockReturnValue(true);
  getKeyPairByPublicKey.mockResolvedValue({ publicKey: PUB_A, privateKey: "deadbeef", seedType: "koala" });
  // Default success fallback for any un-queued dirtyRead call (preflight
  // submits, simulate probes) — mirrors runs-driver.test.ts's own beforeEach
  // default exactly, so only the calls that need a SPECIFIC payload get
  // their own `mockResolvedValueOnce`.
  dirtyRead.mockResolvedValue({ result: { status: "success", data: "OK" }, gas: 100 });
  submit.mockResolvedValue({ requestKey: "RK-1" });
  listen.mockResolvedValue({ result: { status: "success" }, reqKey: "RK-1" });
});

describe("khronoton built-ins end-to-end worked example (docs/work/scan-then-fan-builtins)", () => {
  it("self-registration sanity: all three real planners are wired into the registry this test imports", () => {
    expect(getStepPlanner("khronoton.dirty-read")).toBe(dirtyReadPlanner);
    expect(getStepPlanner("khronoton.fan")).toBe(fanPlanner);
    expect(getStepPlanner("ouronet.aqp-inject")).toBe(injectPlanner);
  });

  it("step 0 (dirty-read) -> step 1 (fan) -> step 2 (ouronet.aqp-inject) drives a 3-step chain to succeeded, with the stale-user yield genuinely carried into the fan's slices", async () => {
    const staleUsers = Array.from({ length: 25 }, (_, i) => `user-${i}`);

    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 0,
        mode: "planner",
        plannerName: "khronoton.dirty-read",
        yieldAs: "stale",
        plannerParams: {
          pactCode: '(some-module.SOME_READ (read-string "fvt-id"))',
          payload: { "fvt-id": "fvt-123" },
        },
        config: STEP_CONFIG,
        gasPayer: STEP_GAS_PAYER,
        signers: STEP_SIGNERS,
      },
      { db },
    );
    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 1,
        mode: "planner",
        plannerName: "khronoton.fan",
        plannerParams: {
          from: { $yield: "stale" },
          size: 12,
          pactCode: '(some-module.Cp_FvtFixSlice (read-string "fvt-id") (read-list "slice"))',
          payload: { "fvt-id": "fvt-123" },
        },
        config: STEP_CONFIG,
        gasPayer: STEP_GAS_PAYER,
        signers: STEP_SIGNERS,
      },
      { db },
    );
    insertStep(
      {
        codexCronotonId: "cc-1",
        stepIndex: 2,
        mode: "planner",
        plannerName: "ouronet.aqp-inject",
        plannerParams: {
          fvtId: "fvt-123",
          patronAccount: "k:patron-worked-example",
          executor: "Ѻ.executor-worked-example",
          rewardDptfId: "dptf-1",
          amount: "5.0",
        },
        config: STEP_CONFIG,
        gasPayer: STEP_GAS_PAYER,
        signers: STEP_SIGNERS,
      },
      { db },
    );

    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });

    // Pass 1: step 0's scan read is the FIRST dirtyRead call this run ever
    // makes — the one call that needs a specific payload (the 25 stale-user
    // array). Zero legs + a yield write makes step 0's barrier clear
    // vacuously (the already-shipped "nothing owed" behavior), so
    // driveRunOnce's own internal "drive as far as it will synchronously go"
    // loop immediately continues into step 1 (fan): `{"$yield":"stale"}` is
    // resolved to the real 25-item array by the EXISTING, unmodified
    // `resolvePlannerFor` mechanism before `fanPlanner` ever runs, producing
    // 3 legs that get built/signed/submitted in this same pass (every other
    // dirtyRead call this pass makes is a submit preflight, served by the
    // default success fallback from beforeEach). Step 1's legs are only
    // "submitted", not yet confirmed — no `pollRequestKeys` is wired on
    // `currentClient` yet — so step 2 never starts this pass.
    dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: staleUsers } });

    await driveRunOnce(runId, NOW, makeCtx());

    const step0Legs = listRunLegs(runId, { db }).filter((l) => l.step_index === 0);
    expect(step0Legs).toHaveLength(0);
    expect(getYieldPool(runId, { db })).toEqual({ stale: staleUsers });

    const step1LegsPass1 = listRunLegs(runId, { db })
      .filter((l) => l.step_index === 1)
      .sort((a, b) => a.leg_index - b.leg_index);
    expect(step1LegsPass1).toHaveLength(Math.ceil(staleUsers.length / 12));
    expect(step1LegsPass1).toHaveLength(3);
    step1LegsPass1.forEach((leg) => expect(leg.status).toBe("submitted"));

    const reconstructed = step1LegsPass1.flatMap(
      (leg) => (JSON.parse(leg.definition_json) as { payload: { slice: string[] } }).payload.slice,
    );
    expect(reconstructed).toEqual(staleUsers);

    expect(getRun(runId, { db })!.step_index).toBe(1);
    expect(getRun(runId, { db })!.status).not.toBe("succeeded");
    expect(getRun(runId, { db })!.status).not.toBe("failed");

    // Pass 2: wire `pollRequestKeys` so the already-submitted step 1 legs
    // land as confirmed, clearing step 1's barrier and advancing into step 2
    // (ouronet.aqp-inject) — whose own (post-V80) single `C_Inject` probe
    // succeeds (mocked here explicitly for clarity, mirroring
    // runs-driver.test.ts's own equivalent chained-planner test; every
    // other call this pass makes still falls back to the default success),
    // builds exactly one leg, and — since `pollRequestKeys` is already
    // wired before this call starts — driveRunOnce's own internal loop
    // keeps going: it submits AND confirms that leg too, all within this
    // one call, ending the run succeeded.
    pollRequestKeys.mockResolvedValue({ "RK-1": { result: { status: "success" } } });
    currentClient = { dirtyRead, submit, listen, pollRequestKeys };
    dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 50_000 });

    await driveRunOnce(runId, NOW, makeCtx());

    const finalLegs = listRunLegs(runId, { db }).sort((a, b) => a.step_index - b.step_index);
    const step1LegsFinal = finalLegs.filter((l) => l.step_index === 1);
    const step2Legs = finalLegs.filter((l) => l.step_index === 2);
    expect(step1LegsFinal.every((l) => l.status === "confirmed")).toBe(true);
    expect(step2Legs).toHaveLength(1);
    expect(step2Legs[0].status).toBe("confirmed");
    const injectDefinition = JSON.parse(step2Legs[0].definition_json) as {
      pactCode: string;
      payload: Record<string, unknown>;
    };
    expect(injectDefinition.pactCode).toContain("C_Inject");
    // Plain .toContain("C_Inject") alone is substring-ambiguous: it would
    // also pass against the pre-V80 "CC_Inject"/"CC_InjectFinalize" names.
    // This is a secondary sanity check (the real planner ran); the
    // authoritative exact-string regression guard lives in inject.test.ts.
    expect(injectDefinition.pactCode).not.toContain("CC_Inject");
    expect(injectDefinition.payload).toEqual({
      patron: "k:patron-worked-example",
      executor: "Ѻ.executor-worked-example",
      "fvt-id": "fvt-123",
      "reward-dptf-id": "dptf-1",
      amount: "5.0",
    });

    expect(getRun(runId, { db })!.status).toBe("succeeded");
  });
});

// ── 6-file zero-diff check (plan.md's T7, verified manually — see the
// orchestrator's own task report, not a vitest assertion): `evict.ts`,
// `unstall.ts`, `inject.ts`, `store/steps.ts`, `store/chain.ts`, and
// `pure/run-advance.ts` are confirmed byte-identical against the pre-topic
// baseline via `git diff main -- <these 6 files>` returning empty output.
