import { describe, it, expect, vi, afterEach } from "vitest";
import type { ChainRuntime } from "../server/index.js";
import {
  PythiaReferenceTagError,
  PythiaHttpError,
  validateReferenceTags,
  chunkPairs,
  withPythiaBatching,
  type PythiaConfig,
} from "./pythia.js";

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

describe("chunkPairs", () => {
  it("returns exactly one chunk containing everything when cmds.length <= chunkSize", () => {
    const cmds = [1, 2, 3, 4, 5];
    const referenceTags = ["t1", "t2", "t3", "t4", "t5"];
    const result = chunkPairs(cmds, referenceTags, 1000);
    expect(result).toHaveLength(1);
    expect(result[0].cmds).toEqual(cmds);
    expect(result[0].referenceTags).toEqual(referenceTags);
  });

  it("splits 2500 cmds with chunkSize=1000 into three chunks of sizes [1000, 1000, 500]", () => {
    const cmds = Array.from({ length: 2500 }, (_, i) => i);
    const referenceTags = Array.from({ length: 2500 }, (_, i) => `tag-${i}`);
    const result = chunkPairs(cmds, referenceTags, 1000);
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
    expect(() => chunkPairs([1, 2, 3], undefined, 0)).toThrow(/chunkSize/);
  });

  it("throws for a negative chunkSize instead of looping forever", () => {
    expect(() => chunkPairs([1, 2, 3], undefined, -1)).toThrow(/chunkSize/);
  });

  it("leaves every chunk's referenceTags undefined (never []) when referenceTags is omitted", () => {
    const cmds = Array.from({ length: 2500 }, (_, i) => i);
    const result = chunkPairs(cmds, undefined, 1000);
    expect(result).toHaveLength(3);
    for (const chunk of result) {
      expect(chunk.referenceTags).toBeUndefined();
    }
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
    await expect(client.broadcast!(["cmd1", "cmd2"], ["tag-1", null])).resolves.toEqual(mockResult);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe(`${cfg.baseUrl}/stoachain/broadcast`);
    expect(init.method).toBe("POST");
    expect(init.headers["x-pythia-key"]).toBe(cfg.apiKey);
    expect(JSON.parse(init.body as string)).toEqual({
      cmds: ["cmd1", "cmd2"],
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
    const result = await client.broadcast!(["cmd1", "cmd2", "cmd3", "cmd4"]);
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
    await expect(client.broadcast!(["cmd1"])).rejects.toThrow(/401/);
    await expect(client.broadcast!(["cmd1"])).rejects.toThrow(/invalid api key/);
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
      await client.broadcast!(["cmd1"]);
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
      await client.broadcast!(["cmd1"]);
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
    const result = await client.broadcast!(["cmd1"]);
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
    await expect(client.broadcast!(["cmd1"])).rejects.toThrow(PythiaHttpError);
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
    await expect(client.broadcast!(["cmd1"])).rejects.toThrow(PythiaHttpError);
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
    const cmds = Array.from({ length: 2500 }, (_, i) => `cmd-${i}`);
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
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) })
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ error: "boom" }),
      });
    vi.stubGlobal("fetch", fetchMock);
    const client = makeClient({ ...cfg, chunkSize: 1000 });
    const cmds = Array.from({ length: 2500 }, (_, i) => `cmd-${i}`);
    await expect(client.appendToBatch!("batch-1", cmds)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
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
