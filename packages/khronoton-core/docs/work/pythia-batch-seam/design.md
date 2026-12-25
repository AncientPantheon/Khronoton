# Pythia batch-capability seam — Design

Topic 1 of 4 in `docs/work/pythia-batch-delivery/design.md`.

## Problem

Nothing in this package can speak Pythia's `broadcast`/`batch` REST surface today. Before
`runs-driver.ts` can route a large fan-out through it (topic 3), the capability needs to exist as
an independently testable seam addition — a host must be able to opt in, and a host that doesn't
must see no change at all.

## Approach

Extend the existing `ChainClient` interface (`server/seams.ts`) with five new **optional**
methods, following the exact precedent `preflightRead?`/`getBlockGasLimit?`/`pollRequestKeys?`
already set (optional capabilities a `ChainRuntime` may or may not provide):

```ts
broadcast?(cmds: unknown[], referenceTags?: Array<string | null | undefined>): Promise<void>;
openBatch?(chainId?: string): Promise<{ batchId: string; chainId: string }>;
appendToBatch?(
  batchId: string,
  cmds: unknown[],
  referenceTags?: Array<string | null | undefined>,
): Promise<void>;
finalizeBatch?(batchId: string, totalExpected: number): Promise<{ total: number }>;
getBatchStatus?(batchId: string): Promise<PythiaBatchStatus>;
```

