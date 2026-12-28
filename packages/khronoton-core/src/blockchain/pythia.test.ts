import { describe, it, expect, vi, afterEach } from "vitest";
import type { ChainRuntime } from "../server/index.js";
import { CHAINWEB_MAX_TTL_SECONDS } from "../server/pure/fanout-ttl.js";
import {
  PythiaReferenceTagError,
  PythiaHttpError,
  PythiaLegTtlError,
  validateReferenceTags,
  validateLegTtl,
  chunkPairs,
  withPythiaBatching,
  type PythiaConfig,
} from "./pythia.js";

/**
 * A minimal fake "signed envelope" — the real shape every production `cmds`
 * entry takes (`built.signed` in `runs-driver.ts`'s `submitBatchViaPythia`):
 * `{ cmd: <JSON string with a .meta object>, hash, sigs }`, matching this
 * file's own `createTransaction`/`universalSignTransaction` fixture style
 * used elsewhere in this package's test suite. Defaults to a well-formed
 * `creationTime`/`ttl` comfortably within the chainweb ceiling, so a test
 * whose own point is NOT ttl validation gets a cmd `validateLegTtl` passes
 * silently; `metaOverrides` lets a ttl-focused test inject the exact
 * malformed field it's testing.
 */
function signedCmd(metaOverrides: Record<string, unknown> = {}): { cmd: string; hash: string; sigs: Array<{ sig: string }> } {
  return {
    cmd: JSON.stringify({
      meta: {
        creationTime: Math.floor(Date.now() / 1000),
        ttl: 600,
        gasLimit: 1000,
        gasPrice: 0.0000001,
        sender: "k:test",
        chainId: "0",
        ...metaOverrides,
      },
    }),
    hash: "HASH",
    sigs: [{ sig: "x" }],
  };
}

describe("validateReferenceTags", () => {
  it("passes silently for an all-strings array matching cmds.length", () => {
    const cmds = ["a", "b", "c"];
    expect(() =>
      validateReferenceTags(cmds, ["tag-1", "tag-2", "tag-3"]),
    ).not.toThrow();
  });

  it("passes silently for an array mixing strings with null/undefined", () => {
    const cmds = ["a", "b", "c", "d"];
    expect(() =>
      validateReferenceTags(cmds, ["tag-1", null, undefined, "tag-4"]),
    ).not.toThrow();
  });

  it("passes silently when referenceTags is omitted entirely", () => {
    const cmds = ["a", "b", "c"];
    expect(() => validateReferenceTags(cmds, undefined)).not.toThrow();
  });

  it("throws PythiaReferenceTagError for a number at some index", () => {
    const cmds = ["a", "b", "c"];
    expect(() =>
      validateReferenceTags(cmds, ["tag-1", 42 as unknown as string, "tag-3"]),
    ).toThrow(PythiaReferenceTagError);
  });

  it("throws PythiaReferenceTagError for a boolean at some index", () => {
    const cmds = ["a", "b", "c"];
    expect(() =>
      validateReferenceTags(cmds, [
        "tag-1",
        "tag-2",
        true as unknown as string,
      ]),
    ).toThrow(PythiaReferenceTagError);
  });

  it("throws PythiaReferenceTagError for a plain object at some index", () => {
    const cmds = ["a", "b", "c"];
    expect(() =>
      validateReferenceTags(cmds, [
        { not: "a string" } as unknown as string,
        "tag-2",
        "tag-3",
      ]),
    ).toThrow(PythiaReferenceTagError);
  });

  it("throws PythiaReferenceTagError when referenceTags.length does not equal cmds.length", () => {
    const cmds = ["a", "b", "c"];
    expect(() => validateReferenceTags(cmds, ["tag-1", "tag-2"])).toThrow(
      PythiaReferenceTagError,
    );
  });
});

