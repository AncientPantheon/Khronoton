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
  DirtyReadResult,
  PythiaBatchStatus,
  PythiaBroadcastResult,
} from "../server/index.js";
import { CHAINWEB_MAX_TTL_SECONDS } from "../server/pure/fanout-ttl.js";
import { runWithBoundedConcurrency } from "../server/pure/bounded-concurrency.js";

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
 * Thrown by {@link validateLegTtl} when a cmd's own signed `meta.creationTime`/
 * `meta.ttl` fail client-side validation — the cmd isn't a readable signed
 * envelope, one of the two fields isn't numeric, or their sum exceeds the
 * chain's ttl ceiling. The message names the offending index and what's
 * wrong (mirroring {@link PythiaReferenceTagError}'s own convention) so a
 * caller sees exactly what was wrong without re-deriving it from a generic
 * `TypeError` or a server-side 500/feasibility rejection.
 */
export class PythiaLegTtlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PythiaLegTtlError";
  }
}

/**
 * A `creationTime` above this is implausible for a seconds-based Unix
 * timestamp (~year 2286 in seconds) — a clean, generous threshold that
 * distinguishes "this is actually milliseconds" from "this is a genuinely
 * far-future seconds value," per the v3.5.0 handoff's own named failure mode.
 */
const CREATION_TIME_LOOKS_LIKE_MILLISECONDS_THRESHOLD = 10_000_000_000;

/**
 * Validates every cmd's own signed `meta.creationTime`/`meta.ttl`,
 * synchronously and before any HTTP call — the same discipline
 * {@link validateReferenceTags} already establishes in this file, closing
 * the handoff's two named "accidental cross-consumer denial-of-service"
 * failure modes (a non-numeric ttl/creationTime, or an expiry beyond the
 * chain's ttl ceiling) at the earliest possible point rather than letting
 * them ride all the way to Pythia's own backlog-wide feasibility check,
 * where they'd count against every OTHER consumer sharing the gateway while
 * being immune to Pythia's own per-leg check.
 *
 * For each cmd at index `i`: if the cmd is not shaped `{ cmd: string, ... }`
 * (the real signed-envelope shape — `hash`/`sigs`/`cmd`), or `cmd.cmd` does
 * not `JSON.parse` to an object with a `.meta` object, throws naming index
 * `i` and "cmd is not a readable signed envelope" — unreadable is unreadable,
 * regardless of why. Otherwise reads `meta.creationTime`/`meta.ttl`; if
 * either is not `typeof "number"`, throws naming the index, the field, and
 * its actual `typeof`/value. If both are numbers, computes `creationTime +
 * ttl` and compares it against `Date.now() / 1000 + CHAINWEB_MAX_TTL_SECONDS`
 * — if the expiry exceeds that, throws naming the index and the computed
 * expiry vs. the ceiling. When `creationTime` itself is implausibly large for
 * a seconds-based Unix timestamp (see
 * {@link CREATION_TIME_LOOKS_LIKE_MILLISECONDS_THRESHOLD}), the thrown
 * message EXPLICITLY calls out "creationTime looks like milliseconds, not
 * seconds" in addition to the ceiling violation — the handoff's own named,
 * specific failure mode deserves a message that says so directly, not only
 * the generic ceiling message.
 */
