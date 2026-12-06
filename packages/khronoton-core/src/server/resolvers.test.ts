/**
 * Generic server-resolver registry — kind-discriminated fire dispatch.
 *
 * The registry carries two resolver kinds distinguished by a `kind` field so the
 * tick can route each to the right path:
 *   - 'single-tx': one resolve→merge→simulate-guard→fire→settle, dispatched via
 *     `fireWithServerResolver`.
 *   - 'multi-tx': a net-new orchestrator (`run`) dispatched via
 *     `dispatchMultiTxResolver`, never merged through the single-tx path.
 *
 * These pins carry over the Hub's `server-resolvers` contract genericized: no
 * stoicism-mint / pool-payout domain coupling — a test-registered generic
 * resolver stands in. Each `it` uses a UNIQUE resolver name so the module-level
 * registry map does not leak state across cases.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

import { __clearCeilingCacheForTests } from "./executor.js";
import { maxSimulatedGasAtLimit } from "./pure/gas-declaration.js";
import {
  getServerResolver,
  registerServerResolver,
  resolveServerVars,
  fireWithServerResolver,
  fireByServerResolver,
  dispatchMultiTxResolver,
  listServerResolvers,
} from "./resolvers.js";
import type { ChainRuntime, KeyResolver } from "./seams.js";
import { AUTO_GAS_CEILING } from "./seams.js";
import type { CodexTxDefinition, FireResult, SimulateResult } from "./types.js";

// The live-ceiling resolution the single-tx gas guard now performs (mirroring
// `executor.ts`'s own `resolveCeiling`) is keyed by chain id and cached with a
// TTL — clearing it before every test keeps each guard test's ceiling
// resolution independent of execution order within this file.
beforeEach(() => {
  __clearCeilingCacheForTests();
});

const baseDef: CodexTxDefinition = {
  pactCode: "(noop)",
  config: { chainId: "2", gasPrice: 1, gasLimit: 1000, autoGasLimit: false, ttl: 600 },
  payload: {},
  gasPayer: { type: "gas-station" },
  signers: [],
};

/**
 * A minimal working mock `ChainRuntime` + `KeyResolver` that carries the real
 * executor's fire path all the way to `submit` — used only by the ctx-bound
 * default-exec guard test (everywhere else `exec` is injected as a `vi.fn()`).
 */
function makeChainMocks() {
  const builder: Record<string, unknown> = {};
  const rec =
    () =>
    (..._a: unknown[]) =>
      builder;
  builder.setMeta = rec();
  builder.setNetworkId = rec();
  builder.addData = rec();
  builder.addSigner = rec();
  builder.createTransaction = () => ({
    cmd: '{"networkId":"stoa"}',
    hash: "RK-DERIVED",
    sigs: [{ sig: "x" }],
  });

  const dirtyRead = vi.fn().mockResolvedValue({ result: { status: "success" }, gas: 700 });
  const submit = vi.fn().mockResolvedValue({ requestKey: "RK-1" });
  const listen = vi.fn().mockResolvedValue({ result: { status: "success" }, reqKey: "RK-1" });
  const createClient = vi.fn(() => ({ dirtyRead, submit, listen }));

  const runtime: ChainRuntime = {
    Pact: { builder: { execution: (_code: string) => builder } },
    createClient,
    isSignedTransaction: () => true,
    universalSignTransaction: vi
      .fn()
      .mockResolvedValue({ cmd: '{"networkId":"stoa"}', hash: "RK-DERIVED", sigs: [{ sig: "x" }] }),
    calculateAutoGasLimit: (g: number) => g * 2,
    anuToStoa: (a: number) => a / 1e12,
    // The live-gas-floor seam. Deterministic here: the stored ANU is treated as
    // a raisable floor exactly as the real adapter does, with a fixed clock so
    // the built tx is byte-stable across runs.
    gasMeta: (floorAnu: number) => ({
      creationTime: 1_800_000_000,
      gasPrice: Number("0." + String(Math.max(floorAnu, 10500)).padStart(12, "0")),
    }),
    getPactUrl: (c: string) => `https://node/${c}`,
    networkId: "stoa",
    namespace: "ouronet-ns",
    gasStationAccount: "c:GAS",
  };

  const getKeyPairByPublicKey = vi
    .fn()
    .mockResolvedValue({ publicKey: "aa".repeat(32), privateKey: "deadbeef", seedType: "koala" });
  const resolver: KeyResolver = {
    getKeyPairByPublicKey,
    listCodexPubs: vi.fn(async () => new Set<string>()),
  };

  return { runtime, resolver, submit, getKeyPairByPublicKey };
}

