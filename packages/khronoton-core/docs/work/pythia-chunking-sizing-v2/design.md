# `pythia-chunking-sizing-v2` design

Follow-on to the blocking `pythia-ttl-feasibility-floor` fix (0.37.2), covering the other five,
non-blocking asks from Pythia's 2026-12-28 v3.5.0 handoff: (a) byte-based chunking, (b) smart
413 handling, (c) error-body surfacing, (e) a 25,000-leg batch cap (+ the wave-orchestration
question), (f) client-side per-leg ttl validation.

## (c) Surface the server's error body — VERIFIED ALREADY SATISFIED, no code change

The handoff's own framing ("if the thrown error keeps only the status and a truncated body, the
adopter cannot act on it") describes a gap that does not exist in this package's current
`PythiaHttpError` (`src/blockchain/pythia.ts`): it already carries the full, untruncated parsed
response body on `.rawBody`, and the constructed `.message` embeds the full `safeStringify(rawBody)`
with no length limit anywhere in the file (confirmed via grep — no `.slice`/`.substring`/truncation
logic exists in `pythia.ts` at all). `.code` is already extracted and exposed per the existing
`§3`-driven design. This ask is most likely carried over defensively from context Pythia doesn't
have visibility into (this package's own prior `pythia-batch-seam` topic already built this). No
action needed; noted back in the reply rather than silently ignored.

## (a) + (b): byte-based chunking and smart 413 handling — one topic, same code path

Both live entirely inside `appendToBatch` (`src/blockchain/pythia.ts`) and `chunkPairs`.

**Byte-based chunking.** `chunkPairs` currently splits by COUNT only (`chunkSize`, default 1000).
A count cannot predict body size — the 2026-12-27 outage was exactly this: a count-based chunk
size tuned for one cmd-size assumption produced an oversized body under a different one. Add a
byte budget: accumulate each cmd's own serialized byte length (via `TextEncoder`, not
`.length`/char count — a Pact payload can contain non-ASCII strings, and the whole point is
getting bytes right) until the NEXT cmd would push the accumulated total over `maxChunkBytes`,
then flush. `chunkSize` stays as a secondary upper bound (a chunk never exceeds EITHER limit).
Default `maxChunkBytes = 4 * 1024 * 1024` (4 MiB — half of Pythia's 8 MiB `/append` ceiling, per
the handoff). A single cmd that alone exceeds the byte budget still goes out as its own
chunk-of-one (never dropped, never silently poisons a larger chunk) — if the server then
genuinely refuses it, that refusal surfaces exactly as every other refusal does (via (c), already
correct) rather than hanging or silently vanishing.

