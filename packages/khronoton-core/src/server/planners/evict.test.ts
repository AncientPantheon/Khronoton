/**
 * `ouronet.aqp-evict` planner tests — unit-tests `evictPlanner` directly (no
 * DB, no `driveRunOnce`), with a hand-built `PlannerCtx` whose `runtime`/
 * `resolver` mocks mirror `runs-driver.test.ts`'s own `makeRuntime`/
 * `makeResolver` fixture style, since this planner drives through the SAME
 * real `executeCodexTransaction` machinery those tests already exercise.
 *
 * Every `URHC_BuildEvictPlans` fixture below uses Pact's REAL canonical JSON
 * shape — kebab-case keys (`score-entity-type`, never `scoreEntityType`) and
 * an integer wrapped as `{"int": n}`, never a bare JS number — not the
 * planner's internal camelCase/bare-number convenience shape. This matters:
 * every one of these fixtures used to be written in the WRONG (camelCase,
 * bare-number) shape, which happened to match the planner's own
 * (incorrectly written) validator, so the whole suite passed green while
 * the real contract's every non-empty plan was being rejected live. See
 * `REAL_MAINNET_PLAN_ENTRY` below, captured verbatim from a live read
 * against mainnet block 798788.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ChainClient, ChainRuntime, KeyResolver } from "../seams.js";
import type { CodexCronotonStepRow } from "../store/steps.js";
import type { PlannerCtx } from "./registry.js";
import { normalizePlannerResult } from "./registry.js";
import { evictPlanner } from "./evict.js";
import { estimateFanoutTtlSeconds } from "../pure/fanout-ttl.js";

const PUB_A = "aa".repeat(32);

// ── mock ChainRuntime (modeled on runs-driver.test.ts's own fixtures) ───────
const dirtyRead = vi.fn();
const preflightRead = vi.fn();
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

function makeCtx(): PlannerCtx {
  return { runtime: makeRuntime(), resolver: makeResolver() };
}

/** A `mode:'planner'` step row targeting `ouronet.aqp-evict`. */
function makeStepRow(over: Partial<CodexCronotonStepRow> = {}): CodexCronotonStepRow {
  return {
    id: "step-1",
    codex_cronoton_id: "cc-1",
    step_index: 0,
    mode: "planner",
    pact_code: null,
    config_json: JSON.stringify({ chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: false, ttl: 600 }),
    payload_json: null,
    gas_payer_json: JSON.stringify({ type: "gas-station", gasStationSignerKey: PUB_A }),
    signers_json: JSON.stringify([{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }]),
    planner_name: "ouronet.aqp-evict",
    planner_params_json: JSON.stringify({ fvtId: "fvt-1", patronAccount: "k:patron", executor: "Ѻ.executor-1" }),
    yield_as: null,
    idempotent: 0,
    created_at: "t0",
    modified_at: "t0",
    ...over,
  };
}

/**
 * Captured verbatim (field names/encoding, not the exact account strings —
 * those are stand-ins for display-garbled unicode in the original capture)
 * from a live `URHC_BuildEvictPlans` read against mainnet block 798788, via
 * `(take 1 (ouronet-ns.AQP-EVCT.URHC_BuildEvictPlans "OuroLpFarm-x_P-KU2bWWt9"))`.
 * `pool-id`/`claimable` are real fields on the response that `evictPlanner`
 * never reads (neither is an arg to `CC_FullEvictRewards`/
 * `CC_EvictSingleReward`) — kept here to prove normalization tolerates and
 * ignores unconsumed extra fields, exactly as a real response will have them.
 */
const REAL_MAINNET_PLAN_ENTRY = {
  "pool-id": "DHOuroLp-mRAo7_KLqsJI",
  claimable: { decimal: "1.114356745471294794429032" },
  "score-entity-type": { int: 3 },
  "reward-dptf-id": "OURO-8Nh-JO8JO4F5",
  beneficiary: "k:beneficiary-real",
  "score-entity-id": "T|BronzeSnakePower--real-entity-id",
};

beforeEach(() => {
  vi.clearAllMocks();
  currentClient = { dirtyRead, preflightRead, submit: vi.fn(), listen: vi.fn() };
  universalSignTransaction.mockResolvedValue({ cmd: "{}", hash: "SIGNED-HASH", sigs: [{ sig: "x" }] });
  isSignedTransaction.mockReturnValue(true);
  getKeyPairByPublicKey.mockResolvedValue({ publicKey: PUB_A, privateKey: "deadbeef", seedType: "koala" });
});