describe("validateLegTtl", () => {
  it("(m) a well-formed cmd with numeric creationTime/ttl well within the ceiling passes (no throw)", () => {
    expect(() => validateLegTtl([signedCmd()])).not.toThrow();
  });

  it("(n) meta.ttl as the STRING '3600' throws, naming the index and the string value", () => {
    const cmds = [signedCmd({ ttl: "3600" })];
    expect(() => validateLegTtl(cmds)).toThrow(PythiaLegTtlError);
    expect(() => validateLegTtl(cmds)).toThrow(/cmds\[0\]/);
    expect(() => validateLegTtl(cmds)).toThrow(/3600/);
  });

  it("(o) meta.creationTime as a plausible MILLISECONDS value (Date.now() itself) throws with the specific 'looks like milliseconds' wording", () => {
    const cmds = [signedCmd({ creationTime: Date.now(), ttl: 600 })];
    expect(() => validateLegTtl(cmds)).toThrow(PythiaLegTtlError);
    expect(() => validateLegTtl(cmds)).toThrow(/milliseconds, not seconds/);
  });

  it("(p) a numeric creationTime/ttl pair whose sum is just past the ceiling throws with the ceiling-violation message, WITHOUT the milliseconds wording", () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const cmds = [signedCmd({ creationTime: nowSeconds, ttl: CHAINWEB_MAX_TTL_SECONDS + 10 })];
    expect(() => validateLegTtl(cmds)).toThrow(PythiaLegTtlError);
    try {
      validateLegTtl(cmds);
      expect.unreachable("validateLegTtl should have thrown");
    } catch (err) {
      expect((err as Error).message).toMatch(/cmds\[0\]/);
      expect((err as Error).message).not.toMatch(/milliseconds/);
    }
  });

  it("(q) a cmd whose .cmd field isn't valid JSON throws, naming the index", () => {
    const cmds = [{ cmd: "not valid json{", hash: "HASH", sigs: [] }];
    expect(() => validateLegTtl(cmds)).toThrow(PythiaLegTtlError);
    expect(() => validateLegTtl(cmds)).toThrow(/cmds\[0\]/);
  });

  it("(r) an array of multiple cmds where only the SECOND is invalid names index 1, not 0", () => {
    const cmds = [signedCmd(), { cmd: "not valid json{", hash: "HASH", sigs: [] }];
    expect(() => validateLegTtl(cmds)).toThrow(/cmds\[1\]/);
  });
});

// A count-only options object for tests that only care about `chunkSize`
// behavior (unaffected by byte budgeting): `measureBytes` always reports 0,
// so the byte budget can never be the thing that triggers a split.
function countOnly(chunkSize: number): {
  chunkSize: number;
  maxChunkBytes: number;
  measureBytes: (cmd: unknown) => number;
} {
  return { chunkSize, maxChunkBytes: 1_000_000, measureBytes: () => 0 };
}