describe("server-resolver registry: kind discriminator", () => {
  it("registers and reads back a single-tx entry carrying its resolve+settle pair", () => {
    const resolve = vi.fn(() => ({ plan: [], payload: {} }));
    const settle = vi.fn();
    registerServerResolver("kind-single", { kind: "single-tx", resolve, settle });

    const entry = getServerResolver("kind-single");
    expect(entry).toBeDefined();
    expect(entry!.kind).toBe("single-tx");
    // the single-tx discriminator is what routes a row to the merge-then-fire path.
    if (entry && entry.kind === "single-tx") {
      expect(entry.resolve).toBe(resolve);
      expect(entry.settle).toBe(settle);
    }
  });

  it("registers and reads back a multi-tx entry carrying its run orchestrator", () => {
    const run = vi.fn();
    registerServerResolver("kind-multi", { kind: "multi-tx", run });

    const entry = getServerResolver("kind-multi");
    expect(entry).toBeDefined();
    expect(entry!.kind).toBe("multi-tx");
    // a multi-tx entry carries an orchestrator run, NOT resolve/settle — the
    // discriminator routes it away from the single-tx fire.
    if (entry && entry.kind === "multi-tx") {
      expect(entry.run).toBe(run);
    }
  });
});

describe("dispatchMultiTxResolver: orchestrator seam", () => {
  it("forwards the opts bag verbatim to the registered run and returns its result", async () => {
    const run = vi.fn().mockResolvedValue({ ok: true, fired: 3 });
    registerServerResolver("dispatch-ok", { kind: "multi-tx", run });
    const opts = { marker: "X" };

    const result = await dispatchMultiTxResolver("dispatch-ok", opts);

    expect(run).toHaveBeenCalledWith(opts);
    expect(result).toEqual({ ok: true, fired: 3 });
  });

  it("rejects an unknown name rather than inventing an orchestrator", async () => {
    await expect(dispatchMultiTxResolver("nope", {})).rejects.toThrow(/unknown.*nope/i);
  });

  it("rejects dispatching a single-tx name through the multi-tx seam", async () => {
    registerServerResolver("dispatch-single", {
      kind: "single-tx",
      resolve: () => ({ plan: [], payload: {} }),
      settle: vi.fn(),
    });
    await expect(dispatchMultiTxResolver("dispatch-single", {})).rejects.toThrow(
      /not a multi-tx resolver/i,
    );
  });
});