describe("evictPlanner", () => {
  it("returns [] when URHC_BuildEvictPlans reads zero outstanding legs — nothing owed, no leg built", async () => {
    dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: [] } });

    const { legs } = normalizePlannerResult(await evictPlanner(makeStepRow(), makeCtx()));

    expect(legs).toEqual([]);
    expect(dirtyRead).toHaveBeenCalledTimes(1);
  });

  it(
    "accepts a REAL on-chain plan entry — kebab-case keys and Pact {int:n} encoding, captured live from mainnet (block 798788) — proving the shape fix works end to end, not just against a vacuously-true empty array",
    async () => {
      dirtyRead
        .mockResolvedValueOnce({ result: { status: "success", data: [REAL_MAINNET_PLAN_ENTRY] } })
        .mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 50000 });

      const { legs } = normalizePlannerResult(await evictPlanner(makeStepRow(), makeCtx()));

      expect(legs).toHaveLength(1);
      expect(legs[0].pactCode).toBe(
        '(ouronet-ns.TS02-C3.AQP-EVCT|CC_FullEvictRewards (read-string "patron") (read-string "executor") (read-string "fvt-id"))',
      );
      expect(legs[0].payload).toEqual({
        patron: "k:patron",
        executor: "Ѻ.executor-1",
        "fvt-id": "fvt-1",
      });
    },
  );

  it("returns exactly one leg (CC_FullEvictRewards) when the full-evict simulation succeeds under the gas ceiling", async () => {
    dirtyRead
      .mockResolvedValueOnce({
        result: {
          status: "success",
          data: [{ beneficiary: "k:ben-1", "score-entity-type": { int: 1 }, "score-entity-id": "se-1", "reward-dptf-id": "dptf-1" }],
        },
      })
      .mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 50000 });

    const { legs } = normalizePlannerResult(await evictPlanner(makeStepRow(), makeCtx()));

    expect(legs).toHaveLength(1);
    // The FULL pact code — routed through `ouronet-ns.TS02-C3` (Talos),
    // never a direct `ouronet-ns.AQP-EVCT` call (see evict.ts's own doc
    // comment / docs/work/aqp-planners-talos-routing/design.md) — with the
    // `AQP-EVCT|CC_FullEvictRewards` member name's `|` as part of the
    // literal function name, not a namespace separator. Every value is
    // read back from `payload` (env-data), never string-concatenated into
    // the Pact source itself.
    expect(legs[0].pactCode).toBe(
      '(ouronet-ns.TS02-C3.AQP-EVCT|CC_FullEvictRewards (read-string "patron") (read-string "executor") (read-string "fvt-id"))',
    );
    expect(legs[0].payload).toEqual({
      patron: "k:patron",
      executor: "Ѻ.executor-1",
      "fvt-id": "fvt-1",
    });
  });

  it("fans out to one CC_EvictSingleReward leg per plan entry when the full-evict probe refuses as unmineable (gasUsed over the ceiling)", async () => {
    const plan = [
      { beneficiary: "k:ben-1", "score-entity-type": { int: 1 }, "score-entity-id": "se-1", "reward-dptf-id": "dptf-1" },
      { beneficiary: "k:ben-2", "score-entity-type": { int: 3 }, "score-entity-id": "se-2", "reward-dptf-id": "dptf-2" },
      { beneficiary: "k:ben-3", "score-entity-type": { int: 1 }, "score-entity-id": "se-3", "reward-dptf-id": "dptf-3" },
    ];
    // The UNWRAPPED expectation each leg's payload must carry — proves
    // normalization actually strips the `{int:n}` wrapper rather than
    // passing it through verbatim (which `read-integer` could never parse).
    const expectedScoreEntityType = [1, 3, 1];
    dirtyRead
      .mockResolvedValueOnce({ result: { status: "success", data: plan } })
      // Over AUTO_GAS_CEILING (2_000_000) — triggers runSimulate's own
      // gasUsed > ceiling "refuse unmineable" branch, which sets a numeric
      // gasUsed on an otherwise ok:false result.
      .mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 3_000_000 });

    const { legs } = normalizePlannerResult(await evictPlanner(makeStepRow(), makeCtx()));

    expect(legs).toHaveLength(3);
    const expectedPactCode =
      '(ouronet-ns.TS02-C3.AQP-EVCT|CC_EvictSingleReward (read-string "patron") (read-string "executor") ' +
      '(read-string "fvt-id") (read-string "beneficiary") (read-integer "score-entity-type") ' +
      '(read-string "score-entity-id") (read-string "reward-dptf-id"))';
    legs.forEach((leg, i) => {
      // Every leg shares the identical namespaced pact code — only the
      // payload (env-data) differs per leg, never the Pact source string.
      expect(leg.pactCode).toBe(expectedPactCode);
      expect(leg.payload).toEqual({
        patron: "k:patron",
        executor: "Ѻ.executor-1",
        "fvt-id": "fvt-1",
        beneficiary: plan[i].beneficiary,
        "score-entity-type": expectedScoreEntityType[i],
        "score-entity-id": plan[i]["score-entity-id"],
        "reward-dptf-id": plan[i]["reward-dptf-id"],
      });
    });
  });

  it("rejects when the full-evict probe fails for a genuine (non-gas) chain reason, never treating it as 'needs splitting'", async () => {
    dirtyRead
      .mockResolvedValueOnce({
        result: {
          status: "success",
          data: [{ beneficiary: "k:ben-1", "score-entity-type": { int: 1 }, "score-entity-id": "se-1", "reward-dptf-id": "dptf-1" }],
        },
      })
      .mockResolvedValueOnce({ result: { status: "failure", error: { message: "some other real Pact error" } } });

    await expect(evictPlanner(makeStepRow(), makeCtx())).rejects.toThrow(/some other real Pact error/);
  });

  it("rejects with a configuration-error message when planner_params_json is missing fvtId, never calling the chain", async () => {
    const step = makeStepRow({
      planner_params_json: JSON.stringify({ patronAccount: "k:patron", executor: "Ѻ.executor-1" }),
    });

    await expect(evictPlanner(step, makeCtx())).rejects.toThrow(/fvtId/);
    expect(dirtyRead).not.toHaveBeenCalled();
  });

  it("rejects with a configuration-error message naming executor when planner_params_json is missing executor, never calling the chain", async () => {
    const step = makeStepRow({
      planner_params_json: JSON.stringify({ fvtId: "fvt-1", patronAccount: "k:patron" }),
    });

    await expect(evictPlanner(step, makeCtx())).rejects.toThrow(/executor/);
    expect(dirtyRead).not.toHaveBeenCalled();
  });

  it("rejects an empty-string executor before ever calling the chain", async () => {
    const step = makeStepRow({
      planner_params_json: JSON.stringify({ fvtId: "fvt-1", patronAccount: "k:patron", executor: "" }),
    });

    await expect(evictPlanner(step, makeCtx())).rejects.toThrow(/executor/);
    expect(dirtyRead).not.toHaveBeenCalled();
  });

  it(
    "rejects a k:-prefixed executor before ever calling the chain — the exact bug class this fix closes (AQP-FVT::UEV_ExecutorIzFvtOwner enforces exact string equality against the FVT's glyph owner-konto, which a synthesized k: account can never equal)",
    async () => {
      const step = makeStepRow({
        planner_params_json: JSON.stringify({ fvtId: "fvt-1", patronAccount: "k:patron", executor: `k:${PUB_A}` }),
      });

      await expect(evictPlanner(step, makeCtx())).rejects.toThrow(/executor/);
      expect(dirtyRead).not.toHaveBeenCalled();
    },
  );

  it("a beneficiary containing Pact-breaking characters (a live chain read, not trusted config) flows safely into payload as literal data, never into pactCode", async () => {
    // Proves the actual safety property: `beneficiary` reaches `pactCode`
    // only as a `(read-string "beneficiary")` placeholder — the dangerous
    // string itself travels through `payload` (env-data), where Pact reads
    // it as a STRING VALUE, never as source text. Unlike the old
    // string-concatenation approach, this means a hostile value is simply
    // inert data, not something that needs to be character-filtered to be
    // safe — `normalizeEvictPlanEntry` only needs to guard TYPES (string vs.
    // number) and unwrap Pact's own encoding, not content, which is exactly
    // what it does.
    const hostile = '") (coin.transfer "vault" "attacker" 999999.0) ("';
    dirtyRead
      .mockResolvedValueOnce({
        result: {
          status: "success",
          data: [{ beneficiary: hostile, "score-entity-type": { int: 1 }, "score-entity-id": "se-1", "reward-dptf-id": "dptf-1" }],
        },
      })
      .mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 3_000_000 }); // over ceiling -> fan out

    const { legs } = normalizePlannerResult(await evictPlanner(makeStepRow(), makeCtx()));

    expect(legs).toHaveLength(1);
    expect(legs[0].pactCode).not.toContain(hostile);
    expect(legs[0].pactCode).not.toContain("coin.transfer");
    expect(legs[0].pactCode).toContain('(read-string "beneficiary")');
    expect(legs[0].payload.beneficiary).toBe(hostile);
  });

  it("rejects a plan entry whose score-entity-type is missing the {int:n} wrapper entirely (a bare string, never valid Pact integer encoding)", async () => {
    dirtyRead.mockResolvedValueOnce({
      result: {
        status: "success",
        data: [{ beneficiary: "k:ben-1", "score-entity-type": "1", "score-entity-id": "se-1", "reward-dptf-id": "dptf-1" }],
      },
    });

    await expect(evictPlanner(makeStepRow(), makeCtx())).rejects.toThrow(/malformed plan entry/);
  });

  it("rejects a plan entry whose {int:n}-wrapped score-entity-type is not an integer, forcing evaluation past the wrapper check into Number.isInteger", async () => {
    dirtyRead.mockResolvedValueOnce({
      result: {
        status: "success",
        data: [{ beneficiary: "k:ben-1", "score-entity-type": { int: 1.5 }, "score-entity-id": "se-1", "reward-dptf-id": "dptf-1" }],
      },
    });

    await expect(evictPlanner(makeStepRow(), makeCtx())).rejects.toThrow(/malformed plan entry/);
  });

  it("rejects a plan entry with a wrong-type beneficiary (not a string)", async () => {
    dirtyRead.mockResolvedValueOnce({
      result: {
        status: "success",
        data: [{ beneficiary: 12345, "score-entity-type": { int: 1 }, "score-entity-id": "se-1", "reward-dptf-id": "dptf-1" }],
      },
    });

    await expect(evictPlanner(makeStepRow(), makeCtx())).rejects.toThrow(/malformed plan entry/);
  });

  it(
    "the URHC_BuildEvictPlans plan read NEVER calls preflightRead, even when the step's own config is AUTO gas — regression for the bug where a plan read inherited the step's autoGasLimit and got routed through the full buy-gas pipeline, enforcing GAS_PAYER's payable-module whitelist on a pure read",
    async () => {
      dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: [] } });

      await evictPlanner(
        makeStepRow({
          config_json: JSON.stringify({ chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: true, ttl: 600 }),
        }),
        makeCtx(),
      );

      expect(dirtyRead).toHaveBeenCalledTimes(1);
      expect(preflightRead).not.toHaveBeenCalled();
    },
  );

  it("both WRITE legs route through Talos (TS02-C3), never the core AQP-EVCT module directly", async () => {
    dirtyRead
      .mockResolvedValueOnce({
        result: {
          status: "success",
          data: [{ beneficiary: "k:ben-1", "score-entity-type": { int: 1 }, "score-entity-id": "se-1", "reward-dptf-id": "dptf-1" }],
        },
      })
      .mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 5000000 }); // full-evict refused

    const { legs } = normalizePlannerResult(await evictPlanner(makeStepRow(), makeCtx()));

    expect(legs).toHaveLength(1);
    expect(legs[0].pactCode).toContain("ouronet-ns.TS02-C3.AQP-EVCT|CC_EvictSingleReward");
    expect(legs[0].pactCode).not.toContain("ouronet-ns.AQP-EVCT.CC_EvictSingleReward");
  });

  it(
    "fans out when the combined CC_FullEvictRewards exceeds the AUTO-gas block ceiling and exhausts its own ceiling-capped gasLimit mid-execution — regression for a confirmed bug where this exact case (measured live: 2,015,710-2,020,914 gas against a 2,000,000 ceiling) threw instead of splitting, because the executor's failure branch never surfaced a numeric gasUsed for an over-ceiling AUTO-gas transaction",
    async () => {
      const plan = [
        { beneficiary: "k:ben-1", "score-entity-type": { int: 1 }, "score-entity-id": "se-1", "reward-dptf-id": "dptf-1" },
      ];
      dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: plan } });
      // AUTO-gas: the full-evict probe goes through preflightRead (never
      // dirtyRead), and a combined evict over the ceiling exhausts its OWN
      // ceiling-capped gasLimit INSIDE preflightRead itself — `result.status
      // === "failure"`, never a successfully-metered `gas` figure. NO SPACE
      // before "exceeded" — this is the exact shape measured live against
      // OuroLpFarm/SubsidiaryTreasury/CustodiansVault, verified against
      // actual `codex_cronoton_fires` rows (the WITH-space fixture this
      // test used originally never occurs in production, which is why
      // 0.28.1 stayed broken live despite its own test passing).
      preflightRead.mockResolvedValueOnce({
        result: { status: "failure", error: { message: 'Gas limit "2000000"exceeded: 2015710' } },
      });

      const { legs } = normalizePlannerResult(
        await evictPlanner(
          makeStepRow({
            config_json: JSON.stringify({ chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: true, ttl: 600 }),
          }),
          makeCtx(),
        ),
      );

      expect(legs).toHaveLength(1);
      expect(legs[0].pactCode).toContain("CC_EvictSingleReward");
      expect(legs[0].payload).toEqual({
        patron: "k:patron",
        executor: "Ѻ.executor-1",
        "fvt-id": "fvt-1",
        beneficiary: "k:ben-1",
        "score-entity-type": 1,
        "score-entity-id": "se-1",
        "reward-dptf-id": "dptf-1",
      });
    },
  );

  it(
    "sizes each fanned-out leg's ttl to the WHOLE BATCH's estimated mining duration, not the step's fixed base ttl — regression for the mempool tail-expiry trap: every leg of a parallel step is submitted within the SAME driveRunOnce pass (near-simultaneous creationTime stamps), so a large fan-out whose total mining time exceeds a fixed 600s ttl would silently drop its tail",
    async () => {
      const BIG_N = 2000; // large enough that estimateFanoutTtlSeconds inflates well past the 600s base
      const plan = Array.from({ length: BIG_N }, (_, i) => ({
        beneficiary: `k:ben-${i}`,
        "score-entity-type": { int: 1 },
        "score-entity-id": `se-${i}`,
        "reward-dptf-id": `dptf-${i}`,
      }));
      const expectedTtl = estimateFanoutTtlSeconds({ legCount: BIG_N, baseTtlSeconds: 600 });
      expect(expectedTtl).toBeGreaterThan(600); // sanity: this scenario really does exceed the base

      dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: plan } });
      // Over the ceiling -> fan out (the combined evict of 2000 legs is
      // certainly over any sane gas ceiling).
      preflightRead.mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 5_000_000 });

      const { legs } = normalizePlannerResult(
        await evictPlanner(
          makeStepRow({
            config_json: JSON.stringify({ chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: true, ttl: 600 }),
          }),
          makeCtx(),
        ),
      );

      expect(legs).toHaveLength(BIG_N);
      legs.forEach((leg) => {
        expect(leg.config.ttl).toBe(expectedTtl);
      });
    },
  );

  it("leaves a small fan-out's legs at the step's own configured ttl, byte-identical to before this fix — the base ttl already covers the whole batch's mining time", async () => {
    const plan = [
      { beneficiary: "k:ben-1", "score-entity-type": { int: 1 }, "score-entity-id": "se-1", "reward-dptf-id": "dptf-1" },
      { beneficiary: "k:ben-2", "score-entity-type": { int: 1 }, "score-entity-id": "se-2", "reward-dptf-id": "dptf-2" },
    ];
    dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: plan } });
    dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 3_000_000 });

    const { legs } = normalizePlannerResult(await evictPlanner(makeStepRow(), makeCtx()));

    expect(legs).toHaveLength(2);
    legs.forEach((leg) => {
      expect(leg.config.ttl).toBe(600);
    });
  });

  it("the single combined CC_FullEvictRewards leg keeps the step's own configured ttl unchanged — it is always exactly one transaction, never a multi-leg mining-duration concern", async () => {
    dirtyRead
      .mockResolvedValueOnce({
        result: {
          status: "success",
          data: [{ beneficiary: "k:ben-1", "score-entity-type": { int: 1 }, "score-entity-id": "se-1", "reward-dptf-id": "dptf-1" }],
        },
      })
      .mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 50000 });

    const { legs } = normalizePlannerResult(await evictPlanner(makeStepRow(), makeCtx()));

    expect(legs).toHaveLength(1);
    expect(legs[0].config.ttl).toBe(600);
  });
});