describe("chunkPairs", () => {
  it("returns exactly one chunk containing everything when cmds.length <= chunkSize", () => {
    const cmds = [1, 2, 3, 4, 5];
    const referenceTags = ["t1", "t2", "t3", "t4", "t5"];
    const result = chunkPairs(cmds, referenceTags, countOnly(1000));
    expect(result).toHaveLength(1);
    expect(result[0].cmds).toEqual(cmds);
    expect(result[0].referenceTags).toEqual(referenceTags);
  });

  it("splits 2500 cmds with chunkSize=1000 into three chunks of sizes [1000, 1000, 500]", () => {
    const cmds = Array.from({ length: 2500 }, (_, i) => i);
    const referenceTags = Array.from({ length: 2500 }, (_, i) => `tag-${i}`);
    const result = chunkPairs(cmds, referenceTags, countOnly(1000));
    expect(result).toHaveLength(3);
    expect(result[0].cmds).toHaveLength(1000);
    expect(result[1].cmds).toHaveLength(1000);
    expect(result[2].cmds).toHaveLength(500);
    // Spot-check: global index 1500 lands in chunk 1 (0-indexed) at local index 500.
    expect(result[1].cmds[500]).toBe(1500);
    expect(result[1].referenceTags?.[500]).toBe("tag-1500");
    // Spot-check: global index 2499 lands in the final chunk at local index 499.
    expect(result[2].cmds[499]).toBe(2499);
    expect(result[2].referenceTags?.[499]).toBe("tag-2499");
  });

  it("throws for a chunkSize of 0 instead of looping forever", () => {
    expect(() => chunkPairs([1, 2, 3], undefined, countOnly(0))).toThrow(/chunkSize/);
  });

  it("throws for a negative chunkSize instead of looping forever", () => {
    expect(() => chunkPairs([1, 2, 3], undefined, countOnly(-1))).toThrow(/chunkSize/);
  });

  it("leaves every chunk's referenceTags undefined (never []) when referenceTags is omitted", () => {
    const cmds = Array.from({ length: 2500 }, (_, i) => i);
    const result = chunkPairs(cmds, undefined, countOnly(1000));
    expect(result).toHaveLength(3);
    for (const chunk of result) {
      expect(chunk.referenceTags).toBeUndefined();
    }
  });

  it("(a) cmds comfortably under both the count and byte limits produce exactly one chunk", () => {
    const cmds = [1, 2, 3];
    const result = chunkPairs(cmds, undefined, {
      chunkSize: 1000,
      maxChunkBytes: 1000,
      measureBytes: () => 10,
    });
    expect(result).toHaveLength(1);
    expect(result[0].cmds).toEqual(cmds);
  });

  it("(b) cmds whose cumulative byte size would exceed maxChunkBytes mid-way split into two chunks at the right boundary", () => {
    // Each cmd is a fixed 40 bytes; maxChunkBytes=100 fits 2 (80) but not a 3rd (120).
    const cmds = [1, 2, 3, 4, 5];
    const result = chunkPairs(cmds, undefined, {
      chunkSize: 1000,
      maxChunkBytes: 100,
      measureBytes: () => 40,
    });
    expect(result).toHaveLength(3);
    expect(result[0].cmds).toEqual([1, 2]);
    expect(result[1].cmds).toEqual([3, 4]);
    expect(result[2].cmds).toEqual([5]);
  });

  it("(c) a single cmd whose own size alone exceeds maxChunkBytes still produces its own chunk of exactly that one cmd", () => {
    const cmds = [1, 2, 3];
    const result = chunkPairs(cmds, undefined, {
      chunkSize: 1000,
      // cmd `2` alone (size 500) blows the 100-byte budget by itself.
      maxChunkBytes: 100,
      measureBytes: (cmd) => (cmd === 2 ? 500 : 10),
    });
    expect(result).toHaveLength(3);
    expect(result[0].cmds).toEqual([1]);
    // The single most important new case: cmd `2` is neither dropped, nor
    // merged into a larger chunk, nor does it cause an infinite loop — it
    // becomes a chunk of exactly itself.
    expect(result[1].cmds).toEqual([2]);
    expect(result[2].cmds).toEqual([3]);
  });

  it("(d) chunkSize still acts as a secondary bound even when bytes would allow more per chunk", () => {
    const cmds = [1, 2, 3, 4, 5];
    const result = chunkPairs(cmds, undefined, {
      chunkSize: 2,
      maxChunkBytes: 1_000_000, // large enough to fit all 5 cmds by bytes alone
      measureBytes: () => 1,
    });
    expect(result).toHaveLength(3);
    for (const chunk of result) {
      expect(chunk.cmds.length).toBeLessThanOrEqual(2);
    }
    expect(result[0].cmds).toEqual([1, 2]);
    expect(result[1].cmds).toEqual([3, 4]);
    expect(result[2].cmds).toEqual([5]);
  });

  it("(e) maxChunkBytes <= 0 throws synchronously, matching the chunkSize <= 0 guard's style", () => {
    expect(() =>
      chunkPairs([1, 2, 3], undefined, { chunkSize: 1000, maxChunkBytes: 0, measureBytes: () => 1 }),
    ).toThrow(/maxChunkBytes/);
    expect(() =>
      chunkPairs([1, 2, 3], undefined, { chunkSize: 1000, maxChunkBytes: -1, measureBytes: () => 1 }),
    ).toThrow(/maxChunkBytes/);
  });

  it("(f) referenceTags stays correctly sliced in lockstep with the new byte-aware chunk boundaries", () => {
    const cmds = [1, 2, 3, 4, 5];
    const referenceTags = ["t1", "t2", "t3", "t4", "t5"];
    const result = chunkPairs(cmds, referenceTags, {
      chunkSize: 1000,
      maxChunkBytes: 100,
      measureBytes: () => 40,
    });
    expect(result).toHaveLength(3);
    expect(result[0].referenceTags).toEqual(["t1", "t2"]);
    expect(result[1].referenceTags).toEqual(["t3", "t4"]);
    expect(result[2].referenceTags).toEqual(["t5"]);
  });
});

// A minimal stub ChainRuntime: only `createClient` matters for these tests,
// so every other ChainRuntime field is a harmless placeholder cast through
// `unknown` — matching how a test exercises only the seam surface it needs.
function stubRuntime(clientFactory: (url: string) => Record<string, unknown>): ChainRuntime {
  return {
    createClient: clientFactory,
  } as unknown as ChainRuntime;
}

const cfg: PythiaConfig = { baseUrl: "https://pythia.example", apiKey: "secret-key" };

describe("withPythiaBatching — createClient pass-through", () => {
  it("returns the wrapped runtime's own submit/listen BY IDENTITY, unchanged", () => {
    const submit = () => Promise.resolve({ requestKey: "x" });
    const listen = () => Promise.resolve({ result: { status: "success" } });
    const runtime = stubRuntime(() => ({ submit, listen }));
    const client = withPythiaBatching(runtime, cfg).createClient(
      "https://node.example/chainweb/0.0/mainnet01/chain/0/pact",
    );
    expect(client.submit).toBe(submit);
    expect(client.listen).toBe(listen);
  });
});