describe("fireWithServerResolver: single-tx path", () => {
  it("passes straight through to exec(def,'fire') when no serverResolver is set", async () => {
    const exec = vi.fn().mockResolvedValue({
      ok: true,
      mode: "fire",
      requestKey: "rk",
      terminalIntent: null,
    } as FireResult);

    const result = await fireWithServerResolver(baseDef, {}, { exec });

    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith(baseDef, "fire");
    expect(result.ok).toBe(true);
  });

  it("resolves→simulate-guards→fires→settles a registered single-tx resolver", async () => {
    const settle = vi.fn();
    const plan = [{ target: "a", amount: 1 }];
    const resolve = vi.fn(() => ({ plan, payload: { minted: [1] } }));
    registerServerResolver("fire-single", { kind: "single-tx", resolve, settle });
    const exec = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        mode: "simulate",
        gasUsed: 800_000,
        terminalIntent: null,
      } as SimulateResult)
      .mockResolvedValueOnce({
        ok: true,
        mode: "fire",
        requestKey: "rk-OK",
        terminalIntent: null,
      } as FireResult);
    const def = { ...baseDef, serverResolver: "fire-single" };
    const { runtime } = makeChainMocks();

    const result = await fireWithServerResolver(def, {}, { exec, runtime });

    // exactly two exec calls: the safety-guard simulate, then the fire.
    expect(exec).toHaveBeenCalledTimes(2);
    // the resolver payload is merged into the fired definition BEFORE simulate.
    expect(exec).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ payload: { minted: [1] } }),
      "simulate",
    );
    // settle runs on success with the LANDED request key so the ledger links on-chain.
    expect(settle).toHaveBeenCalledWith(plan, expect.objectContaining({ requestKey: "rk-OK" }));
    expect(result.ok).toBe(true);
  });

  it("keeps the fire ok:true when settle throws AFTER a landed fire (the tx already landed; settlement is not the fire)", async () => {
    const plan = [{ target: "a", amount: 1 }];
    const resolve = vi.fn(() => ({ plan, payload: { minted: [1] } }));
    const settle = vi.fn(() => {
      throw new Error("ledger down");
    });
    registerServerResolver("fire-single-settle-throws", { kind: "single-tx", resolve, settle });
    const exec = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        mode: "simulate",
        gasUsed: 800_000,
        terminalIntent: null,
      } as SimulateResult)
      .mockResolvedValueOnce({
        ok: true,
        mode: "fire",
        requestKey: "rk-OK",
        terminalIntent: null,
      } as FireResult);
    const def = { ...baseDef, serverResolver: "fire-single-settle-throws" };
    const { runtime } = makeChainMocks();

    const result = await fireWithServerResolver(def, {}, { exec, runtime });

    // the on-chain fire landed (rk-OK); a settlement failure AFTER it must NOT
    // flip the fire to failed — else the tick would record a failure for a tx
    // that actually landed, and the scheduler might re-fire it.
    expect(settle).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    expect(result.mode).toBe("fire");
    if (result.ok) expect(result.requestKey).toBe("rk-OK");
  });

  it("postpones (never fires) a multi-tx name routed through the single-tx path", async () => {
    const run = vi.fn();
    registerServerResolver("fire-multi-refuse", { kind: "multi-tx", run });
    const exec = vi.fn();
    const def = { ...baseDef, serverResolver: "fire-multi-refuse" };

    const result = await fireWithServerResolver(def, {}, { exec });

    // a multi-tx orchestrator must NEVER be merged+fired by the single-tx wrapper.
    expect(exec).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/multi-tx/i);
  });

  it("fires (does NOT postpone) a gasUsed between the old hand-set guard and the new derived default — the old 1,600,000 constant would have wrongly refused this, the derived ceiling-based guard allows it", async () => {
    // WHY: this is the whole point of the T4 port — a hand-set 1,600,000
    // constant left ~400,000 gas of real headroom unused at a 2,000,000
    // ceiling. 1,700,000 exceeds the OLD guard but sits comfortably under
    // `maxSimulatedGasAtLimit(AUTO_GAS_CEILING)` (1,999,350), so a fire that
    // used to be wrongly postponed must now actually land.
    const settle = vi.fn();
    registerServerResolver("fire-single-between-thresholds", {
      kind: "single-tx",
      resolve: () => ({ plan: [], payload: {} }),
      settle,
    });
    const exec = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        mode: "simulate",
        gasUsed: 1_700_000,
        terminalIntent: null,
      } as SimulateResult)
      .mockResolvedValueOnce({
        ok: true,
        mode: "fire",
        requestKey: "rk-OK",
        terminalIntent: null,
      } as FireResult);
    const def = { ...baseDef, serverResolver: "fire-single-between-thresholds" };
    const { runtime } = makeChainMocks();

    const result = await fireWithServerResolver(def, {}, { exec, runtime });

    expect(exec).toHaveBeenCalledTimes(2);
    expect(settle).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
  });

  it("still postpones over the new DERIVED default guard rather than burning gas on an unlandable tx", async () => {
    // WHY: the port must not become unconditionally permissive — a gasUsed
    // genuinely above the derived ceiling-based headroom
    // (`maxSimulatedGasAtLimit(AUTO_GAS_CEILING)` === 1,999,350) must still
    // be refused, exactly as the old guard refused figures above its own
    // threshold.
    const settle = vi.fn();
    registerServerResolver("fire-single-overgas", {
      kind: "single-tx",
      resolve: () => ({ plan: [], payload: {} }),
      settle,
    });
    const exec = vi.fn().mockResolvedValueOnce({
      ok: true,
      mode: "simulate",
      gasUsed: 2_100_000,
      terminalIntent: null,
    } as SimulateResult);
    const def = { ...baseDef, serverResolver: "fire-single-overgas" };
    const { runtime } = makeChainMocks();

    const result = await fireWithServerResolver(def, {}, { exec, runtime });

    expect(exec).toHaveBeenCalledTimes(1);
    expect(settle).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(
      new RegExp(`guard ${maxSimulatedGasAtLimit(AUTO_GAS_CEILING)}`),
    );
  });

  it(
    "a REJECTING getBlockGasLimit no longer even reaches this file's own guard — resolveCeiling itself (executor.ts) now absorbs it at the source, so the fire proceeds and SUCCEEDS using the safe static AUTO_GAS_CEILING fallback",
    async () => {
      // Superseded scenario, kept as an end-to-end regression: this test
      // USED to exercise fireWithServerResolver's own try/catch around
      // `resolveSingleTxGasGuard` (added specifically because a rejecting
      // `getBlockGasLimit` propagated as an uncaught throw). The ROOT fix
      // now lives one layer down, in `resolveCeiling` itself (executor.ts) —
      // it catches a rejecting live fetch and falls back to the static
      // `AUTO_GAS_CEILING`, exactly like it already did for an absent
      // method or an out-of-range resolved value, matching
      // `ChainClient.getBlockGasLimit`'s own doc comment verbatim ("falls
      // back... on ANY FAILURE OR ABSENCE"). That benefits EVERY caller,
      // including `resolveSingleTxGasGuard` here — so this exact hiccup no
      // longer even reaches this file's own try/catch below; it degrades
      // all the way through to a NORMAL, SUCCESSFUL fire. The try/catch
      // below stays as defense-in-depth for a DIFFERENT failure
      // (`runtime.createClient` itself throwing synchronously — see the
      // next test), not because this scenario still needs it.
      const settle = vi.fn();
      registerServerResolver("fire-single-ceiling-degrades", {
        kind: "single-tx",
        resolve: () => ({ plan: [{ t: "a" }], payload: {} }),
        settle,
      });
      const exec = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, mode: "simulate", gasUsed: 700, terminalIntent: null } as SimulateResult)
        .mockResolvedValueOnce({ ok: true, mode: "fire", requestKey: "RK-1", chainId: "0" } as never);
      const def = { ...baseDef, serverResolver: "fire-single-ceiling-degrades" };
      const runtime = {
        getPactUrl: (c: string) => `https://node/${c}`,
        createClient: () => ({
          getBlockGasLimit: async () => {
            throw new Error("ECONNREFUSED: node unreachable");
          },
        }),
      } as unknown as ChainRuntime;

      const result = await fireWithServerResolver(def, {}, { exec, runtime });

      expect(exec).toHaveBeenCalledTimes(2); // simulate, then the real fire
      expect(result.ok).toBe(true);
    },
  );

  it(
    "postpones (does NOT throw out) when `runtime.createClient` itself throws synchronously while resolving the derived guard — a different, still-real failure the try/catch below genuinely guards against",
    async () => {
      // WHY: `fireByServerResolver`'s own module doc states the fire
      // dispatcher NEVER throws (the tick reads `result.ok`) — the multi-tx
      // branch already honors this with its own try/catch around
      // `dispatchMultiTxResolver`. `resolveSingleTxGasGuard` calls
      // `opts.runtime!.createClient(...)` BEFORE it ever reaches
      // `resolveCeiling` — a malformed/misbehaving adapter throwing there
      // synchronously is a genuinely different failure mode than a
      // rejecting `getBlockGasLimit` (now absorbed one layer down) and must
      // degrade to the same retried-next-tick postpone, never an uncaught
      // rejection.
      const settle = vi.fn();
      registerServerResolver("fire-single-createclient-throws", {
        kind: "single-tx",
        resolve: () => ({ plan: [{ t: "a" }], payload: {} }),
        settle,
      });
      const exec = vi.fn().mockResolvedValueOnce({
        ok: true,
        mode: "simulate",
        gasUsed: 700,
        terminalIntent: null,
      } as SimulateResult);
      const def = { ...baseDef, serverResolver: "fire-single-createclient-throws" };
      const runtime = {
        getPactUrl: (c: string) => `https://node/${c}`,
        createClient: () => {
          throw new Error("malformed adapter: createClient threw");
        },
      } as unknown as ChainRuntime;

      const result = await fireWithServerResolver(def, {}, { exec, runtime });

      expect(exec).toHaveBeenCalledTimes(1);
      expect(settle).not.toHaveBeenCalled();
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/malformed adapter|gas guard/i);
    },
  );

  it("the SAME createClient-throws failure never escapes fireByServerResolver's kind-routing wrapper either", async () => {
    const settle = vi.fn();
    registerServerResolver("by-single-createclient-throws", {
      kind: "single-tx",
      resolve: () => ({ plan: [], payload: {} }),
      settle,
    });
    const exec = vi.fn().mockResolvedValueOnce({
      ok: true,
      mode: "simulate",
      gasUsed: 700,
      terminalIntent: null,
    } as SimulateResult);
    const def = { ...baseDef, serverResolver: "by-single-createclient-throws" };
    const runtime = {
      getPactUrl: (c: string) => `https://node/${c}`,
      createClient: () => {
        throw new Error("malformed adapter: createClient threw");
      },
    } as unknown as ChainRuntime;

    await expect(fireByServerResolver(def, {}, { exec, runtime })).resolves.toMatchObject({
      ok: false,
    });
  });

  it("an explicit config.singleTxGasGuard override still takes priority over the derived default, unchanged behavior", async () => {
    // WHY: `config.singleTxGasGuard` is an explicit override seam (same
    // pattern `config.autoGasCeiling` already uses) — a caller that sets it
    // must keep getting EXACTLY that value as the guard, never the derived
    // default, regardless of how much headroom the live ceiling would allow.
    // No `runtime` is supplied here: the override must win WITHOUT ever
    // needing a live ceiling fetch.
    const settle = vi.fn();
    registerServerResolver("fire-single-override-guard", {
      kind: "single-tx",
      resolve: () => ({ plan: [], payload: {} }),
      settle,
    });
    const exec = vi.fn().mockResolvedValueOnce({
      ok: true,
      mode: "simulate",
      gasUsed: 800_000,
      terminalIntent: null,
    } as SimulateResult);
    const def = { ...baseDef, serverResolver: "fire-single-override-guard" };

    const result = await fireWithServerResolver(def, {}, {
      exec,
      config: { singleTxGasGuard: 500_000 },
    });

    // 800,000 sits comfortably under the derived default (1,999,350) but
    // exceeds the explicit 500,000 override — the override must still refuse.
    expect(exec).toHaveBeenCalledTimes(1);
    expect(settle).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/guard 500000/);
  });
});

