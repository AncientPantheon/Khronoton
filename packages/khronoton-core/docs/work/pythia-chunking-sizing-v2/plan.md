# Plan: `pythia-chunking-sizing-v2`

Full design: `docs/work/pythia-chunking-sizing-v2/design.md`. One wave, two tasks — disjoint
files, safe to run in parallel.

## Wave 1

### T1 — byte-based chunking, smart 413 handling, 5xx retry, and per-leg ttl validation

- **Files:** `src/blockchain/pythia.ts`, `src/blockchain/pythia.test.ts`
- **What**, in order (read the whole existing file first — `chunkPairs`, `validateReferenceTags`,
  `pythiaRequest`, `appendToBatch`'s current chunk loop — before touching anything; every new
  piece below composes with what already exists, none of it is a rewrite from scratch):

  **(1) Byte-based chunking.** Change `chunkPairs<T>(cmds, referenceTags, chunkSize)`'s signature
  to `chunkPairs<T>(cmds, referenceTags, options: { chunkSize: number; maxChunkBytes: number;
  measureBytes: (cmd: T) => number })` — `measureBytes` is injected rather than hardcoded inside
  `chunkPairs` itself so this pure function stays dependency-free and testable with simple fake
  sizes, not real JSON-serialization overhead in every test. Accumulate cmds into the current
  chunk while `currentBytes + measureBytes(nextCmd) <= maxChunkBytes AND chunk.length <
  chunkSize`; flush and start a new chunk otherwise. A single cmd whose own size alone exceeds
  `maxChunkBytes` still becomes its own chunk-of-one (never dropped, never skipped) — the
  accumulation loop must handle "first cmd in an empty chunk always gets added, even if it alone
  blows the budget" as an explicit case, not an incidental one. `chunkSize <= 0` keeps today's
  existing synchronous throw (same message, same guard) — add the equivalent guard for
  `maxChunkBytes <= 0`.

  Update every call site (`appendToBatch`, below) to pass real options instead of a bare number.
  `withPythiaBatching`'s own `PythiaConfig` gains `maxChunkBytes?: number` (doc comment matching
  the existing `chunkSize` doc's style exactly — default `4 * 1024 * 1024`, "half of Pythia's
  8 MiB `/append` ceiling, per the v3.5.0 handoff"). The real `measureBytes` passed from
  `appendToBatch` must use `new TextEncoder().encode(JSON.stringify(cmd)).length` — BYTE length,
  never `.length`/string character count (a Pact payload can contain non-ASCII; this is the exact
  class of bug the handoff's own outage traces to).

  Tests for `chunkPairs` (read the EXISTING `chunkPairs` tests in `pythia.test.ts` first and
  extend that same describe block — don't create a parallel one): (a) cmds that fit comfortably
  under both limits produce one chunk; (b) cmds whose cumulative byte size would exceed
  `maxChunkBytes` mid-way split into two chunks at the right boundary (use a fake `measureBytes`
  returning a fixed size per cmd so the math is exact and readable, not real JSON sizes); (c) a
  SINGLE cmd whose own size alone exceeds `maxChunkBytes` still produces a chunk of exactly that
  one cmd (not zero chunks, not an infinite loop, not silently dropped) — this is the single most
  important new case, give it its own explicit assertion on the chunk's contents; (d) `chunkSize`
  still acts as a secondary bound even when bytes would allow more per chunk (e.g. `chunkSize: 2`
  with a `maxChunkBytes` large enough to fit 5 cmds — asserts chunks of at most 2); (e)
  `maxChunkBytes <= 0` throws synchronously, matching the existing `chunkSize <= 0` guard's exact
  style; (f) `referenceTags` stays correctly sliced in lockstep with the new byte-aware chunk
  boundaries (reuse the existing referenceTags-slicing assertions, just against the new chunking
  logic).

  **(2) Smart 413 handling in `appendToBatch`.** Today's chunk loop (`for (const chunk of
  chunks) { await pythiaRequest(...) }`) has zero retry for any failure. Add: catch a thrown
  `PythiaHttpError` from one chunk's `pythiaRequest` call; if `.status === 413` AND the failing
  chunk has more than 1 cmd, split THAT chunk into two halves (by cmd count, straightforward
  `Math.ceil(length/2)` split — this does not need to re-measure bytes, it is a pure count-based
  bisection of an already-byte-sized chunk) and recursively attempt each half in its place
  (sequentially — never both halves concurrently); if the failing chunk already has exactly 1
  cmd, re-throw the original `PythiaHttpError` immediately (nothing smaller to try, surface the
  server's real message via the error's own existing `.message`/`.rawBody`, already correct — no
  change needed to `PythiaHttpError` itself for this). Extract this into a small named helper
  (e.g. `appendChunkWithRetry`) rather than inlining recursion into the main loop, so it's
  independently readable and testable.

  Tests: (g) a chunk that 413s once, then its two halves both succeed — assert exactly 3 total
  `appendToBatch`-level HTTP calls happened (1 failed + 2 half-size succeeded), and that the
  TOTAL cmds across the two successful halves equals the original failing chunk's cmd count
  exactly (no cmd lost or duplicated); (h) a chunk of exactly 1 cmd that 413s: assert the thrown
  error IS the original `PythiaHttpError` (status 413), with no further HTTP call attempted after
  it; (i) a chunk that 413s, is halved, and ONE half ALSO 413s with more than 1 cmd in it: assert
  that half halves AGAIN (recursion genuinely cascades, not just one level) and both
  quarter-chunks are attempted.

  **(3) 5xx / network-error retry in `appendToBatch`.** For a `PythiaHttpError` with `.status >=
  500` OR `.status === 0` (the existing network-failure convention, confirmed by reading
  `pythiaRequest`'s own `doFetch` catch block), retry the SAME chunk up to 2 additional times
  (3 attempts total) with a short delay between attempts (e.g. a fixed short delay is fine — this
  is not latency-sensitive test territory, just don't busy-loop with zero delay). A 400/413 must
  NEVER enter this retry path (413 has its own halving path above; every other 400 in the
  handoff's §3 is explicitly deterministic and must fail immediately, unchanged from today).
  After exhausting retries, propagate the final `PythiaHttpError` unchanged.

  Tests: (j) a chunk whose first 2 attempts reject with a 500 `PythiaHttpError` and the 3rd
  succeeds: assert exactly 3 calls, and that `appendToBatch` itself resolves normally (no thrown
  error reaches the caller); (k) a chunk that 500s on all 3 attempts: assert exactly 3 calls and
  that the final `PythiaHttpError` (status 500) propagates out of `appendToBatch`; (l) a chunk
  that 400s (any `pythia_validation` code) is NEVER retried — exactly 1 call, error propagates
  immediately, confirming this path is untouched by the new 500/network retry logic.

  **(4) Client-side per-leg ttl validation.** New exported function, e.g.
  `validateLegTtl(cmds: unknown[]): void` (same "throws synchronously before any HTTP call"
  contract as `validateReferenceTags`, called from the SAME two call sites —
  `broadcast`/`appendToBatch` — in the SAME place, right alongside the existing
  `validateReferenceTags(cmds, referenceTags)` call). For each cmd at index `i`: if the cmd is not
  shaped `{ cmd: string, ... }` (the real signed-envelope shape per the earlier verification
  spec — `hash`/`sigs`/`cmd`), or `cmd.cmd` does not `JSON.parse` to an object with a `.meta`
  object, throw a new `PythiaLegTtlError` naming index `i` and "cmd is not a readable signed
  envelope" (mirrors Pythia's own "unreadable ttl" framing — unreadable is unreadable, regardless
  of why). Otherwise read `meta.creationTime`/`meta.ttl`; if either is not `typeof "number"`,
  throw naming the index, the field, and its actual `typeof`/value. If both are numbers, compute
  `creationTime + ttl` and compare against `Date.now() / 1000 + CHAINWEB_MAX_TTL_SECONDS_LOCAL`
  (import `CHAINWEB_MAX_TTL_SECONDS` from `../server/pure/fanout-ttl.js` — do NOT redefine the
  constant in this file) — if the expiry exceeds that, throw naming the index and the computed
  expiry vs. the ceiling. Within that same check, if `creationTime` itself is implausibly large
  for a seconds-based Unix timestamp (e.g. `> 10_000_000_000`, ~year 2286 in seconds — a clean,
  generous threshold distinguishing seconds from milliseconds), make the thrown message
  EXPLICITLY say "creationTime looks like milliseconds, not seconds" in addition to the ceiling
  violation, rather than only the generic ceiling message — this is the ask's own named, specific
  failure mode and deserves a message that says so directly.

  Tests (new `describe("validateLegTtl", ...)` block, matching `validateReferenceTags`'s own
  test style exactly — build realistic fake signed-envelope cmds, don't just pass bare objects):
  (m) a well-formed cmd with numeric `creationTime`/`ttl` well within the ceiling passes (no
  throw); (n) `meta.ttl` as the STRING `"3600"` throws, message names the index and the string
  value; (o) `meta.creationTime` as a plausible MILLISECONDS value (e.g. `Date.now()` itself, no
  conversion) throws with the specific "looks like milliseconds" wording; (p) a numeric
  `creationTime`/`ttl` pair whose sum is just past `now + CHAINWEB_MAX_TTL_SECONDS` throws with
  the ceiling-violation message (and a `creationTime` that is NOT implausibly large for this
  case, so it does NOT also trigger the milliseconds-specific wording — keep the two failure
  modes distinguishable in the tests); (q) a cmd whose `.cmd` field isn't valid JSON throws,
  naming the index; (r) an array of multiple cmds where only the SECOND one is invalid: the
  thrown error names index `1`, not `0`; (s) `broadcast`/`appendToBatch` both call this validator
  BEFORE any `fetch` — reuse the exact style of the existing "`validateReferenceTags` runs before
  any fetch" tests, just for this new validator.

  Done when: `npx vitest run src/blockchain/pythia.test.ts` passes with every pre-existing test
  either unmodified or updated ONLY where the `chunkPairs`/`appendToBatch` signature changes force
  an update (e.g. existing calls to `chunkPairs` with a bare `chunkSize` number need updating to
  the new options-object shape — do this update directly, it's mechanical, not a behavior change)
  plus all new cases (a)-(s); `npx tsc --noEmit` passes with zero errors.

### T2 — `PYTHIA_MAX_BATCH_ITEMS` + build-time batch-size refusal

- **Files:** `src/server/seams.ts`, `src/server/seams.test.ts`, `src/server/runs-driver.ts`,
  `src/server/runs-driver.test.ts`
- **What:**

  In `seams.ts`, directly below `PYTHIA_BROADCAST_MAX_LEGS` (read its own doc comment first and
  match its exact style): `export const PYTHIA_MAX_BATCH_ITEMS = 25_000;` with a doc comment
  explaining it's Pythia's own hard per-batch item cap (v3.5.0 handoff §2(e)), and that exceeding
  it is refused at `append`/`finalize` with a 413. Add `pythiaMaxBatchItems?: number` to the
  `Config` interface (same placement/style as `pythiaBroadcastMaxLegs`), with a doc comment
  cross-referencing the new constant.

  In `runs-driver.ts`'s `submitBatchViaPythia`, right after `survivors.length === 0` returns
  `false` (read the surrounding function in full first — this sits between the per-leg
  build/sign loop and PHASE 1 delivery) and BEFORE any delivery call (`broadcast`/`openBatch`) is
  ever made: resolve `maxBatchItems = Math.max(1, ctx.config?.pythiaMaxBatchItems ??
  PYTHIA_MAX_BATCH_ITEMS)`; if `survivors.length > maxBatchItems`, release EVERY survivor's claim
  (same `releaseLegClaim` call already used elsewhere in this function for a delivery-phase
  failure — mirror that exact pattern, including the per-leg `auditSubmitFailed` call with a
  clear message naming the actual count and the limit) and return `false` — no `openBatch`/
  `broadcast` call is ever attempted. This must fire regardless of whether the survivor count
  would have routed to `broadcast` or the batch lifecycle (i.e. check this BEFORE the existing
  `survivors.length <= broadcastMaxLegs` branch, not inside the batch-lifecycle branch only —
  though in practice `PYTHIA_MAX_BATCH_ITEMS` (25,000) is always far above
  `PYTHIA_BROADCAST_MAX_LEGS` (50), so this will only ever actually fire for the batch-lifecycle
  path; check it first anyway so the ordering is correct by construction, not by today's specific
  constant values).

  Tests: in `seams.test.ts`, a trivial existence/value check for the new constant (matching
  whatever minimal pattern `PYTHIA_BROADCAST_MAX_LEGS` itself has, if any — if that constant has
  no dedicated test, this one doesn't need one beyond what `runs-driver.test.ts` exercises
  end-to-end). In `runs-driver.test.ts`, extend the existing Pythia-routing describe block (read
  its cases (a)-(k) first): a NEW case with survivors over the limit (use a small override via
  `ctx.config.pythiaMaxBatchItems` rather than actually constructing 25,001 real legs/fixtures —
  e.g. set `pythiaMaxBatchItems: 3` and seed 4 survivors) asserting: `client.openBatch`/
  `client.broadcast` are NEVER called, every survivor's leg ends up back `pending` with
  `claimed_at` cleared (read the rows back to confirm, matching this file's own existing fencing-
  proof style), and `ctx.onAudit` was called once per survivor with a message naming both the
  actual count and the configured limit.

  Done when: `npx vitest run src/server/seams.test.ts src/server/runs-driver.test.ts` passes with
  every pre-existing test unmodified plus the new case; `npx tsc --noEmit` passes with zero
  errors.

## Final verification (after both tasks land)

Full suite (`npx vitest run`, no path filter) green, run TWICE for stability; `npm run build`
succeeds.
