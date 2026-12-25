# Pythia batch routing — Design

Topic 3 of 4 in `docs/work/pythia-batch-delivery/design.md`. Proceeding directly to planning
after this doc per the user's standing direction to continue through all four topics — flagging
one real judgment call below (the TTL formula change) prominently rather than burying it, since
it affects every evict fan-out, not just Pythia-routed ones.

## Problem

Topics 1-2 built the capability (optional `ChainClient` batch methods) and the storage
(`batch_id`/`reference_tag` columns) but wired nothing into `runs-driver.ts`. Three real gaps
remain before a step's fan-out can actually route through Pythia:

1. **TTL is undersized for Pythia-mediated delivery.** `pure/fanout-ttl.ts`'s
   `estimateFanoutTtlSeconds` models only chain-side mining throughput (gas/block ÷ block time).
   The handoff's §9 reveals a DIFFERENT, larger bottleneck: Pythia's own filler drains custody
   at one HTTP request per transaction, sequentially, on a 15-second cycle — a property of
   Pythia's delivery mechanism, not something batching our *appends* fixes (batching reduces
   our own request count to Pythia; it does not speed up Pythia's own filler). For legCount
   large enough — and `EVICT_HEAVY_LEG_GAS=85_000`/`CHAIN_GAS_PER_SECOND` makes this true for
   essentially any nonzero legCount — 15s/leg is the real binding constraint, not the existing
   gas-throughput model. A 750-leg batch's existing formula estimates ~32 minutes; Pythia's own
   documented worst case is ~3.1 hours. Shipping routing without fixing this would recreate the
   exact silent-expiry failure this whole effort exists to prevent.
2. **No way to get a signed transaction without submitting it.** `executor.ts`'s
   `submitTransaction` builds, preflights, signs, AND submits as one sequence — necessary for
   the existing single-leg path, but Pythia's `broadcast`/`appendToBatch` need already-signed
   commands handed to them directly, never routed through `client.submit`.
3. **No reference tag exists on any leg yet.** Topic 2 built the column; nothing populates it.

## Approach

### 1. TTL: widen the formula's floor, not add a runtime branch