export function validateLegTtl(cmds: unknown[]): void {
  for (let i = 0; i < cmds.length; i++) {
    const entry = cmds[i];
    const cmdField =
      entry && typeof entry === "object" ? (entry as { cmd?: unknown }).cmd : undefined;
    if (typeof cmdField !== "string") {
      throw new PythiaLegTtlError(
        `cmds[${i}] is not a readable signed envelope: expected a { cmd: string, ... } shape`,
      );
    }

    let parsedCmd: unknown;
    try {
      parsedCmd = JSON.parse(cmdField);
    } catch {
      throw new PythiaLegTtlError(
        `cmds[${i}] is not a readable signed envelope: .cmd did not JSON.parse to a value`,
      );
    }
    const meta =
      parsedCmd && typeof parsedCmd === "object" ? (parsedCmd as { meta?: unknown }).meta : undefined;
    if (!meta || typeof meta !== "object") {
      throw new PythiaLegTtlError(
        `cmds[${i}] is not a readable signed envelope: .cmd did not parse to an object with a .meta object`,
      );
    }

    const { creationTime, ttl } = meta as { creationTime?: unknown; ttl?: unknown };
    if (typeof creationTime !== "number") {
      throw new PythiaLegTtlError(
        `cmds[${i}].meta.creationTime must be a number, got ${typeof creationTime} (${JSON.stringify(creationTime)})`,
      );
    }
    if (typeof ttl !== "number") {
      throw new PythiaLegTtlError(
        `cmds[${i}].meta.ttl must be a number, got ${typeof ttl} (${JSON.stringify(ttl)})`,
      );
    }

    const expiry = creationTime + ttl;
    const ceiling = Date.now() / 1000 + CHAINWEB_MAX_TTL_SECONDS;
    if (expiry > ceiling) {
      const millisecondsHint =
        creationTime > CREATION_TIME_LOOKS_LIKE_MILLISECONDS_THRESHOLD
          ? ` creationTime (${creationTime}) looks like milliseconds, not seconds — it is implausibly large for a seconds-based Unix timestamp.`
          : "";
      throw new PythiaLegTtlError(
        `cmds[${i}]: meta.creationTime + meta.ttl (${expiry}) exceeds the chain's ttl ceiling (${ceiling}).${millisecondsHint}`,
      );
    }
  }
}

/** {@link chunkPairs}'s options: a byte budget alongside the original count bound. */
export interface ChunkPairsOptions<T> {
  /** A chunk never holds more than this many cmds, regardless of bytes. */
  chunkSize: number;
  /** A chunk never accumulates more than this many bytes, regardless of count
   *  — except a single cmd whose own size alone exceeds this still becomes
   *  its own chunk-of-one (see {@link chunkPairs}'s own doc). */
  maxChunkBytes: number;
  /** Measures one cmd's serialized byte size. Injected rather than hardcoded
   *  so this pure function stays dependency-free and testable with simple
   *  fake sizes — see the real measurer used by `appendToBatch`, which uses
   *  `TextEncoder` byte length, never `.length`/character count. */
  measureBytes: (cmd: T) => number;
}

/**
 * Splits `cmds` into consecutive groups bounded by BOTH `chunkSize` (a count)
 * and `maxChunkBytes` (a byte budget, measured per-cmd via `measureBytes`) —
 * a chunk never exceeds either limit. Accumulates cmds into the current chunk
 * while `currentBytes + measureBytes(nextCmd) <= maxChunkBytes AND
 * chunk.length < chunkSize`; flushes and starts a new chunk otherwise. A
 * single cmd whose own size alone exceeds `maxChunkBytes` still becomes its
 * own chunk-of-one — the first cmd placed into an empty chunk is always
 * accepted, even if it alone blows the byte budget, so a cmd is never
 * dropped, never skipped, and chunking never stalls. When `referenceTags` is
 * supplied, it is split into matching same-length, same-position groups
 * alongside each `cmds` chunk; when `referenceTags` is `undefined`, every
 * returned chunk's `referenceTags` is also `undefined` (never `[]`) — a
 * caller downstream (e.g. the adapter's `appendToBatch`) relies on this to
 * decide whether to include a `referenceTags` field in a given chunk's
 * request body at all.
 */
