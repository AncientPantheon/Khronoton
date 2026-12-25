/**
 * `@ancientpantheon/khronoton-core/blockchain/pythia` — the Pythia batch-
 * delivery edge.
 *
 * Pythia is a delivery-fleet gateway, structurally different from a chainweb
 * node (its own base URL/auth, a `broadcast`/`batch` REST surface instead of
 * `/send`/`/listen`/`/poll`), so this is a standalone adapter rather than a
 * change to `blockchain/stoachain.ts` — see `docs/work/pythia-batch-seam/
 * design.md` for the full rationale. Alongside the pure, dependency-free
 * pieces (reference-tag validation and chunking), this file exports
 * {@link withPythiaBatching}, the decorator that wires the five new
 * `ChainClient` capabilities onto any existing `ChainRuntime`.
 */

import type {
  ChainClient,
  ChainRuntime,
  PythiaBatchStatus,
  PythiaBroadcastResult,
} from "../server/index.js";

/**
 * Thrown by {@link validateReferenceTags} when a supplied `referenceTags`
 * array fails client-side validation — either an element at some index is
 * not a `string`/`null`/`undefined`, or the array's length doesn't match
 * `cmds.length`. The message names the offending index and its actual
 * `typeof`/value (or the length mismatch) so a caller sees exactly what was
 * wrong without re-deriving it from a generic `TypeError`.
 */
export class PythiaReferenceTagError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PythiaReferenceTagError";
  }
}

/**
 * Validates a `referenceTags` array against the `cmds` it tags, synchronously
 * and before any HTTP call — closing the handoff's two documented failure
 * modes (an opaque 500, or a silently-wrong numeric tag) at the earliest
 * possible point. Does nothing when `referenceTags` is `undefined` (tagging
 * is entirely optional); otherwise every element must be a `string`, `null`,
 * or `undefined` (leaving that one cmd untagged), and the array's length
 * must equal `cmds.length`. Throws {@link PythiaReferenceTagError} on any
 * violation.
 */
export function validateReferenceTags(
  cmds: unknown[],
  referenceTags: Array<string | null | undefined> | undefined,
): void {
  if (referenceTags === undefined) return;
  if (referenceTags.length !== cmds.length) {
    throw new PythiaReferenceTagError(
      `referenceTags.length (${referenceTags.length}) must equal cmds.length (${cmds.length})`,
    );
  }
  for (let i = 0; i < referenceTags.length; i++) {
    const tag = referenceTags[i];
    if (tag === null || tag === undefined || typeof tag === "string") {
      continue;
    }
    throw new PythiaReferenceTagError(
      `referenceTags[${i}] must be a string, null, or undefined; got ${typeof tag} (${JSON.stringify(tag)})`,
    );
  }
}

/**
 * Splits `cmds` into consecutive groups of at most `chunkSize` (the final
 * group may be smaller). When `referenceTags` is supplied, it is split into
 * matching same-length, same-position groups alongside each `cmds` chunk;
 * when `referenceTags` is `undefined`, every returned chunk's `referenceTags`
 * is also `undefined` (never `[]`) — a caller downstream (e.g. the adapter's
 * `appendToBatch`) relies on this to decide whether to include a
 * `referenceTags` field in a given chunk's request body at all.
 */
export function chunkPairs<T>(
  cmds: T[],
  referenceTags: Array<string | null | undefined> | undefined,
  chunkSize: number,
): Array<{
  cmds: T[];
  referenceTags: Array<string | null | undefined> | undefined;
}> {
  // chunkSize <= 0 would make `start += chunkSize` never advance (0) or only
  // ever move backward (negative), looping forever for any non-empty `cmds`
  // — a misconfiguration, not a bad response, so it gets a clear synchronous
  // throw here rather than hanging the calling process indefinitely.
  if (!(chunkSize > 0)) {
    throw new Error(`chunkSize must be a positive number, got ${chunkSize}`);
  }
  const chunks: Array<{
    cmds: T[];
    referenceTags: Array<string | null | undefined> | undefined;
  }> = [];
  for (let start = 0; start < cmds.length; start += chunkSize) {
    const end = Math.min(start + chunkSize, cmds.length);
    chunks.push({
      cmds: cmds.slice(start, end),
      referenceTags: referenceTags?.slice(start, end),
    });
  }
  return chunks;
}