describe("fireByServerResolver: kind-routing fire dispatcher", () => {
  it("routes a no-serverResolver row straight to exec(def,'fire')", async () => {
    const exec = vi.fn().mockResolvedValue({
      ok: true,
      mode: "fire",
      requestKey: "rk",
      terminalIntent: null,
    } as FireResult);

    const result = await fireByServerResolver(baseDef, {}, { exec });

    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith(baseDef, "fire");
    expect(result.ok).toBe(true);
  });

  it("delegates a single-tx resolver to the resolve→guard→fire→settle path", async () => {
    const settle = vi.fn();
    const plan = [{ t: "a" }];
    registerServerResolver("by-single", {
      kind: "single-tx",
      resolve: () => ({ plan, payload: {} }),
      settle,
    });
    const exec = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        mode: "simulate",
        gasUsed: 800_000,
        terminalIntent: null,
      } as SimulateResult)
      .mockResolvedValueOnce({
        ok: true,
        mode: "fire",
        requestKey: "rk-OK",
        terminalIntent: null,
      } as FireResult);
    const def = { ...baseDef, serverResolver: "by-single" };
    const { runtime } = makeChainMocks();

    const result = await fireByServerResolver(def, {}, { exec, runtime });

    expect(exec).toHaveBeenCalledTimes(2);
    expect(settle).toHaveBeenCalledWith(plan, expect.objectContaining({ requestKey: "rk-OK" }));
    expect(result.ok).toBe(true);
  });

  it("routes a multi-tx resolver to dispatch + adapts the run summary → ok:true", async () => {
    const summary = {
      gatePassed: true,
      alertRaised: false,
      paid: [{ workerId: "w1" }],
      batches: [{ requestKey: "batch-rk-1" }],
    };
    const run = vi.fn().mockResolvedValue(summary);
    registerServerResolver("by-multi-ok", { kind: "multi-tx", run });
    const def = { ...baseDef, serverResolver: "by-multi-ok" };
    const exec = vi.fn();

    const result = await fireByServerResolver(def, {}, { exec, db: undefined });

    // the single-tx executor is NEVER touched for a multi-tx resolver…
    expect(exec).not.toHaveBeenCalled();
    // …the orchestrator is dispatched…
    expect(run).toHaveBeenCalledTimes(1);
    // …and a completed run adapts to an ok fire carrying the summary + batch key.
    expect(result.ok).toBe(true);
    expect(result.mode).toBe("fire");
    expect(result.rawResult).toMatchObject({ gatePassed: true, alertRaised: false });
    expect(result.requestKey).toBe("batch-rk-1");
  });

  it("adapts a summary whose batches ALL report ok:false to a failed fire with a descriptive error", async () => {
    const summary = {
      batches: [
        { requestKey: "rk1", ok: false },
        { requestKey: "rk2", ok: false },
      ],
    };
    const run = vi.fn().mockResolvedValue(summary);
    registerServerResolver("by-multi-all-false", { kind: "multi-tx", run });
    const def = { ...baseDef, serverResolver: "by-multi-all-false" };

    const result = await fireByServerResolver(def, {}, { exec: vi.fn() });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/2 of 2.*failed/);
  });

  it("adapts a summary with MIXED batch outcomes (some ok:true, some ok:false) to a failed fire", async () => {
    const summary = {
      batches: [
        { requestKey: "rk1", ok: true },
        { requestKey: "rk2", ok: false },
      ],
    };
    const run = vi.fn().mockResolvedValue(summary);
    registerServerResolver("by-multi-mixed", { kind: "multi-tx", run });
    const def = { ...baseDef, serverResolver: "by-multi-mixed" };

    const result = await fireByServerResolver(def, {}, { exec: vi.fn() });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/1 of 2.*failed/);
  });

  it("adapts a summary whose batches ALL report ok:true to a successful fire (explicit, not just the absent-field default)", async () => {
    const summary = { batches: [{ requestKey: "rk1", ok: true }] };
    const run = vi.fn().mockResolvedValue(summary);
    registerServerResolver("by-multi-all-true", { kind: "multi-tx", run });
    const def = { ...baseDef, serverResolver: "by-multi-all-true" };

    const result = await fireByServerResolver(def, {}, { exec: vi.fn() });

    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
  });

  it("adapts a summary whose batches report failure via a non-boolean value (the string \"false\") to ok:false — not silently treated as ok-less, regression test for toReportedOk", async () => {
    const summary = { batches: [{ requestKey: "rk1", ok: "false" }, { requestKey: "rk2", ok: "false" }] };
    const run = vi.fn().mockResolvedValue(summary);
    registerServerResolver("by-multi-string-false", { kind: "multi-tx", run });
    const def = { ...baseDef, serverResolver: "by-multi-string-false" };

    const result = await fireByServerResolver(def, {}, { exec: vi.fn() });

    // Naive Boolean("false") coercion would wrongly read this as truthy/ok —
    // confirming the fix recognizes the STRING "false" specifically, not
    // just real booleans.
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/2 of 2.*failed/);
  });

  it("adapts a summary whose batches report success via the non-boolean values true-string and a nonzero number, both honored as ok:true", async () => {
    const summary = { batches: [{ requestKey: "rk1", ok: "TRUE" }, { requestKey: "rk2", ok: 1 }] };
    const run = vi.fn().mockResolvedValue(summary);
    registerServerResolver("by-multi-nonbool-true", { kind: "multi-tx", run });
    const def = { ...baseDef, serverResolver: "by-multi-nonbool-true" };

    const result = await fireByServerResolver(def, {}, { exec: vi.fn() });

    expect(result.ok).toBe(true);
    expect(result.error).toBeUndefined();
  });

  it("treats a batch's unrecognized ok value (an object) as non-reporting, falling back to the ok-less default for that batch", async () => {
    const summary = { batches: [{ requestKey: "rk1", ok: { nested: true } }] };
    const run = vi.fn().mockResolvedValue(summary);
    registerServerResolver("by-multi-unrecognized-ok", { kind: "multi-tx", run });
    const def = { ...baseDef, serverResolver: "by-multi-unrecognized-ok" };

    const result = await fireByServerResolver(def, {}, { exec: vi.fn() });

    expect(result.ok).toBe(true);
  });

  it("adapts a THROWING multi-tx run to ok:false WITHOUT throwing out of the dispatcher", async () => {
    const run = vi.fn().mockRejectedValue(new Error("boom in payout"));
    registerServerResolver("by-multi-throw", { kind: "multi-tx", run });
    const def = { ...baseDef, serverResolver: "by-multi-throw" };

    const result = await fireByServerResolver(def, {});

    expect(result.ok).toBe(false);
    expect(result.mode).toBe("fire");
    // the error is carried so the failure fire row shows WHY it failed.
    expect(result.error).toMatch(/boom in payout/);
  });

  it("threads opts.deps verbatim into the multi-tx dispatch", async () => {
    const run = vi.fn().mockResolvedValue({ batches: [] });
    registerServerResolver("by-multi-deps", { kind: "multi-tx", run });
    const def = { ...baseDef, serverResolver: "by-multi-deps" };
    const deps = { day: "2026-07-12", marker: "Z" };

    await fireByServerResolver(def, {}, { deps });

    expect(run).toHaveBeenCalledWith(deps);
  });

  it("threads opts.db as {db} into the multi-tx dispatch when deps is absent", async () => {
    const run = vi.fn().mockResolvedValue({ batches: [] });
    registerServerResolver("by-multi-db", { kind: "multi-tx", run });
    const def = { ...baseDef, serverResolver: "by-multi-db" };
    const fakeDb = {} as never;

    await fireByServerResolver(def, {}, { db: fakeDb });

    expect(run).toHaveBeenCalledWith({ db: fakeDb });
  });

  it("routes a no-resolver row through the ctx-bound executeCodexTransaction when no exec override is given", async () => {
    const { runtime, resolver, submit, getKeyPairByPublicKey } = makeChainMocks();
    const pub = "aa".repeat(32);
    const def: CodexTxDefinition = {
      ...baseDef,
      pactCode: "(coin.transfer)",
      // A gas-station payer needs a codex key to sign DALOS.GAS_PAYER; reuse the
      // lone signer so the synthesized signer dedups and one keypair is resolved.
      gasPayer: { type: "gas-station", gasStationSignerKey: pub },
      signers: [{ publicKey: pub, capabilityMode: "pure", capabilities: "" }],
    };

    const result = await fireByServerResolver(def, {}, { runtime, resolver });

    // the default exec bound runtime+resolver into the real executor, which
    // consulted the resolver for the signer and submitted the signed tx once.
    expect(getKeyPairByPublicKey).toHaveBeenCalledWith(pub);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
  });
});