export function chunkPairs<T>(
  cmds: T[],
  referenceTags: Array<string | null | undefined> | undefined,
  options: ChunkPairsOptions<T>,
): Array<{
  cmds: T[];
  referenceTags: Array<string | null | undefined> | undefined;
}> {
  const { chunkSize, maxChunkBytes, measureBytes } = options;
  // Unlike the OLD count-only `chunkPairs` (which drove its loop by
  // `start += chunkSize` and could genuinely hang forever on a non-positive
  // chunkSize), this accumulation loop iterates `cmds` directly with a plain
  // `for...of`, always advancing by one real cmd per iteration regardless of
  // `chunkSize`/`maxChunkBytes` — a `chunkSize <= 0` here degrades to "every
  // chunk ends up holding exactly 1 cmd" (the "first cmd in an empty chunk
  // always gets added" exception alone admits it), never an infinite loop.
  // Still rejected: a non-positive `chunkSize` is unambiguously a
  // misconfiguration (there is no such thing as a batch of at-most-zero
  // cmds), so it gets the same clear, fail-fast synchronous throw as before,
  // on correctness grounds rather than a hang risk that no longer applies.
  if (!(chunkSize > 0)) {
    throw new Error(`chunkSize must be a positive number, got ${chunkSize}`);
  }
  // Same reasoning for maxChunkBytes: a non-positive value is nonsensical
  // configuration (every chunk would still get exactly 1 cmd via the "first
  // cmd always gets added" exception, never fewer), so it is rejected on the
  // same correctness grounds — not because anything here could hang.
  if (!(maxChunkBytes > 0)) {
    throw new Error(`maxChunkBytes must be a positive number, got ${maxChunkBytes}`);
  }

  const chunks: Array<{
    cmds: T[];
    referenceTags: Array<string | null | undefined> | undefined;
  }> = [];
  let chunkStart = 0;
  let currentCmds: T[] = [];
  let currentBytes = 0;

  const flush = () => {
    if (currentCmds.length === 0) return;
    chunks.push({
      cmds: currentCmds,
      referenceTags: referenceTags?.slice(chunkStart, chunkStart + currentCmds.length),
    });
    chunkStart += currentCmds.length;
    currentCmds = [];
    currentBytes = 0;
  };

  for (const cmd of cmds) {
    const cmdBytes = measureBytes(cmd);
    const hasRoom =
      currentCmds.length === 0 || // first cmd in an empty chunk always gets added
      (currentBytes + cmdBytes <= maxChunkBytes && currentCmds.length < chunkSize);
    if (!hasRoom) flush();
    currentCmds.push(cmd);
    currentBytes += cmdBytes;
  }
  flush();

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
 * `appendToBatch` HTTP chunk. `maxChunkBytes` (default `4 * 1024 * 1024`,
 * half of Pythia's 8 MiB `/append` ceiling, per the v3.5.0 handoff) bounds
 * the same chunk by byte size instead of count — a chunk never exceeds
 * EITHER limit; see {@link chunkPairs}.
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
  /** Default `4 * 1024 * 1024` — half of Pythia's 8 MiB `/append` ceiling,
   *  per the v3.5.0 handoff. */
  maxChunkBytes?: number;
  /** Default `250` — Pythia's real hard per-request cap for
   *  `/stoachain/simulate-batch` specifically (`MAX_SIMULATE_CMDS` in
   *  Pythia's own route source), distinct from `chunkSize`'s own default of
   *  1000, which bounds a DIFFERENT route (`/stoachain/batch/<id>/append`).
   *  `maxChunkBytes` above is SHARED with this route too — Pythia's body
   *  ceiling for `simulate-batch` is the same 4 MiB, so there is no separate
   *  byte-budget field for it. */
  simulateChunkSize?: number;
  /** How many `simulate-batch` chunk requests `simulateBatch` dispatches at
   *  once via `runWithBoundedConcurrency`. Default `4` — kept modest because
   *  each request can itself be up to 4 MiB and Pythia already fans each one
   *  out to up to 16 concurrent node dials server-side. */
  simulateConcurrency?: number;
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

/** A short, fixed pause between `appendChunkWithRetry`'s bounded 5xx/network retries — not latency-sensitive, just enough to never busy-loop at zero delay. */
const APPEND_CHUNK_RETRY_DELAY_MS = 25;

/** 1 initial attempt + 2 retries, per the v3.5.0 handoff's bounded-retry ask for 5xx/network errors only (never 400/413, which have their own deterministic handling — see {@link appendChunkWithRetry}). */
const APPEND_CHUNK_MAX_ATTEMPTS = 3;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One `appendToBatch` chunk, as sent in a single POST body. */
interface AppendChunk {
  cmds: unknown[];
  referenceTags: Array<string | null | undefined> | undefined;
}

/**
 * Delivers one `appendToBatch` chunk via `send`, applying the v3.5.0
 * handoff's two chunk-level resilience rules on top of `send`'s own
 * zero-retry `pythiaRequest` call:
 *
 * - **413 (body too large):** deterministic — resubmitting the identical
 *   body changes nothing (the 2026-12-27 outage's own root cause, one layer
 *   up). Instead, halve the chunk by cmd count and attempt each half IN ITS
 *   PLACE, sequentially (never both halves concurrently) — recursively, so a
 *   half that itself still 413s halves again. A chunk already down to 1 cmd
 *   has nothing smaller to try: the original `PythiaHttpError` (its
 *   `.message`/`.rawBody` already carry the server's real response) is
 *   re-thrown immediately, no further attempt made.
 * - **5xx or network failure (`.status >= 500` or `.status === 0`):** a
 *   genuinely transient failure, blindly retried up to
 *   {@link APPEND_CHUNK_MAX_ATTEMPTS} total attempts with a short delay
 *   between them. After exhausting retries, the final `PythiaHttpError`
 *   propagates unchanged.
 *
 * Every other status (400/413-already-handled-above) is explicitly
 * deterministic per the handoff's own §3 and is never retried here — it
 * propagates on the very first attempt, unchanged from `appendToBatch`'s
 * pre-existing behavior.
 */
async function appendChunkWithRetry(chunk: AppendChunk, send: (chunk: AppendChunk) => Promise<void>): Promise<void> {
  let attempt = 0;
  for (;;) {
    attempt++;
    try {
      await send(chunk);
      return;
    } catch (err) {
      if (!(err instanceof PythiaHttpError)) throw err;

      if (err.status === 413) {
        if (chunk.cmds.length <= 1) throw err;
        const mid = Math.ceil(chunk.cmds.length / 2);
        const first: AppendChunk = { cmds: chunk.cmds.slice(0, mid), referenceTags: chunk.referenceTags?.slice(0, mid) };
        const second: AppendChunk = { cmds: chunk.cmds.slice(mid), referenceTags: chunk.referenceTags?.slice(mid) };
        // Sequential, not Promise.all: never attempt both halves concurrently.
        await appendChunkWithRetry(first, send);
        await appendChunkWithRetry(second, send);
        return;
      }

      const isRetryableFailure = err.status >= 500 || err.status === 0;
      if (!isRetryableFailure || attempt >= APPEND_CHUNK_MAX_ATTEMPTS) throw err;
      await delay(APPEND_CHUNK_RETRY_DELAY_MS);
    }
  }
}

/** One `simulateBatch` chunk, as sent in a single POST body — unlike {@link AppendChunk}, there is no `referenceTags` concept here (a simulate-batch cmd is a pre-signature gas probe, not a tagged delivery). */
interface SimulateChunk {
  cmds: unknown[];
}

/** One `simulateBatch` result entry, as returned by Pythia per-command. */
type SimulateResultEntry = { index: number; response?: DirtyReadResult; error?: string };

/**
 * Returns a shallow copy of `entries` with every `.index` shifted by
 * `offset` — used to re-base a sub-chunk's LOCAL (0-based) result indices
 * back into its parent's own local index space (after a 413-halving split)
 * or into the GLOBAL `cmds` index space (after `simulateBatch`'s own
 * top-level chunking), without mutating the original entries.
 */
function offsetIndices(entries: SimulateResultEntry[], offset: number): SimulateResultEntry[] {
  return entries.map((entry) => ({ ...entry, index: entry.index + offset }));
}

/**
 * The `simulateBatch` sibling to {@link appendChunkWithRetry}: same exact
 * halve-on-413 recursion and bounded 5xx/network retry (same
 * {@link APPEND_CHUNK_MAX_ATTEMPTS}/{@link APPEND_CHUNK_RETRY_DELAY_MS}, same
 * "a chunk of 1 cmd that still 413s rethrows the original `PythiaHttpError`
 * unchanged" terminal case), differing only in that `send` returns this
 * chunk's slice of simulate results (rather than `void`) — which must be
 * returned, not discarded, and re-indexed back to this chunk's OWN local
 * index space when a 413 split merges two halves' responses back together
 * (each half's HTTP response reports indices local to ITS OWN request).
 */
async function simulateChunkWithRetry(
  chunk: SimulateChunk,
  send: (chunk: SimulateChunk) => Promise<SimulateResultEntry[]>,
): Promise<SimulateResultEntry[]> {
  let attempt = 0;
  for (;;) {
    attempt++;
    try {
      return await send(chunk);
    } catch (err) {
      if (!(err instanceof PythiaHttpError)) throw err;

      if (err.status === 413) {
        if (chunk.cmds.length <= 1) throw err;
        const mid = Math.ceil(chunk.cmds.length / 2);
        const first: SimulateChunk = { cmds: chunk.cmds.slice(0, mid) };
        const second: SimulateChunk = { cmds: chunk.cmds.slice(mid) };
        // Sequential, not Promise.all: never attempt both halves concurrently.
        const firstResults = await simulateChunkWithRetry(first, send);
        const secondResults = await simulateChunkWithRetry(second, send);
        return [...firstResults, ...offsetIndices(secondResults, mid)];
      }

      const isRetryableFailure = err.status >= 500 || err.status === 0;
      if (!isRetryableFailure || attempt >= APPEND_CHUNK_MAX_ATTEMPTS) throw err;
      await delay(APPEND_CHUNK_RETRY_DELAY_MS);
    }
  }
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
          validateLegTtl(cmds);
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
          validateLegTtl(cmds);
          const chunks = chunkPairs(cmds, referenceTags, {
            chunkSize: config.chunkSize ?? 1000,
            maxChunkBytes: config.maxChunkBytes ?? 4 * 1024 * 1024,
            measureBytes: (cmd) => new TextEncoder().encode(JSON.stringify(cmd)).length,
          });
          const send = async (chunk: AppendChunk): Promise<void> => {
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
          };
          // Sequential, not Promise.all: a failure on chunk N (after
          // appendChunkWithRetry's own 413-halving/5xx-retry handling is
          // exhausted) must stop chunk N+1 from ever being attempted (no
          // partial-success swallowing).
          for (const chunk of chunks) {
            await appendChunkWithRetry(chunk, send);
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
        simulateBatch: async (chainId, cmds) => {
          // Deliberately NOT validateReferenceTags/validateLegTtl here: those
          // validate a SIGNED delivery envelope's referenceTags/meta.ttl —
          // simulate-batch's cmds are pre-signature gas probes with no
          // referenceTags concept and a meta.ttl that may still be a
          // sentinel/unsized value at this stage.
          const chunks = chunkPairs(cmds, undefined, {
            chunkSize: config.simulateChunkSize ?? 250,
            maxChunkBytes: config.maxChunkBytes ?? 4 * 1024 * 1024,
            measureBytes: (cmd) => new TextEncoder().encode(JSON.stringify(cmd)).length,
          });
          // Running offset of each chunk's first cmd into the original cmds
          // array — mirrors appendToBatch's own chunkStart-offset bookkeeping
          // for referenceTags slicing, applied here to result indices.
          let runningOffset = 0;
          const chunkOffsets: number[] = [];
          for (const chunk of chunks) {
            chunkOffsets.push(runningOffset);
            runningOffset += chunk.cmds.length;
          }
          const send = async (chunk: SimulateChunk): Promise<SimulateResultEntry[]> => {
            const body = { chainId, cmds: chunk.cmds };
            const responseBody = await pythiaRequest(
              "POST",
              `${config.baseUrl}/stoachain/simulate-batch`,
              body,
              "simulateBatch",
              config,
              keyHolder,
            );
            return (responseBody as { results: SimulateResultEntry[] }).results;
          };
          // Concurrent, not sequential like appendToBatch: there is no
          // append-order/server-side-state dependency for a stateless
          // simulate call.
          const perChunkResults = await runWithBoundedConcurrency(
            chunks,
            Math.max(1, config.simulateConcurrency ?? 4),
            (chunk, i) =>
              simulateChunkWithRetry({ cmds: chunk.cmds }, send).then((results) =>
                offsetIndices(results, chunkOffsets[i]),
              ),
          );
          return perChunkResults.flat();
        },
      };
    },
  };
}