/**
 * Consumer-facing knobs for {@link withPythiaBatching}. `baseUrl` is Pythia's
 * own base URL — a distinct service from the chainweb node the wrapped
 * `ChainRuntime` otherwise talks to. `apiKey` is sent as `x-pythia-key` on
 * every one of the five requests, including the `getBatchStatus` GET (per
 * the verification spec's §2.1 — the status read is gated too, the single
 * most common integration bug it calls out). `chunkSize` (default 1000, the
 * spec's own recommended round number — a signed cmd is ~400-500 bytes
 * against a 1MB/request limit) bounds how many `cmds` ride in a single
 * `appendToBatch` HTTP chunk.
 *
 * `refreshApiKey`, when provided, is called AT MOST ONCE per request on the
 * exact 401 body `{"error":"invalid or expired connector key"}` (spec §2.2)
 * — the one 401 string the spec marks as self-healable, as opposed to
 * `{"error":"a valid connector API key is required"}` (no key presented at
 * all), which is a configuration error this adapter never retries. Minting
 * a fresh key is a host-owned secret-management concern (this adapter holds
 * no credentials beyond what it's given), so this is a pure callback — the
 * returned key becomes every subsequent call's key for the lifetime of this
 * `withPythiaBatching` instance, not just the one retried call.
 */
export interface PythiaConfig {
  baseUrl: string;
  apiKey: string;
  chunkSize?: number;
  refreshApiKey?: () => Promise<string>;
}

/**
 * Thrown by every Pythia HTTP call on a non-2xx response. Carries the exact
 * `status` and, when Pythia's own error envelope included one, the `code`
 * discriminator (`pythia_validation`/`pythia_unsupported_chain`/
 * `pythia_upstream`/`pythia_pool_exhausted`/`pythia_no_broadcast_target`) —
 * the verification spec's own explicit instruction (§3, §11 checklist) is to
 * branch on status + `code`, NEVER on the message text, since a forwarded
 * node error carries no `code` at all (distinguishing "Pythia rejected me"
 * from "the chain rejected me") and even Pythia's OWN error strings for the
 * identical condition differ by route (§5.5's "unknown batchId: <id>" vs
 * "unknown batch id"). `code` is `undefined` for the four documented
 * code-less cases (413 body-too-large, both 401 auth bodies, and any
 * verbatim-forwarded node error) and for a plain network failure.
 */
export class PythiaHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly rawBody: unknown;
  constructor(action: string, status: number, code: string | undefined, rawBody: unknown) {
    super(`Pythia ${action} failed: ${status}${code ? ` [${code}]` : ""} ${safeStringify(rawBody)}`);
    this.name = "PythiaHttpError";
    this.status = status;
    this.code = code;
    this.rawBody = rawBody;
  }
}

function safeStringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Parses a response body as JSON, falling back to raw text, without ever throwing itself. */
async function readBody(res: { json(): Promise<unknown>; text(): Promise<string> }): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    try {
      return await res.text();
    } catch {
      return "<no response body>";
    }
  }
}

/** The exact, byte-precise 401 body the verification spec (§2.2) marks as self-healable via a refreshed key — every other 401/failure is a configuration error this adapter never retries. */
const INVALID_KEY_ERROR = "invalid or expired connector key";

/**
 * Performs one Pythia HTTP call with the shared `x-pythia-key`/retry-once/
 * structured-error behavior every one of the five gated endpoints needs —
 * replacing what used to be two separately-maintained code paths (a POST
 * helper and a hand-rolled GET in `getBatchStatus`) with one. `keyHolder` is
 * a small mutable box (not a plain closed-over `let`) so a successful
 * refresh persists across every subsequent call this `withPythiaBatching`
 * instance ever makes, not just the one retried request.
 */
async function pythiaRequest(
  method: "GET" | "POST",
  url: string,
  body: unknown,
  action: string,
  config: PythiaConfig,
  keyHolder: { current: string },
): Promise<unknown> {
  const doFetch = async (): Promise<Response> => {
    try {
      return await fetch(url, {
        method,
        headers:
          method === "POST"
            ? { "content-type": "application/json", "x-pythia-key": keyHolder.current }
            : { "x-pythia-key": keyHolder.current },
        ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
      });
    } catch (err) {
      throw new PythiaHttpError(action, 0, undefined, `network error: ${(err as Error).message}`);
    }
  };

  let res = await doFetch();
  if (res.status === 401 && config.refreshApiKey) {
    const parsed = await readBody(res.clone());
    const is401SelfHealable =
      parsed && typeof parsed === "object" && (parsed as { error?: unknown }).error === INVALID_KEY_ERROR;
    if (is401SelfHealable) {
      keyHolder.current = await config.refreshApiKey();
      res = await doFetch();
    }
  }

  if (res.ok) return readBody(res);
  const parsedBody = await readBody(res);
  const code =
    parsedBody && typeof parsedBody === "object" && typeof (parsedBody as { code?: unknown }).code === "string"
      ? (parsedBody as { code: string }).code
      : undefined;
  throw new PythiaHttpError(action, res.status, code, parsedBody);
}