Since a too-long `ttl` is harmless (the module's own existing doc comment: "costs nothing") and
we don't know at *plan* time whether a given run will end up Pythia-routed (that's a *runtime*
decision made later, based on leg count and whatever `ChainClient` the host happens to have
configured), the simplest and lowest-risk fix is a **plan-time-only** formula widening: add a
new `secondsPerLegDeliveryFloor` option (default `PYTHIA_DELIVERY_FLOOR_SECONDS_PER_LEG = 15`,
a new exported constant in `fanout-ttl.ts`, documented as Pythia's own stated worst case) and
take the max of the existing gas-throughput estimate and `legCount *
secondsPerLegDeliveryFloor`, before the existing floor/cap clamps. No runtime override, no
executor.ts involvement for this part — `evict.ts`'s existing call site needs zero changes
beyond picking up the new (safe, higher) default. Checked against the chain's hard ceiling:
10,000 legs (a node's whole per-chain mempool capacity, per the handoff's §9) × 15s = 150,000s,
comfortably under `CHAINWEB_MAX_TTL_SECONDS - TTL_SAFETY_MARGIN_SECONDS` (169,200s) — the formula
stays valid even at that extreme.

### 2. Extract a build-and-sign step from `executor.ts`, reused by both paths

`submitTransaction` (module-private) is split at the exact point it already computes `signed`
and `derivedRequestKey` (today's comment: "The request key is the DETERMINISTIC hash of the
signed command... derive it... UP FRONT" — this is the existing proof that local computation,
without any network round-trip, is already how this codebase gets a request key). Everything
before that point (unsigned build → preflight/AUTO-gas calibration → sign) becomes a new
module-private `buildAndSignTransaction(ctx, definition, signers, client, ceiling)`, returning
the SAME failure shape `submitTransaction` already returns early with on preflight/ceiling
failure, or `{ ok: true, signed, derivedRequestKey, chainId, networkId }` on success.
`submitTransaction` itself shrinks to: call it, return early on failure (unchanged), otherwise do
exactly what it does today (`client.submit(signed)` + the existing 504-recovery branch) —
**zero behavioral change**, verified by keeping every existing `executor.test.ts` case green
with no edits.

Two NEW functions get exported for `runs-driver.ts`'s use, keeping every detail of HOW a
`ChainClient` gets created and configured entirely inside `executor.ts` (preserving the existing
architecture boundary — `runs-driver.ts` has never known this, and still won't):

- `buildAndSignForDelivery(definition, ctx)` — does what `runSubmit` does to set up (derive
  signers via `effectiveSigners`, create the client, resolve the gas ceiling), calls
  `buildAndSignTransaction`, and returns its result UNCHANGED, plus the resolved `client` itself
  (so the caller can read `client.broadcast`/`client.openBatch` — `ChainClient` is already a
  public type, so handing one back is not a new internals leak). Never throws, matching `submit`
  mode's own F-002 "never throws" contract — returns `{ ok: false, ... }` the same way.
- `hasPythiaBatchCapability(ctx, chainId)` — creates a client for that chain the same way and
  returns whether `openBatch`/`broadcast` exist on it. Lets `runs-driver.ts` ask a yes/no
  question before deciding how to route a step's fan-out, without ever constructing a client
  itself.

### 3. Reference tags: generated once, at leg-creation time, planner-fanout path only

`runs-driver.ts` has exactly two `insertRunLeg` call sites (confirmed via the topic-2 review's
own grep): the `mode:'planner'` fan-out path (`legs.forEach`, can have any leg count) and the
`mode:'single'` path (always exactly one leg, `legIndex: 0`, never eligible for
broadcast/batch regardless of anything else). Only the fan-out call site gains a generated
`referenceTag`, built from data already in scope there (`run.codex_cronoton_id`, `run.id`, the
leg's own index): `cronoton-${run.codex_cronoton_id}-run-${run.id}-tx-${startLegIndex + i}`. The
single-leg call site is untouched — tagging a leg that can never go through Pythia's batch
surface adds nothing.

### 4. The actual routing, inside the existing bounded-concurrency batch point

`runs-driver.ts:991-1006`'s existing loop already collapses a maximal contiguous run of
`submit-leg` actions before deciding how to execute them (0.35.0's bounded-concurrency fix).
This is the one place routing needs to plug in: before calling `runWithBoundedConcurrency`,
check `hasPythiaBatchCapability` for this batch's chain and the batch's size against the
handoff's own thresholds (1 / 2-50 / 50+):

- **1 leg, or capability absent:** unchanged — today's bounded-concurrency path (which degrades
  gracefully to "pool of 1" for a single leg anyway).
- **2-50 legs, capability present:** for each leg, claim it (`claimLegForSubmit`, unchanged),
  then `buildAndSignForDelivery` it (SEQUENTIALLY — see "Out of scope" below for why this isn't
  itself bounded-concurrent in this topic). A leg whose build/sign fails releases its own claim
  immediately (`releaseLegClaim`) and is excluded, exactly mirroring `handleSubmitLeg`'s existing
  single-leg failure posture — this never blocks the rest of the batch. Every successfully-built
  leg's `{signed, derivedRequestKey, referenceTag}` is collected; one `client.broadcast(cmds,
  referenceTags)` call delivers all of them. On success, every included leg gets
  `markLegSubmitted(legId, { requestKey: derivedRequestKey, chainId, claimedAt }, dep)` — exactly
  the same call `handleSubmitLeg` makes after a successful `client.submit()`, just never having
  called `client.submit()` at all. On failure, every included leg's claim is released instead
  (`releaseLegClaim`), leaving them `pending` for a later pass — no different from today's
  per-leg submit-failure posture, just applied to the whole collected set at once.
- **50+ legs, capability present:** same claim-then-build-and-sign loop, then
  `client.openBatch(chainId)` → `client.appendToBatch(batchId, cmds, referenceTags)` (chunking is
  already the adapter's own job, topic 1) → `client.finalizeBatch(batchId, cmds.length)`. On
  success, every included leg gets `markLegSubmitted` (as above) AND `setLegBatchId(legId,
  batchId, dep)` — the only difference from the broadcast case. On failure at ANY stage
  (open/append/finalize), release every claimed leg's claim, same as the broadcast failure path.

## Acceptance criteria

- [ ] `estimateFanoutTtlSeconds` with a large `legCount` and the new default
      `PYTHIA_DELIVERY_FLOOR_SECONDS_PER_LEG=15` returns a value at least `legCount * 15`
      (before the existing cap), strictly greater than what the pre-existing gas-throughput-only
      formula alone would have produced for any `legCount` large enough to matter; a tiny
      `legCount` (e.g. 1) is unaffected (the existing `baseTtlSeconds` floor still dominates).
- [ ] `submitTransaction`'s existing behavior is BYTE-IDENTICAL after the extraction — every
      existing `executor.test.ts` case passes with zero edits to that test file.
- [ ] `buildAndSignForDelivery` returns a signed command and a locally-derived request key
      without ever calling `client.submit`, for both AUTO-gas and MANUAL-gas definitions; it
      returns a structured failure (never throws) on a preflight failure or an over-ceiling gas
      read, matching `submit` mode's existing failure shape.
- [ ] `hasPythiaBatchCapability` returns `true` only when the resolved client actually has
      `openBatch`/`broadcast`, `false` for a plain (non-Pythia) client, without ever throwing.
- [ ] A planner-fanout leg's `reference_tag` is populated at creation time in the exact format
      above; a `mode:'single'` step's one leg is unaffected (still `NULL`).
- [ ] A step with 1 pending leg, or whose `ChainClient` lacks Pythia capability, submits exactly
      as it does today — zero `broadcast`/`openBatch` calls, confirmed via a spy/mock.
- [ ] A step with 2-50 pending legs and a Pythia-capable client issues exactly ONE `broadcast`
      call carrying every leg's signed command and reference tag, and on success every leg is
      marked `submitted` with its own locally-derived request key — never a per-leg `submit`
      call.
- [ ] A step with 51+ pending legs and a Pythia-capable client issues `openBatch` once,
      `appendToBatch` (however many chunks the adapter needs — opaque to this topic),
      `finalizeBatch` once, and on success every leg is marked `submitted` AND carries the
      resulting `batch_id`.
- [ ] A leg whose build/sign fails is excluded from the batch/broadcast call and its claim is
      released, never blocking or failing the other legs in the same batch.
- [ ] A `broadcast`/`openBatch`/`appendToBatch`/`finalizeBatch` call that throws releases every
      claimed leg in that attempt's claim, leaving them `pending` for a later pass — never marks
      any of them `submitted`.

## Out of scope

- **Bounded-concurrency for the build-and-sign step itself.** Building+signing N legs
  sequentially before a batch/broadcast call is slower than it could be with its own concurrency
  pool, but this topic's goal is reducing HTTP calls TO PYTHIA, not speeding up local
  build/sign/preflight work — a legitimate future optimization, not required to ship this.
- **Interpreting `expiredUndelivered` or polling `getBatchStatus` at all.** Topic 4's job
  entirely — this topic only gets legs INTO Pythia's custody and marks them `submitted`;
  confirming them (or discovering they expired) stays on the existing `pollRequestKeys` path
  plus topic 4's new recovery logic.
- **Multi-chain batches.** A step's legs are assumed to share one `chainId` (true for every
  planner today — evict's own design note: "every leg lands on chain 0"). A step whose legs
  somehow spanned multiple chains would need per-chain batches, not handled here.

## Review findings and corrections, 2026-12-25

A thorough adversarial review of `submitBatchViaPythia` (run after all four of this topic's tasks
landed) found one CONFIRMED CRITICAL finding and two MEDIUM findings — independently verified via
a security lens, a conventions lens, and a dedicated validator sub-agent, all converging on the
same root cause for the critical one. All three are fixed; the critical fix's test is verified
non-vacuous via revert-and-reproduce (see below).

**CRITICAL — a post-delivery bookkeeping failure released ALREADY-DELIVERED legs' claims,
risking real double-submission.** The original `submitBatchViaPythia` wrapped BOTH the delivery
call (`broadcast`/the batch lifecycle) AND the subsequent `markLegSubmitted`/`setLegBatchId`
bookkeeping loop in one `try`/`catch`. `markLegSubmitted` throws `LegAlreadySubmittedError`
whenever its fenced conditional `UPDATE` matches zero rows — a real, already-documented
possibility elsewhere in this file (a concurrent `driveRunOnce` caller, or the stale-claim-lease
sweep, racing the exact same leg's claim). If that throw happened on survivor N's bookkeeping
AFTER delivery had already genuinely succeeded for the whole batch, the one `catch` released
EVERY survivor's claim — including ones already delivered by the single successful
`broadcast`/`finalizeBatch` call moments earlier. A later pass would then rebuild (fresh
`creationTime`/`gasPrice`, per `buildTransaction`'s own doc) and redeliver those legs: a genuine
second real on-chain transaction for work that had already landed.

**Fix:** delivery and bookkeeping are now two separate phases with different failure semantics.
Phase 1 (the delivery call itself) is unchanged — a failure there means nothing was delivered at
all, and releasing every survivor's claim is correct. Phase 2 (recording the outcome locally)
never again releases a claim wholesale: `broadcast`'s own per-cmd signal (`requestKeys[i] ===
null` or `excludedByGas`) is the only thing that legitimately releases an individual leg's claim
in phase 2, because that specifically means Pythia itself never delivered that one cmd. Every
OTHER survivor's own `markLegSubmitted` failure is caught per-leg, audited, and its claim is
deliberately left in place — mirroring `handleSubmitLeg`'s own existing precedent of never
releasing a claim after a successful submit — and does not stop the loop from correctly recording
every other survivor.

Verified non-vacuous: reverted just the phase separation (merging phase 2 back into phase 1's
single try/catch, removing the inner per-leg catch) and confirmed the new regression test
genuinely fails against that reverted code — the two already-delivered survivors wrongly end up
`pending` again, exactly reproducing the bug — then restored the fix and confirmed all tests pass
again.

**MEDIUM — the delivery-failure audit event mislabeled its target.** The original catch block
emitted one event with `targetKind: "codex_cronoton_run_leg"` but `targetId: run.id` — a value
that is never a leg's id, breaking the `(targetKind, targetId)` pairing every other audit event in
this file (including this same function's own `auditSubmitFailed` helper, used elsewhere in the
same function) relies on. Fixed: one `auditSubmitFailed` call per survivor, correctly paired.

**MEDIUM — the `50`-leg broadcast/batch threshold was a bare, undocumented, unconfigurable magic
number**, unlike every other tunable in this package (`CLAIM_LEASE_MS`, `DEFAULT_SUBMIT_CONCURRENCY`,
etc.), which all get a named exported constant plus a matching optional `Config` field. Fixed:
`PYTHIA_BROADCAST_MAX_LEGS = 50` in `seams.ts`, with `Config.pythiaBroadcastMaxLegs?: number` as
an override, both barrel-exported.

## Corrections — Pythia's verification spec (v3.3.16) + addendum, 2026-12-25

Beyond the review findings above, Pythia's later verification spec (and its addendum on lane
choice and dependent transactions) required one further functional correction to this topic's
own code, and confirmed two of this topic's design assumptions as already correct by
construction — documented explicitly here per the addendum's own instruction that such
classifications be "explicit, not implied."

**Functional correction — `submitBatchViaPythia` now reads `broadcast`'s real per-cmd result.**
Topic 1's seam correction (see `pythia-batch-seam/design.md`'s own "Corrections" section) means
`client.broadcast` now returns `{ requestKeys, excludedByGas, ... }` instead of `void`. This
topic's phase 2 (see the CRITICAL fix above) consumes it directly: a survivor whose index is
`null` in `requestKeys` or present in `excludedByGas` is excluded from `markLegSubmitted` and has
its claim released instead — genuinely never delivered, safe and correct to retry. A survivor
actually delivered uses Pythia's own confirmed `requestKeys[i]` value (not the locally-derived
one) for `markLegSubmitted`'s `requestKey`, since that is the value Pythia itself verified against
the node's own response.

**Verified, not assumed — khronoton's planner-step legs are structurally independent, never a
dependency chain.** The addendum's §C draws a hard line between independent transactions (safe
for broadcast/batch, which parallelize/reorder freely) and dependent ones (where tx B relies on
tx A's mined state — Pact has no account nonce, and neither broadcast nor batch's FIFO submission
order is a mining-order guarantee). This matters only if khronoton's own engine could ever hand a
`mode:'planner'` step's fan-out a set of legs where one depends on another's result. It cannot, by
construction: `pure/run-advance.ts`'s `stepMode: 'parallel'` is the ONLY mode a planner step runs
under (confirmed directly in that file — there is no serial-fan-out-within-one-step shape
anywhere in this engine), and `advanceRun` returns one `submit-leg` action per pending leg with no
notion of inter-leg ordering or dependency. Sequencing in this engine happens only at the
STEP level (one step's barrier clearing gates the next step's start) — never within one step's own
parallel fan-out. So this topic's routing never needs (and must never add) a dependent-vs-
independent classification of its own; the engine's existing architecture already guarantees
every batch this function ever builds is independent-transaction-only.

**Verified, not assumed — single-leg submission never loops `send` for bulk.** The addendum's §A
warns against the "a loop of 10,000 `send` calls queues onto 2 nodes while 7 sit idle" anti-
pattern. Confirmed this topic's routing never does this: the capability check requires
`batch.length > 1` before even considering Pythia, so a single leg always falls through to the
pre-existing, unmodified single-submit path (`handleSubmitLeg` → `executeCodexTransaction("submit",
...)` → `client.submit`) — exactly the spec's own "1 transaction -> send" guidance, and whether
that `submit` call is itself Pythia-fronted at all remains entirely the host's own `ChainRuntime`
configuration, outside this package (per the original project design's rejected-Approach-3
discussion). Bulk fan-outs (`batch.length > 1`) always prefer `broadcast`/the batch lifecycle when
the capability exists, never a loop of individual sends.
