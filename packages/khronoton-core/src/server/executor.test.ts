/**
 * Unit tests for the headless single-transaction executor.
 *
 * These pin the BUILD SHAPE, MODE BRANCHING, and the four load-bearing
 * invariants — fire-never-throws (F-002), the dirty-read pre-flight gate
 * (F-001), AUTO-gas calibrate, and the 504/derived-request-key recovery
 * (REQ-23) — against a PLAIN INJECTED mock `ChainRuntime` + mock `KeyResolver`.
 * There is no `vi.mock('@stoachain/...')` module interception: the seam is the
 * whole point, so the runtime + resolver are ordinary objects passed via `ctx`.
 * The real dirtyRead/submit/listen against a live node + the real WASM sign are
 * validated on-prod.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

import {
  executeCodexTransaction,
  dirtyReadPlan,
  buildAndSignForDelivery,
  buildAndSignBatchForDelivery,
  hasPythiaBatchCapability,
  hasPythiaSimulateCapability,
  __clearCeilingCacheForTests,
} from "./executor.js";
import type { ExecutorCtx } from "./executor.js";
import type { ChainRuntime, ChainClient, KeyResolver } from "./seams.js";
import { AUTO_GAS_CEILING, PLAN_READ_GAS_CEILING } from "./seams.js";
import type { CodexTxDefinition } from "./types.js";
import { declareGasLimit } from "./pure/gas-declaration.js";

// ── recorders for the fake Pact.builder chain ───────────────────────────────
interface BuilderCall {
  method: string;
  args: unknown[];
}
let builderCalls: BuilderCall[] = [];
let lastSignerCaps: Array<{
  pub: string;
  caps: Array<{ name: string; args: unknown[] }>;
}> = [];

function makeFakeBuilder() {
  const builder: Record<string, unknown> = {};
  const record =
    (method: string) =>
    (...args: unknown[]) => {
      builderCalls.push({ method, args });
      return builder;
    };
  builder.setMeta = record("setMeta");
  builder.setNetworkId = record("setNetworkId");
  builder.addData = record("addData");
  builder.addSigner = (
    pub: string,
    capFn?: (withCap: unknown) => unknown[],
  ) => {
    builderCalls.push({ method: "addSigner", args: [pub, capFn] });
    if (capFn) {
      const withCapability = (name: string, ...args: unknown[]) => ({
        name,
        args,
      });
      const caps = capFn(withCapability) as Array<{
        name: string;
        args: unknown[];
      }>;
      lastSignerCaps.push({ pub, caps });
    }
    return builder;
  };
  builder.createTransaction = () => ({ cmd: "UNSIGNED_CMD", sigs: [] });
  return builder;
}

const fakePactBuilder = {
  get builder() {
    return {
      execution: (code: string) => {
        builderCalls.push({ method: "execution", args: [code] });
        return makeFakeBuilder();
      },
    };
  },
};

// ── client mock (dirtyRead / preflightRead / submit / listen) ──────────────
const dirtyRead = vi.fn();
const preflightRead = vi.fn();
const submit = vi.fn();
const listen = vi.fn();
const createClient = vi.fn((..._a: unknown[]) => ({
  dirtyRead,
  submit,
  listen,
  preflightRead,
}));

// ── gas + sign + verify stubs ───────────────────────────────────────────────
const calculateAutoGasLimit = vi.fn((g: number) => g * 2);
const anuToStoa = vi.fn((a: number) => a / 1e12);

// ── live gas floor (Yin Engine) stub ────────────────────────────────────────
// Mirrors the real `blockchain/stoachain.ts` adapter: ONE clock read produces
// BOTH fields, and the caller's stored ANU is treated as a raisable FLOOR via
// Math.max against the live floor. `nowS` is mutable so a test can advance the
// clock across a tick boundary between two builds.
const GENESIS_S = 1771869600;
const TICK_S = 10800;
let nowS = GENESIS_S + TICK_S * 500; // 500 ticks past genesis -> floor 10500 ANU
const liveFloorAnu = (t: number) =>
  Math.min(10000 + Math.max(0, Math.floor((t - GENESIS_S) / TICK_S)), 400000);
const anuToStoaNumber = (anu: number) => Number("0." + String(anu).padStart(12, "0"));
// Mirrors `blockchain/stoachain.ts`'s defensive clamp: a negative/non-finite
// buffer is treated as no premium at all, never a discount below the floor.
const safeBufferAnu = (bufferAnu: number) =>
  Number.isFinite(bufferAnu) && bufferAnu > 0 ? bufferAnu : 0;
const gasMeta = vi.fn((floorAnu: number, bufferAnu = 0) => {
  const creationTime = nowS;
  return {
    creationTime,
    gasPrice: anuToStoaNumber(
      Math.max(floorAnu, liveFloorAnu(creationTime)) + safeBufferAnu(bufferAnu),
    ),
  };
});
const universalSignTransaction = vi.fn();
const isSignedTransaction = vi.fn((..._a: unknown[]) => true);
const getPactUrl = vi.fn((c: string) => `https://node/${c}`);

const mockRuntime: ChainRuntime = {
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

// ── resolver mock ───────────────────────────────────────────────────────────
const getKeyPairByPublicKey = vi.fn();
const listCodexPubs = vi.fn(async () => new Set<string>());
const mockResolver: KeyResolver = { getKeyPairByPublicKey, listCodexPubs };

const ctx: ExecutorCtx = { runtime: mockRuntime, resolver: mockResolver };

const PUB_A = "aa".repeat(32);
const PUB_GAS = "gg".repeat(32);

function baseDef(over: Partial<CodexTxDefinition> = {}): CodexTxDefinition {
  return {
    pactCode: '(coin.transfer "a" "b" 1.0)',
    config: {
      chainId: "0",
      gasPrice: 10000,
      gasLimit: 1500,
      autoGasLimit: false,
      ttl: 28800,
    },
    payload: {},
    // A gas-station gas payer carries the codex key that signs DALOS.GAS_PAYER.
    // The default uses PUB_A (already a signer) so the synthesized GAS_PAYER
    // signer dedups against it and the generic tests keep their signer counts.
    gasPayer: { type: "gas-station", gasStationSignerKey: PUB_A },
    signers: [{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }],
    scheduleKind: "recurring",
    ...over,
  };
}

function findCall(method: string): BuilderCall | undefined {
  return builderCalls.find((c) => c.method === method);
}

beforeEach(() => {
  vi.clearAllMocks();
  __clearCeilingCacheForTests();
  builderCalls = [];
  lastSignerCaps = [];
  calculateAutoGasLimit.mockImplementation((g: number) => g * 2);
  anuToStoa.mockImplementation((a: number) => a / 1e12);
  nowS = GENESIS_S + TICK_S * 500;
  gasMeta.mockImplementation((floorAnu: number, bufferAnu = 0) => {
    const creationTime = nowS;
    return {
      creationTime,
      gasPrice: anuToStoaNumber(
        Math.max(floorAnu, liveFloorAnu(creationTime)) + safeBufferAnu(bufferAnu),
      ),
    };
  });
  isSignedTransaction.mockReturnValue(true);
  getPactUrl.mockImplementation((c: string) => `https://node/${c}`);
  createClient.mockReturnValue({ dirtyRead, submit, listen, preflightRead });
  universalSignTransaction.mockResolvedValue({ cmd: "SIGNED", sigs: [{ sig: "x" }] });
  getKeyPairByPublicKey.mockResolvedValue({
    publicKey: PUB_A,
    privateKey: "deadbeef",
    seedType: "koala",
  });
  dirtyRead.mockResolvedValue({ result: { status: "success", data: "OK" }, gas: 700 });
  preflightRead.mockResolvedValue({ result: { status: "success", data: "OK" }, gas: 700 });
  submit.mockResolvedValue({ requestKey: "RK-1" });
  listen.mockResolvedValue({ result: { status: "success", data: "DONE" }, reqKey: "RK-1" });
});

describe("executeCodexTransaction — build shape", () => {
  it("throws when there are zero signers", async () => {
    // A codex gas-payer with no address synthesizes no signer, so an empty
    // signer list stays empty and the zero-signer guard fires.
    await expect(
      executeCodexTransaction(
        baseDef({ signers: [], gasPayer: { type: "codex" } }),
        "simulate",
        ctx,
      ),
    ).rejects.toThrow(/signer/i);
  });

  it("gas-station gas-payer → senderAccount is the injected gasStationAccount", async () => {
    await executeCodexTransaction(baseDef(), "simulate", ctx);
    const meta = findCall("setMeta")!.args[0] as { senderAccount: string };
    expect(meta.senderAccount).toBe("c:GASSTATION");
  });

  it("codex gas-payer → k:-prefixed sender derived from the address", async () => {
    await executeCodexTransaction(
      baseDef({
        gasPayer: { type: "codex", address: PUB_GAS },
        signers: [{ publicKey: PUB_GAS, capabilityMode: "pure", capabilities: "" }],
      }),
      "simulate",
      ctx,
    );
    const meta = findCall("setMeta")!.args[0] as { senderAccount: string };
    expect(meta.senderAccount).toBe(`k:${PUB_GAS}`);
  });

  it("setMeta prices via the gasMeta seam (NOT anuToStoa) and carries chain/networkId/ttl", async () => {
    await executeCodexTransaction(baseDef(), "simulate", ctx);
    const meta = findCall("setMeta")!.args[0] as Record<string, unknown>;
    // floorAnu is always 0 now (no more stored absolute value to raise to a
    // floor), and `baseDef()`'s config has no gasPriceBufferAnu, so it
    // defaults to 0. `anuToStoa` — plain float division — is no longer used
    // to price a signed tx at all.
    expect(gasMeta).toHaveBeenCalledWith(0, 0);
    expect(anuToStoa).not.toHaveBeenCalled();
    expect(meta.chainId).toBe("0");
    expect(meta.ttl).toBe(28800);
    const net = findCall("setNetworkId")!.args[0];
    expect(net).toBe("stoa");
  });

  it("pure signer → addSigner called with pubkey and no capability closure", async () => {
    await executeCodexTransaction(baseDef(), "simulate", ctx);
    const addSigner = builderCalls.find((c) => c.method === "addSigner")!;
    expect(addSigner.args[0]).toBe(PUB_A);
    expect(addSigner.args[1]).toBeUndefined();
  });

  it("scoped signer with two cap lines → addSigner closure yields two parsed caps", async () => {
    await executeCodexTransaction(
      baseDef({
        signers: [
          {
            publicKey: PUB_A,
            capabilityMode: "scoped",
            capabilities: '(coin.GAS)\n(coin.TRANSFER "a" "b" 1)',
          },
        ],
      }),
      "simulate",
      ctx,
    );
    expect(lastSignerCaps).toHaveLength(1);
    expect(lastSignerCaps[0].caps).toEqual([
      { name: "coin.GAS", args: [] },
      { name: "coin.TRANSFER", args: ["a", "b", { int: 1 }] },
    ]);
  });

  it("payload entries → one addData per key", async () => {
    await executeCodexTransaction(
      baseDef({ payload: { ks: { keys: ["x"], pred: "keys-all" }, foo: "bar" } }),
      "simulate",
      ctx,
    );
    const addDatas = builderCalls.filter((c) => c.method === "addData");
    expect(addDatas).toHaveLength(2);
    expect(addDatas.map((c) => c.args[0]).sort()).toEqual(["foo", "ks"]);
  });
});

describe("executeCodexTransaction — simulate mode", () => {
  it("signs the tx and dirtyReads it, NEVER submits or listens", async () => {
    const res = await executeCodexTransaction(baseDef(), "simulate", ctx);
    expect(universalSignTransaction).toHaveBeenCalled();
    expect(dirtyRead).toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
    expect(res.ok).toBe(true);
    expect(res.mode).toBe("simulate");
  });

  it("autoGasLimit → calibrated gas is calculateAutoGasLimit(700) === 1400", async () => {
    preflightRead.mockResolvedValue({ result: { status: "success" }, gas: 700 });
    const res = await executeCodexTransaction(
      baseDef({
        config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
      }),
      "simulate",
      ctx,
    );
    expect(calculateAutoGasLimit).toHaveBeenCalledWith(700);
    expect(res.mode === "simulate" && res.calibratedGasLimit).toBe(1400);
    // AUTO-gas fires calibrate from the accurate preflight measurement, never
    // the old execution-only dirtyRead figure.
    expect(preflightRead).toHaveBeenCalled();
    expect(dirtyRead).not.toHaveBeenCalled();
  });

  // Regression (review finding): an AUTO-gas simulate used to sign the
  // transaction unconditionally even though it never reads the signed
  // result (preflightRead runs against the UNSIGNED build) — wasted
  // resolver/sign work on every preview, and capable of masking the
  // `preflightRead`-required error behind an unrelated signing failure
  // since the sign ran before that check.
  it("autoGasLimit simulate never signs at all — preflightRead runs against the unsigned build only", async () => {
    preflightRead.mockResolvedValue({ result: { status: "success" }, gas: 700 });
    await executeCodexTransaction(
      baseDef({
        config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
      }),
      "simulate",
      ctx,
    );
    expect(universalSignTransaction).not.toHaveBeenCalled();
  });

  it("dirty-read failure → structured failure result, no throw, no submit", async () => {
    dirtyRead.mockResolvedValue({
      result: { status: "failure", error: { message: "boom" } },
    });
    const res = await executeCodexTransaction(baseDef(), "simulate", ctx);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/boom/);
    expect(submit).not.toHaveBeenCalled();
    // A genuine (non-gas) failure must NEVER surface a numeric gasUsed —
    // every planner sharing the "numeric gasUsed = needs splitting" fan-out
    // contract (evictPlanner/unstallPlanner/injectPlanner) rethrows as a
    // real error whenever gasUsed is anything but a number.
    expect(res.mode === "simulate" && res.gasUsed).toBeUndefined();
  });

  it(
    "an AUTO-gas simulate whose tx exhausts its OWN ceiling-capped gasLimit mid-execution surfaces the metered gas as a numeric gasUsed on the ok:false result — regression for a confirmed bug where this signal was UNREACHABLE for any over-ceiling combined transaction, silently throwing in evictPlanner/unstallPlanner/injectPlanner instead of fanning out",
    async () => {
      // AUTO-gas builds the tx AT the ceiling (AUTO_GAS_CEILING here, no
      // getBlockGasLimit on this fixture's client — see the ceiling tests
      // below), so a transaction whose REAL cost exceeds the ceiling
      // exhausts its own declared gasLimit INSIDE preflightRead itself and
      // comes back as `result.status === "failure"`, never as a
      // successfully-metered `gas` figure above the ceiling. NO SPACE
      // before "exceeded" — this is Pact's REAL on-chain message, verified
      // against actual `codex_cronoton_fires` rows (the 0.28.1 fix's own
      // regex required a space that genuinely never occurs in production,
      // so it never matched and the planners kept throwing instead of
      // fanning out — this exact fixture is what proves that bug and its
      // fix; see docs/work/aqp-evict-gas-message-no-space/design.md).
      preflightRead.mockResolvedValue({
        result: { status: "failure", error: { message: 'Gas limit "2000000"exceeded: 2020914' } },
      });
      const res = await executeCodexTransaction(
        baseDef({
          config: { chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: true, ttl: 600 },
        }),
        "simulate",
        ctx,
      );
      expect(res.ok).toBe(false);
      expect(res.mode === "simulate" && res.gasUsed).toBe(2020914);
      expect(res.error).toMatch(/Gas limit "2000000"exceeded: 2020914/);
    },
  );

  it(
    "also tolerates a SPACE before \"exceeded\" — not the real on-chain shape (see the no-space test above), but kept as an explicit second fixture so a future Pact formatting change can't silently re-break parsing in either spacing direction",
    async () => {
      preflightRead.mockResolvedValue({
        result: { status: "failure", error: { message: 'Gas limit "2000000" exceeded: 2020914' } },
      });
      const res = await executeCodexTransaction(
        baseDef({
          config: { chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: true, ttl: 600 },
        }),
        "simulate",
        ctx,
      );
      expect(res.ok).toBe(false);
      expect(res.mode === "simulate" && res.gasUsed).toBe(2020914);
    },
  );

  it("simulate terminalIntent is always null even for a one-time entry", async () => {
    const res = await executeCodexTransaction(
      baseDef({ scheduleKind: "one-time" }),
      "simulate",
      ctx,
    );
    expect(res.terminalIntent).toBeNull();
  });
});

describe("executeCodexTransaction — fire mode", () => {
  it("happy path → pre-flight dirtyRead then submit + listen, returns requestKey", async () => {
    const res = await executeCodexTransaction(baseDef(), "fire", ctx);
    expect(dirtyRead).toHaveBeenCalled();
    expect(submit).toHaveBeenCalled();
    expect(listen).toHaveBeenCalled();
    expect(res.ok).toBe(true);
    expect(res.mode === "fire" && res.requestKey).toBe("RK-1");
  });

  it("(F-001) pre-submit dirty-read failure → NO submit + structured failure + one-time error intent", async () => {
    dirtyRead.mockResolvedValue({
      result: { status: "failure", error: { message: "preflight rejected" } },
    });
    const res = await executeCodexTransaction(
      baseDef({ scheduleKind: "one-time" }),
      "fire",
      ctx,
    );
    expect(submit).not.toHaveBeenCalled();
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/preflight rejected/);
    expect(res.terminalIntent).toEqual({ status: "error", clearNextFire: true });
  });

  it("one-time + fire + success → completed terminalIntent", async () => {
    const res = await executeCodexTransaction(
      baseDef({ scheduleKind: "one-time" }),
      "fire",
      ctx,
    );
    expect(res.terminalIntent).toEqual({ status: "completed", clearNextFire: true });
  });

  it("recurring + fire + success → null terminalIntent", async () => {
    const res = await executeCodexTransaction(
      baseDef({ scheduleKind: "recurring" }),
      "fire",
      ctx,
    );
    expect(res.terminalIntent).toBeNull();
  });

  it("(F-002) submit THROWS with no derivable key → structured failure, no escape, one-time error intent", async () => {
    // Default `signed` carries no `hash`, so the derived key is null and the
    // submit error rethrows — caught by the fire-never-throws guard.
    submit.mockRejectedValue(new Error("node 500"));
    const res = await executeCodexTransaction(
      baseDef({ scheduleKind: "one-time" }),
      "fire",
      ctx,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/node 500/);
    expect(res.terminalIntent).toEqual({ status: "error", clearNextFire: true });
  });

  it("(F-002) resolver decrypt rejection → structured failure, no throw", async () => {
    getKeyPairByPublicKey.mockRejectedValue(new Error("CodexDecryptError: wrong pw"));
    const res = await executeCodexTransaction(
      baseDef({ scheduleKind: "one-time" }),
      "fire",
      ctx,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/wrong pw|decrypt/i);
    expect(res.terminalIntent).toEqual({ status: "error", clearNextFire: true });
  });

  it("(F-002) isSignedTransaction false → sign-incompletion structured failure, no submit", async () => {
    isSignedTransaction.mockReturnValue(false);
    const res = await executeCodexTransaction(
      baseDef({ scheduleKind: "recurring" }),
      "fire",
      ctx,
    );
    expect(res.ok).toBe(false);
    expect(submit).not.toHaveBeenCalled();
    expect(res.error).toMatch(/sign/i);
  });

  it("autoGasLimit fire → rebuilds so the last setMeta.gasLimit === 1400", async () => {
    preflightRead.mockResolvedValue({ result: { status: "success" }, gas: 700 });
    await executeCodexTransaction(
      baseDef({
        config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
      }),
      "fire",
      ctx,
    );
    expect(calculateAutoGasLimit).toHaveBeenCalledWith(700);
    const metas = builderCalls.filter((c) => c.method === "setMeta");
    const lastMeta = metas[metas.length - 1].args[0] as { gasLimit: number };
    expect(lastMeta.gasLimit).toBe(1400);
    // AUTO-gas fires calibrate from the accurate preflight measurement, never
    // the old execution-only dirtyRead figure.
    expect(preflightRead).toHaveBeenCalled();
    expect(dirtyRead).not.toHaveBeenCalled();
  });
});

// ── AUTO-gas resequencing (khronoton-auto-gas-handoff follow-up) ───────────
// OuronetUI previews UNSIGNED, calibrates, then signs ONCE. Khronoton's prior
// sequence signed TWICE (once just to get something to preflight, again after
// calibrating) and preflighted the SIGNED artifact — ambiguous input for
// `declareGasLimit`'s signature-byte-delta correction, which is specifically
// derived against an UNSIGNED reading. These pin the corrected sequence: the
// unsigned build preflighted first, exactly one sign call, and the final
// declared gasLimit sourced from `declareGasLimit` rather than the old ladder
// once the reading is at/above EVIDENCE_FLOOR.
describe("executeCodexTransaction — AUTO-gas resequencing (preflight unsigned, sign once)", () => {
  it("preflightRead receives the UNSIGNED build, before universalSignTransaction is ever called", async () => {
    preflightRead.mockResolvedValue({ result: { status: "success" }, gas: 700 });
    await executeCodexTransaction(
      baseDef({
        config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
      }),
      "fire",
      ctx,
    );
    expect(preflightRead).toHaveBeenCalledTimes(1);
    const preflighted = preflightRead.mock.calls[0][0] as {
      cmd: string;
      sigs: unknown[];
    };
    // The fake builder's own unsigned shape — never `signed`'s real sig array
    // (`universalSignTransaction` resolves to `{ cmd: "SIGNED", sigs: [{ sig: "x" }] }`).
    expect(preflighted.cmd).toBe("UNSIGNED_CMD");
    expect(preflighted.sigs).toEqual([]);
    expect(preflightRead.mock.invocationCallOrder[0]).toBeLessThan(
      universalSignTransaction.mock.invocationCallOrder[0],
    );
  });

  it("universalSignTransaction is called exactly ONCE for a successful AUTO-gas fire", async () => {
    preflightRead.mockResolvedValue({ result: { status: "success" }, gas: 700 });
    await executeCodexTransaction(
      baseDef({
        config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
      }),
      "fire",
      ctx,
    );
    expect(universalSignTransaction).toHaveBeenCalledTimes(1);
  });

  it("at/above EVIDENCE_FLOOR, the final declared gasLimit matches declareGasLimit, not the legacy ladder", async () => {
    preflightRead.mockResolvedValue({ result: { status: "success" }, gas: 100_000 });
    await executeCodexTransaction(
      baseDef({
        config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
      }),
      "fire",
      ctx,
    );
    const metas = builderCalls.filter((c) => c.method === "setMeta");
    const lastMeta = metas[metas.length - 1].args[0] as { gasLimit: number };
    const expected = declareGasLimit(
      {
        simulatedGas: 100_000,
        simIncludesSize: true,
        cmdBytes: Buffer.byteLength("UNSIGNED_CMD", "utf8"),
        ed25519Signers: 1,
        ceiling: AUTO_GAS_CEILING,
      },
      (g) => calculateAutoGasLimit(g),
    ).gasLimit;
    // The new formula disagrees with the old ladder at this reading — proof
    // the calibration genuinely switched models, not merely that some number
    // came out.
    expect(expected).not.toBe(calculateAutoGasLimit(100_000));
    expect(lastMeta.gasLimit).toBe(expected);
  });

  // Regression (review finding): `runSimulate`'s own `calibratedGasLimit`
  // preview used to call `runtime.calculateAutoGasLimit` directly, unchanged
  // by this port — so simulating a cronoton and then firing it could show
  // two DIFFERENT numbers for "what gas will this declare," once the fire
  // path above switched formulas. This pins the preview to the exact same
  // `declareGasLimit` call `submitTransaction` makes, preflighting the same
  // UNSIGNED shape (never `signed`) for the identical ambiguity reason.
  it("simulate mode's calibratedGasLimit preview matches declareGasLimit too, at/above EVIDENCE_FLOOR — never the stale ladder", async () => {
    preflightRead.mockResolvedValue({ result: { status: "success" }, gas: 100_000 });
    const res = await executeCodexTransaction(
      baseDef({
        config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
      }),
      "simulate",
      ctx,
    );
    const preflighted = preflightRead.mock.calls[0][0] as { cmd: string; sigs: unknown[] };
    // Preflighted the UNSIGNED build, same as the fire path's own fix above.
    expect(preflighted.cmd).toBe("UNSIGNED_CMD");
    expect(preflighted.sigs).toEqual([]);
    const expected = declareGasLimit(
      {
        simulatedGas: 100_000,
        simIncludesSize: true,
        cmdBytes: Buffer.byteLength("UNSIGNED_CMD", "utf8"),
        ed25519Signers: 1,
        ceiling: AUTO_GAS_CEILING,
      },
      (g) => calculateAutoGasLimit(g),
    ).gasLimit;
    expect(expected).not.toBe(calculateAutoGasLimit(100_000));
    expect(res.mode === "simulate" && res.calibratedGasLimit).toBe(expected);
  });
});

describe("executeCodexTransaction — REQ-23 504/derived-request-key recovery", () => {
  it("(a) submit THROWS with a derived key present → listen polled by the derived key, result preserves it", async () => {
    // A `signed` carrying `hash` + a JSON `cmd` lets the executor derive the
    // request key + networkId up front; a lost submit (nginx 504) then recovers
    // by polling the chain for that key instead of discarding a landed tx.
    universalSignTransaction.mockResolvedValue({
      cmd: JSON.stringify({ networkId: "stoa" }),
      hash: "DERIVED-RK",
      sigs: [{ sig: "x" }],
    });
    submit.mockRejectedValue(new Error("gateway 504"));
    // listen returns success with NO reqKey so the preserved key must be the
    // derived one, not a listen-supplied value.
    listen.mockResolvedValue({ result: { status: "success", data: "DONE" } });

    const res = await executeCodexTransaction(
      baseDef({ scheduleKind: "recurring" }),
      "fire",
      ctx,
    );

    const descriptor = listen.mock.calls[0][0] as {
      requestKey: string;
      chainId: string;
      networkId?: string;
    };
    expect(descriptor.requestKey).toBe("DERIVED-RK");
    expect(descriptor.chainId).toBe("0");
    expect(descriptor.networkId).toBe("stoa");
    expect(res.ok).toBe(true);
    expect(res.mode === "fire" && res.requestKey).toBe("DERIVED-RK");
  });

  it("(b) listen rejects → structured failure that PRESERVES the request key + one-time error intent", async () => {
    submit.mockResolvedValue({ requestKey: "RK-SUBMIT" });
    listen.mockRejectedValue(new Error("confirmation lost"));
    const res = await executeCodexTransaction(
      baseDef({ scheduleKind: "one-time" }),
      "fire",
      ctx,
    );
    expect(res.ok).toBe(false);
    expect(res.mode === "fire" && res.requestKey).toBe("RK-SUBMIT");
    expect(res.error).toMatch(/confirmation lost/);
    expect(res.terminalIntent).toEqual({ status: "error", clearNextFire: true });
  });

  it("(FIX 1) injected config.listenTimeoutMs bounds the listen race and preserves the key on timeout", async () => {
    vi.useFakeTimers();
    try {
      submit.mockResolvedValue({ requestKey: "RK-1" });
      listen.mockReturnValue(new Promise(() => {})); // never resolves
      const p = executeCodexTransaction(
        baseDef({ scheduleKind: "one-time" }),
        "fire",
        { runtime: mockRuntime, resolver: mockResolver, config: { listenTimeoutMs: 1000 } },
      );
      await vi.advanceTimersByTimeAsync(1000);
      const res = await p;
      expect(res.ok).toBe(false);
      expect(res.mode === "fire" && res.requestKey).toBe("RK-1");
      expect(res.error).toMatch(/timed out|confirmation/i);
      expect(res.terminalIntent).toEqual({ status: "error", clearNextFire: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("executeCodexTransaction — FIX 1 config.autoGasCeiling override", () => {
  it("injected autoGasCeiling is the gasLimit of the FIRST (pre-flight) build", async () => {
    preflightRead.mockResolvedValue({ result: { status: "success" }, gas: 700 });
    await executeCodexTransaction(
      baseDef({
        config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
      }),
      "fire",
      { runtime: mockRuntime, resolver: mockResolver, config: { autoGasCeiling: 5_000_000 } },
    );
    const metas = builderCalls.filter((c) => c.method === "setMeta");
    const firstMeta = metas[0].args[0] as { gasLimit: number };
    const lastMeta = metas[metas.length - 1].args[0] as { gasLimit: number };
    expect(firstMeta.gasLimit).toBe(5_000_000);
    expect(lastMeta.gasLimit).toBe(1400);
  });
});

describe("executeCodexTransaction — F-004 WASM-path keypair fields", () => {
  it("derived signer keypair carries encryptedSecretKey + password + secretKey into universalSignTransaction", async () => {
    getKeyPairByPublicKey.mockResolvedValue({
      publicKey: PUB_A,
      privateKey: "cafe".repeat(16),
      seedType: "chainweaver",
      encryptedSecretKey: "ENC_SECRET",
      password: "codex-pw",
    });
    await executeCodexTransaction(baseDef(), "simulate", ctx);
    const keypairs = universalSignTransaction.mock.calls[0][1] as Array<
      Record<string, unknown>
    >;
    expect(keypairs[0].encryptedSecretKey).toBe("ENC_SECRET");
    expect(keypairs[0].password).toBe("codex-pw");
    // The privateKey→secretKey field rename must survive the resolver→signer map.
    expect(keypairs[0].secretKey).toBe("cafe".repeat(16));
  });
});

describe("executeCodexTransaction — F-007 codex gas-payer-must-sign invariant", () => {
  it("codex gas-payer whose pubkey is NOT among signers is auto-included and reaches the signer", async () => {
    await executeCodexTransaction(
      baseDef({
        gasPayer: { type: "codex", address: PUB_GAS },
        signers: [{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }],
      }),
      "simulate",
      ctx,
    );
    const signerPubs = builderCalls
      .filter((c) => c.method === "addSigner")
      .map((c) => c.args[0]);
    expect(signerPubs).toContain(PUB_GAS);
    expect(signerPubs).toContain(PUB_A);
  });

  it("codex gas-payer already carrying its coin.GAS scoped signer is NOT duplicated", async () => {
    await executeCodexTransaction(
      baseDef({
        gasPayer: { type: "codex", address: PUB_GAS },
        signers: [
          { publicKey: PUB_GAS, capabilityMode: "scoped", capabilities: "coin.GAS" },
          { publicKey: PUB_A, capabilityMode: "pure", capabilities: "" },
        ],
      }),
      "simulate",
      ctx,
    );
    const gasPubSigners = builderCalls
      .filter((c) => c.method === "addSigner")
      .filter((c) => c.args[0] === PUB_GAS);
    expect(gasPubSigners).toHaveLength(1);
    expect(lastSignerCaps.find((s) => s.pub === PUB_GAS)?.caps).toEqual([
      { name: "coin.GAS", args: [] },
    ]);
  });
});

describe("executeCodexTransaction — gas-station GAS_PAYER signer synthesis wiring", () => {
  it("synthesizes a scoped DALOS.GAS_PAYER signer whose parsed caps reach the builder closure", async () => {
    await executeCodexTransaction(
      baseDef({
        gasPayer: { type: "gas-station", gasStationSignerKey: PUB_GAS },
        signers: [{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }],
      }),
      "simulate",
      ctx,
    );
    const signerPubs = builderCalls
      .filter((c) => c.method === "addSigner")
      .map((c) => c.args[0]);
    expect(signerPubs).toContain(PUB_GAS);
    const meta = findCall("setMeta")!.args[0] as { senderAccount: string };
    expect(meta.senderAccount).toBe("c:GASSTATION");
    const gasCaps = lastSignerCaps.find((s) => s.pub === PUB_GAS);
    expect(gasCaps?.caps).toEqual([
      { name: "ouronet-ns.DALOS.GAS_PAYER", args: ["", { int: 0 }, { decimal: "0.0" }] },
    ]);
  });

  it("the synthesized GAS_PAYER signer keypair is resolved and reaches universalSignTransaction", async () => {
    getKeyPairByPublicKey.mockImplementation(async (pub: string) => ({
      publicKey: pub,
      privateKey: "deadbeef",
      seedType: "koala",
    }));
    await executeCodexTransaction(
      baseDef({
        gasPayer: { type: "gas-station", gasStationSignerKey: PUB_GAS },
        signers: [{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }],
      }),
      "simulate",
      ctx,
    );
    const resolvedPubs = getKeyPairByPublicKey.mock.calls.map((c) => c[0]);
    expect(resolvedPubs).toContain(PUB_GAS);
    const keypairs = universalSignTransaction.mock.calls[0][1] as Array<{
      publicKey: string;
    }>;
    expect(keypairs.map((k) => k.publicKey)).toContain(PUB_GAS);
  });

  it("gas-station with a MISSING gasStationSignerKey → fire structured failure (no submit, one-time error intent)", async () => {
    const res = await executeCodexTransaction(
      baseDef({
        gasPayer: { type: "gas-station" },
        signers: [{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }],
        scheduleKind: "one-time",
      }),
      "fire",
      ctx,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/gas[_\s-]?station|key|GAS_PAYER/i);
    expect(submit).not.toHaveBeenCalled();
    expect(res.terminalIntent).toEqual({ status: "error", clearNextFire: true });
  });

  it("gas-station with a MISSING gasStationSignerKey → simulate throws the contract error", async () => {
    await expect(
      executeCodexTransaction(
        baseDef({
          gasPayer: { type: "gas-station" },
          signers: [{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }],
        }),
        "simulate",
        ctx,
      ),
    ).rejects.toThrow(/gas[_\s-]?station|key|GAS_PAYER/i);
  });
});

// ── live gas floor (Yin Engine) ────────────────────────────────────────────
// The bug these pin: `definition.config.gasPrice` is a STATIC ANU number stored
// once at cronoton-creation time and read back verbatim on every tick, so a
// long-lived cronoton drifts below chainweb's rising floor and its 3am fire is
// rejected with nobody watching.
describe("executeCodexTransaction — live gas floor at fire time", () => {
  it("prices at exactly the live floor when no buffer is set — config.gasPrice is never read", async () => {
    // A deliberately huge, WRONG stored gasPrice proves it is never read for
    // pricing: the live floor is 10500 and the fire prices at exactly that.
    const def = baseDef({
      config: {
        chainId: "0",
        gasPrice: 99999999,
        gasLimit: 1500,
        autoGasLimit: false,
        ttl: 28800,
      },
    });
    await executeCodexTransaction(def, "simulate", ctx);
    const meta = findCall("setMeta")!.args[0] as Record<string, unknown>;
    expect(gasMeta).toHaveBeenCalledWith(0, 0);
    expect(meta.gasPrice).toBe(anuToStoaNumber(10500));
  });

  it("adds the priority buffer ON TOP of the live floor", async () => {
    const def = baseDef({
      config: {
        chainId: "0",
        gasPrice: 10000,
        gasPriceBufferAnu: 500,
        gasLimit: 1500,
        autoGasLimit: false,
        ttl: 28800,
      },
    });
    await executeCodexTransaction(def, "simulate", ctx);
    const meta = findCall("setMeta")!.args[0] as Record<string, unknown>;
    expect(gasMeta).toHaveBeenCalledWith(0, 500);
    // A SINGLE conversion of the summed ANU, not two summed STOA floats.
    expect(meta.gasPrice).toBe(anuToStoaNumber(10500 + 500));
  });

  it("passes a stored NEGATIVE gasPriceBufferAnu through to gasMeta unclamped — validation/clamping is the seam's job, not buildTransaction's", async () => {
    // buildTransaction itself does no defensive clamping of its own — it
    // trusts the seam (blockchain/stoachain.ts, defense-in-depth) and the
    // store's commit/edit-time rejection (server/store/cronoton.ts) to keep a
    // bad buffer from ever reaching here. This test documents that boundary:
    // the raw value is handed to gasMeta as-is, and it is gasMeta's own
    // clamp (mirrored in this file's `safeBufferAnu` helper) that keeps the
    // final price from falling below the live floor.
    const def = baseDef({
      config: {
        chainId: "0",
        gasPrice: 10000,
        gasPriceBufferAnu: -500,
        gasLimit: 1500,
        autoGasLimit: false,
        ttl: 28800,
      },
    });
    await executeCodexTransaction(def, "simulate", ctx);
    const meta = findCall("setMeta")!.args[0] as Record<string, unknown>;
    expect(gasMeta).toHaveBeenCalledWith(0, -500);
    // The seam clamps the negative buffer to 0 — the shipped price is
    // exactly the live floor, never below it.
    expect(meta.gasPrice).toBe(anuToStoaNumber(10500));
  });

  it("stamps creationTime from the SAME seam call that produced gasPrice (no two-clock race)", async () => {
    await executeCodexTransaction(baseDef(), "simulate", ctx);
    const meta = findCall("setMeta")!.args[0] as Record<string, unknown>;
    // Left unset, the Kadena builder would auto-stamp its own creationTime,
    // which could land on the far side of a tick boundary from the price.
    expect(meta.creationTime).toBe(nowS);
    expect(meta.gasPrice).toBe(anuToStoaNumber(liveFloorAnu(meta.creationTime as number)));
  });

  it("uses precision-safe ANU->STOA, not float division", async () => {
    // 0.0000000105 via padded-string conversion. Plain `10500 / 1e12` float
    // division is what upstream explicitly forbids for a value chainweb hashes.
    await executeCodexTransaction(baseDef(), "simulate", ctx);
    const meta = findCall("setMeta")!.args[0] as Record<string, unknown>;
    expect(meta.gasPrice).toBe(Number("0.000000010500"));
  });

  it("AUTO-gas rebuild re-derives gas meta FRESH for the second build", async () => {
    // REGRESSION: the calibrated rebuild+re-sign must not reuse the pre-flight
    // build's creationTime/gasPrice. If the two builds straddle a tick
    // boundary, reused values underprice the tx that actually gets submitted.
    // This fails if anyone hoists the seam call out of buildTransaction.
    const def = baseDef({
      config: {
        chainId: "0",
        gasPrice: 10000,
        gasPriceBufferAnu: 200,
        gasLimit: 1500,
        autoGasLimit: true,
        ttl: 28800,
      },
    });
    gasMeta.mockImplementation((floorAnu: number, bufferAnu = 0) => {
      const creationTime = nowS;
      nowS += TICK_S; // clock crosses a tick boundary between the two builds
      return {
        creationTime,
        gasPrice: anuToStoaNumber(
          Math.max(floorAnu, liveFloorAnu(creationTime)) + bufferAnu,
        ),
      };
    });

    await executeCodexTransaction(def, "fire", ctx);

    expect(gasMeta).toHaveBeenCalledTimes(2);
    expect(gasMeta).toHaveBeenNthCalledWith(1, 0, 200);
    expect(gasMeta).toHaveBeenNthCalledWith(2, 0, 200);
    const metas = builderCalls
      .filter((c) => c.method === "setMeta")
      .map((c) => c.args[0] as Record<string, unknown>);
    expect(metas).toHaveLength(2);
    expect(metas[1].creationTime).toBe((metas[0].creationTime as number) + TICK_S);
    expect(metas[0].gasPrice).toBe(anuToStoaNumber(10500 + 200));
    expect(metas[1].gasPrice).toBe(anuToStoaNumber(10501 + 200));
  });
});

describe("executeCodexTransaction — runtime WITHOUT the gasMeta capability", () => {
  function legacyCtx(): ExecutorCtx {
    const legacyRuntime = { ...mockRuntime } as ChainRuntime;
    delete (legacyRuntime as { gasMeta?: unknown }).gasMeta;
    return { runtime: legacyRuntime, resolver: mockResolver };
  }

  it("fire returns a CLEAR structured failure and never submits (F-002, no silent static price)", async () => {
    const res = await executeCodexTransaction(baseDef(), "fire", legacyCtx());
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/gasMeta/);
    // Never silently falls back to the stale stored price.
    expect(submit).not.toHaveBeenCalled();
    // F-002: a one-time entry still records its spent attempt.
    expect(res.terminalIntent).not.toBeUndefined();
  });

  it("simulate surfaces the missing capability as a throw", async () => {
    await expect(
      executeCodexTransaction(baseDef(), "simulate", legacyCtx()),
    ).rejects.toThrow(/gasMeta/);
  });
});

// ── auto-gas: live block ceiling ────────────────────────────────────────────
// The bug this pins: the ceiling used to be a hardcoded AUTO_GAS_CEILING
// (StoaChain's own limit, wrong for chainweb's 1.6M default or Kadena
// mainnet's 150k). resolveCeiling must prefer a live client.getBlockGasLimit()
// read, falling back to the static constant only when that capability is
// absent or fails.
describe("executeCodexTransaction — live block gas limit", () => {
  it("resolves the ceiling via getBlockGasLimit when no config override is set", async () => {
    const liveRuntime: ChainRuntime = {
      ...mockRuntime,
      createClient: vi.fn(() => ({
        dirtyRead,
        submit,
        listen,
        preflightRead,
        getBlockGasLimit: vi.fn(async () => 1_600_000),
      })),
    };
    await executeCodexTransaction(
      baseDef({
        config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
      }),
      "simulate",
      { runtime: liveRuntime, resolver: mockResolver },
    );
    const metas = builderCalls.filter((c) => c.method === "setMeta");
    const firstMeta = metas[0].args[0] as { gasLimit: number };
    expect(firstMeta.gasLimit).toBe(1_600_000);
  });

  it("caches the resolved ceiling per chain id — a second call on the SAME chain within the TTL never calls getBlockGasLimit a second time, regression test for a confirmed HIGH performance finding (a fanned-out step or a multi-probe planning pass used to re-fetch on EVERY single call)", async () => {
    const getBlockGasLimit = vi.fn(async () => 1_600_000);
    const liveRuntime: ChainRuntime = {
      ...mockRuntime,
      createClient: vi.fn(() => ({ dirtyRead, submit, listen, preflightRead, getBlockGasLimit })),
    };
    const def = baseDef({
      config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
    });

    await executeCodexTransaction(def, "simulate", { runtime: liveRuntime, resolver: mockResolver });
    await executeCodexTransaction(def, "simulate", { runtime: liveRuntime, resolver: mockResolver });

    expect(getBlockGasLimit).toHaveBeenCalledTimes(1);
    const metas = builderCalls.filter((c) => c.method === "setMeta");
    // Both calls still used the (cached) live value, not a stale/wrong one.
    expect((metas[0].args[0] as { gasLimit: number }).gasLimit).toBe(1_600_000);
    expect((metas[metas.length - 1].args[0] as { gasLimit: number }).gasLimit).toBe(1_600_000);
  });

  it("resolves a DIFFERENT chain id's ceiling independently — caching one chain never serves its value for another", async () => {
    const getBlockGasLimitChain0 = vi.fn(async () => 1_600_000);
    const getBlockGasLimitChain1 = vi.fn(async () => 2_400_000);
    const liveRuntime: ChainRuntime = {
      ...mockRuntime,
      createClient: vi.fn((url: string) => ({
        dirtyRead,
        submit,
        listen,
        preflightRead,
        getBlockGasLimit: url.includes("/1") ? getBlockGasLimitChain1 : getBlockGasLimitChain0,
      })),
    };

    await executeCodexTransaction(
      baseDef({ config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 } }),
      "simulate",
      { runtime: liveRuntime, resolver: mockResolver },
    );
    await executeCodexTransaction(
      baseDef({ config: { chainId: "1", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 } }),
      "simulate",
      { runtime: liveRuntime, resolver: mockResolver },
    );

    expect(getBlockGasLimitChain0).toHaveBeenCalledTimes(1);
    expect(getBlockGasLimitChain1).toHaveBeenCalledTimes(1);
    const metas = builderCalls.filter((c) => c.method === "setMeta");
    expect((metas[0].args[0] as { gasLimit: number }).gasLimit).toBe(1_600_000);
    expect((metas[1].args[0] as { gasLimit: number }).gasLimit).toBe(2_400_000);
  });

  it("falls back to AUTO_GAS_CEILING when getBlockGasLimit is absent", async () => {
    // The file's shared mockRuntime/createClient fixture predates
    // getBlockGasLimit — a regression pin that an un-upgraded runtime's
    // pre-existing default ceiling behavior is unchanged by this task.
    await executeCodexTransaction(
      baseDef({
        config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
      }),
      "simulate",
      ctx,
    );
    const metas = builderCalls.filter((c) => c.method === "setMeta");
    const firstMeta = metas[0].args[0] as { gasLimit: number };
    expect(firstMeta.gasLimit).toBe(AUTO_GAS_CEILING);
  });

  it.each([NaN, 0, -1, Infinity])(
    "falls back to AUTO_GAS_CEILING when getBlockGasLimit resolves %s (not a sane ceiling)",
    async (badValue) => {
      // NaN in particular is the dangerous case: `typeof NaN === "number"` is
      // true, and `gasUsed > NaN` is ALWAYS false, so trusting it verbatim
      // would silently defeat the refuse-unmineable check below rather than
      // falling back as `ChainClient.getBlockGasLimit`'s own doc promises.
      const liveRuntime: ChainRuntime = {
        ...mockRuntime,
        createClient: vi.fn(() => ({
          dirtyRead,
          submit,
          listen,
          preflightRead,
          getBlockGasLimit: vi.fn(async () => badValue),
        })),
      };
      await executeCodexTransaction(
        baseDef({
          config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
        }),
        "simulate",
        { runtime: liveRuntime, resolver: mockResolver },
      );
      const metas = builderCalls.filter((c) => c.method === "setMeta");
      const firstMeta = metas[0].args[0] as { gasLimit: number };
      expect(firstMeta.gasLimit).toBe(AUTO_GAS_CEILING);
    },
  );

  it(
    "falls back to AUTO_GAS_CEILING (never throws out) when getBlockGasLimit REJECTS, not just when it resolves an insane value — a real adapter's live call can fail (node down, RPC error, timeout), and resolveCeiling's own documented purpose ('never let a bad/missing adapter result break gas resolution') must cover a rejected promise the identical way it already covers an absent method or an insane resolved value",
    async () => {
      const liveRuntime: ChainRuntime = {
        ...mockRuntime,
        createClient: vi.fn(() => ({
          dirtyRead,
          submit,
          listen,
          preflightRead,
          getBlockGasLimit: vi.fn(async () => {
            throw new Error("ECONNREFUSED: node unreachable");
          }),
        })),
      };

      const res = await executeCodexTransaction(
        baseDef({
          config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
        }),
        "simulate",
        { runtime: liveRuntime, resolver: mockResolver },
      );

      expect(res.ok).toBe(true); // resolved, never rejected/threw
      const metas = builderCalls.filter((c) => c.method === "setMeta");
      const firstMeta = metas[0].args[0] as { gasLimit: number };
      expect(firstMeta.gasLimit).toBe(AUTO_GAS_CEILING);
    },
  );

  it("falls back to AUTO_GAS_CEILING when ctx.config.autoGasCeiling itself is NaN, never trusting it verbatim", async () => {
    await executeCodexTransaction(
      baseDef({
        config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
      }),
      "simulate",
      { runtime: mockRuntime, resolver: mockResolver, config: { autoGasCeiling: NaN } },
    );
    const metas = builderCalls.filter((c) => c.method === "setMeta");
    const firstMeta = metas[0].args[0] as { gasLimit: number };
    expect(firstMeta.gasLimit).toBe(AUTO_GAS_CEILING);
  });

  it("constructs the ChainClient exactly ONCE per simulate/fire — never a second client for ceiling resolution", async () => {
    // `resolveCeiling` takes the already-constructed `client` as a parameter
    // specifically so it never calls `runtime.createClient` itself; a
    // regression that reintroduced a second, independent construction call
    // would otherwise be invisible to every dirtyRead/submit/listen/
    // preflightRead assertion in this file, since they all alias the same
    // shared spies regardless of call count.
    createClient.mockClear();
    await executeCodexTransaction(baseDef(), "simulate", ctx);
    expect(createClient).toHaveBeenCalledTimes(1);

    createClient.mockClear();
    await executeCodexTransaction(baseDef(), "fire", ctx);
    expect(createClient).toHaveBeenCalledTimes(1);
  });
});

// ── refuse the unmineable case ──────────────────────────────────────────────
// A transaction whose measured gas exceeds the resolved block ceiling must be
// refused with a structured error BEFORE any calibration/rebuild or submit —
// never silently capped, never submitted — for both an AUTO-gas fire and a
// manually-set-limit fire.
describe("executeCodexTransaction — refuse the unmineable case", () => {
  it("AUTO-gas simulate refuses when gasUsed exceeds the ceiling — never returns a calibratedGasLimit", async () => {
    preflightRead.mockResolvedValue({ result: { status: "success" }, gas: 3_000_000 });
    const res = await executeCodexTransaction(
      baseDef({
        config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
      }),
      "simulate",
      ctx,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/over the block limit/);
    expect(res.calibratedGasLimit).toBeUndefined();
  });

  it("MANUAL-gas fire also refuses when measured gas exceeds the ceiling", async () => {
    dirtyRead.mockResolvedValue({ result: { status: "success" }, gas: 3_000_000 });
    const res = await executeCodexTransaction(
      baseDef({ scheduleKind: "one-time" }),
      "fire",
      ctx,
    );
    expect(res.ok).toBe(false);
    expect(submit).not.toHaveBeenCalled();
    expect(res.error).toMatch(/over the block limit/);
    expect(res.terminalIntent).toEqual({ status: "error", clearNextFire: true });
  });
});

describe("executeCodexTransaction — AUTO-gas fire on a runtime WITHOUT preflightRead", () => {
  // Strips preflightRead from the CLIENT this fixture's createClient returns
  // (not the whole runtime) — a runtime that hasn't upgraded its ChainClient
  // adapter, mirroring the existing "runtime WITHOUT the gasMeta capability"
  // describe block above.
  function legacyCtx(): ExecutorCtx {
    const legacyRuntime: ChainRuntime = {
      ...mockRuntime,
      createClient: (..._a: unknown[]) => {
        const client: Partial<ChainClient> = { dirtyRead, submit, listen, preflightRead };
        delete client.preflightRead;
        return client as ChainClient;
      },
    };
    return { runtime: legacyRuntime, resolver: mockResolver };
  }

  it("AUTO-gas fire on this legacy client returns a structured failure, never submits", async () => {
    const res = await executeCodexTransaction(
      baseDef({
        config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
      }),
      "fire",
      legacyCtx(),
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/preflightRead/);
    expect(submit).not.toHaveBeenCalled();
  });

  it("AUTO-gas simulate on it rejects with a throw mentioning preflightRead", async () => {
    await expect(
      executeCodexTransaction(
        baseDef({
          config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
        }),
        "simulate",
        legacyCtx(),
      ),
    ).rejects.toThrow(/preflightRead/);
  });

  it("MANUAL-gas fire on the SAME legacy client succeeds exactly as today", async () => {
    const res = await executeCodexTransaction(baseDef(), "fire", legacyCtx());
    expect(res.ok).toBe(true);
    expect(dirtyRead).toHaveBeenCalled();
  });
});

// ── Phase 0 (khronoton-chained-runs): the non-blocking "submit" mode ───────
// `submit` builds, signs, pre-flights, and submits — exactly what `fire` does
// up through the submit-with-504-recovery step — but NEVER calls `listen`.
// These pin that `submitTransaction`'s extraction didn't change `fire`'s own
// behavior (the describe blocks above stay unmodified) while proving `submit`
// inherits the SAME pre-submit safety net (preflight gate, refuse-unmineable,
// REQ-23 504 recovery) fire already has.
describe("executeCodexTransaction — submit mode", () => {
  it("(a) successful submit → { ok: true, mode: 'submit', requestKey, chainId }, listen never invoked", async () => {
    listen.mockImplementation(() => {
      throw new Error("listen must never be called in submit mode");
    });
    const res = await executeCodexTransaction(baseDef(), "submit", ctx);
    expect(res.ok).toBe(true);
    expect(res.mode).toBe("submit");
    expect(res.mode === "submit" && res.requestKey).toBe("RK-1");
    expect(res.mode === "submit" && res.chainId).toBe("0");
    expect(listen).not.toHaveBeenCalled();
  });

  it("(b) preflight failure → { ok: false, mode: 'submit', error }, client.submit never called", async () => {
    dirtyRead.mockResolvedValue({
      result: { status: "failure", error: { message: "preflight rejected" } },
    });
    const res = await executeCodexTransaction(baseDef(), "submit", ctx);
    expect(res.ok).toBe(false);
    expect(res.mode).toBe("submit");
    expect(res.error).toMatch(/preflight rejected/);
    expect(submit).not.toHaveBeenCalled();
  });

  it("(c) gas-over-ceiling preflight → { ok: false, mode: 'submit' } with the SAME over-the-block-limit error fire produces, client.submit never called", async () => {
    dirtyRead.mockResolvedValue({ result: { status: "success" }, gas: 3_000_000 });
    const res = await executeCodexTransaction(baseDef(), "submit", ctx);
    expect(res.ok).toBe(false);
    expect(res.mode).toBe("submit");
    expect(res.error).toMatch(
      /Transaction needs 3000000 gas, over the block limit/,
    );
    expect(submit).not.toHaveBeenCalled();
  });

  it("(d) REQ-23 ambiguous submit (504, but a derivable hash) → ok: true with the derived key as requestKey", async () => {
    universalSignTransaction.mockResolvedValue({
      cmd: JSON.stringify({ networkId: "stoa" }),
      hash: "DERIVED-RK",
      sigs: [{ sig: "x" }],
    });
    submit.mockRejectedValue(new Error("gateway 504"));
    const res = await executeCodexTransaction(baseDef(), "submit", ctx);
    expect(res.ok).toBe(true);
    expect(res.mode === "submit" && res.requestKey).toBe("DERIVED-RK");
    expect(listen).not.toHaveBeenCalled();
  });
});

describe(
  "dirtyReadPlan — a PURE on-chain read, never through the preflight/gas-payer pipeline",
  () => {
    it(
      "calls client.dirtyRead, never client.preflightRead — regression for the bug where a " +
        "planner's plan read inherited the step's AUTO-gas config and got routed through " +
        "preflightRead (which runs the full buy-gas pipeline, enforcing GAS_PAYER's payable- " +
        "module whitelist on a PURE READ that never needed gas sponsorship at all)",
      async () => {
        dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: [] } });

        await dirtyReadPlan(mockRuntime, "0", "(some-module.READ (read-string \"x\"))", { x: "y" });

        expect(dirtyRead).toHaveBeenCalledTimes(1);
        expect(preflightRead).not.toHaveBeenCalled();
      },
    );

    it("builds the transaction with ZERO signers — a pure read needs no gas-payer capability, no signature, no sponsorship", async () => {
      dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: 1 } });

      await dirtyReadPlan(mockRuntime, "0", "(coin.get-balance (read-string \"a\"))", { a: "k:x" });

      expect(findCall("addSigner")).toBeUndefined();
    });

    it("never calls the resolver/sign machinery — universalSignTransaction is untouched", async () => {
      dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: 1 } });

      await dirtyReadPlan(mockRuntime, "0", "(coin.get-balance (read-string \"a\"))", { a: "k:x" });

      expect(universalSignTransaction).not.toHaveBeenCalled();
    });

    it("passes every payload entry through addData, in the given key/value form", async () => {
      dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: [] } });

      await dirtyReadPlan(mockRuntime, "0", "(x.READ (read-string \"fvt-id\"))", { "fvt-id": "f1" });

      const addDataCalls = builderCalls.filter((c) => c.method === "addData");
      expect(addDataCalls).toHaveLength(1);
      expect(addDataCalls[0].args).toEqual(["fvt-id", "f1"]);
    });

    it("resolves { ok: true, data } straight from the read result's own data field on success", async () => {
      dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: ["a", "b"] } });

      const result = await dirtyReadPlan(mockRuntime, "0", "(x.READ)", {});

      expect(result).toEqual({ ok: true, data: ["a", "b"] });
    });

    it("resolves { ok: false, error } on a failed read, never throwing", async () => {
      dirtyRead.mockResolvedValueOnce({
        result: { status: "failure", error: { message: "row not found" } },
      });

      const result = await dirtyReadPlan(mockRuntime, "0", "(x.READ)", {});

      expect(result).toEqual({ ok: false, error: "row not found" });
    });

    it("uses the chain id's own URL (createClient(getPactUrl(chainId)))", async () => {
      dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: 1 } });

      await dirtyReadPlan(mockRuntime, "2", "(x.READ)", {});

      expect(getPactUrl).toHaveBeenCalledWith("2");
    });

    it(
      "sets a gasLimit well above the @kadena/client SDK's own bare default (2500) — regression " +
        "for the real 'Gas limit \"2500\"exceeded' failure: a dirtyRead buys no gas, so the limit " +
        "is free, but omitting it entirely left the SDK's own low default in place, which a " +
        "genuinely heavy plan read (Ouronet's own URH_/URHC_-prefixed heavy-read entrypoints) " +
        "blows straight through",
      async () => {
        dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: [] } });

        await dirtyReadPlan(mockRuntime, "0", "(x.URH_Heavy)", {});

        const setMetaCall = findCall("setMeta");
        const meta = setMetaCall?.args[0] as { gasLimit?: number } | undefined;
        expect(meta?.gasLimit).toBeGreaterThan(2500);
      },
    );

    it(
      "defaults to PLAN_READ_GAS_CEILING (100,000,000), NEVER AUTO_GAS_CEILING (the 2,000,000 WRITE/block ceiling) — regression for the bug where a plan read's gasLimit was tied to the same ceiling a MINED write uses, so Ouronet's own heavy, user-count-scaling plan reads (measured live at 5,000,000-15,000,000+ gas) failed with 'Gas limit exceeded' despite costing nothing and never touching a block",
      async () => {
        dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: [] } });

        await dirtyReadPlan(mockRuntime, "0", "(x.READ)", {});

        const setMetaCall = findCall("setMeta");
        const meta = setMetaCall?.args[0] as { gasLimit?: number } | undefined;
        expect(meta?.gasLimit).toBe(PLAN_READ_GAS_CEILING);
        expect(meta?.gasLimit).not.toBe(AUTO_GAS_CEILING);
      },
    );

    it(
      "NEVER calls client.getBlockGasLimit — a /local-only read's ceiling is a fixed constant, fully decoupled from the live/mined block limit (unlike simulate/fire/submit's own resolveCeiling, which DOES consult it for a real mined-write budget)",
      async () => {
        dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: [] } });
        const getBlockGasLimit = vi.fn(async () => 150_000);
        createClient.mockReturnValueOnce({
          dirtyRead,
          submit,
          listen,
          preflightRead,
          getBlockGasLimit,
        } as unknown as ReturnType<typeof createClient>);

        await dirtyReadPlan(mockRuntime, "0", "(x.READ)", {});

        expect(getBlockGasLimit).not.toHaveBeenCalled();
        const setMetaCall = findCall("setMeta");
        const meta = setMetaCall?.args[0] as { gasLimit?: number } | undefined;
        expect(meta?.gasLimit).toBe(PLAN_READ_GAS_CEILING);
      },
    );

    it("an explicit ceilingOverride argument wins outright over the PLAN_READ_GAS_CEILING default", async () => {
      dirtyRead.mockResolvedValueOnce({ result: { status: "success", data: [] } });

      await dirtyReadPlan(mockRuntime, "0", "(x.READ)", {}, 999_999);

      const setMetaCall = findCall("setMeta");
      const meta = setMetaCall?.args[0] as { gasLimit?: number } | undefined;
      expect(meta?.gasLimit).toBe(999_999);
    });
  },
);

// ── pythia-batch-routing: build-and-sign-for-delivery + capability probe ───
// `buildAndSignForDelivery` mirrors `runSubmit`'s own setup (signer
// derivation, client creation, ceiling resolution) but stops at the signed
// command instead of calling `client.submit` — Pythia's `broadcast`/
// `appendToBatch` need the already-signed command handed to them directly.
// `hasPythiaBatchCapability` lets a caller ask whether a chain's resolved
// client supports Pythia's batch surface before deciding how to route a
// step's fan-out, without ever constructing a client itself.
describe("buildAndSignForDelivery", () => {
  it("AUTO-gas definition → { ok: true, signed, requestKey (a string, not null), client }, client.submit is never called", async () => {
    universalSignTransaction.mockResolvedValue({
      cmd: JSON.stringify({ networkId: "stoa" }),
      hash: "DERIVED-RK-AUTO",
      sigs: [{ sig: "x" }],
    });
    const def = baseDef({
      config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
    });

    const res = await buildAndSignForDelivery(def, ctx);

    expect(res.ok).toBe(true);
    expect(res.ok && res.requestKey).toBe("DERIVED-RK-AUTO");
    expect(res.ok && typeof res.requestKey).toBe("string");
    expect(res.ok && res.signed).toBeDefined();
    expect(res.ok && res.client).toBeDefined();
    expect(submit).not.toHaveBeenCalled();
  });

  it("MANUAL-gas definition → { ok: true, signed, requestKey (a string, not null), client }, client.submit is never called", async () => {
    universalSignTransaction.mockResolvedValue({
      cmd: JSON.stringify({ networkId: "stoa" }),
      hash: "DERIVED-RK-MANUAL",
      sigs: [{ sig: "x" }],
    });
    const def = baseDef(); // autoGasLimit: false by default

    const res = await buildAndSignForDelivery(def, ctx);

    expect(res.ok).toBe(true);
    expect(res.ok && res.requestKey).toBe("DERIVED-RK-MANUAL");
    expect(res.ok && typeof res.requestKey).toBe("string");
    expect(res.ok && res.signed).toBeDefined();
    expect(res.ok && res.client).toBeDefined();
    expect(submit).not.toHaveBeenCalled();
  });

  it("a preflightRead failure → { ok: false, error }, without throwing", async () => {
    preflightRead.mockResolvedValue({
      result: { status: "failure", error: { message: "preflight rejected" } },
    });
    const def = baseDef({
      config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
    });

    const res = await buildAndSignForDelivery(def, ctx);

    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toMatch(/preflight rejected/);
    expect(submit).not.toHaveBeenCalled();
  });

  it("zero resolvable signers → { ok: false, error: 'At least one signer is required...' }, without throwing (matches submit mode's never-throws contract, NOT simulate mode's throw-on-this-condition one)", async () => {
    const def = baseDef({ signers: [], gasPayer: { type: "codex" } });

    const res = await buildAndSignForDelivery(def, ctx);

    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toMatch(
      /At least one signer is required to build a codex transaction\./,
    );
  });
});

describe("hasPythiaBatchCapability", () => {
  it("returns true when the resolved client exposes BOTH openBatch and broadcast", async () => {
    createClient.mockReturnValueOnce({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      openBatch: vi.fn(),
      broadcast: vi.fn(),
    } as unknown as ReturnType<typeof createClient>);

    const result = await hasPythiaBatchCapability(ctx, "0");

    expect(result).toBe(true);
  });

  it("returns false when the resolved client exposes NEITHER openBatch nor broadcast", async () => {
    createClient.mockReturnValueOnce({ dirtyRead, submit, listen, preflightRead });

    const result = await hasPythiaBatchCapability(ctx, "0");

    expect(result).toBe(false);
  });

  it("returns false when the resolved client exposes only openBatch (partial capability doesn't count)", async () => {
    createClient.mockReturnValueOnce({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      openBatch: vi.fn(),
    } as unknown as ReturnType<typeof createClient>);

    const result = await hasPythiaBatchCapability(ctx, "0");

    expect(result).toBe(false);
  });

  it("returns false when the resolved client exposes only broadcast (partial capability doesn't count)", async () => {
    createClient.mockReturnValueOnce({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      broadcast: vi.fn(),
    } as unknown as ReturnType<typeof createClient>);

    const result = await hasPythiaBatchCapability(ctx, "0");

    expect(result).toBe(false);
  });
});

// ── pythia-simulate-batch-gas / pythia-manual-gas-batching: batched build ──
// `buildAndSignBatchForDelivery` is a drop-in replacement for calling
// `buildAndSignForDelivery` once per definition: EVERY definition — AUTO-gas
// and manual-gas alike — is grouped by chainId and build/sign off ONE
// combined `client.simulateBatch` call per group instead of N sequential
// per-leg node round trips (AUTO-gas: `preflightRead`; manual-gas:
// `dirtyRead`, batched since docs/work/pythia-manual-gas-batching).
// `hasPythiaSimulateCapability` is the capability probe a caller uses to
// decide whether this path is even reachable, mirroring
// `hasPythiaBatchCapability`'s own shape exactly.
describe("buildAndSignBatchForDelivery", () => {
  function autoGasDef(over: Partial<CodexTxDefinition> = {}): CodexTxDefinition {
    return baseDef({
      config: { chainId: "0", gasPrice: 10000, gasLimit: 1500, autoGasLimit: true, ttl: 28800 },
      ...over,
    });
  }

  // Mirrors `dirtyReadError`'s own (not-exported) exact format
  // (`result.error?.message || "Transaction simulation failed on-chain."`) —
  // used to prove a manual-gas leg's batched-correctness-check failure
  // message is unchanged in wording from what its old per-leg `dirtyRead`
  // failure would have said (see test (b)'s own equivalent AUTO-gas
  // assertion, which this mirrors for the manual-gas case).
  function expectedDirtyReadError(result: { error?: { message?: string } }): string {
    return result.error?.message || "Transaction simulation failed on-chain.";
  }

  // Batched AUTO-gas legs calibrate via `calibrateBatchedAutoGas`, whose
  // `simIncludesSize: false` differs from the single-leg `calibrateAutoGas`
  // path (still `simIncludesSize: true`, genuinely `preflightRead`-sourced —
  // see docs/work/pythia-manual-gas-batching/design.md). This helper
  // computes the batched (`false`) expectation directly from
  // `declareGasLimit`, never a hand-typed magic number, so a future change to
  // the calibration inputs can't silently desync this test's own expectation
  // from the production call it's checking.
  function expectedCalibratedGas(gasUsed: number): number {
    return declareGasLimit(
      {
        simulatedGas: gasUsed,
        simIncludesSize: false,
        cmdBytes: Buffer.byteLength("UNSIGNED_CMD", "utf8"),
        ed25519Signers: 1,
        ceiling: AUTO_GAS_CEILING,
      },
      (g) => calculateAutoGasLimit(g),
    ).gasLimit;
  }

  // The OLD (pre-fix) expectation, with `simIncludesSize: true` — used ONLY
  // to assert the batched path's real calibrated value does NOT match what
  // the (wrong, for this call site) `true` flag would have produced, so this
  // test would fail if the `simIncludesSize: false` fix were ever reverted.
  function expectedCalibratedGasWithSizeIncluded(gasUsed: number): number {
    return declareGasLimit(
      {
        simulatedGas: gasUsed,
        simIncludesSize: true,
        cmdBytes: Buffer.byteLength("UNSIGNED_CMD", "utf8"),
        ed25519Signers: 1,
        ceiling: AUTO_GAS_CEILING,
      },
      (g) => calculateAutoGasLimit(g),
    ).gasLimit;
  }

  it("(a) a batch of 3 AUTO-gas definitions, all succeed → 3 results each calibrated at ITS OWN gas, simulateBatch called exactly once", async () => {
    let signN = 0;
    universalSignTransaction.mockImplementation(async () => {
      signN++;
      return {
        cmd: JSON.stringify({ networkId: "stoa" }),
        hash: `RK-${signN}`,
        sigs: [{ sig: "x" }],
      };
    });
    const gasValues = [500, 5000, 50000];
    const simulateBatch = vi.fn(async (_chainId: string, cmds: unknown[]) =>
      cmds.map((_c, i) => ({
        index: i,
        response: { result: { status: "success" }, gas: gasValues[i] },
      })),
    );
    createClient.mockReturnValue({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      simulateBatch,
    } as unknown as ReturnType<typeof createClient>);

    const defs = [autoGasDef(), autoGasDef(), autoGasDef()];
    const res = await buildAndSignBatchForDelivery(defs, ctx);

    expect(res).toHaveLength(3);
    expect(res.every((r) => r.ok)).toBe(true);
    expect(simulateBatch).toHaveBeenCalledTimes(1);
    expect(res.map((r) => (r.ok ? r.requestKey : null))).toEqual(["RK-1", "RK-2", "RK-3"]);

    const setMetas = builderCalls.filter((c) => c.method === "setMeta");
    // The rebuild (calibrated) setMeta call is the LAST one made for each leg,
    // in processing order — proves each leg's rebuild used its OWN calibrated
    // figure, not one shared value from (e.g.) the last leg processed.
    const rebuildGasLimits = setMetas
      .slice(-3)
      .map((c) => (c.args[0] as { gasLimit: number }).gasLimit);
    expect(rebuildGasLimits).toEqual(gasValues.map(expectedCalibratedGas));
    expect(new Set(rebuildGasLimits).size).toBe(3);
    // Proves the batched path genuinely calibrates with `simIncludesSize:
    // false` — if the flag flip in `calibrateBatchedAutoGas` were ever
    // reverted to `true`, this would fail even though the assertion above
    // alone would not catch it for every gasUsed value.
    expect(rebuildGasLimits).not.toEqual(gasValues.map(expectedCalibratedGasWithSizeIncluded));
  });

  it("(b) one of three reports a 'failure' simulate status → that one fails with the dirtyRead-style message, the other two succeed unaffected", async () => {
    const simulateBatch = vi.fn(async (_chainId: string, cmds: unknown[]) =>
      cmds.map((_c, i) =>
        i === 1
          ? {
              index: i,
              response: { result: { status: "failure", error: { message: "simulated failure" } } },
            }
          : { index: i, response: { result: { status: "success" }, gas: 700 } },
      ),
    );
    createClient.mockReturnValue({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      simulateBatch,
    } as unknown as ReturnType<typeof createClient>);

    const defs = [autoGasDef(), autoGasDef(), autoGasDef()];
    const res = await buildAndSignBatchForDelivery(defs, ctx);

    expect(res[0]?.ok).toBe(true);
    expect(res[2]?.ok).toBe(true);
    expect(res[1]?.ok).toBe(false);
    expect(!res[1]?.ok && (res[1] as { error: string }).error).toBe("simulated failure");
  });

  it("(c) one of three comes back as { index, error } with no response → that one fails naming the dial error, the other two succeed", async () => {
    const simulateBatch = vi.fn(async (_chainId: string, cmds: unknown[]) =>
      cmds.map((_c, i) =>
        i === 1
          ? { index: i, error: "dial timeout" }
          : { index: i, response: { result: { status: "success" }, gas: 700 } },
      ),
    );
    createClient.mockReturnValue({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      simulateBatch,
    } as unknown as ReturnType<typeof createClient>);

    const defs = [autoGasDef(), autoGasDef(), autoGasDef()];
    const res = await buildAndSignBatchForDelivery(defs, ctx);

    expect(res[0]?.ok).toBe(true);
    expect(res[2]?.ok).toBe(true);
    expect(res[1]?.ok).toBe(false);
    expect(!res[1]?.ok && (res[1] as { error: string }).error).toMatch(/dial timeout/);
  });

  it("(i) simulateBatch's returned array simply OMITS an index (not an explicit {index,error} entry) → that one leg alone fails with 'returned no result for this leg', siblings succeed unaffected", async () => {
    const simulateBatch = vi.fn(async (_chainId: string, cmds: unknown[]) =>
      cmds
        .map((_c, i) => ({ index: i, response: { result: { status: "success" }, gas: 700 } }))
        // Simulate a genuinely missing entry — not `{ index, error }`, the
        // index is just absent from the array entirely — distinct from case
        // (c)'s explicit dial-error shape.
        .filter((r) => r.index !== 1),
    );
    createClient.mockReturnValue({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      simulateBatch,
    } as unknown as ReturnType<typeof createClient>);

    const defs = [autoGasDef(), autoGasDef(), autoGasDef()];
    const res = await buildAndSignBatchForDelivery(defs, ctx);

    expect(res[0]?.ok).toBe(true);
    expect(res[2]?.ok).toBe(true);
    expect(res[1]?.ok).toBe(false);
    expect(!res[1]?.ok && (res[1] as { error: string }).error).toBe(
      "Pythia simulate-batch returned no result for this leg.",
    );
  });

  it("(d) a MIXED batch of 2 AUTO-gas + 1 manual-gas definition → the manual leg signs via the SAME mechanism as before, but its correctness check is now folded into ONE combined simulateBatch call (never a per-leg dirtyRead)", async () => {
    // `universalSignTransaction` returns the SAME artifact regardless of
    // which definition/tx it's called for (an unconditional
    // `mockResolvedValue`) — so asserting the manual leg's `.signed` equals
    // THIS object is exactly "identical to what directly building+signing
    // the same definition with this same mocked universalSignTransaction
    // would produce": the signing mechanism itself (signTransaction →
    // universalSignTransaction) is unchanged by this topic, only how the
    // leg's correctness is checked afterward (simulateBatch vs. the old
    // per-leg dirtyRead) changed.
    const manualSignedArtifact = {
      cmd: JSON.stringify({ networkId: "stoa" }),
      hash: "RK-MANUAL",
      sigs: [{ sig: "manual-sig" }],
    };
    universalSignTransaction.mockResolvedValue(manualSignedArtifact);
    const simulateBatch = vi.fn(async (_chainId: string, cmds: unknown[]) =>
      cmds.map((_c, i) => ({ index: i, response: { result: { status: "success" }, gas: 700 } })),
    );
    createClient.mockReturnValue({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      simulateBatch,
    } as unknown as ReturnType<typeof createClient>);

    const manualDef = baseDef(); // autoGasLimit: false by default
    const autoDef1 = autoGasDef();
    const autoDef2 = autoGasDef();

    const res = await buildAndSignBatchForDelivery([autoDef1, manualDef, autoDef2], ctx);

    expect(res[1]?.ok).toBe(true);
    expect(res[1]?.ok && res[1].signed).toEqual(manualSignedArtifact);
    // The key new behavior: ONE combined simulateBatch call covering all
    // THREE legs (2 AUTO-gas sentinel probes + 1 manual-gas correctness
    // check) — never two separate calls, never a call with only the 2
    // AUTO-gas cmds.
    expect(simulateBatch).toHaveBeenCalledTimes(1);
    expect(simulateBatch.mock.calls[0]?.[1]).toHaveLength(3);
    // Proves the manual leg's OLD per-leg correctness-check mechanism was
    // genuinely bypassed, not merely that the new one "also" ran alongside it.
    expect(dirtyRead).not.toHaveBeenCalled();
  });

  it("(e) an AUTO-gas definition whose adopted gas exceeds the resolved ceiling → BuildAndSignFailure with the exact 'over the block limit' message, never a signed result", async () => {
    const simulateBatch = vi.fn(async (_chainId: string, cmds: unknown[]) =>
      cmds.map((_c, i) => ({
        index: i,
        response: { result: { status: "success" }, gas: 3_000_000 },
      })),
    );
    createClient.mockReturnValue({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      simulateBatch,
    } as unknown as ReturnType<typeof createClient>);

    const res = await buildAndSignBatchForDelivery([autoGasDef()], ctx);

    expect(res[0]?.ok).toBe(false);
    expect(!res[0]?.ok && (res[0] as { error: string }).error).toBe(
      `Transaction needs 3000000 gas, over the block limit of ${AUTO_GAS_CEILING} — no gas setting can mine it. Reduce the transaction's size or complexity.`,
    );
  });

  it("(f) a zero-signer definition inside an otherwise-successful batch fails alone with the existing zero-signer message, the others still succeed", async () => {
    const simulateBatch = vi.fn(async (_chainId: string, cmds: unknown[]) =>
      cmds.map((_c, i) => ({ index: i, response: { result: { status: "success" }, gas: 700 } })),
    );
    createClient.mockReturnValue({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      simulateBatch,
    } as unknown as ReturnType<typeof createClient>);

    const zeroSignerDef = autoGasDef({ signers: [], gasPayer: { type: "codex" } });
    const defs = [autoGasDef(), zeroSignerDef, autoGasDef()];
    const res = await buildAndSignBatchForDelivery(defs, ctx);

    expect(res[0]?.ok).toBe(true);
    expect(res[2]?.ok).toBe(true);
    expect(res[1]?.ok).toBe(false);
    expect(!res[1]?.ok && (res[1] as { error: string }).error).toMatch(
      /At least one signer is required to build a codex transaction\./,
    );
    // Only the two surviving definitions' cmds reach the simulate batch call.
    expect(simulateBatch.mock.calls[0]?.[1]).toHaveLength(2);
  });

  it("(h) client.simulateBatch absent entirely → every AUTO-gas definition in the group becomes a failure naming the missing capability, never a throw", async () => {
    createClient.mockReturnValue({ dirtyRead, submit, listen, preflightRead });

    const defs = [autoGasDef(), autoGasDef()];
    const res = await buildAndSignBatchForDelivery(defs, ctx);

    expect(res).toHaveLength(2);
    expect(res.every((r) => !r.ok)).toBe(true);
    expect(
      res.every((r) => !r.ok && /simulateBatch/.test((r as { error: string }).error)),
    ).toBe(true);
  });

  it("(j) a batch of 3 AUTO-gas definitions, all succeed → onLegBuilt fires once per leg, in index order, from inside the group loop", async () => {
    // Explicit, self-contained mock (not inherited from a sibling test) — a
    // valid string `hash` is what makes `requestKey` genuinely non-null,
    // which is what actually gates `onLegBuilt` (review-found fix).
    universalSignTransaction.mockResolvedValue({
      cmd: JSON.stringify({ networkId: "stoa" }),
      hash: "RK-FIXED",
      sigs: [{ sig: "x" }],
    });
    const simulateBatch = vi.fn(async (_chainId: string, cmds: unknown[]) =>
      cmds.map((_c, i) => ({ index: i, response: { result: { status: "success" }, gas: 700 } })),
    );
    createClient.mockReturnValue({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      simulateBatch,
    } as unknown as ReturnType<typeof createClient>);

    const onLegBuilt = vi.fn();
    const defs = [autoGasDef(), autoGasDef(), autoGasDef()];
    const res = await buildAndSignBatchForDelivery(defs, ctx, onLegBuilt);

    expect(res.every((r) => r.ok)).toBe(true);
    expect(onLegBuilt).toHaveBeenCalledTimes(3);
    expect(onLegBuilt.mock.calls.map((c) => c[0])).toEqual([0, 1, 2]);
  });

  it("(k) one of three AUTO-gas definitions fails its simulate → onLegBuilt fires only for the two succeeding indices, never the failed one", async () => {
    universalSignTransaction.mockResolvedValue({
      cmd: JSON.stringify({ networkId: "stoa" }),
      hash: "RK-FIXED",
      sigs: [{ sig: "x" }],
    });
    const simulateBatch = vi.fn(async (_chainId: string, cmds: unknown[]) =>
      cmds.map((_c, i) =>
        i === 1
          ? {
              index: i,
              response: { result: { status: "failure", error: { message: "simulated failure" } } },
            }
          : { index: i, response: { result: { status: "success" }, gas: 700 } },
      ),
    );
    createClient.mockReturnValue({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      simulateBatch,
    } as unknown as ReturnType<typeof createClient>);

    const onLegBuilt = vi.fn();
    const defs = [autoGasDef(), autoGasDef(), autoGasDef()];
    const res = await buildAndSignBatchForDelivery(defs, ctx, onLegBuilt);

    expect(res[1]?.ok).toBe(false);
    expect(onLegBuilt).toHaveBeenCalledTimes(2);
    expect(onLegBuilt.mock.calls.map((c) => c[0])).toEqual([0, 2]);
  });

  it("(l) a MIXED batch of 2 AUTO-gas + 1 manual-gas definition, all succeed → onLegBuilt fires for all three indices, proving the manual-gas split branch fires it too", async () => {
    universalSignTransaction.mockResolvedValue({
      cmd: JSON.stringify({ networkId: "stoa" }),
      hash: "RK-FIXED",
      sigs: [{ sig: "x" }],
    });
    const simulateBatch = vi.fn(async (_chainId: string, cmds: unknown[]) =>
      cmds.map((_c, i) => ({ index: i, response: { result: { status: "success" }, gas: 700 } })),
    );
    createClient.mockReturnValue({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      simulateBatch,
    } as unknown as ReturnType<typeof createClient>);

    const onLegBuilt = vi.fn();
    const manualDef = baseDef(); // autoGasLimit: false by default
    const autoDef1 = autoGasDef();
    const autoDef2 = autoGasDef();

    const res = await buildAndSignBatchForDelivery([autoDef1, manualDef, autoDef2], ctx, onLegBuilt);

    expect(res.every((r) => r.ok)).toBe(true);
    expect(onLegBuilt).toHaveBeenCalledTimes(3);
    expect(onLegBuilt.mock.calls.map((c) => c[0]).sort()).toEqual([0, 1, 2]);
  });

  it("(m) onLegBuilt omitted → buildAndSignBatchForDelivery still completes normally with no throw", async () => {
    const simulateBatch = vi.fn(async (_chainId: string, cmds: unknown[]) =>
      cmds.map((_c, i) => ({ index: i, response: { result: { status: "success" }, gas: 700 } })),
    );
    createClient.mockReturnValue({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      simulateBatch,
    } as unknown as ReturnType<typeof createClient>);

    const defs = [autoGasDef(), autoGasDef()];
    await expect(buildAndSignBatchForDelivery(defs, ctx)).resolves.toHaveLength(2);
  });

  it("(n) onLegBuilt itself throws when called → buildAndSignBatchForDelivery still completes normally and still returns the correct successful results", async () => {
    universalSignTransaction.mockResolvedValue({
      cmd: JSON.stringify({ networkId: "stoa" }),
      hash: "RK-FIXED",
      sigs: [{ sig: "x" }],
    });
    const simulateBatch = vi.fn(async (_chainId: string, cmds: unknown[]) =>
      cmds.map((_c, i) => ({ index: i, response: { result: { status: "success" }, gas: 700 } })),
    );
    createClient.mockReturnValue({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      simulateBatch,
    } as unknown as ReturnType<typeof createClient>);

    const onLegBuilt = vi.fn(() => {
      throw new Error("observer exploded");
    });
    const defs = [autoGasDef(), autoGasDef(), autoGasDef()];
    const res = await buildAndSignBatchForDelivery(defs, ctx, onLegBuilt);

    expect(res.every((r) => r.ok)).toBe(true);
    expect(onLegBuilt).toHaveBeenCalledTimes(3);
  });

  it("(o) an AUTO-gas leg that succeeds (ok:true) but derives a null requestKey (non-string signed hash) → onLegBuilt is NOT called for it, even though the result is still ok:true", async () => {
    // `submitBatchViaPythia`'s own finalize loop treats `ok:true` with a
    // `null` requestKey identically to a build failure (releases the claim,
    // audits `submit_failed`) — `onLegBuilt`/`built_at` must agree, or a leg
    // that function treats as failed would already have been stamped built.
    universalSignTransaction.mockResolvedValue({
      cmd: JSON.stringify({ networkId: "stoa" }),
      hash: 12345, // non-string — derivedRequestKey becomes null
      sigs: [{ sig: "x" }],
    });
    const simulateBatch = vi.fn(async (_chainId: string, cmds: unknown[]) =>
      cmds.map((_c, i) => ({ index: i, response: { result: { status: "success" }, gas: 700 } })),
    );
    createClient.mockReturnValue({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      simulateBatch,
    } as unknown as ReturnType<typeof createClient>);

    const onLegBuilt = vi.fn();
    const defs = [autoGasDef()];
    const res = await buildAndSignBatchForDelivery(defs, ctx, onLegBuilt);

    expect(res[0]?.ok).toBe(true);
    expect(res[0]?.ok && res[0].requestKey).toBe(null);
    expect(onLegBuilt).not.toHaveBeenCalled();
  });

  it("(p) a manual-gas leg that succeeds (ok:true) but derives a null requestKey → onLegBuilt is NOT called for it either (same gate as the AUTO-gas path)", async () => {
    universalSignTransaction.mockResolvedValue({
      cmd: JSON.stringify({ networkId: "stoa" }),
      hash: 12345, // non-string — derivedRequestKey becomes null
      sigs: [{ sig: "x" }],
    });
    // A manual-gas leg now ALSO goes through `simulateBatch`'s combined
    // correctness check (no more per-leg `dirtyRead` fallback) — mirrors
    // sibling test (o)'s own `simulateBatch` mock shape exactly, just for
    // this single manual-gas leg, so the leg actually reaches the ok:true /
    // null-requestKey outcome this test means to exercise, instead of
    // failing earlier on the `!client.simulateBatch` guard.
    const simulateBatch = vi.fn(async () => [
      { index: 0, response: { result: { status: "success" }, gas: 700 } },
    ]);
    createClient.mockReturnValue({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      simulateBatch,
    } as unknown as ReturnType<typeof createClient>);

    const onLegBuilt = vi.fn();
    const manualDef = baseDef(); // autoGasLimit: false by default
    const res = await buildAndSignBatchForDelivery([manualDef], ctx, onLegBuilt);

    expect(res[0]?.ok).toBe(true);
    expect(res[0]?.ok && res[0].requestKey).toBe(null);
    expect(onLegBuilt).not.toHaveBeenCalled();
    // Same genuine-bypass proof as test (d): the manual leg's old per-leg
    // correctness-check mechanism never ran.
    expect(dirtyRead).not.toHaveBeenCalled();
  });

  it("(q) a manual-gas-ONLY batch (no AUTO-gas legs at all) → the manual-gas path alone enters the batched flow: simulateBatch IS called, dirtyRead is NEVER called, every leg's .signed is the real signed artifact with a correctly derived request key", async () => {
    let signN = 0;
    universalSignTransaction.mockImplementation(async () => {
      signN++;
      return {
        cmd: JSON.stringify({ networkId: "stoa" }),
        hash: `RK-MANUAL-${signN}`,
        sigs: [{ sig: `manual-sig-${signN}` }],
      };
    });
    const simulateBatch = vi.fn(async (_chainId: string, cmds: unknown[]) =>
      cmds.map((_c, i) => ({ index: i, response: { result: { status: "success" }, gas: 700 } })),
    );
    createClient.mockReturnValue({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      simulateBatch,
    } as unknown as ReturnType<typeof createClient>);

    const defs = [baseDef(), baseDef(), baseDef()]; // all autoGasLimit: false
    const res = await buildAndSignBatchForDelivery(defs, ctx);

    expect(res).toHaveLength(3);
    expect(res.every((r) => r.ok)).toBe(true);
    // Proves the manual-gas-ONLY path alone now enters the batched flow (not
    // just a mixed batch, which test (d) already covers).
    expect(simulateBatch).toHaveBeenCalledTimes(1);
    expect(simulateBatch.mock.calls[0]?.[1]).toHaveLength(3);
    expect(dirtyRead).not.toHaveBeenCalled();
    expect(res.map((r) => (r.ok ? r.requestKey : null))).toEqual([
      "RK-MANUAL-1",
      "RK-MANUAL-2",
      "RK-MANUAL-3",
    ]);
    expect(res.map((r) => (r.ok ? r.signed : null))).toEqual([
      { cmd: JSON.stringify({ networkId: "stoa" }), hash: "RK-MANUAL-1", sigs: [{ sig: "manual-sig-1" }] },
      { cmd: JSON.stringify({ networkId: "stoa" }), hash: "RK-MANUAL-2", sigs: [{ sig: "manual-sig-2" }] },
      { cmd: JSON.stringify({ networkId: "stoa" }), hash: "RK-MANUAL-3", sigs: [{ sig: "manual-sig-3" }] },
    ]);
  });

  it("(r) a manual-gas leg whose batched correctness check returns status 'failure' → BuildAndSignFailure with the EXACT message dirtyReadError would produce for that raw result", async () => {
    const rawFailureResult = { status: "failure", error: { message: "manual leg exploded on-chain" } };
    const simulateBatch = vi.fn(async () => [
      { index: 0, response: { result: rawFailureResult } },
    ]);
    createClient.mockReturnValue({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      simulateBatch,
    } as unknown as ReturnType<typeof createClient>);

    const manualDef = baseDef(); // autoGasLimit: false by default
    const res = await buildAndSignBatchForDelivery([manualDef], ctx);

    expect(res[0]?.ok).toBe(false);
    expect(!res[0]?.ok && (res[0] as { error: string }).error).toBe(
      expectedDirtyReadError(rawFailureResult),
    );
    expect(!res[0]?.ok && (res[0] as { rawResult: unknown }).rawResult).toEqual(rawFailureResult);
    // The manual leg's correctness check ran through the batched call, never
    // the old per-leg mechanism.
    expect(dirtyRead).not.toHaveBeenCalled();
  });

  it("(s) 4 legs (2 AUTO-gas + 2 manual-gas) sharing the SAME signer public key → resolver.getKeyPairByPublicKey is called AT MOST ONCE for that key across the whole call", async () => {
    universalSignTransaction.mockResolvedValue({
      cmd: JSON.stringify({ networkId: "stoa" }),
      hash: "RK-FIXED",
      sigs: [{ sig: "x" }],
    });
    const simulateBatch = vi.fn(async (_chainId: string, cmds: unknown[]) =>
      cmds.map((_c, i) => ({ index: i, response: { result: { status: "success" }, gas: 700 } })),
    );
    createClient.mockReturnValue({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      simulateBatch,
    } as unknown as ReturnType<typeof createClient>);

    // All four legs share the SAME default signer (PUB_A, deduped against
    // the gas-station signer by `effectiveSigners`) — two AUTO-gas (which
    // sign once, after calibration) and two manual-gas (which sign up front,
    // during prepare) — the exact "same signers/gasPayer reference resolved
    // once per leg" cost a real planner's fanned-out batch pays without this
    // cache (see docs/work/pythia-manual-gas-batching/design.md).
    const defs = [autoGasDef(), baseDef(), autoGasDef(), baseDef()];
    const res = await buildAndSignBatchForDelivery(defs, ctx);

    expect(res.every((r) => r.ok)).toBe(true);
    expect(getKeyPairByPublicKey).toHaveBeenCalledTimes(1);
    expect(getKeyPairByPublicKey).toHaveBeenCalledWith(PUB_A);
  });
});

describe("hasPythiaSimulateCapability", () => {
  it("returns true when the resolved client exposes simulateBatch", async () => {
    createClient.mockReturnValueOnce({
      dirtyRead,
      submit,
      listen,
      preflightRead,
      simulateBatch: vi.fn(),
    } as unknown as ReturnType<typeof createClient>);

    const result = await hasPythiaSimulateCapability(ctx, "0");

    expect(result).toBe(true);
  });

  it("returns false when the resolved client does not expose simulateBatch", async () => {
    createClient.mockReturnValueOnce({ dirtyRead, submit, listen, preflightRead });

    const result = await hasPythiaSimulateCapability(ctx, "0");

    expect(result).toBe(false);
  });
});