/**
 * Wraps any existing `ChainRuntime` (typically `createStoachainRuntime`'s
 * output) so every client it hands out also speaks Pythia's `broadcast`/
 * `batch` REST surface. Every field of `runtime` is spread through
 * unchanged; only `createClient` is intercepted — the override calls the
 * real `runtime.createClient(url)` first, then spreads the real client's own
 * fields (so `submit`/`listen`/`dirtyRead`/etc. remain byte-identical
 * pass-throughs) alongside the five new methods, all of which use the global
 * `fetch` directly (no injected fetch parameter, matching
 * `blockchain/stoachain.ts`'s own `getBlockGasLimit` precedent) and none of
 * which degrade silently on failure — see `docs/work/pythia-batch-seam/
 * design.md` for the full rationale.
 *
 * `keyHolder` is created ONCE per `withPythiaBatching` call (not per
 * `createClient` call) so a refreshed key — and every `createClient(url)`
 * invocation thereafter, even for a DIFFERENT chain/url — keeps using it,
 * never silently reverting to the original (now-known-stale) `config.apiKey`.
 */
export function withPythiaBatching(
  runtime: ChainRuntime,
  config: PythiaConfig,
): ChainRuntime {
  const keyHolder = { current: config.apiKey };
  return {
    ...runtime,
    createClient: (url: string): ChainClient => {
      const real = runtime.createClient(url);
      return {
        ...real,
        broadcast: async (cmds, referenceTags) => {
          validateReferenceTags(cmds, referenceTags);
          const body: { cmds: unknown[]; referenceTags?: Array<string | null | undefined> } = {
            cmds,
          };
          if (referenceTags !== undefined) body.referenceTags = referenceTags;
          return (await pythiaRequest(
            "POST",
            `${config.baseUrl}/stoachain/broadcast`,
            body,
            "broadcast",
            config,
            keyHolder,
          )) as PythiaBroadcastResult;
        },
        openBatch: async (chainId) => {
          const body: { chainId?: string } = {};
          if (chainId !== undefined) body.chainId = chainId;
          return (await pythiaRequest(
            "POST",
            `${config.baseUrl}/stoachain/batch`,
            body,
            "openBatch",
            config,
            keyHolder,
          )) as { batchId: string; chainId: string };
        },
        appendToBatch: async (batchId, cmds, referenceTags) => {
          validateReferenceTags(cmds, referenceTags);
          const chunks = chunkPairs(cmds, referenceTags, config.chunkSize ?? 1000);
          // Sequential, not Promise.all: a failure on chunk N must stop chunk
          // N+1 from ever being attempted (no partial-success swallowing).
          for (const chunk of chunks) {
            const body: {
              cmds: unknown[];
              referenceTags?: Array<string | null | undefined>;
            } = { cmds: chunk.cmds };
            if (chunk.referenceTags !== undefined) {
              body.referenceTags = chunk.referenceTags;
            }
            await pythiaRequest(
              "POST",
              `${config.baseUrl}/stoachain/batch/${batchId}/append`,
              body,
              "appendToBatch",
              config,
              keyHolder,
            );
          }
        },
        finalizeBatch: async (batchId, totalExpected) => {
          return (await pythiaRequest(
            "POST",
            `${config.baseUrl}/stoachain/batch/${batchId}/finalize`,
            { totalExpected },
            "finalizeBatch",
            config,
            keyHolder,
          )) as { total: number };
        },
        getBatchStatus: async (batchId) => {
          return (await pythiaRequest(
            "GET",
            `${config.baseUrl}/stoachain/batch/${batchId}`,
            undefined,
            "getBatchStatus",
            config,
            keyHolder,
          )) as PythiaBatchStatus;
        },
      };
    },
  };
}