**413 handling.** Today, `appendToBatch`'s chunk loop has zero retry logic for ANY failure — a
413 propagates immediately, same as every other error. The ask is to add SMART recovery
specifically for 413 (deterministic — retrying the identical body changes nothing, which is
exactly what caused the 2026-12-27 outage's 1,494 repeated failures one layer up): on a 413 for
one chunk, split that chunk in half and attempt each half in its place; if a half-of-one chunk
(i.e. a single cmd) still 413s, stop halving and let the error propagate with the server's real
message (via the already-correct `PythiaHttpError`) — there is nothing smaller left to try. This
is naturally a recursive halve-until-either-success-or-size-one procedure, not literally "exactly
one retry" — the handoff's own wording ("halve the chunk and retry once") describes the common
case (one halving fixes an over-the-line chunk), and the recursive form is the only way to also
correctly describe its own stated terminal condition ("if a chunk of one still 413s, fail fast").
Every 400 (the whole family in §3 of the handoff) is explicitly deterministic too and must never
be blindly retried — this is already true today (no retry exists at all for 4xx), so no new
guard is needed there, only confirmed and noted.

**5xx / transport errors.** Not previously retried at all. The handoff asks for genuine blind
retry reserved for these (as opposed to 413/400, which are never blindly retried). Add a small,
bounded retry (e.g. up to 2 extra attempts with a short fixed/backoff delay) for a thrown
`PythiaHttpError` whose `.status` is `>= 500`, or for a plain network-failure `PythiaHttpError`
(`.status === 0`, today's own convention for `fetch` throwing). This is the one genuinely new
RESILIENCE behavior in this batch (not just a refusal/fail-fast correction) — scoped to
`appendToBatch`'s per-chunk call only, matching where the ask is made; `broadcast`/`openBatch`/
`finalizeBatch`/`getBatchStatus` keep today's zero-retry-except-401 behavior unless a later round
asks otherwise (their own failure semantics are already each individually reasoned about in
`runs-driver.ts`'s `submitBatchViaPythia`, and retrying there blindly risks double-delivery in
ways `appendToBatch`'s own idempotent-by-construction chunking does not).

## (e) 25,000-leg batch cap + the wave-orchestration question

**Build-time refusal — building regardless of the wave-ownership answer below**, per the
handoff's own explicit instruction ("please still take the build-time refusal... even if you
decline wave ownership"). New `PYTHIA_MAX_BATCH_ITEMS = 25_000` (`seams.ts`, same
constant/`Config` override pattern as `PYTHIA_BROADCAST_MAX_LEGS`/`Config.pythiaBroadcastMaxLegs`
— so `Config.pythiaMaxBatchItems?: number`). `submitBatchViaPythia` (`runs-driver.ts`) refuses
— at the point it would otherwise call `openBatch`, BEFORE any network call — to deliver a
survivor count over this limit, with a clear thrown/audited message naming the limit. Failing
locally beats a 413 after N round trips, per the handoff's own framing.

**Wave orchestration — DECLINED for now, documented as the host's responsibility**, taking the
handoff's own explicitly offered fallback (§2(e): "If you would rather not own wave
orchestration, say so plainly and we will document it as the adopter's job"). Reasoning:

- No registered planner in this package (`evictPlanner`/`injectPlanner`/`unstallPlanner`) has
  ever produced anywhere near 25,000 legs in one generation — the largest real, measured
  production fan-out discussed across this whole Pythia integration effort is `VaultRewardsEvictor`'s
  ~500-750. Building a full wave-orchestration mechanism now would be substantial, speculative
  infrastructure for a scale no current workload reaches.
- The mechanism itself is genuinely heavy to do correctly: "sign wave N+1 only once wave N has
  DRAINED" (`queued === 0 && placed === 0` via `getBatchStatus`, never a finalize 200) requires a
  NEW `getBatchStatus` call inside the hot per-tick submit path to decide whether to start a new
  wave — exactly the kind of external-poll-on-the-hot-path cost the earlier `pythia-batch-recovery`
  topic deliberately kept OFF that path (by making `reconcileExpiredBatchLegs` host-driven
  instead). Doing it properly needs its own design once a real need materializes, not a rushed
  addition alongside four smaller, independent asks.
- The refusal above ensures the failure mode this produces is LOUD and IMMEDIATE (a clear thrown
  error naming the limit, at build time) rather than silent and hours-later — which is exactly
  the risk the handoff itself says the refusal alone is meant to close even without the wave
  helper.

If a real planner ever needs to fan out past 25,000 legs in one generation, this is the point to
revisit — scoped here as a deliberate, reasoned deferral, not an oversight. Reply to Pythia
answers their Q2 with this decision and rationale directly.

## (f) Client-side per-leg ttl validation

Two of Pythia's three per-leg feasibility doors are, per the handoff's own framing, "accidental
cross-consumer denial-of-service vectors": a leg whose `meta.ttl`/`meta.creationTime` (inside the
signed `cmd` JSON string) aren't numeric, or whose expiry is beyond the chain ceiling, was immune
to Pythia's OWN feasibility check while still counting toward the backlog projection that refuses
every OTHER consumer sharing the gateway. Add a synchronous, pre-HTTP-call validator — same
discipline `validateReferenceTags` already establishes in this file — that, for every cmd in
`broadcast`/`appendToBatch`'s input: parses the cmd's own `cmd` JSON string, reads `.meta.ttl`/
`.meta.creationTime`, and throws a clear, specific error (naming the offending cmd's index and
what's wrong) when either is not `typeof number`, or when `creationTime + ttl` exceeds
`now + CHAINWEB_MAX_TTL_SECONDS` (mirroring Pythia's own `legs-expiry-too-far` door). A
millisecond-instead-of-seconds `creationTime` (the handoff's own named failure mode) is caught by
this same ceiling check as a natural consequence — a millisecond timestamp makes `creationTime +
ttl` astronomically large, failing the ceiling check — but the thrown message explicitly calls
out "this looks like milliseconds, not seconds" when the raw `creationTime` value is implausibly
large for a seconds-based Unix timestamp (above a generous threshold, e.g. year 2286 in seconds),
rather than only reporting the generic ceiling violation, since a specific, actionable message is
the entire point of this ask. A cmd this package did not itself build (an opaque `unknown`
passed in by whatever upstream constructed it) that fails to parse as JSON, or whose `.cmd`/
`.meta` shape is missing entirely, fails the SAME way a non-numeric ttl does — "unreadable" is
exactly the handoff's own named risk, not a different case needing different handling.

## Acceptance criteria

- [x] `appendToBatch` accumulates chunks by byte budget (`maxChunkBytes`, default 4 MiB, measured
      via `TextEncoder`, never `.length`), with `chunkSize` as a secondary, still-enforced upper
      bound.
- [x] A single cmd exceeding the byte budget alone still goes out as its own chunk, never dropped.
- [x] A 413 on one `appendToBatch` chunk halves it and retries; a 413 on a chunk of one propagates
      the server's real message immediately, no further retry.
- [x] A 5xx or network-failure `PythiaHttpError` from an `appendToBatch` chunk call is retried a
      small bounded number of times before propagating; a 400/413 is never blindly retried this way.
- [x] `submitBatchViaPythia` refuses, before any network call, to deliver a survivor count over
      `Config.pythiaMaxBatchItems ?? PYTHIA_MAX_BATCH_ITEMS` (25,000), with a clear message/audit.
- [x] `broadcast`/`appendToBatch` both validate every cmd's `meta.ttl`/`meta.creationTime` are
      numeric and within the chainweb ceiling BEFORE any HTTP call, with a specific millisecond-
      vs-seconds hint when that's plausibly the actual mistake.
- [x] Full suite green (1903/1903, run twice for stability), `tsc --noEmit` clean, `npm run build`
      clean. Independent adversarial review found zero issues across all 7 verification angles
      (chunk accumulation, halving recursion/termination, retry bounding, ttl validation ordering,
      batch-cap refusal placement, test vacuity, and a live re-run of tsc/vitest).
- [x] Reply to Pythia's three questions: (1) `chunkSize` becomes explicitly a secondary transport
      bound once byte-chunking lands — confirmed in the reply; (2) wave orchestration declined for
      now, with the rationale above; (3) `0.49` legs/sec is already injectable as of the prior
      `pythia-ttl-feasibility-floor` release, confirmed in the reply.

## Out of scope

- Wave orchestration itself (see rationale above) — revisit if a real planner ever needs it.
- Changing `broadcast`/`openBatch`/`finalizeBatch`/`getBatchStatus`'s own retry posture beyond
  what already exists (401 self-heal only) — the 5xx/network retry addition is scoped to
  `appendToBatch` specifically, per where the handoff raises it.
