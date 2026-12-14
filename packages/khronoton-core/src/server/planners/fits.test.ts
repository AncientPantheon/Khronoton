/**
 * `khronoton.fits` planner tests — unit-tests `fitsPlanner` directly (no DB,
 * no `driveRunOnce`), with a hand-built `PlannerCtx` whose `runtime`/
 * `resolver` mocks mirror `inject.test.ts`'s own `makeRuntime`/`makeResolver`
 * fixture style, since this planner drives through the SAME real
 * `executeCodexTransaction` machinery `inject.test.ts` already exercises —
 * `fitsPlanner` is `injectPlanner`'s own two-tier probe pattern generalized
 * to two arbitrary caller-supplied calls (see
 * docs/work/scan-then-fan-builtins/design.md).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ChainClient, ChainRuntime, KeyResolver } from "../seams.js";
import type { CodexCronotonStepRow } from "../store/steps.js";
import type { PlannerCtx } from "./registry.js";
import { normalizePlannerResult } from "./registry.js";
import { fitsPlanner } from "./fits.js";

const PUB_A = "aa".repeat(32);

// ── mock ChainRuntime (modeled on inject.test.ts's own fixtures) ───────────
const dirtyRead = vi.fn();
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

/** A `mode:'planner'` step row targeting `khronoton.fits`. */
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
    planner_name: "khronoton.fits",
    planner_params_json: JSON.stringify({
      primary: { pactCode: "(my-ns.PRIMARY)", payload: { a: 1 } },
      fallback: { pactCode: "(my-ns.FALLBACK)", payload: { b: 2 } },
    }),
    yield_as: null,
    idempotent: 0,
    created_at: "t0",
    modified_at: "t0",
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  currentClient = { dirtyRead, submit: vi.fn(), listen: vi.fn() };
  universalSignTransaction.mockResolvedValue({ cmd: "{}", hash: "SIGNED-HASH", sigs: [{ sig: "x" }] });
  isSignedTransaction.mockReturnValue(true);
  getKeyPairByPublicKey.mockResolvedValue({ publicKey: PUB_A, privateKey: "deadbeef", seedType: "koala" });
});

describe("fitsPlanner", () => {
  it("returns exactly the primary leg (its own pactCode/payload), simulating only once, when the primary simulation succeeds", async () => {
    dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 50000 });

    const { legs } = normalizePlannerResult(await fitsPlanner(makeStepRow(), makeCtx()));

    expect(legs).toHaveLength(1);
    expect(legs[0].pactCode).toBe("(my-ns.PRIMARY)");
    expect(legs[0].payload).toEqual({ a: 1 });
    // The fallback's own pactCode must never even be simulated when the
    // primary already fits — a single dirtyRead call proves that.
    expect(dirtyRead).toHaveBeenCalledTimes(1);
  });

  it("plans the fallback leg when the primary is refused specifically for exceeding the gas ceiling, and the fallback simulation succeeds", async () => {
    dirtyRead
      // Primary: Pact itself reports success but the measured gas exceeds
      // the ceiling — `runSimulate`'s own refuse-unmineable branch, the
      // same numeric-`gasUsed`-on-failure signal `evictPlanner`/
      // `injectPlanner` key off.
      .mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 3_000_000 })
      .mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 50000 });

    const { legs } = normalizePlannerResult(await fitsPlanner(makeStepRow(), makeCtx()));

    expect(legs).toHaveLength(1);
    expect(legs[0].pactCode).toBe("(my-ns.FALLBACK)");
    expect(legs[0].payload).toEqual({ b: 2 });
    expect(dirtyRead).toHaveBeenCalledTimes(2);
  });

  it("rethrows the primary's own error immediately, without ever simulating the fallback, when the primary fails for a genuine non-gas reason", async () => {
    dirtyRead.mockResolvedValueOnce({
      result: { status: "failure", error: { message: "genuine revert" } },
    });

    await expect(fitsPlanner(makeStepRow(), makeCtx())).rejects.toThrow(/genuine revert/);
    expect(dirtyRead).toHaveBeenCalledTimes(1);
  });

  it("throws with the FALLBACK's own error message when the primary is gas-refused AND the fallback also fails", async () => {
    dirtyRead
      .mockResolvedValueOnce({ result: { status: "success", data: null }, gas: 3_000_000 })
      .mockResolvedValueOnce({
        result: { status: "failure", error: { message: "fallback also reverted" } },
      });

    await expect(fitsPlanner(makeStepRow(), makeCtx())).rejects.toThrow(/fallback also reverted/);
    expect(dirtyRead).toHaveBeenCalledTimes(2);
  });

  it("rejects with a field-naming error, never calling the chain, when primary.pactCode is missing (wrong type)", async () => {
    const step = makeStepRow({
      planner_params_json: JSON.stringify({
        primary: { pactCode: 42 },
        fallback: { pactCode: "(my-ns.FALLBACK)" },
      }),
    });

    await expect(fitsPlanner(step, makeCtx())).rejects.toThrow(
      /primary\.pactCode must be a non-empty string/,
    );
    expect(dirtyRead).not.toHaveBeenCalled();
  });

  it("rejects with a field-naming error, never calling the chain, when fallback.pactCode is missing entirely", async () => {
    const step = makeStepRow({
      planner_params_json: JSON.stringify({
        primary: { pactCode: "(my-ns.PRIMARY)" },
        fallback: {},
      }),
    });

    await expect(fitsPlanner(step, makeCtx())).rejects.toThrow(
      /fallback\.pactCode must be a non-empty string/,
    );
    expect(dirtyRead).not.toHaveBeenCalled();
  });

  it("rejects before any simulate call when step.signers_json is empty", async () => {
    const step = makeStepRow({ signers_json: "[]" });

    await expect(fitsPlanner(step, makeCtx())).rejects.toThrow(/signers_json must have at least one signer/);
    expect(dirtyRead).not.toHaveBeenCalled();
  });
});