describe("withPythiaBatching — fetch-backed methods", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function makeClient(overrideCfg: PythiaConfig = cfg) {
    const runtime = stubRuntime(() => ({}));
    return withPythiaBatching(runtime, overrideCfg).createClient(
      "https://node.example/chainweb/0.0/mainnet01/chain/0/pact",
    );
  }

  it("broadcast sends POST to /stoachain/broadcast with the x-pythia-key header and the correct JSON body, resolving the full PythiaBroadcastResult shape", async () => {
    const mockResult = {
      chainId: 0,
      requestKeys: ["key-1", "key-2"],
      excludedByGas: [],
      perSource: [{ sourceId: "node-a", url: "https://node-a", pool: "upload", shardSize: 2, accepted: 2 }],
    };
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => mockResult,
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient();
    const cmds = [signedCmd(), signedCmd()];
    await expect(client.broadcast!(cmds, ["tag-1", null])).resolves.toEqual(mockResult);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe(`${cfg.baseUrl}/stoachain/broadcast`);
    expect(init.method).toBe("POST");
    expect(init.headers["x-pythia-key"]).toBe(cfg.apiKey);
    expect(JSON.parse(init.body as string)).toEqual({
      cmds,
      referenceTags: ["tag-1", null],
    });
  });

  it("broadcast's resolved requestKeys may contain null (per-cmd shard failure) and excludedByGas (never offered to any target) — both surfaced, not swallowed", async () => {
    const mockResult = {
      chainId: 0,
      requestKeys: ["key-1", null, "key-3"],
      excludedByGas: [3],
      perSource: [],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, json: async () => mockResult })),
    );
    const client = makeClient();
    const result = await client.broadcast!([signedCmd(), signedCmd(), signedCmd(), signedCmd()]);
    expect(result.requestKeys).toEqual(["key-1", null, "key-3"]);
    expect(result.excludedByGas).toEqual([3]);
  });

  it("broadcast rejects, surfacing the mocked error body in the thrown error's message, on a mocked 401", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: "invalid api key" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient();
    await expect(client.broadcast!([signedCmd()])).rejects.toThrow(/401/);
    await expect(client.broadcast!([signedCmd()])).rejects.toThrow(/invalid api key/);
  });

  it("a non-2xx response rejects with a PythiaHttpError carrying the exact status and Pythia's own 'code' discriminator", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 400,
        json: async () => ({ code: "pythia_validation", error: "cmds is required and must be a non-empty array" }),
      })),
    );
    const client = makeClient();
    try {
      await client.broadcast!([signedCmd()]);
      expect.unreachable("broadcast should have rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(PythiaHttpError);
      expect((err as PythiaHttpError).status).toBe(400);
      expect((err as PythiaHttpError).code).toBe("pythia_validation");
    }
  });

  it("a forwarded node error (no 'code' field) still rejects, with code left undefined — never sniffing the message to fake one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 500, json: async () => ({ error: "node-specific failure text" }) })),
    );
    const client = makeClient();
    try {
      await client.broadcast!([signedCmd()]);
      expect.unreachable("broadcast should have rejected");
    } catch (err) {
      expect((err as PythiaHttpError).status).toBe(500);
      expect((err as PythiaHttpError).code).toBeUndefined();
    }
  });

  it("retries exactly once on the exact self-healable 401 body, using refreshApiKey's returned key, and succeeds", async () => {
    const refreshApiKey = vi.fn(async () => "fresh-key");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: "invalid or expired connector key" }),
        clone() {
          return this;
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ chainId: 0, requestKeys: ["k1"], excludedByGas: [], perSource: [] }),
      });
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient({ ...cfg, refreshApiKey });
    const result = await client.broadcast!([signedCmd()]);
    expect(result.requestKeys).toEqual(["k1"]);
    expect(refreshApiKey).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondCallHeaders = (fetchMock.mock.calls[1] as unknown as [string, { headers: Record<string, string> }])[1]
      .headers;
    expect(secondCallHeaders["x-pythia-key"]).toBe("fresh-key");
  });

  it("does NOT retry on the OTHER 401 body ('a valid connector API key is required') even with refreshApiKey configured — it is not self-healable", async () => {
    const refreshApiKey = vi.fn(async () => "fresh-key");
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: "a valid connector API key is required" }),
      clone() {
        return this;
      },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient({ ...cfg, refreshApiKey });
    await expect(client.broadcast!([signedCmd()])).rejects.toThrow(PythiaHttpError);
    expect(refreshApiKey).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries AT MOST once — a 401 on the retried call too still rejects, never loops", async () => {
    const refreshApiKey = vi.fn(async () => "still-bad-key");
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 401,
      json: async () => ({ error: "invalid or expired connector key" }),
      clone() {
        return this;
      },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient({ ...cfg, refreshApiKey });
    await expect(client.broadcast!([signedCmd()])).rejects.toThrow(PythiaHttpError);
    expect(refreshApiKey).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a refreshed key persists across subsequent calls on the same withPythiaBatching instance, never reverting to the original stale key", async () => {
    const refreshApiKey = vi.fn(async () => "fresh-key");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: "invalid or expired connector key" }),
        clone() {
          return this;
        },
      })
      .mockResolvedValue({ ok: true, status: 200, json: async () => ({ total: 1 }) });
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient({ ...cfg, refreshApiKey });
    await client.finalizeBatch!("batch-1", 1);
    expect(refreshApiKey).toHaveBeenCalledTimes(1);
    await client.finalizeBatch!("batch-1", 1);
    expect(refreshApiKey).toHaveBeenCalledTimes(1); // not called again
    const lastCallHeaders = (
      fetchMock.mock.calls[fetchMock.mock.calls.length - 1] as unknown as [string, { headers: Record<string, string> }]
    )[1].headers;
    expect(lastCallHeaders["x-pythia-key"]).toBe("fresh-key");
  });

  it("broadcast with an invalid referenceTags array throws PythiaReferenceTagError and never calls fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient();
    await expect(
      client.broadcast!(["cmd1"], [42 as unknown as string]),
    ).rejects.toThrow(PythiaReferenceTagError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("(s) broadcast with an invalid leg ttl throws PythiaLegTtlError and never calls fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient();
    await expect(
      client.broadcast!([signedCmd({ ttl: "3600" })]),
    ).rejects.toThrow(PythiaLegTtlError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("(s) appendToBatch with an invalid leg ttl throws PythiaLegTtlError and never calls fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient();
    await expect(
      client.appendToBatch!("batch-1", [signedCmd({ ttl: "3600" })]),
    ).rejects.toThrow(PythiaLegTtlError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("openBatch sends POST to /stoachain/batch and resolves {batchId, chainId} parsed from the mocked response", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ batchId: "batch-1", chainId: "0" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient();
    const result = await client.openBatch!("0");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe(`${cfg.baseUrl}/stoachain/batch`);
    expect(init.method).toBe("POST");
    expect(init.headers["x-pythia-key"]).toBe(cfg.apiKey);
    expect(JSON.parse(init.body as string)).toEqual({ chainId: "0" });
    expect(result).toEqual({ batchId: "batch-1", chainId: "0" });
  });

  it("appendToBatch with 2500 cmds and chunkSize:1000 issues exactly 3 sequential POSTs, each with at most 1000 cmds, to the same batchId URL", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({}),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient({ ...cfg, chunkSize: 1000 });
    const cmds = Array.from({ length: 2500 }, () => signedCmd());
    await client.appendToBatch!("batch-1", cmds);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const call of fetchMock.mock.calls) {
      const [url, init] = call as unknown as [string, RequestInit & { headers: Record<string, string> }];
      expect(url).toBe(`${cfg.baseUrl}/stoachain/batch/batch-1/append`);
      expect(init.headers["x-pythia-key"]).toBe(cfg.apiKey);
      const body = JSON.parse(init.body as string);
      expect(body.cmds.length).toBeLessThanOrEqual(1000);
    }
  });

  it("appendToBatch stops after the first failing chunk (2nd of 3) and never attempts the remaining one", async () => {
    // A 400 (deterministic, never retried) rather than a 500 — this test's
    // own point is "the loop stops attempting further chunks", which a 500's
    // new bounded retry (tested separately below) would otherwise conflate.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ code: "pythia_validation", error: "boom" }),
      });
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient({ ...cfg, chunkSize: 1000 });
    const cmds = Array.from({ length: 2500 }, () => signedCmd());
    await expect(client.appendToBatch!("batch-1", cmds)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("(g) appendToBatch: a chunk that 413s once, then its two halves both succeed — 3 total HTTP calls, no cmd lost or duplicated", async () => {
    const cmds = Array.from({ length: 4 }, (_, i) => ({ ...signedCmd(), idx: i }));
    const seenCmds: Array<typeof cmds> = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { cmds: typeof cmds };
      seenCmds.push(body.cmds);
      if (body.cmds.length === cmds.length) {
        return { ok: false, status: 413, json: async () => ({ error: "body too large" }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    // chunkSize large enough that all 4 cmds start as ONE chunk.
    const client = makeClient({ ...cfg, chunkSize: 1000 });
    await client.appendToBatch!("batch-1", cmds);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const successfulHalves = seenCmds.filter((c) => c.length < cmds.length);
    expect(successfulHalves).toHaveLength(2);
    // Halving preserves order (slice(0, mid) then slice(mid)), so the two
    // successful halves concatenate back to the EXACT original sequence —
    // no cmd lost or duplicated.
    expect(successfulHalves.flat()).toEqual(cmds);
  });

  it("(h) appendToBatch: a chunk of exactly 1 cmd that 413s rethrows the original PythiaHttpError, with no further HTTP call attempted", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 413,
      json: async () => ({ error: "body too large" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient({ ...cfg, chunkSize: 1000 });
    try {
      await client.appendToBatch!("batch-1", [signedCmd()]);
      expect.unreachable("appendToBatch should have rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(PythiaHttpError);
      expect((err as PythiaHttpError).status).toBe(413);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("(i) appendToBatch: a 413'd chunk halves, and one half 413s AGAIN with more than 1 cmd — the halving cascades to quarter-chunks", async () => {
    const cmds = Array.from({ length: 4 }, (_, i) => ({ ...signedCmd(), idx: i }));
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { cmds: Array<{ idx: number }> };
      // The full chunk (4) and the first half (idx 0/1) both 413; only
      // chunks of size 1 — and the already-fine second half (idx 2/3) —
      // succeed.
      if (body.cmds.length > 1 && body.cmds[0].idx !== 2) {
        return { ok: false, status: 413, json: async () => ({ error: "body too large" }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient({ ...cfg, chunkSize: 1000 });
    await client.appendToBatch!("batch-1", cmds);
    // full chunk (413) + first half (413) + two quarter-chunks (success) + second half (success) = 5
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("(j) appendToBatch: a chunk whose first 2 attempts reject with a 500 and the 3rd succeeds resolves normally with exactly 3 calls", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ error: "boom" }) })
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ error: "boom" }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient({ ...cfg, chunkSize: 1000 });
    await expect(client.appendToBatch!("batch-1", [signedCmd()])).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("(k) appendToBatch: a chunk that 500s on all 3 attempts propagates the final PythiaHttpError after exactly 3 calls", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({ error: "boom" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient({ ...cfg, chunkSize: 1000 });
    try {
      await client.appendToBatch!("batch-1", [signedCmd()]);
      expect.unreachable("appendToBatch should have rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(PythiaHttpError);
      expect((err as PythiaHttpError).status).toBe(500);
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("(l) appendToBatch: a chunk that 400s (pythia_validation) is NEVER retried — exactly 1 call, error propagates immediately", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ code: "pythia_validation", error: "cmds is required and must be a non-empty array" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient({ ...cfg, chunkSize: 1000 });
    try {
      await client.appendToBatch!("batch-1", [signedCmd()]);
      expect.unreachable("appendToBatch should have rejected");
    } catch (err) {
      expect(err).toBeInstanceOf(PythiaHttpError);
      expect((err as PythiaHttpError).status).toBe(400);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("finalizeBatch sends POST to /stoachain/batch/<id>/finalize and resolves {total} parsed from the mocked response", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ total: 42 }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient();
    const result = await client.finalizeBatch!("batch-1", 42);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe(`${cfg.baseUrl}/stoachain/batch/batch-1/finalize`);
    expect(init.method).toBe("POST");
    expect(init.headers["x-pythia-key"]).toBe(cfg.apiKey);
    expect(JSON.parse(init.body as string)).toEqual({ totalExpected: 42 });
    expect(result).toEqual({ total: 42 });
  });

  it("getBatchStatus sends a GET with the x-pythia-key header and resolves the full documented PythiaBatchStatus shape", async () => {
    const mockStatus = {
      batchId: "batch-1",
      chainId: "0",
      total: 100,
      finalized: true,
      queued: 10,
      placed: 80,
      mined: 70,
      expiredUndelivered: [
        { index: 5, referenceTag: "tag-5" },
        { index: 9 },
      ],
    };
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => mockStatus,
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient();
    const result = await client.getBatchStatus!("batch-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe(`${cfg.baseUrl}/stoachain/batch/batch-1`);
    expect(init.method).toBe("GET");
    expect(init.headers["x-pythia-key"]).toBe(cfg.apiKey);
    expect(result).toEqual(mockStatus);
  });
});

describe("simulateBatch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function makeClient(overrideCfg: PythiaConfig = cfg) {
    const runtime = stubRuntime(() => ({}));
    return withPythiaBatching(runtime, overrideCfg).createClient(
      "https://node.example/chainweb/0.0/mainnet01/chain/0/pact",
    );
  }

  // (a) a single chunk of 3 cmds, all three succeed with a "success" status
  // and distinct .gas values — this is the baseline happy path: the
  // simulateBatch call must post all 3 cmds in one request and hand back
  // their results in the SAME order as the input, each carrying its own
  // mocked gas figure (not one shared/duplicated value).
  it("(a) a single chunk of 3 cmds all succeeding returns 3 entries, in order, each with its own .response.gas", async () => {
    const cmds = [signedCmd(), signedCmd(), signedCmd()];
    const mockResults = [
      { index: 0, response: { result: { status: "success" }, gas: 100 } },
      { index: 1, response: { result: { status: "success" }, gas: 200 } },
      { index: 2, response: { result: { status: "success" }, gas: 300 } },
    ];
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ results: mockResults }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient();
    const result = await client.simulateBatch!("0", cmds);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe(`${cfg.baseUrl}/stoachain/simulate-batch`);
    expect(init.method).toBe("POST");
    expect(init.headers["x-pythia-key"]).toBe(cfg.apiKey);
    expect(JSON.parse(init.body as string)).toEqual({ chainId: "0", cmds });
    expect(result).toHaveLength(3);
    expect(result[0].response?.gas).toBe(100);
    expect(result[1].response?.gas).toBe(200);
    expect(result[2].response?.gas).toBe(300);
  });

  // (b) this function must NOT filter/interpret success — a raw "failure"
  // status on one index is still returned as-is so a later caller (T3) can
  // decide what to do with it; proves simulateBatch doesn't silently drop or
  // reshape a non-success result.
  it("(b) a cmd reporting response.result.status === 'failure' is returned as-is, unaffected siblings included", async () => {
    const cmds = [signedCmd(), signedCmd(), signedCmd()];
    const mockResults = [
      { index: 0, response: { result: { status: "success" }, gas: 100 } },
      { index: 1, response: { result: { status: "failure", error: { message: "boom" } } } },
      { index: 2, response: { result: { status: "success" }, gas: 300 } },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ results: mockResults }) })),
    );
    const client = makeClient();
    const result = await client.simulateBatch!("0", cmds);
    expect(result[1].response?.result.status).toBe("failure");
    expect(result[1].response?.result.error?.message).toBe("boom");
    expect(result[0].response?.gas).toBe(100);
    expect(result[2].response?.gas).toBe(300);
  });

  // (c) a per-command dial failure has NO .response at all, just an .error —
  // proves this shape is passed through distinctly from a present-but-failed
  // response (case b), since a later caller must tell the two apart.
  it("(c) a cmd that dial-failed comes back with .error set and no .response key, siblings unaffected", async () => {
    const cmds = [signedCmd(), signedCmd(), signedCmd()];
    const mockResults = [
      { index: 0, response: { result: { status: "success" }, gas: 100 } },
      { index: 1, error: "node dial timed out" },
      { index: 2, response: { result: { status: "success" }, gas: 300 } },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ results: mockResults }) })),
    );
    const client = makeClient();
    const result = await client.simulateBatch!("0", cmds);
    expect(result[1].error).toBe("node dial timed out");
    expect(result[1].response).toBeUndefined();
    expect(result[0].response?.gas).toBe(100);
    expect(result[2].response?.gas).toBe(300);
  });

  // (d) more than simulateChunkSize cmds split into multiple requests, and
  // each chunk's LOCAL 0-based index must be re-indexed back to a GLOBAL
  // index into the original cmds array — this is the one invariant that
  // would silently corrupt caller bookkeeping (T3 reads results by global
  // index) if the re-indexing offset were wrong or omitted.
  it("(d) cmds exceeding simulateChunkSize split into two requests, re-indexed to GLOBAL indices", async () => {
    const cmds = [signedCmd(), signedCmd(), signedCmd()];
    const seenBodies: Array<{ chainId: string; cmds: unknown[] }> = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { chainId: string; cmds: unknown[] };
      seenBodies.push(body);
      // Each chunk reports LOCAL (0-based within that chunk) indices.
      const results = body.cmds.map((_, i) => ({
        index: i,
        response: { result: { status: "success" }, gas: 100 * (seenBodies.length * 10 + i) },
      }));
      return { ok: true, status: 200, json: async () => ({ results }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient({ ...cfg, simulateChunkSize: 2 });
    const result = await client.simulateBatch!("0", cmds);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(seenBodies[0].cmds).toEqual([cmds[0], cmds[1]]);
    expect(seenBodies[1].cmds).toEqual([cmds[2]]);
    expect(result).toHaveLength(3);
    expect(result.map((r) => r.index)).toEqual([0, 1, 2]);
  });

  // (e) chunks dispatch CONCURRENTLY, not sequentially — unlike appendToBatch's
  // deliberate ordering, simulate-batch is stateless, so a slow first chunk
  // must never block a faster second chunk's request from going out. If this
  // regressed to sequential dispatch, chunk 2's fetch would never be called
  // until chunk 1's promise resolves, which this test would catch.
  it("(e) chunk 2's request is sent without waiting for chunk 1 to resolve", async () => {
    const cmds = [signedCmd(), signedCmd(), signedCmd()];
    let resolveChunk1: (() => void) | undefined;
    const chunk1Gate = new Promise<void>((resolve) => {
      resolveChunk1 = resolve;
    });
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { cmds: unknown[] };
      if (body.cmds.length === 2) {
        await chunk1Gate;
        return {
          ok: true,
          status: 200,
          json: async () => ({ results: body.cmds.map((_, i) => ({ index: i, response: { result: { status: "success" }, gas: 1 } })) }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ results: body.cmds.map((_, i) => ({ index: i, response: { result: { status: "success" }, gas: 2 } })) }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient({ ...cfg, simulateChunkSize: 2 });
    const resultPromise = client.simulateBatch!("0", cmds);
    // Give both chunk dispatches a microtask turn to fire before chunk 1 unblocks.
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    resolveChunk1!();
    await resultPromise;
  });

  // (f) a chunk that 413s once then succeeds on the halved retry — proves
  // simulateBatch reuses the exact halve-on-413 semantics appendToBatch
  // already has, with no cmd lost or duplicated across the halves.
  it("(f) a chunk that 413s once then succeeds on the halved retry: exact call count, no cmd lost/duplicated", async () => {
    const cmds = Array.from({ length: 4 }, (_, i) => ({ ...signedCmd(), idx: i }));
    const seenCmds: Array<typeof cmds> = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { cmds: typeof cmds };
      seenCmds.push(body.cmds);
      if (body.cmds.length === cmds.length) {
        return { ok: false, status: 413, json: async () => ({ error: "body too large" }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: body.cmds.map((_, i) => ({ index: i, response: { result: { status: "success" }, gas: 1 } })),
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient({ ...cfg, simulateChunkSize: 1000 });
    const result = await client.simulateBatch!("0", cmds);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const successfulHalves = seenCmds.filter((c) => c.length < cmds.length);
    expect(successfulHalves).toHaveLength(2);
    expect(successfulHalves.flat()).toEqual(cmds);
    expect(result).toHaveLength(4);
    expect(result.map((r) => r.index)).toEqual([0, 1, 2, 3]);
  });

  // (g) simulateBatch is gated by x-pythia-key and self-heals on the
  // documented 401 body exactly like broadcast/appendToBatch — proves the
  // shared pythiaRequest plumbing was actually reused rather than a
  // hand-rolled fetch bypassing that behavior.
  it("(g) retries exactly once on the self-healable 401 body, using refreshApiKey's returned key, and succeeds", async () => {
    const refreshApiKey = vi.fn(async () => "fresh-key");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: "invalid or expired connector key" }),
        clone() {
          return this;
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ results: [{ index: 0, response: { result: { status: "success" }, gas: 1 } }] }),
      });
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient({ ...cfg, refreshApiKey });
    const result = await client.simulateBatch!("0", [signedCmd()]);
    expect(result[0].response?.gas).toBe(1);
    expect(refreshApiKey).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondCallHeaders = (fetchMock.mock.calls[1] as unknown as [string, { headers: Record<string, string> }])[1]
      .headers;
    expect(secondCallHeaders["x-pythia-key"]).toBe("fresh-key");
  });

  // (h) simulateBatch does NOT call validateReferenceTags/validateLegTtl — a
  // cmd whose meta.ttl would fail validateLegTtl is sent through unmodified
  // rather than throwing, proving the two validators (which validate a
  // SIGNED delivery envelope's contract) are genuinely not invoked on this
  // pre-signature gas-probe path.
  it("(h) does not call validateLegTtl — a cmd with meta.ttl as a string is sent through unmodified, not thrown", async () => {
    const cmds = [signedCmd({ ttl: "3600" })];
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ results: [{ index: 0, response: { result: { status: "success" }, gas: 1 } }] }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient();
    await expect(client.simulateBatch!("0", cmds)).resolves.toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit & { headers: Record<string, string> }];
    expect(JSON.parse(init.body as string).cmds).toEqual(cmds);
  });
});