`PythiaBatchStatus` mirrors the handoff's own example shape exactly: `{ batchId, chainId, total,
finalized, queued, placed, mined, expiredUndelivered: Array<{ index, referenceTag? }> }`.

**Unlike `preflightRead`/`getBlockGasLimit`/`pollRequestKeys`, none of these five degrade
silently on failure.** Those three are optimizations over an otherwise-correct fallback (a stale
gas ceiling, "still pending"); broadcast/batch *are* the delivery mechanism, and the entire point
of this handoff is "Pythia will tell you what it could not deliver, but only if you ask" — a
method that swallowed its own failure would recreate exactly the silent-fire-and-forget problem
being fixed. Every one of the five throws on a non-2xx response or a network failure; the caller
(topic 3's routing logic) is responsible for structured handling, matching how `submit`/`listen`
already behave today.

**New adapter, not a change to `stoachain.ts`:** `src/blockchain/pythia.ts` exports
`withPythiaBatching(runtime: ChainRuntime, config: PythiaConfig): ChainRuntime` — a decorator
that wraps any existing `ChainRuntime` (typically the output of `createStoachainRuntime`),
intercepting `createClient` to spread the five new methods onto whatever client the underlying
runtime returns. A host composes them: `withPythiaBatching(await createStoachainRuntime(cfg),
pythiaCfg)`. This keeps `stoachain.ts` (a chainweb-node client) and Pythia (a delivery-fleet
gateway, a structurally different service with its own base URL/auth) cleanly separate, and
keeps the capability trivially omittable — a host that doesn't call `withPythiaBatching` gets a
runtime with no batch methods at all, so topic 3's capability check (`client.openBatch !==
undefined`) naturally falls back to today's behavior with zero conditional logic duplicated.

```ts
export interface PythiaConfig {
  /** Pythia's own base URL — a distinct service from the chainweb node. */
  baseUrl: string;
  /** Sent as `x-pythia-key` on every call, including the GET status poll. */
  apiKey: string;
  /** Max cmds per `appendToBatch` HTTP chunk. Default 1000 (the handoff's own recommended
   *  round number — no byte-level measurement, since ~400-500B/cmd leaves ample margin under
   *  the 1MB cap even at 1000). */
  chunkSize?: number;
}
```

`appendToBatch` owns chunking internally: given an arbitrarily large `cmds`/`referenceTags` pair,
it slices into `chunkSize`-sized groups and issues sequential POSTs against the same `batchId`,
resolving only once every chunk has been accepted. A caller never reimplements chunking.

**`referenceTag` validation is client-side and fails before any HTTP call**, not deferred to
Pythia's own 400: every element of a supplied `referenceTags` array must be a `string`, or
`null`/`undefined` to leave that cmd untagged, and the array's length must equal `cmds.length`
when present. A number, boolean, or object throws a new `PythiaReferenceTagError` synchronously
— closing the exact two pre-3.3.15/post-3.3.15 failure modes the handoff calls out (opaque 500,
silently-wrong numeric storage) at the earliest possible point, before a single byte goes over
the wire. This applies identically to `broadcast` and `appendToBatch`, the only two methods that
accept `referenceTags`.

## Acceptance criteria

- [ ] `ChainClient` gains the five new optional methods; every existing `ChainClient` type/mock
      in the codebase continues to typecheck with zero changes (optional = non-breaking).
- [ ] `withPythiaBatching(runtime, config)` returns a `ChainRuntime` whose `createClient(url)`
      result has the five new methods alongside every method the wrapped runtime's own
      `createClient(url)` already returned, unchanged.
- [ ] Every one of the five methods sends `x-pythia-key: <config.apiKey>` on every request,
      including `getBatchStatus`'s GET.
- [ ] `appendToBatch` with more than `chunkSize` cmds issues multiple sequential POSTs to the
      same `batchId`, each under the configured chunk size, and resolves only once all chunks
      succeed; a failure on any chunk rejects the whole call (no partial-success swallowing).
- [ ] A `referenceTags` array containing a number, boolean, or object — or one whose length
      differs from `cmds.length` — throws `PythiaReferenceTagError` before any `fetch` call, for
      both `broadcast` and `appendToBatch`.
- [ ] A 401 (missing/invalid key) or any other non-2xx response from any of the five endpoints
      rejects the call with the response's error body surfaced, never silently degrades.
- [ ] `getBatchStatus`'s resolved shape matches the handoff's documented fields exactly
      (`batchId, chainId, total, finalized, queued, placed, mined, expiredUndelivered[]`).

## Out of scope

- Any `runs-driver.ts`/store wiring — topics 2-4. This topic produces an inert-until-composed
  capability only.
- Byte-precise chunk sizing (measuring actual JSON payload size against the 1MB cap) — the
  handoff's own round-number heuristic (~1000 cmds) is adopted directly; revisit only if a real
  payload is ever observed to approach the cap at that count.
- Retry/backoff on a failed chunk — surfacing the failure (per the "throw, don't swallow"
  principle above) is this topic's job; deciding whether/how to retry is topic 3's (the routing
  layer that has the context of what a failed append means for the run).

## Corrections — Pythia's verification spec (v3.3.16) + addendum, 2026-12-25

A later, more precise verification document from Pythia (not a migration guide — a byte-exact
spec with source citations) revealed this topic's original design under-specified `broadcast` in
a way that mattered for correctness, not just completeness. Three corrections, applied directly
to the already-"shipped" (but never published — nothing in this project had been released yet)
topic 1 work rather than deferred to a later topic, since topic 3 depends on the seam shape being
right:

1. **`broadcast` returns a rich result, not `void`.** The real response is `{ chainId,
   requestKeys (index-aligned, MAY contain `null`), excludedByGas, perSource }` — broadcast is
   SYNCHRONOUS and tells the caller immediately which cmds reached a node, unlike the batch
   lifecycle (which never returns per-cmd keys at all). A `null` at an index means that cmd's
   shard failed everywhere it reached; an index in `excludedByGas` means it was never offered to
   any target because its declared `meta.gasLimit` exceeded every reachable target's own. The
   original `Promise<void>` signature actively hid this — any caller would have had no way to
   know a 200 response didn't mean every cmd was delivered. `PythiaBroadcastResult` is now a
   named, exported type in `seams.ts`, and `withPythiaBatching`'s `broadcast` implementation
   parses and returns the real JSON body instead of discarding it.
2. **Structured errors, not bare strings.** `PythiaHttpError` (status, optional `code`, raw body)
   replaces the original generic `Error` throws, matching the spec's own explicit instruction
   ("branch on HTTP status + the `code` field, never on the message text") — Pythia's own errors
   carry a stable `code` discriminator (`pythia_validation`/`pythia_unsupported_chain`/
   `pythia_upstream`/`pythia_pool_exhausted`/`pythia_no_broadcast_target`); a forwarded node error
   or a 401/413 carries none, and `code` is `undefined` in exactly those cases — never guessed at.
3. **Retry-once on the self-healable 401, via a pluggable `refreshApiKey` hook.** The spec
   distinguishes two 401 bodies by exact string: `"a valid connector API key is required"` (no
   key presented — a configuration error, never retried) vs. `"invalid or expired connector
   key"` (the one case a refreshable key source should self-heal from). Minting a fresh key is a
   host-owned secret-management concern this adapter has no business owning — so `PythiaConfig`
   gained an optional `refreshApiKey?: () => Promise<string>` callback; `withPythiaBatching`
   calls it at most once per request, only on that exact string, and the returned key persists
   across every subsequent call this `withPythiaBatching` instance makes (not just the one
   retried call) via a small internal mutable key-holder shared across every `createClient(url)`
   invocation.

Everything else in this topic's original design was independently reverified against the new
spec and found already correct: the 1000-cmd chunk default, the string/null/undefined
`referenceTags` validation rule, the `x-pythia-key`-on-every-call (including the status GET)
requirement, and the 172,800s/15,000ms constants used by topic 3's TTL work.