describe("listServerResolvers: registry enumerator", () => {
  it("lists each registered resolver with its kind and evented flag (true only when set)", () => {
    // WHY: the /resolvers read handler + the Builder rely on this enumerator to
    // learn which resolver names are event-driven. If evented leaked to true for
    // an unflagged resolver, the Builder would wrongly hide the schedule editor;
    // if it were dropped for a flagged one, a scheduleless resolver would show a
    // live schedule. Both must round-trip per-name.
    const resolve = vi.fn(() => ({ plan: [], payload: {} }));
    const settle = vi.fn();
    registerServerResolver("list-evented-yes", {
      kind: "single-tx",
      evented: true,
      resolve,
      settle,
    });
    registerServerResolver("list-evented-no", {
      kind: "single-tx",
      resolve,
      settle,
    });

    const listed = listServerResolvers();

    const yes = listed.find((r) => r.name === "list-evented-yes");
    const no = listed.find((r) => r.name === "list-evented-no");
    expect(yes).toEqual({ name: "list-evented-yes", kind: "single-tx", evented: true });
    // an unflagged resolver reports evented:false, never undefined — the flag is
    // normalized so consumers get a boolean.
    expect(no).toEqual({ name: "list-evented-no", kind: "single-tx", evented: false });
  });

  it("returns entries sorted by name for deterministic output", () => {
    // WHY: the handler serializes this list into an HTTP response; a stable order
    // keeps responses (and any test snapshots downstream) deterministic.
    registerServerResolver("list-sort-zeta", {
      kind: "single-tx",
      resolve: () => ({ plan: [], payload: {} }),
      settle: vi.fn(),
    });
    registerServerResolver("list-sort-alpha", { kind: "multi-tx", run: vi.fn() });

    const names = listServerResolvers().map((r) => r.name);
    const sorted = [...names].sort();
    expect(names).toEqual(sorted);
  });
});

describe("resolveServerVars: single-tx preview", () => {
  it("returns null for an unknown name", () => {
    expect(resolveServerVars("does-not-exist")).toBeNull();
  });

  it("returns null for a multi-tx entry (no single-tx payload to preview)", () => {
    registerServerResolver("preview-multi", { kind: "multi-tx", run: vi.fn() });
    expect(resolveServerVars("preview-multi")).toBeNull();
  });

  it("returns the resolution for a single-tx entry", () => {
    const resolution = { plan: [{ x: 1 }], payload: { k: "v" } };
    registerServerResolver("preview-single", {
      kind: "single-tx",
      resolve: () => resolution,
      settle: vi.fn(),
    });
    expect(resolveServerVars("preview-single")).toEqual(resolution);
  });
});
