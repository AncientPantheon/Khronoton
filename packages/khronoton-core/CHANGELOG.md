# Changelog

All notable changes to `@ancientpantheon/khronoton-core`.

The engine's pre-extraction history lives in the AncientHoldings hub, whose inline scheduler ("Cronoton") this package extracts and generalises.

## 0.37.7 — 2026-12-31

**PATCH — additive reliability fix, no breaking change.** Now that the fleet runs Chainweb
3.3.0-stoa1, closes the long-standing evict wedge where a submitted-but-unmined leg could freeze a
barrier forever: `reconcileStrandedLegs` (`runs-driver.ts`) previously `continue`d past any leg
`pollRequestKeys` didn't report landed, with no way to tell "still genuinely in flight" from
"silently dropped out of the mempool." Full design: `docs/work/chainweb-330-stoa1-mempool-reaper/design.md`.

Adds `ChainClient.mempoolMember?(requestKeys, chainId)` (new, raw-`fetch`-implemented in
`stoachain.ts`, against the real Chainweb `POST .../pact/api/v1/mempool/member` route — no SDK
primitive exists for it) as a second reconciliation tier: for every leg still absent after the
poll, one call per chain asks the mempool directly. `"unknown"`/`"badlisted"` (treated
identically — both mean "this specific tx will never be mined, by this node") revive the leg (new
`reviveStrandedLeg` store function — `recoverExpiredBatchLeg`'s generalized sibling, fenced on
`status = 'submitted'` alone, no `batch_id` requirement) for a fresh rebuild/resign/resubmit if its
run is still live, or mark it `failed` directly if its run already reached a terminal state —
mirroring `reconcileExpiredBatchLegs`'s existing dual-outcome pattern exactly, including its
lost-race swallow and success-gated audit. `"pending"` legs are left untouched. A client lacking
`mempoolMember` sees byte-identical behavior to before this release (confirmed via a dedicated
regression test). A `TxExpired`-shaped `/poll` response needed zero new code — confirmed via a
regression test that it already flowed through the existing landed-but-failed branch.
`reconcileStrandedLegs`'s return type gains `revived: number`, additive only. Reviewed via nectar:
no findings. **1957 specs pass.**

## 0.37.6 — 2026-12-31

**PATCH — performance fix, no breaking change.** Per a Hub handoff on `VaultRewardsEvictor`
(502-leg evict step): toggling 0.37.4's `pythiaSimulateBatchGas` made NO measurable difference
(~0.16 vs ~0.21 legs/sec) because that flag only ever batched **AUTO-gas** legs — evict's planner
uses **manual gas**, so the flag was structurally a no-op for that step. Manual-gas legs still paid
one real per-leg `client.dirtyRead` node round trip each, via the untouched
`buildAndSignForDelivery` single-leg path. Full design: `docs/work/pythia-manual-gas-batching/design.md`.

Extends `buildAndSignBatchForDelivery`/`buildAndSignGroup` (renamed from `buildAndSignAutoGasGroup`)
in `executor.ts` so a chainId group's ONE combined `client.simulateBatch` call now covers **both**
manual-gas (correctness-check only, replacing `dirtyRead`) and AUTO-gas (gas-adoption + calibrate,
unchanged mechanism) legs together — verified against the real `@stoachain/kadena-stoic-legacy`
client and Pythia's own `simulate-batch` route source that both `dirtyRead` and `simulateBatch` run
the node at the byte-identical `preflight: false, signatureVerification: false` mode, so routing a
manual leg's real (already-computed) signatures through the batched call instead of a solo
`dirtyRead` is a pure batching change, not a semantic one. Adds a per-call keypair-resolution cache
(`cachingResolver`) so a signer shared by every leg in a batch (the common case) is resolved at
most once instead of once per leg. Also fixes a real-but-previously-harmless gas-sizing bug found
while verifying the above: AUTO-gas calibration sourced from `simulateBatch` was hardcoding
`simIncludesSize: true`, correct for the *single-leg* `preflightRead` path (`preflight: true`) but
wrong for a `simulateBatch`-sourced reading (always `preflight: false`) — a new
`calibrateBatchedAutoGas` gives the batched call site its own `simIncludesSize: false` call,
leaving `calibrateAutoGas`'s existing single-leg caller untouched. `submitBatchViaPythia`'s
`useBatchedSim` gating in `runs-driver.ts` no longer requires at least one AUTO-gas leg to be
present — an all-manual-gas claimed batch now reaches the batched path too (the flag and
capability check still gate it independently; a host that never sets
`pythiaSimulateBatchGas` sees byte-identical behavior to before). Reviewed via nectar: no
functional/correctness findings, two stale doc-comment drifts found and fixed. **1944 specs pass.**

## 0.37.5 — 2026-12-30

**PATCH — additive observability, no behavior change.** Per a handoff from the Ouronet Hub
(a khronoton-core consumer), adds a per-leg BUILD-progress signal on a LIVE transaction run — the
live-fire counterpart to the existing simulate/dry-run `SimulateChainHooks.onLeg`. Full design:
`docs/work/khronoton-live-build-progress/design.md`.

**Shape chosen: (B), a dedicated `built_at` column** (the Hub's own preferred option over a public
`onBuildLeg` hook) — `codex_cronoton_run_legs.built_at TEXT`, nullable, added via the existing
idempotent `ensureColumn` migration mechanism. Deliberately NOT reusing `claimed_at`: that column is
a live fencing token other code checks `claimed_at = <token>` against for race safety, and
overwriting it post-build would have reopened exactly the concurrency gap it was introduced to
close. New `markLegBuilt(legId, builtAt, dep)` store function — a deliberately unfenced,
unconditional write (this column never gates or races against anything, unlike `claimed_at`).

**Genuine per-leg granularity, not a renamed bulk stamp.** Stamped at both live-run build call
sites: `handleSubmitLeg` (coincident with `submitted_at`, since that path's build+submit is one
monolithic call) and `submitBatchViaPythia`'s two branches — the non-batched loop stamps per-leg
inline; the batched branch (the actual bottleneck case, e.g. a 251-leg Pythia-routed evict step)
threads a new optional `onLegBuilt?: (index: number) => void` callback through
`buildAndSignBatchForDelivery`/`buildAndSignAutoGasGroup` (mirroring `chain-simulate.ts`'s own
`safeHook` convention), firing the instant each leg's own signing work completes INSIDE that one
batched call — not once for the whole group after the call returns, which would have been
indistinguishable from today's `claimed_at` bulk-jump for the exact scenario this topic exists to
fix.

**Reviewed via nectar**, specifically tasked with tracing the index-mapping correctness of the
batched callback across `buildAndSignAutoGasGroup`'s chainId-grouping (confirmed correct), whether
`markLegBuilt` could ever fire on a failed build, and concurrency safety of the unfenced write
(both confirmed clean). Found and fixed one real inconsistency: a successful build (`ok: true`) can
still derive a `null` requestKey, which `submitBatchViaPythia`'s own finalize loop already treats as
a failure — but the two Pythia-routed `onLegBuilt` call sites were gating only on `.ok`, not also on
`.requestKey`, unlike `handleSubmitLeg`'s own stricter gate. Fixed to match; fixing it also surfaced
a real test-quality gap (two of the hook's own unit tests were inheriting a non-string mock `hash`
from a sibling test rather than setting their own, so they were never exercising a genuine success
path) — fixed alongside it. Both fixes proved non-vacuous via revert-and-reproduce. One unrelated
scope gap found and fixed during build: a hand-built `CodexCronotonRunLegRow`-shaped test fixture in
`ChainedBuilder.test.tsx` needed a `built_at: null` line to stay in sync with the now-required field
— confirmed via grep to be the only such fixture in the repo. **1940 specs pass** (118 files, run
twice for stability), clean `tsc`/build.

## 0.37.4 — 2026-12-29

**PATCH — non-blocking, opt-in.** Wires Pythia's `POST /stoachain/simulate-batch` (v3.5.1) into the
live transaction-delivery build loop, per a handoff from the Ancient Holdings Hub measuring
~4.4-4.6 s/leg spent on sequential, per-leg `preflightRead` AUTO-gas sizing — a 251-leg evict step
spent ~19 minutes building before its single delivery call ever fired. Full design:
`docs/work/pythia-simulate-batch-gas/design.md`.

**New seam method.** `ChainClient.simulateBatch?(chainId, cmds)` on `withPythiaBatching`, built on
the existing `pythiaRequest` helper (inherits `x-pythia-key` + 401 self-heal for free, same as
`broadcast`/`appendToBatch`). Chunks at 250 cmds/request (Pythia's real hard cap — confirmed against
their own route source, not just the handoff's paraphrase) and the shared 4 MiB body ceiling, new
`PythiaConfig.simulateChunkSize`/`simulateConcurrency` fields. Unlike `appendToBatch`'s deliberately
sequential chunk dispatch (state/ordering-dependent), `simulate-batch` is a stateless read, so chunks
dispatch CONCURRENTLY via the existing `runWithBoundedConcurrency` pool (from the 0.35.0
bounded-concurrent-submission topic), with a sibling to `appendChunkWithRetry`'s 413-halving/
5xx-retry semantics reused unchanged for `appendToBatch` itself.

**The one correctness-critical branch.** A failed Pact `/local` has historically reported its entire
declared gas ceiling as "consumed" rather than the trivial amount actually spent — trusting that
figure once caused a real ~33,000-token over-mint elsewhere in this ecosystem. Gas is adopted ONLY
when `results[i].response.result.status === "success"`; every other outcome (dial error, missing
response, non-success status) fails that ONE leg alone — never blocks its siblings, never adopts a
bogus figure. New `buildAndSignBatchForDelivery` (`executor.ts`) implements this for AUTO-gas legs
only (manual-gas legs keep their existing untouched `dirtyRead` correctness check), grouped by
chainId, rebuilding + re-signing via the EXACT existing `calibrateAutoGas`/`buildTransaction`/
`signTransaction` sequence once real gas is adopted.

**Gate.** New `Config.pythiaSimulateBatchGas?: boolean` (default off) — deliberately independent of
capability detection (`hasPythiaSimulateCapability`, mirroring the existing
`hasPythiaBatchCapability`), so a host can disable JUST this path via a config flip, instantly,
without touching its `withPythiaBatching` wiring or its version pin, per the Hub's own explicit ask.
Wired into `submitBatchViaPythia` (`runs-driver.ts`): used only when the flag is on AND the client is
simulate-capable AND the claimed batch has at least one AUTO-gas leg; otherwise byte-identical to the
pre-existing per-leg `buildAndSignForDelivery` loop — proved by a dedicated regression test asserting
`client.preflightRead` WAS called and `client.simulateBatch` was NOT when the flag is off, not merely
that the flag-on path also works.

**Reviewed via nectar**, specifically tasked with trying to construct a scenario where a bogus gas
figure could still be adopted, tracing the chunk-to-global index remapping across concurrently
dispatched and 413-halved sub-chunks, and confirming the flag-off path's zero-behavior-change claim
end-to-end rather than trusting it. Found one MEDIUM test-coverage gap (the case where a
`simulateBatch` result simply omits an index, rather than returning an explicit `{index,error}` entry,
was untested) — closed with a new test, proved non-vacuous via revert-and-reproduce. One LOW/
informational note (the new path is intentionally stricter about non-`"success"` statuses than the
old single-leg path, by design, not a regression) — no fix needed. **1926 specs pass** (118 files, run
twice for stability), clean `tsc`/build.

## 0.37.3 — 2026-12-28

**PATCH — non-blocking.** Ships the other five asks from Pythia's v3.5.0 "sizing, chunking and TTL must be derived, not constants" handoff (0.37.2 already shipped the one blocking ask, the TTL feasibility floor). Full design: `docs/work/pythia-chunking-sizing-v2/design.md`.

**(c) Error-body surfacing — verified already satisfied, no code change.** `PythiaHttpError` already carries the full untruncated parsed response body on `.rawBody` and embeds it in `.message` with no truncation anywhere in the file (confirmed via grep) — this ask was most likely carried over defensively from context Pythia doesn't have visibility into. Noted back rather than silently ignored.

**(a) + (b) Byte-based chunking and smart 413 handling, same code path in `appendToBatch`.** `chunkPairs` previously split by cmd COUNT only (`chunkSize`, default 1000) — a count can't predict body size (a bare transfer cmd is ~450 B, a real signed envelope 4.2 KB+, a 9x spread at the same `chunkSize`, which is exactly what caused the 2026-12-27 outage). `chunkPairs<T>` now takes `{ chunkSize, maxChunkBytes, measureBytes }`, accumulating by byte budget (new `maxChunkBytes`, default 4 MiB — half of Pythia's 8 MiB `/append` ceiling) with `chunkSize` kept as a secondary upper bound; `measureBytes` is injected (kept pure/testable) and `appendToBatch`'s real call site measures `new TextEncoder().encode(JSON.stringify(cmd)).length` — byte length, never char count, since a Pact payload can contain non-ASCII. A single cmd whose own size alone exceeds the budget still goes out as its own chunk-of-one, never dropped. New `appendChunkWithRetry` helper: a 413 on a chunk halves it and retries each half sequentially (never concurrently, to preserve append order); a 413 on a chunk of exactly 1 cmd rethrows the original `PythiaHttpError` unchanged — nothing smaller to try. New bounded retry (3 total attempts, fixed delay) for a `PythiaHttpError` with `.status >= 500` or `.status === 0` (network failure) — scoped to `appendToBatch`'s per-chunk call only; 400/413 are never blindly retried this way (confirmed structurally mutually exclusive from the 413 path).

**(e) 25,000-leg batch cap — build-time refusal shipped; wave orchestration declined.** New `PYTHIA_MAX_BATCH_ITEMS = 25_000` (`seams.ts`, same `Config.pythiaMaxBatchItems?` override pattern as `PYTHIA_BROADCAST_MAX_LEGS`). `submitBatchViaPythia` now refuses — before any network call — to deliver a survivor count over the configured limit, releasing every survivor's claim and auditing a clear failure per leg, rather than risk a 413 after N round trips. Wave orchestration (sign-and-submit wave N+1 only once wave N has drained) is explicitly DECLINED for now, per the handoff's own offered fallback: no registered planner has ever produced anywhere near 25,000 legs in one generation (the largest real measured fan-out across this whole integration is ~500-750), and doing it correctly would need a new `getBatchStatus` poll inside the hot per-tick submit path — exactly the cost the earlier `pythia-batch-recovery` topic deliberately kept off that path. Documented as the host's responsibility; revisit if a real planner ever needs it.

**(f) Client-side per-leg ttl validation.** New `validateLegTtl`/`PythiaLegTtlError`, wired into `broadcast` and `appendToBatch` synchronously before any HTTP call (same discipline as the existing `validateReferenceTags`). Rejects a cmd whose `meta.ttl`/`meta.creationTime` aren't numeric or whose computed expiry exceeds `CHAINWEB_MAX_TTL_SECONDS`, closing the two "accidental cross-consumer denial-of-service vectors" the handoff names (an unreadable-ttl leg was immune to Pythia's own feasibility check while still counting toward the backlog projection that refuses every OTHER consumer). A millisecond-instead-of-seconds `creationTime` gets an explicit "looks like milliseconds, not seconds" hint rather than just the generic ceiling message.

**Reviewed via nectar** (a second, independent pass after a first review agent was dispatched but never reported back — lost to a session boundary, re-run from scratch rather than assumed clean): tried to break all seven verification angles (byte-chunk accumulation boundaries, halving recursion/termination including a genuine multi-level cascade, retry bounding and its interaction with the 413 path, ttl-validation ordering and shape handling, the batch-cap refusal's placement and per-leg release/audit, test vacuity, and a live re-run of `tsc`/`vitest`). Came back with zero findings.

**Replies to Pythia's three questions:** (1) `chunkSize` is now explicitly a secondary transport bound once byte-chunking lands; (2) wave orchestration declined for now, rationale above; (3) `0.49` legs/sec was already made injectable in the prior `pythia-ttl-feasibility-floor` release (0.37.2).

**1903 specs pass** (118 files, run twice for stability), clean `tsc`/build.

## 0.37.2 — 2026-12-28

**PATCH — BLOCKING FIX. Re-derives the Pythia-routed fan-out `ttl` floor from Pythia's own v3.5.0 feasibility-check formula; the old one undershot it for large batches, which was actively preventing the Ouronet Hub's evict from running.**

**Context:** Pythia v3.5.0 added a feasibility check at `append`/`finalize` that refuses (400 `ttl-infeasible`) a batch whose projected drain time, plus a presumed-lost recovery window, exceeds the batch's earliest leg expiry. `pure/fanout-ttl.ts`'s `estimateFanoutTtlSeconds` (used by `planners/evict.ts` to size a fan-out's signed `ttl`) had no concept of this — its old "delivery floor" (`legCount * 15s`) was sized only to avoid mempool expiry, using a much slower assumed throughput than Pythia's now-published real worst-case drain rate (0.49 legs/sec). Independently re-derived Pythia's own published required-minimum table from their stated closed form (`ttl = min(172800, ceil((legs / 0.49) * 2.5))`) before changing anything — reproduces all six of their published values exactly (100→511s, 1,000→5,103s, 5,000→25,511s, 10,000→51,021s, 20,000→102,041s, 25,000→127,552s). The real crossover against the OLD formula (where its own 1-hour-below-ceiling cap flatlined below Pythia's climbing requirement) is ~33,868 legs, not the "1,400" the handoff's prose claims — most likely because Pythia's real check runs against the whole undelivered same-chain backlog, not one batch in isolation, so a live hub with other in-flight traffic sees a larger effective count than any one run's own batch size. Noted, not disputed: the fix is the same either way.

**Fixed:** `PYTHIA_DELIVERY_FLOOR_SECONDS_PER_LEG` (15 "seconds per leg") replaced with `PYTHIA_DRAIN_LEGS_PER_SECOND` (0.49 "legs per second", matching Pythia's own units exactly) and a new, independently-tested `pythiaFeasibilityFloorSeconds(legCount, drainLegsPerSecond, safetyFactor)` export implementing Pythia's exact formula, with `PYTHIA_FEASIBILITY_SAFETY_FACTOR` (2.5 — Pythia's own admission rule: 1.5x to convict a leg lost, 1.0x more to re-place and mine it) as the multiplier. Both rate and factor are now injectable per call (`EstimateFanoutTtlOptions.pythiaDrainLegsPerSecond`/`pythiaFeasibilitySafetyFactor`), per the handoff's own suggestion that 0.49 is Pythia's number for one specific gas profile, not universal. The hard cap changed from `CHAINWEB_MAX_TTL_SECONDS - 3600` (an undocumented 1-hour margin) to exactly `CHAINWEB_MAX_TTL_SECONDS` (172,800) — Pythia's handoff is explicit ("clamp hard at 172,800 regardless") and treats the ceiling itself as legal, matching chainweb's own strictly-greater-than expiry predicate confirmed in an earlier verification spec.

**Zero changes needed at the call site** (`planners/evict.ts`) — same call shape, new defaults only; its own test computes the expected ttl live via the real function rather than a hardcoded number, so it tracks the formula change automatically and was never at risk of becoming silently vacuous.

**Reviewed via nectar**, specifically asked to independently re-derive the arithmetic by hand (not trust the implementation or the handoff), stress the hard-cap removal for any floating-point edge case, and check whether the kept gas-based comparison term is still load-bearing. Came back clean with one LOW doc-accuracy note (the doc comment overstated how often the gas-based term can actually win under the shipped defaults — in practice the Pythia term always dominates at `legCount > 0` unless a deployment overrides one of the four rate/factor options away from Pythia's own published profile) — fixed.

**1882 specs pass** (118 files, run twice for stability), clean `tsc`/build. Full design: `docs/work/pythia-ttl-feasibility-floor/design.md`. The other five, non-blocking asks from the same handoff (byte-based chunking, smarter 413 handling, fuller error-body surfacing — already satisfied by the existing `PythiaHttpError`, a 25,000-leg build-time batch-size refusal, and client-side per-leg ttl validation) get their own follow-on design and release.

## 0.37.1 — 2026-12-26

**PATCH — widens the `@ouronet/ouronet-core` peer range to accept 5.x, closing a tree fork in Pythia's own dependency graph.** No public API change, no behavior change.

**Context:** Pythia's host app peers Codex `1.14.0` (`@ouronet/ouronet-core: ">=5.4.2"`) alongside this package (`^4.6.0`) — two non-intersecting ranges that npm satisfies correctly by nesting two full copies of the ouronet-core/stoa-core spine (ouronet-core pins `@stoachain/stoa-core`/`@stoachain/kadena-stoic-legacy` to EXACT versions per major, so the fork is four packages deep, not one). Per Pythia's own handoff, this becomes a live risk the moment Pythia's admin page mounts both the Codex and Khronoton UI islands in one `admin.html` and they ever share runtime state.

**Verified independently before widening anything** (own method: `npm pack` all four versions in question, untar, grep `dist` for exported declarations, diff with `LC_ALL=C sort`/`comm` — not trusting the handoff's own numbers):
- `@ouronet/ouronet-core` 4.6.0 → 5.5.0: this package's entire surface is exactly two constants (`KADENA_NAMESPACE`, `STOA_AUTONOMIC_OURONETGASSTATION`, both read in `src/blockchain/stoachain.ts`'s one `await import("@ouronet/ouronet-core/constants")`). Confirmed byte-identical values and an identical `exports` map across both majors.
- `@stoachain/stoa-core` 4.4.0 → 4.6.0 (the version Pythia's consumers will actually hand us once ouronet-core 5.x is accepted, since ouronet-core pins it exactly): 140 → 143 exported declarations, zero removed, three purely additive (`getActiveNetworkId`/`setActiveBaseUrlResolver`/`setActiveNetworkIdResolver`). Every one of the seven symbols this package actually imports (`Pact`, `createClient`, `isSignedTransaction`, `getPactUrl`, `KADENA_NETWORK`, the five `gas.*` functions, `universalSignTransaction`) has a character-identical declared signature in both versions.
- `@stoachain/kadena-stoic-legacy` 4.4.0 → 4.6.0: identical exported set (confirmed independently; also confirmed byte-identical `client/client.d.cts`, the actual file backing `createClient`'s type).

**One finding beyond what was verified-and-reported back, not just accepted on request:** `stoa-core` 4.6.0's new resolver trio isn't just additive API surface — `getActivePactUrl`'s own implementation now routes through `getActiveNetworkId()`/a settable `_baseUrlResolver`, both **module-level mutable globals**, not per-call config, defaulting to today's exact behavior only as long as nothing in the process ever calls the two setters. In the FORKED (pre-0.37.1) tree this is moot — Khronoton's own `stoa-core` 4.4.0 copy is a physically separate module instance from Codex's, and 4.4.0 doesn't even have this mechanism. Accepting the widen and letting the tree flatten to one shared module instance is what actually *introduces* a live cross-island shared-mutable-state seam — exactly the class of risk the handoff's own §1 was worried about, on the one axis its own verification didn't trace. This package's own code never imports either setter (confirmed via grep), so its own behavior is unaffected either way; flagged back to Pythia as something both islands sharing one bundle need to be deliberate about, not a reason to decline the widen.

**Changed:** `peerDependencies["@ouronet/ouronet-core"]`: `^4.6.0` → `^4.6.0 || >=5.4.2` (dual range, confirmed via direct `semver.satisfies` checks to still accept 4.6.0/4.6.5 and correctly reject 5.0.0-5.4.1, matching Codex's own stated floor — never narrowed to 5-only). `@stoachain/stoa-core`/`@stoachain/kadena-stoic-legacy` peers deliberately left at `^4.4.0` (Pythia's own explicit ask — already permits 4.6.0, narrowing would break 4.4.0 consumers for no benefit). `devDependencies` bumped to the exact combination a 5.x-ouronet-core consumer will hand this package (`ouronet-core@^5.5.0`, `stoa-core@^4.6.0`, `kadena-stoic-legacy@^4.6.0`) so the suite actually runs on it, not the old 4.4.0 pins.

**New:** a deliberately UNMOCKED smoke test (`src/blockchain/ouronet-core-constants.smoke.test.ts`) pinning both real `@ouronet/ouronet-core/constants` values directly against the installed package — every other test in this suite mocks that module, so nothing previously would have noticed a real value change. Per the exact request: "pinning them in a test is cheap and makes any future value change loud instead of silent."

**1869 specs pass** (118 files, run twice for stability) against `ouronet-core@5.5.0`/`stoa-core@4.6.0`/`kadena-stoic-legacy@4.6.0`, clean `tsc`/build. `npm ls` confirms exactly one copy of each of the three packages after the bump.

## 0.37.0 — 2026-12-26

**MINOR — Pythia batch-delivery integration.** Pythia (the delivery-fleet gateway that fans Khronoton's signed transactions out to the StoaChain node fleet) shipped a connector-gated `broadcast` endpoint (2-50 txs) and a full custody-until-mined `batch` lifecycle (50+ txs: open → chunked append → finalize → poll), per two verification handoffs (v3.3.14/.15 gating + validation, v3.3.16 byte-exact spec). Khronoton is named as one of the two largest unattended producers of this traffic — a single cronoton fire can already fan out hundreds of legs — and this package had **zero existing Pythia integration**: every leg submitted individually via `ChainClient.submit()`, one HTTP round-trip per transaction, with no way to speak Pythia's distinct REST surface, no string-only `referenceTag` discipline, and no path to ever notice (let alone recover) a transaction that expired in Pythia's custody before being delivered. Built as four topics — seam → store model → routing → recovery — each independently designed, planned, built TDD, and reviewed; full detail in `docs/work/pythia-batch-{seam,store-model,routing,recovery}/design.md` plus the umbrella `docs/work/pythia-batch-delivery/design.md`.

- **The seam (topic 1).** Five new **optional** `ChainClient` methods (`broadcast`, `openBatch`, `appendToBatch`, `finalizeBatch`, `getBatchStatus`) plus `PythiaBroadcastResult`/`PythiaBatchStatus` types in `seams.ts` — same optionality precedent as `preflightRead`/`getBlockGasLimit`/`pollRequestKeys`, but unlike those three, none of the five degrade silently (a real implementation must throw on failure — broadcast/batch ARE the delivery mechanism, not an optimization over a safe fallback). A new standalone adapter, `src/blockchain/pythia.ts` (new `./blockchain/pythia` subpath export), implements them against Pythia's real REST API: `x-pythia-key` on every call including the status GET (the spec's own named "most common integration bug" is omitting it there), client-side `referenceTags` validation before any HTTP call (string/null/undefined only — a number silently stored as one pre-3.3.15, now a hard 400 the spec requires catching earlier), sequential (never `Promise.all`) chunked `appendToBatch` with a configurable chunk size, a structured `PythiaHttpError` carrying HTTP status + Pythia's own `code` discriminator (branch on status+code per the spec, never on message text — two different 401 bodies and two different "unknown batch" strings exist on purpose), and a bounded one-time retry on the one self-healable 401 via an optional `refreshApiKey` hook. `broadcast` returns Pythia's real response shape — `requestKeys` (nullable, index-aligned) and `excludedByGas` — not `void`, closing a gap an earlier draft had: a 200 response does not mean every cmd was delivered.
- **The store model (topic 2).** `batch_id`/`reference_tag` columns on `codex_cronoton_run_legs` via the existing `ensureColumn` idempotent-migration precedent, plus the store functions a driver needs (`setLegBatchId`, `getRunLegByReferenceTag`, `listRunLegsByBatchId`).
- **Routing (topic 3).** `runs-driver.ts` routes a step's fan-out by leg count purely when the resolved `ChainClient` actually exposes the capability: 1 leg → the existing, byte-identical `submit` path (never looped for bulk, per the handoff's own addendum on fleet-width — `send` only ever reaches the Upload Pool, `broadcast`/batch reach the whole fleet); 2+ → `broadcast` up to a new named, exported, host-configurable `PYTHIA_BROADCAST_MAX_LEGS` threshold; above that → the `openBatch`/`appendToBatch`/`finalizeBatch` lifecycle. Legs build-and-sign at fire time via a new `buildAndSignForDelivery` export (extracted, byte-identical, from the existing `submitTransaction`), never at plan time. `pure/fanout-ttl.ts`'s TTL estimate gained a `PYTHIA_DELIVERY_FLOOR_SECONDS_PER_LEG` (15s/leg) floor — Pythia's own documented worst-case sequential filler cadence is the real binding delivery-time constraint for a Pythia-routed batch, independent of how fast this package hands cmds to Pythia. **Two review rounds on this topic** closed a CRITICAL finding (a post-delivery bookkeeping failure for one survivor was releasing EVERY survivor's claim, including ones already genuinely delivered — split into an un-mergeable delivery phase and a per-survivor bookkeeping phase) plus two MEDIUMs (an audit event's `targetKind`/`targetId` mismatch; the broadcast/batch threshold promoted from a bare `50` to the named constant above).
- **Recovery (topic 4).** A batch's `expiredUndelivered` entries — commands that lapsed their signed TTL in Pythia's custody before ever reaching a node, which structurally can never be resent (the TTL/`creationTime` are inside the signed payload) — were read by nothing. New `reconcileExpiredBatchLegs(ctx)`, a host-driven standalone sweep (deliberately **not** wired into `loop.ts`, mirroring the existing `reconcileStrandedLegs` precedent exactly): finds every `submitted` leg carrying a `batch_id`, polls each distinct batch's status once via `getBatchStatus`, and maps each `expiredUndelivered` entry back to its leg via `reference_tag`. A still-live run's leg resets to `pending` (new `recoverExpiredBatchLeg`, `markLegSubmitted`'s inverse) so the next ordinary drive pass rebuilds and re-signs a genuinely fresh transaction — never resending the expired one; an already-terminal run's leg instead flips to `failed` with a clear reason, since nothing will ever drive a terminal run again and leaving it `pending` would strand it invisibly forever. Verified architecturally (no code needed) that a batch-delivered run's terminal state already distinguishes "Pythia accepted custody" from "actually mined" — confirmation has only ever come from the real on-chain poll, never from Pythia's own bookkeeping, for any delivery path. **Review caught one real HIGH** before this shipped: the original `recoverExpiredBatchLeg` didn't clear `claimed_at`, so a "recovered" leg was not actually re-claimable until an unrelated lease sweep's own timing happened to catch up — closed, with a store-level test AND a full end-to-end `driveRunOnce` regression test, both proved non-vacuous by reverting the fix and watching them fail first.

**1867 specs pass** (117 files, run twice for stability), clean `tsc`/build, schema docs regenerated. A host that never configures a Pythia-capable `ChainClient` sees zero behavior change across all four topics — every existing submission/confirmation path is byte-identical.

**For the Hub:** no action needed to keep working as before. To adopt Pythia batch delivery for a large fan-out, configure a `ChainClient` via `withPythiaBatching(runtime, { baseUrl, apiKey, refreshApiKey? })` (new `./blockchain/pythia` subpath) and call `reconcileExpiredBatchLegs(ctx)` on your own schedule (same cadence posture as the existing `reconcileStrandedLegs`) — ungated hosts need to do nothing differently.

## 0.36.0 — 2026-12-24

**MINOR — re-points `ouronet.aqp-inject` onto Ouronet V80's single collapsed entrypoint and re-derives `EVICT_HEAVY_LEG_GAS` for V80's reduced evict gas cost. `ouronet.aqp-evict`, `ouronet.aqp-stoa-wrap`/`-unwrap`, and the three generic built-ins are confirmed CLEAN and untouched — the retirement of `ouronet.aqp-unstall` (structurally dead post-V80, but harmless today since it plans zero legs) is DEFERRED to a later, BREAKING release at the AncientHoldings Hub's own request, once it has cleared its 16 live unstall steps.**

**Context:** Ouronet V80 collapsed/renamed/deleted parts of the AQP Pact module surface this package's planners hardcode as fully-qualified call strings. Per the consuming Hub's own handoff — verified directly against the live chain's `LIVE-MODULES.json` + deployed `.pact` sources, not against any rename table (a prior handoff's table was already proven wrong in places) — this package's exposure breaks into five buckets:

- **`inject.ts` — fixed.** V80 collapsed FIVE AQP-FVT inject-family entrypoints (`AQP-FVT|CC_Inject`, `C_InjectCurrent`, `CCp_InjectFixChunk`, `CC_InjectFinalize`, `CCp_UnstaleAll`, `MTX-AQP|2|CC_Inject`) into ONE — `AQP-FVT|C_Inject`, identical argument list to the old `CC_Inject` (`patron executor fvt-id reward-dptf-id amount`). The planner's old two-candidate shape existed specifically to choose, each pass, between a cheap "finalize" path (valid only once a preceding `ouronet.aqp-unstall` step had already repaired every stale member) and a heavier inline-repair fallback — V80 made that choice moot, since there's only one entrypoint left and nothing left to page over. `injectPlanner` now simulates and returns exactly ONE unconditional `C_Inject` leg. `InjectRequiresUnstallError` is kept exported (never thrown again) purely for backward API compatibility — removing a public class is itself a breaking change this release deliberately avoids. A genuinely NEW, separate V80 entrypoint, `AQP-FVT|C_InjectStream` (linear vesting, 1h-365d), is explicitly NOT wired in here — not a rename target, just confirmed to exist and left for a future use case. This planner was dormant in production (no live Hub cronoton uses `ouronet.aqp-inject`), so the fix is not time-pressured, but is shipped now regardless.
- **`evict.ts`, `stoa-wrap.ts`, `stoa-unwrap.ts` — confirmed clean, left untouched.** `AQP-EVCT|C_EvictSingleReward`/`CC_FullEvictRewards`, `TS01-C2.LQD|C_WrapStoa`, `TS01-C2.LQD|C_UnwrapStoa` all remain live post-V80 with matching arity. A separate post-V80 sweep elsewhere had wrongly flagged evict's leg as missing and recommended switching to a decoy `Cp_EvictMultiRewards` member — that came from checking the client-entrypoint-only `OURONET-REGISTRY.json` instead of `LIVE-MODULES.json`'s actual deployed shapes, and acting on it would have billed gas to a patron on hundreds of gasless admin legs per night, or failed them outright. Verified directly against the real chain surface instead; zero diff confirmed on all three files.
- **Gas re-tune.** V80 dropped `C_EvictSingleReward`'s measured baseline cost from ~87,685 to ~47,679 gas (a ~45.6% reduction — a ~40,000-gas `select` left its pay path). `pure/fanout-ttl.ts`'s `EVICT_HEAVY_LEG_GAS` constant is re-derived accordingly: `150,000 → 85,000` (applies the same measured reduction factor to the prior value, rounded UP — this constant has always erred toward never-underestimate). `evict.ts` doesn't use this constant for any batch-size/ceiling decision (only `estimateFanoutTtlSeconds` for TTL sizing), so there was no stale-headroom math elsewhere to also fix.
- **`ouronet.aqp-unstall` — documentation-only deprecation note, retirement deferred.** V80 deleted `AQP-FVT|Cp_FvtFixSlice` outright with no replacement — staleness it used to repair is now structurally impossible to reach (both movable inputs propagate eagerly in the transaction that moves them). The planner is NOT on fire today: its own gate read still short-circuits to zero legs whenever there's nothing stale, and a direct chain sweep on 2026-12-24 read 1,437 rows / 0 stale. It would fail ungracefully (an uncaught throw out of `splitPlan`, not a graceful `{ok:false}`) the moment that gate ever returns non-empty, but the Hub asked to sequence the two changes separately — ship the non-breaking inject/gas work now, land the (BREAKING) planner retirement once the Hub has deleted its 16 live unstall steps. This release adds ONLY a doc comment flagging the pending retirement; zero behavior change.
- **The three generic built-ins (`khronoton.dirty-read`/`fan`/`fits`)** name no Ouronet member and are unaffected by construction. `fits.ts` got one doc-comment fix — its own explanatory comment cited `injectPlanner`'s old two-tier `CC_InjectFinalize`→`CC_Inject` shape as the generalization precedent for its generic two-call pattern; updated to stop describing now-superseded behavior. No functional change.

**Review:** two rounds. A first nectar review (dispatched to a background agent in an earlier turn) turned out not to actually still be running when checked — same staleness pattern already hit once before in this release sequence — so a fresh review was re-dispatched against the real, current diff rather than trusting an unconfirmed summary. It came back clean on every structural point (entrypoint name/arg-order/accessor correctness in the new `C_Inject` leg, zero diff on evict/stoa-wrap/stoa-unwrap, proportionally-consistent gas re-derivation, unstall/fits changes genuinely comment-only, design doc internally consistent with the real diff, full suite + `tsc` independently re-run) but flagged one precision gap: three integration-test assertions (`khronoton-builtins-integration.test.ts`, `runs-driver.test.ts` x2) used `.toContain("C_Inject")`, which is substring-ambiguous — it would also pass against the pre-V80 `CC_Inject`/`CC_InjectFinalize` names. A dedicated adversarial validator confirmed the technical claim but downgraded it to LOW: `inject.test.ts`'s own exact `.toBe()` match on the full pact source already closes the real regression-risk gap, so these three were secondary sanity checks, not the actual verification boundary. Fixed anyway — all three now pair with `.not.toContain("CC_Inject")`, matching the project's own existing negative-assertion precedent.

**1791 specs pass** (115 files, run twice for stability), clean `tsc`/build. Full design writeup: `docs/work/v80-planner-surface/design.md`.

## 0.35.0 — 2026-12-23

**MINOR — bounded-concurrent leg submission: a parallel step's many pending legs now submit with bounded concurrency instead of strictly one at a time, closing a real production throughput bottleneck.**

**Incident:** `VaultRewardsEvictor`'s single evict step fans out to ~500-750 legs (one `AQP-EVCT|C_EvictSingleReward` tx per reward). They submitted STRICTLY ONE AT A TIME, ~4.4s apiece (build→sign→gas-station→send), so ~650 legs took ~1 hour to submit while the chain only ever saw ~6-7 per ~30s block — a 2M-gas StoaChain block could hold ~20-40 at ~47k-109k gas/leg (<20% full). The limiter was `driveRunOnce`'s own serial submission CADENCE, never block capacity or confirmation (the poller was unaffected).

**Fix:** a new generic worker pool, `pure/bounded-concurrency.ts`'s `runWithBoundedConcurrency`, lets `driveRunOnce` collapse a MAXIMAL CONTIGUOUS run of `submit-leg` actions (from one `advanceRun` call's returned action array) into one bounded-concurrency batch — every OTHER action kind (`poll`/`advance-step`/`replan-step`/`fail-run`/`wait`) still executes serially, one at a time, in order, exactly as before. New `Config.submitConcurrency?: number` (`DEFAULT_SUBMIT_CONCURRENCY = 20`, newly public via the `/server` barrel) — bounded, not unbounded (never `Promise.all`s an entire generation): captures essentially all the available speedup (~650 legs now drain in ~15 blocks / ~8 min instead of ~1h) while avoiding a thundering herd on the gas station (`DALOS.GAS_PAYER` sponsors every gasless leg) and the node's own `/send` endpoint.

**The one real design decision, not mechanical:** the pool's failure semantics deliberately are NOT a bare `Promise.all` over N persistent workers, which would abandon siblings still genuinely in flight the moment any one task rejects — for a real on-chain `submit` call already sent, "abandoning" only means this function stops waiting for the result, risking a leg claimed with no DB write ever recording its outcome (reopening the exact stale-claim shape `docs/work/khronoton-stale-claim-recovery/design.md` just closed in 0.33.0). Each worker instead catches its own task's rejection internally and only stops pulling MORE work for itself — `Promise.all` over the workers always waits for every worker to finish naturally, and only then does the pool re-throw the first error, preserving the exact same audit-visible-failure contract `driveRunOnce` already had.

**Per-leg safety is unaffected, traced directly rather than assumed:** every `submit-leg` action in one batch targets a DISTINCT `legIndex` (re-derived from `pure/run-advance.ts`'s own `pending.map(...)`, backed by the DB's `UNIQUE (run_id, step_index, leg_index)` index — duplicates are structurally impossible), so no two concurrently-dispatched calls ever race the SAME leg's `claimLegForSubmit` guard; the existing claim-before-submit discipline (fenced by `claimedAt`, 0.33.0) remains the actual correctness boundary, completely unchanged. `executor.ts`'s only module-level mutable state (`ceilingCache`) tolerates concurrent access safely — at worst a redundant re-fetch on a cache miss, never a torn read, since `Map.get`/`Map.set` are atomic synchronous operations. better-sqlite3's single-threaded execution means concurrent calls only ever actually interleave at their own network `await`, never mid-DB-write.

Reviewed via nectar: confirmed the cursor-based work-stealing is genuinely race-free (one synchronous `cursor++`, no `await` between read and increment), confirmed the "never abandons siblings" semantics by tracing what happens when one worker's task rejects while others are still genuinely in flight, confirmed the maximal-contiguous-run batching can't mis-group actions, confirmed no two batched actions ever target the same leg, confirmed `ceilingCache` tolerates concurrency safely, and empirically re-ran the new tests against the OLD serial code (via a scoped revert) to confirm two of the three new driver-level tests genuinely discriminate old from new behavior (the third — clamping a zero/negative `submitConcurrency` up to 1 — passes trivially against old code too, since old code was already "1 at a time," and is correctly understood as a contract test for the NEW clamp logic rather than a regression proof on its own). One LOW finding — four other doc comments elsewhere (`executor.ts`, `pure/fanout-ttl.ts`, `pure/step-deadline.ts`, `planners/evict.ts`) still asserted the now-superseded "never `Promise.all`, strictly one at a time" claim — found and fixed. **1791 specs pass** (115 files, run twice for stability), clean `tsc`/build.

Full design writeup: `docs/work/bounded-concurrent-leg-submission/design.md`.

## 0.34.0 — 2026-12-22

**MINOR — fix(planners): re-point aqp-evict/aqp-unstall legs to the PureV76-renamed AQP members (`CC_EvictSingleReward` -> `C_EvictSingleReward`, `CCp_FvtFixSlice` -> `Cp_FvtFixSlice`). The doubled prefix dropped a letter because the pay path no longer reaches the ~40k-gas table scan.**

PureV76 landed on StoaChain 2026-12-21 (SEALED), renaming 19 AQP client entrypoints. This package's only exposure is these two — its planners hardcode the fully-qualified member names, and only `ouronet.aqp-evict`'s fan-out leg (`evict.ts:309`) and `ouronet.aqp-unstall`'s fix-slice leg (`unstall.ts:159`) reference changed members. Confirmed directly that the other 17 renames (the AQP-POOL batch ops, `AQP-FVT|CC_Collect`, `CC_Inject*`/`Latch*`/`Unstale*`/`Recompute*`, two "gained-a-letter" `C_Sync*` anchors) do not appear anywhere in this package's `src/`. Three member names that genuinely keep their doubled prefix were left untouched and verified unchanged: `AQP-EVCT|CC_FullEvictRewards` (evict's own single-tx probe leg), `AQP-FVT|CC_Inject`, `AQP-FVT|CC_InjectFinalize` (both inject.ts).

Mechanical global token swap across `src/` (code, comments, test expectations) — both old tokens are unique, never a substring of a keep-name, so a single whole-package find/replace was safe. Touched the two functional `pactCode`-emission sites, every test asserting the exact wire string (`evict.test.ts`, `unstall.test.ts`, `runs-driver.test.ts`, `khronoton-builtins-integration.test.ts` — including the `not.toContain(...)` negative assertions guarding the Talos-routing path, which correctly track the new token too), the `BUILTIN_DESCRIPTORS` catalog + its own test, a cross-reference comment in `inject.ts`, and `pure/fanout-ttl.ts`'s doc comment. The generated schema docs (`dist/schema/raw-cronoton.{schema.json,md}`) regenerate automatically from `npm run build`, not hand-edited. Historical CHANGELOG/README version-history entries quoting the old names are deliberately left untouched — they describe past releases accurately as of their own publish date.

Full diff reviewed line-by-line before shipping (every hunk a clean, intended token substitution — no unintended side effects, no false-positive matches). Full design writeup: `docs/work/purev76-aqp-rename/design.md`. **1781 specs pass** (114 files, run twice for stability), clean `tsc`/build.

**Consumer note:** the AncientHoldings hub is currently running a `patch-package` stopgap on `0.32.1` applying exactly these two renames. When the hub bumps its pin to `^0.34.0`, it must delete that patch file in the same change (order: delete patch -> bump pin -> `npm ci` -> build -> reload web + worker), or `npm ci`'s postinstall will abort trying to apply a `0.32.1` patch to `0.34.0`.

## 0.33.0 — 2026-12-20

**MINOR — closed a real availability bug: a process crash/restart strictly between a won leg claim and its follow-up could permanently wedge a run (and silently suppress its cronoton's next scheduled fire) forever. Includes one BREAKING signature change to a public store function, `releaseLegClaim`.**

**Incident:** `claimLegForSubmit`/`releaseLegClaim` implement a two-phase lease — a leg is claimed (`claimed_at` stamped) immediately before the real chain `submit` call, then either `markLegSubmitted` (success) or `releaseLegClaim` (failure) resolves it. If the process restarted strictly between the won claim and either follow-up, the leg was left `status='pending'` with `claimed_at` set forever — `claimLegForSubmit`'s own `WHERE claimed_at IS NULL` guard could never re-claim it. Confirmed in prod: `VaultRewardsEvictor` froze for 1h21m+ on 2026-12-19 after a worker reload, requiring a manual `claimed_at = NULL` + deadline push to recover. Traced the ACTUAL consequence rather than trusting `claimLegForSubmit`'s own prior doc comment (which called this "harmless DB clutter, not a stuck run"): `isLegUnrecoverable`'s TTL circuit breaker only ever considers a `submitted` leg, never `pending`, so the run never failed outright either — it was genuinely, permanently wedged, silently suppressing the cronoton's own next scheduled fire via the self-block index for as long as the wedge persisted.

**Fix:** a new store function, `releaseExpiredLegClaims({ leaseMs, now, runId? }, dep)`, frees any `pending` leg's `claimed_at` once held longer than a new `CLAIM_LEASE_MS` (60s default, `Config.claimLeaseMs` override) — well above a single `submit` round-trip's own worst-case estimate, well below `RUN_STEP_DEADLINE_MS`. `driveRunOnce` calls it once per call, scoped to its own run, before its decision loop — covering both `advanceInFlightRunsOnce`'s sweep and a direct HTTP-triggered call with one call site, not two. A `mode:'planner'` step's reclaimed leg resubmits via the already-shipped (0.32.1) `aqp-evict-duplicate-legs` guard with no further change needed. A `mode:'single'` step has no such fallback (`policy.canReplan` is `false`), so it additionally gets a short, narrowly-scoped grace extension on its deadline — codifying the incident's own manual recovery ("push the deadline forward to dodge the replan path") as an automatic rule that fires ONLY when a stale claim was genuinely just freed.

**A nectar review caught a real HIGH finding before this shipped**, not from the incident report: `releaseExpiredLegClaims` itself cannot distinguish "crashed" from "merely slower than the lease" — nothing on the real `submit` RPC path bounds how long a genuinely in-flight call can take (unlike `listen`, which has an explicit timeout). A caller that is just slow, not dead, could have its claim stolen and re-claimed by a different caller while its own network request is still outstanding; without a fence, that stale caller's eventual follow-up could silently corrupt the new claimant's state. **Fixed with a fencing token:** `releaseLegClaim(legId, claimedAt, dep)` now REQUIRES the exact `claimed_at` value the caller's own `claimLegForSubmit` won (**BREAKING** — was `(legId, dep)`; only one production call site and one test call site existed, both updated) and `markLegSubmitted(legId, { ..., claimedAt? }, dep)` accepts it as an OPTIONAL field (non-breaking — 39 existing call sites, almost all plain fixture setup with no claim semantics, are unaffected). `handleSubmitLeg`, the only production caller of either, always supplies it. A stale caller whose claim was stolen now matches zero rows on either follow-up and safely no-ops/rejects instead of overwriting the new claimant's `request_key` or wiping its live claim. This does not (and cannot, without a `submit`-level timeout, deliberately out of scope here) prevent the stale caller's own real network call from having already reached the chain — the backstop for that rare residual case is the same Pact-contract-level idempotency guard already relied on for the structurally identical risk in `aqp-evict-duplicate-legs`. Verified non-vacuous by reverting just the fencing clauses and confirming the new regression tests fail for exactly this reason (two of three initially written tests had to be corrected after a revert-and-reproduce pass showed they were accidentally exercising a "safe" ordering that the pre-existing status check alone would already have caught — rewritten to exercise the genuinely dangerous ordering instead), then restoring and confirming green again.

Both `releaseExpiredLegClaims` and `CLAIM_LEASE_MS` are newly public (`/server` barrel), verified resolvable through the barrel alone. Full design writeup: `docs/work/khronoton-stale-claim-recovery/design.md`. Two nectar review passes (the primary fix, then a focused follow-up on the fencing delta specifically) came back clean on the final state. **1781 specs pass** (114 files, run twice for stability), clean `tsc`/build.

## 0.32.1 — 2026-12-15

**PATCH — closed a real duplicate-leg bug in the chained-run driver's re-plan path (a big parallel fan can get re-planned mid-flight and get a SECOND generation of legs for rewards the first generation hasn't finished submitting yet), plus scaled the step barrier deadline by leg count so the root timing cause is addressed too, not just guarded against.**

**Incident (hub-side handoff, Pact-side independently confirmed `AQP-EVCT`/`ouronet.aqp-evict` both correct):** `VaultRewardsEvictor` run `1d3e9a10`, step 12 — attempt 0 fanned 144 legs (idx 0-143), ALL confirmed, but took ~11 minutes to SUBMIT (not mine — submit alone), ~4.6s/leg. The step's fixed 10-minute barrier deadline (`RUN_STEP_DEADLINE_MS`) fired a genuine re-plan (`replanOrFail`) while the tail of that batch was still `submitted`, unmined. The re-plan honestly re-read live chain state, saw those still-unmined rewards looking claimable, and inserted attempt 1 — 5 MORE legs (idx 144-148) for the same underlying rewards. Both generations eventually landed on-chain; attempt 1's legs then hit the contract's own "nothing to evict" guard and failed (wasted gas, red `Failure` txs — no fund loss, no double-eviction). Recurrence tracked run SIZE, not any data defect: 5 dup legs on a 144-leg day, 1 on a smaller day, 0 on small days.

**Root fix:** a genuine re-plan (`handleReplanStepInner`'s `isReplan` branch) now never calls the planner at all while this step — across EVERY `attempt` generation, not just the current one — still has an open (`pending`/`submitted`) leg. Reuses the already-shipped 0.31.0 `isStepBarrierCleared`/`settleNonTerminalStepLegs` machinery verbatim instead of a new per-planner identity key, so it generalises to `inject.ts`/`unstall.ts` (which also re-derive their plan from live reads) for free, with zero changes to either file. This composes cleanly with 0.31.0's own cross-generation barrier check at the `"advance-step"` call site — that check is now provably redundant going forward, and is correctly kept as a defensive invariant rather than removed.

**Timing fix (the actual root cause, not just a guard):** a new pure helper (`src/server/pure/step-deadline.ts`) scales a step's barrier deadline by the planner's own returned leg count the same way leg `ttl` is already scaled, budgeting ~5s/leg (rounded up from the measured ~4.6s/leg) at a 2x safety factor — a 144-leg fan now gets a ~24-minute deadline instead of the fixed 10, comfortably covering the measured ~11-minute submit time. Wired at both places a step's deadline gets set from a fresh leg count (a genuine re-plan, and a step's first entry); deliberately NOT wired where a leg count isn't known yet (advancing to a brand-new step, or a `mode:'single'` step's one fixed leg).

Nectar review (code read directly, not trusted from description): confirmed the guard has no false-negative path (it defers and retries, never drops real work — by construction, not just by the current test suite), confirmed the deadline-scaling arithmetic and both wiring sites against the handoff's own measured numbers, confirmed no interaction regression with the 0.31.0 stranding fix in the same file, hand-traced the new tests against deliberately-broken variants to confirm they discriminate (one test flagged as weaker than its own comment implies, logged as a follow-up, not blocking). One stale doc comment found and fixed: `runs-driver.ts`'s `handleReplanStep` header comment now describes the new upfront-defer path instead of only the pre-fix "always calls the planner" description. **1766 specs pass** (114 files, run twice for stability), clean `tsc`/build.

Full design writeup: `docs/work/aqp-evict-duplicate-legs/design.md`.

## 0.32.0 — 2026-12-15

**MINOR — three new generic, reusable step-planner built-ins (`khronoton.dirty-read`, `khronoton.fan`, `khronoton.fits`), making "scan off-chain, act on-chain" a first-class engine primitive instead of something each planner hand-rolls. Purely additive: zero schema changes, zero changes to `pure/run-advance.ts`, zero changes to `evict.ts`/`unstall.ts`/`inject.ts`.**

**Motivation (hub-side handoff):** a Pact heavy scan inside a transaction is charged
against the 2,000,000 block-gas ceiling; the identical scan at `/local` is charged
against 100,000,000 — effectively free. A real Ouronet vault crossed the transaction
gas ceiling purely by gaining ~45 users, a fate every on-chain O(n) walk in the system
shares. Today, every planner that needs "scan off-chain, act on-chain" (`evict.ts`,
`unstall.ts`, `inject.ts`) hand-rolls its own version of the same shape. These three
built-ins make it reusable, composed entirely via the engine's EXISTING multi-step +
yield-carry machinery (`yield_as` / `{"$yield":"<name>"}`) — no new schema, no new
engine concept.

**`khronoton.dirty-read`** (`src/server/planners/dirty-read.ts`) — runs an arbitrary
Pact expression at `/local` (no gas, no signing, no transaction) via the existing
`dirtyReadPlan` helper, recursively unwraps Pact's `{"int":n}` integer encoding via a
new pure helper (`src/server/pure/unwrap-pact-int.ts`'s `unwrapPactJson`, a
never-throwing, non-mutating recursive walk), and stores the result as the step's
yield (`{legs: [], yield: ...}` — the already-shipped zero-legs-plus-yield shape).
Requires `step.yield_as` to be set; throws before ever touching the chain if it
isn't, and never swallows a read failure as "nothing to do."

**`khronoton.fan`** (`src/server/planners/fan.ts`) — chunks a bound list (typically a
`{"$yield":"<name>"}` reference, already resolved to a real array by the engine's
existing mechanism before this planner runs) into disjoint, FIXED-size slices (the
last slice may be shorter) and emits one parallel leg per slice for a caller-supplied
"fed-slice" Pact call, each leg's payload carrying its own slice under a configurable
key (default `"slice"`). Deliberately plain fixed-size chunking, not the existing
gas-adaptive `splitPlan` prober `unstall.ts` already uses — a different, already-served
use case. An empty list produces zero legs, relying on the existing "nothing owed"
barrier-clearing behavior, unmodified.

**`khronoton.fits`** (`src/server/planners/fits.ts`) — simulates a primary call; on
the existing gas-refusal signal (`typeof result.gasUsed === "number"`, the same
convention `attemptSingleTxFirst`/`evictPlanner`/`injectPlanner`/`unstallPlanner`
already key off), plans a declared fallback call instead; any other simulate failure
rethrows as a genuine error. Generalises `injectPlanner`'s own existing
`CC_InjectFinalize`→`CC_Inject` two-tier pattern to two arbitrary caller-supplied
calls — `inject.ts` itself is untouched.

All three register in `STEP_PLANNERS` exactly like the 5 existing planners and are
wired into the `/server` barrel (`src/server/index.ts`) plus `BUILTIN_DESCRIPTORS`
(`src/builtins/descriptors.ts`) for the offline JSON-Schema/Markdown docs generator
(now reporting 10 planners, up from 7) — the live ChainedBuilder UI needs no changes,
since it already renders any planner name via a raw-JSON params textarea.

A new end-to-end test (`src/server/planners/khronoton-builtins-integration.test.ts`)
proves the handoff's own worked example — dirty-read 25 stale users → fan into 3
slices of ≤12 → the existing, completely unmodified `ouronet.aqp-inject` — drives a
real `driveRunOnce` call to a `succeeded` run.

Full design writeup: `docs/work/scan-then-fan-builtins/design.md`.

Built TDD across 7 tasks in 3 dependency waves (4 independent implementer passes),
then reviewed via nectar: independently re-verified zero diff against
`evict.ts`/`unstall.ts`/`inject.ts`/`store/steps.ts`/`store/chain.ts`/
`pure/run-advance.ts`, independently hand-traced `unwrapPactJson`'s adversarial cases
(a 2-key object is correctly never mistaken for Pact's single-key `{int:n}` shape; a
non-integer `{"int":1.5}` is left unchanged, never thrown), independently confirmed
the zero-legs-plus-yield path clears the barrier vacuously on every pass (not just
the first), independently hand-verified `fan`'s chunking arithmetic, and confirmed
the caller-supplied-`pactCode` surface introduces no new injection risk (payload
binding stays exclusively via `addData`, never string-concatenation — the same trust
boundary a `mode:'single'` step's own author-supplied `pact_code` already has). One
LOW stale doc-comment count (`src/server/index.ts`) found and fixed during review.
**1754 specs pass** (113 files, run twice for stability).

## 0.31.0 — 2026-12-07

**MINOR — two real production stranding bugs closed in the chained-run driver (legs stuck `submitted`/`pending` forever under a run that already reports `succeeded`), plus a new reconciliation sweep to heal data already stranded before this shipped.**

**Incident:** hub-side handoff reported `VaultRewardsEvictor` run `b1575bed` — step 1 =
164 legs, 0..154 `confirmed`, the last 9 stuck `submitted` forever even though the run
itself reported `succeeded`. All 9 had genuinely MINED `success` on-chain (verified via
`/poll`) — the DB confirmation was simply never recorded. Also seen on
`IgnisDistributor` run `0326f5d9`, and older evictor runs `2fabc3d7`/`516d3465`.
Globally: 19 `submitted` + 7 `pending` legs stranded under terminal runs.

**Root cause #1 — `handleReplanStepInner`'s zero-new-legs branch.** When a
`mode:'planner'` step's registered planner returned zero NEW legs this pass (e.g.
because the step's deadline passed while a batch's tail was still `submitted` —
already mined, just not yet poll-confirmed — and the planner, re-consulted, correctly
sees nothing more FOR IT to plan), the branch unconditionally advanced/succeeded the
run with no check that the step's OWN previously-created legs had all reached a
terminal status. **Fixed:** the branch now requires BOTH "planner has no more work"
AND "no leg this step has EVER produced, across every `attempt` generation, is still
open (`pending`/`submitted`)" before advancing. When not cleared: any current-generation
`pending` leg gets its own submit attempt (the deadline-exceeded path that reaches this
branch runs BEFORE `advanceRun`'s own normal submit-leg dispatch), every `submitted` leg
of any generation gets polled, and the run is failed outright — rather than deferred
forever — once every leg still open has exceeded its OWN declared transaction `ttl`
(seconds; Chainweb itself rejects an expired command, so this is a mathematically sound,
not arbitrary, circuit breaker). A `pending` leg never participates in that circuit
breaker, matching `handleSubmitLeg`'s own pre-existing no-retry-cap design.

**Root cause #2 (found while closing a review-flagged test gap for root cause #1's
fix, not in the original report) — the SAME stranding was still reachable through a
different door.** `advanceRun`'s own pure barrier check (`pure/run-advance.ts` step 3)
only ever sees the CURRENT attempt generation's legs; when it fires, `executeAction`'s
`"advance-step"` case called `handleAdvanceStep` unconditionally, bypassing root cause
#1's fix entirely. Concretely: a step's generation 0 has one leg fail and a sibling leg
still `pending` when a deadline-exceeded re-plan bumps the attempt; generation 1's own
leg confirms; the pure barrier, seeing only generation 1, fires `"advance-step"`
directly — silently succeeding the run while generation 0's orphaned `pending` leg
strands forever. Confirmed empirically with a fully unmocked reproduction before being
fixed. **Fixed:** the same barrier check (and its "not cleared" remediation) is now
shared by and enforced at BOTH call sites. A fresh submit attempt is deliberately
never given to an older generation's orphaned leg (only the current generation's) —
resubmitting it risks a redundant on-chain transaction for work a planner that
re-derives its plan from live chain state may already independently cover; such an
orphan instead holds the run open forever (a human-operator-backstop case), never
silently stranded.

**Added — `reconcileStrandedLegs(ctx)` + `listStrandedSubmittedLegs`:** the above
prevents this stranding going forward; it does nothing for data already stranded
before this shipped. `listStrandedSubmittedLegs` (`store/runs.ts`) is a new,
status-agnostic, cross-run query — every `submitted` leg with a request key, including
under an already-terminal run (the only way to heal one, since
`advanceInFlightRunsOnce` never revisits a terminal run again). `reconcileStrandedLegs`
(`runs-driver.ts`) groups the results by chain, polls each chain at most once, and
confirms/fails each leg from the real on-chain result — exactly the hand-healing the
original handoff describes doing manually for `b1575bed`'s 9 legs. Host-driven cadence,
same posture as `codexCronotonTickOnce`/`advanceInFlightRunsOnce` — this package does
not wire its own schedule for it.

Full design writeup: `docs/work/zero-legs-replan-strands-legs/design.md`.

Reviewed via nectar across two passes: the first covered the original fix bundle
(root cause #1 + the companion sweep) and came back clean on correctness, flagging two
test-coverage gaps and a plausible-but-unconfirmed cross-generation risk, closed by
three new regression tests before the second pass. The second, follow-up pass covered
root cause #2 (discovered while closing those gaps) and the corrected barrier predicate
— independently reproduced both the bug (via a byte-for-byte revert-and-rerun of the
new regression test against the old code) and the fix, finding no further defects.
**1715 specs pass** (108 files, run twice for stability).

## 0.30.1 — 2026-12-06

**PATCH — three fixes shipping together: a single-tx-first headroom guard against firing a boundary transaction that then reverts, plus closing every path that guard's own ceiling resolution could throw out of.**

**Fix 1 — `single-tx.ts`'s `attemptSingleTxFirst` could fire a transaction that
was always going to revert.** Its only fan trigger was a STRICT over-ceiling
breach on the `/local` probe (`!sim.ok` with a numeric `gasUsed`). A
STATE-DEPENDENT full flow (one looping over owed distribution legs) can meter
MORE on-chain at actual mine time than its probe predicted — plus a mined tx
additionally pays size+overhead the same ceiling must cover. Measured live:
`IgnisDistributor`'s probe fit just under a 2,000,000 ceiling, fired as one
tx, and reverted with `"Gas limit \"2000000\"exceeded: 2000115"` — real gas
burned on a transaction that could never have succeeded, instead of safely
fanning into its 12-step chain. `OuroMinterStageTwo` (same flags) never hits
this: its full-flow is comfortably over the ceiling on fan days (the strict
refusal catches it) and comfortably under on single days — never on the
boundary the way Ignis's flow sits. **Fixed:** after a successful simulate,
before firing, a new headroom guard fans instead when `gasUsed` exceeds the
more conservative of `maxSimulatedGasFor(ceiling)` (`pure/gas-declaration.ts`'s
own drift-RESERVING variant — ceiling minus size, overhead, and the full
~0.5% size-drift reserve, since a `/local` probe is not a reliable predictor
of a state-dependent mine) and `ceiling * 0.975` (an extra ~2.5% cushion for
state drift the size model alone doesn't capture) — effectively `1,950,000`
at today's 2,000,000 ceiling. A `config.singleTxGasGuard` override wins
first, same precedent as `config.autoGasCeiling`. Three tests pin the band
(a probe at 1,960,000 — which the size-drift bound alone would have fired —
now fans; a comfortably-fitting probe still fires; the override still wins).

**Fix 2 — the guard's own ceiling resolution could throw OUT of two
documented-never-throw paths, permanently orphaning a one-time row.**
Resolving the headroom guard's ceiling (`resolveCeiling`, shared with
`resolvers.ts`'s pre-existing single-tx server-resolver guard) can make a
LIVE chain read (`client.getBlockGasLimit()`) — and neither call site
wrapped it. A real adapter's live read failing (node down, RPC error,
timeout) propagated straight out of `attemptSingleTxFirst` and
`fireWithServerResolver`/`fireByServerResolver`, both of which are
documented to never throw (the tick reads `result.ok`). For a ONE-TIME
single-tx-first row specifically, `tick.ts`'s `claimDueCodexCronoton` runs
BEFORE either of these — already advancing/clearing `next_fire_at` — so an
escaped throw permanently orphans the row: no fire record, no terminal
intent, the schedule never re-arms, and the row never gets another chance.
For a server-resolver row, the per-row catch isolates it but the schedule
still looks healthy while nothing it was draining/settling ever lands,
invisible but for a `console.error`.

**Fixed at the root, not just at each call site:** `resolveCeiling` itself
(`executor.ts`) now catches a REJECTING `getBlockGasLimit` and falls back
to the static `AUTO_GAS_CEILING`, exactly like it already did for an absent
method or an out-of-range resolved value — matching `ChainClient.
getBlockGasLimit`'s own doc comment verbatim ("falls back... on ANY FAILURE
OR ABSENCE", `seams.ts`), which the implementation had quietly never
actually honoured for a rejection. This benefits EVERY caller universally —
every `simulate`/`fire`/`submit` call across the whole engine, not just
single-tx-first — so a transient hiccup now degrades all the way through to
a normal, successful fire using the known-good static default, strictly
better than either throwing or needlessly fanning a tx that would have fit
fine under the real ceiling anyway. `resolvers.ts`'s own `fireWithServerResolver`
and `single-tx.ts`'s new headroom guard BOTH also gained their own `try`/`catch`
around the remaining, different failure mode this root fix does not cover —
`runtime.createClient`/`getPactUrl` throwing SYNCHRONOUSLY, which happens
*before* `resolveCeiling` is ever reached — degrading to the same safe
postpone/fan outcome. New regression tests cover: `resolveCeiling` itself
falling back (not throwing) on a rejecting `getBlockGasLimit`
(`executor.test.ts`); `attemptSingleTxFirst` firing normally (not throwing,
not fanning) through that same hiccup (`single-tx.test.ts`);
`attemptSingleTxFirst` falling through to a fan when `createClient` itself
throws (`single-tx.test.ts`); `fireWithServerResolver`/`fireByServerResolver`
degrading to a genuinely successful fire through the `getBlockGasLimit`
hiccup, and postponing (not throwing) when `createClient` itself throws
(`resolvers.test.ts`, replacing two now-superseded tests that assumed the
hiccup would still reach that file's own guard).

Reviewed via nectar across two passes (proportionate to real on-chain
financial behavior — whether a transaction fires or fans): the first pass
independently re-verified the core arithmetic (`maxSimulatedGasFor(2e6) =
1,989,402`, effective guard `1,950,000`) and traced the claim-before-fire
ordering in `tick.ts` directly rather than trusting the report. The second,
full-bundle pass caught a HIGH finding — `single-tx.ts`'s own new headroom
guard had the identical unguarded `createClient`-throws gap `resolvers.ts`'s
sibling fix was written to close, one call site over, with no test coverage
— fixed before shipping, plus a LOW doc-accuracy fix (`resolveCeiling`'s own
doc comment had incorrectly credited `dirtyReadPlan` as a beneficiary; it
deliberately never calls `resolveCeiling` at all). **1699 specs pass.**

## 0.30.0 — 2026-12-05

**MINOR — streaming progress for the whole-chain dry run. Real case: a single planner step fanning out to 172 legs, each a signed `/local` round trip — per-STEP progress alone is not enough; per-LEG progress within a step is the real win.**

**Problem:** `simulateChainBody`/the packaged `ChainedBuilder` "Dry run" panel
ran server-side and returned one JSON blob at the end — for a big cronoton
the operator stared at a frozen screen for hundreds of node calls.

**Added, purely additive — the final result is byte-identical whether this
is used or not:**

- `src/server/chain-simulate.ts`: `simulateChainBody(input, ctx, hooks?)`
  gains an optional 3rd `SimulateChainHooks` argument — `onStart` once up
  front, `onSingleTx` once after the single-tx-first probe, `onStepStart`
  before each step, `onStep` right after each step's outcome is finalized,
  and `onLeg` once per planned leg of a fanning-out planner step (the one
  that actually unfreezes a 172-leg step). Every hook call is wrapped in a
  new `safeHook` helper (swallow-on-throw) so a misbehaving consumer can
  never break the walk it's only observing.
- `src/handlers/chain.ts`: a wire-shaped `ChainSimulateHooks` mirror
  (re-exported from `/handlers`), confirmed field-for-field identical to
  the server-native type.
- `src/provider/adapter.ts`: `KhronotonAdapter` gains an OPTIONAL
  `simulateChainStream?(body, hooks, opts?): Promise<ChainSimulateView>` —
  same final result as the pre-existing `simulateChain?`, not required, no
  reference adapter implements it (same posture as `commitChain?`); the
  TRANSPORT (chunked NDJSON, SSE, …) is entirely the host's concern.
- `src/ui/chained/ChainedBuilder.tsx`: `handleSimulate` prefers
  `simulateChainStream` when the injected adapter provides it, rendering a
  live "Simulating step i/total · leg d/t" progress line and filling step
  cards in incrementally (reusing the existing `SimPanel` component — no
  new rendering path), falling back to the one-shot `simulateChain`
  unchanged otherwise. The Result pane now becomes visible the moment
  Simulate is clicked, not only once it resolves, so a long stream's
  progress stays on screen for its whole duration.

**One real finding caught and fixed before shipping:** making the Result
pane visible up front meant a streaming run that populated partial results
via a few hooks and then ultimately REJECTED (e.g. a transport drop
mid-stream) left the pane showing that partial data styled identically to a
genuine complete result — worse than the old behavior, where a failure
always left nothing on screen. Fixed: the failure path now always resets the
displayed result to empty before alerting, with a dedicated regression test
proving a mid-stream rejection never leaves a misleading partial summary on
screen.

Reviewed via nectar (proportionate to a feature spanning server hooks, a
wire-type mirror, and UI wiring): confirmed every hook call site is
genuinely swallow-on-throw, confirmed the new hook's only non-null assertion
is safe on every reachable path, confirmed the hook plumbing is a pure side
effect with zero influence on the walk's existing outcome computation,
confirmed the wire/server type mirrors have zero field drift, and confirmed
the one real finding above — fixed, with its own confirmed-red-then-green
regression test. **1690 specs pass.**

## 0.29.0 — 2026-12-04

**MINOR — `ouronet.aqp-evict` scale-awareness: a decoupled, generous plan-read ceiling plus fan-out TTL sized to total batch mining time. Includes a critical finding: the handoff's proposed "cursor loop over `URHC_BuildEvictSlicePlan`" is not achievable from this package — the contract has no such primitive.**

**Critical finding, verified by reading the real on-chain contract source
directly** (`describe-module` via Pythia's `/stoachain/read`), not assumed:
`AQP-EVCT::URHC_BuildEvictSlicePlan(fvt-id, slice-count)` internally runs the
exact same full `URHC_BuildEvictPlans` scan on EVERY call, then partitions the
already-computed result — it provides zero per-call compute relief, and looping
over it would multiply the already-heavy scan's cost by the slice count, strictly
worse than one call. The underlying heavy readers (`RPS.URH_FvtPresentUsers`,
`RPS.URHC_BuildInjectScorePlans`) take only `fvt-id`, no cursor/offset at all. A
true unbounded-scale read fix requires an on-chain contract change — out of scope
for this client package; flagged as a follow-up, not attempted as a loop that
would not work.

**Implemented instead — Part 1 (interim, validated live):** the plan-read gas
ceiling is now fully decoupled from the write/block ceiling. New
`PLAN_READ_GAS_CEILING = 100,000,000` (re-exported from `/server`); `dirtyReadPlan`
no longer resolves via the live-`getBlockGasLimit`/`AUTO_GAS_CEILING` path
`simulate`/`fire`/`submit` use — a `/local` read is never mined and buys no gas,
and the node accepts a `/local` gasLimit up to >=1,000,000,000 with no rejection,
returning in ~200ms regardless of the declared ceiling (gas is a cap, not a cost).
All 5 plan-read call sites (`evict`/`unstall`/`stoa-wrap`/`stoa-unwrap`×2) stopped
threading `ctx.config?.autoGasCeiling` (a write-side knob) into the read. Closes
the two vaults the live test matrix showed failing (`OuroLpFarm` ~15M,
`CustodiansVault` ~5-15M, both now comfortably under 100M) — not a fix for an
unboundedly large vault (compute TIME, not gas, is the real ceiling on one
whole-plan read), but correct for every vault size measured so far.

**Part 2 (write-phase fan-out):** already correct — confirmed no artificial cap
exists anywhere in the per-leg `CC_EvictSingleReward` fan-out; no change needed.

**Part 3 (TTL sizing), implemented:** new `pure/fanout-ttl.ts`
(`estimateFanoutTtlSeconds`) sizes a fanned-out batch's `ttl` to its own estimated
total mining duration (`legCount * perLegGas / chainThroughput * safetyFactor`,
floored at the step's configured base, capped below Chainweb's own ttl ceiling) —
verified by reading the real engine that every leg of a parallel step is submitted
within the SAME `driveRunOnce` pass (fast, sequential network round-trips, never
waiting for confirmation between legs), so all legs' `creationTime` land in the
same short window regardless of N while MINING is the slow part — a fixed 600s
step ttl was never audited against an N-leg batch's total mining time, silently
dropping the tail once it exceeds that window. Applied only to the fanned-out legs
(the single combined `CC_FullEvictRewards` leg is always exactly one transaction,
unaffected).

**Flagged, not fixed — the barrier-deadline re-plan risk:** read `run-advance.ts`/
`runs-driver.ts` directly and confirmed `RUN_STEP_DEADLINE_MS` (10 min default, the
whole-step barrier timeout, separate from a tx's own `ttl`) triggers an
unconditional re-plan for any `mode:'planner'` step once it passes with the barrier
unmet — with no check for whether outstanding legs are merely `submitted`
(honestly in-flight) rather than genuinely stuck. For `evictPlanner`, this could
re-include still-outstanding beneficiaries in a new leg generation — genuine
duplicate submission for a large fan-out whose mining time exceeds the deadline.
Immediate mitigation needs no code change: `runStepDeadlineMs` is already a
configurable `Config` field; raise it for any evict-heavy cronoton. The deeper fix
(teaching the deadline check to distinguish stuck-from-draining) would touch
`run-advance.ts`'s core, heavily-reviewed decision function — every cronoton run's
blast radius, not just evict's — deliberately left for its own dedicated
shape→plan→build→review cycle rather than a late addition here.

Reviewed via nectar (two focused passes, proportionate to the business-logic
weight): no findings on either the ceiling-decoupling or TTL-sizing change —
confirmed the 3 write-side `resolveCeiling` callers are untouched, confirmed no
other file derives a plan-read ceiling from write-side config, independently
hand-verified the TTL arithmetic, confirmed the shallow-copy fan-out config never
mutates the shared step config and is computed only on the fan-out path, and
confirmed no stale doc describes the old shared-ceiling behavior as current.
**1674 specs pass.**

## 0.28.2 — 2026-12-04

**PATCH — 0.28.1 was dead on arrival in production: its gas-exceeded regex required a space that the real on-chain message never has, so it never matched and the fan-out fix never engaged.**

**Proven live:** a fresh `VaultRewardsEvictor.json` dry run post-0.28.1 was
byte-for-byte identical to 0.28.0 — steps 1/2/13 still failed with the bare
"Gas limit exceeded" error, still no fan-out, 10/13 green.

**Root cause:** `parseGasExceededAmount`'s regex was
`/Gas limit "\d+" exceeded:\s*(\d+)/` — a LITERAL SPACE between the closing
quote and "exceeded". The real StoaChain/Pact message has NO such space,
verified against actual chain responses in the hub's `codex_cronoton_fires`
table: `Gas limit "1955"exceeded: 2035`, not `Gas limit "1955" exceeded: 2035`.
0.28.1's own regression test used the wrong (with-space) fixture for this exact
reason — the test suite stayed green while the real fix never engaged, the
second time in this fix's short life a synthetic test fixture quietly encoded
the wrong shape as "expected" rather than the real thing production actually
returns (the first being 0.27.2's kebab-case/`{int:n}` plan-entry shape).

**Fixed:** the literal space replaced with `\s*` (zero-or-more), so the regex
matches both the real no-space shape and a hypothetical with-space variant
defensively — `/Gas limit "\d+"\s*exceeded:\s*(\d+)/`. Verified by direct
execution (not just reading the diff) against the real message, a with-space
variant, tab/multi-space variants, and every other "exceeded"-containing string
anywhere in the package — no false positives, no false negatives.

Both the `executor.test.ts` regression test and `evict.test.ts`'s true
end-to-end regression test are re-pinned to the REAL no-space message; a new,
separate, explicitly-labeled-as-defensive test proves the with-space variant
also still parses, so a future Pact formatting change can't silently re-break
this again in either direction. Confirmed red against the pre-fix regex first,
then green.

Reviewed via nectar (treated with extra scrutiny given a test passing while
production stayed broken is exactly the failure mode being guarded against):
the reviewer independently re-executed the regex rather than trusting the diff,
confirmed both new/modified tests are genuinely non-vacuous, confirmed no other
file in the package pattern-matches the old wrong shape, and independently
re-ran the full suite rather than trusting the prior "1665 passed" claim. No
functional findings. **1665 specs pass.**

## 0.28.1 — 2026-12-03

**PATCH — the shared "needs splitting" fan-out signal (`evictPlanner`/`unstallPlanner`/`injectPlanner`) was unreachable for any AUTO-gas transaction whose real cost exceeds the block ceiling, so an over-ceiling combined evict threw instead of fanning out.**

**Proven live** (`VaultRewardsEvictor.json`, 0.28.0, signed `/local` true mode): the
0.28.0 ownership fix is correct (0 ownership errors, 10/13 steps green), but 3 steps
fail on the gas ceiling, not ownership — each is the COMBINED `CC_FullEvictRewards`,
~0.5-1% over the 2,000,000 block ceiling:

    Step 1  OuroLpFarm-x_P-KU2bWWt9         Gas limit "2000000" exceeded: 2020914
    Step 2  SubsidiaryTreasury-x_P-KU2bWWt9 Gas limit "2000000" exceeded: 2015710
    Step 13 CustodiansVault-ps_bB-76OYCJ    Gas limit "2000000" exceeded: 2011781

**Root cause:** `evictPlanner` (and, via the identical shared executor code path,
`unstallPlanner`/`injectPlanner`) fans out only when a failed simulate carries a
numeric `gasUsed`. For an AUTO-gas transaction, `runSimulate` builds the tx with
its `gasLimit` declared AT the resolved block ceiling — so a transaction whose real
cost exceeds the ceiling exhausts its OWN declared gasLimit INSIDE the
preflight/dirtyRead call itself, which Pact reports as `result.status === "failure"`
with a message like `Gas limit "2000000" exceeded: 2020914` — never as a
successfully-metered `gas` figure above the ceiling (that's a separate, already-
working branch). The failure branch returned `{ok:false, error, ...}` with no
`gasUsed` at all, so the fan-out signal was UNREACHABLE for this exact case — every
planner sharing this contract threw instead of splitting.

**Fixed:** new `parseGasExceededAmount(message)` in `executor.ts` parses the metered
gas figure straight out of Pact's own fixed error-message shape
(`/Gas limit "\d+" exceeded:\s*(\d+)/`, `undefined` for any other message, so a
genuine failure keeps rethrowing as a real error). `runSimulate`'s failure branch
now surfaces `gasUsed: parseGasExceededAmount(error)` alongside the existing error
string. Fixed once in the executor (Option B from the report) rather than in each
planner separately, since the "numeric `gasUsed` = needs splitting" contract is
shared by all three. Scope deliberately limited to `runSimulate` — `submitTransaction`
has an identical-looking branch, but every planner's fan-out decision is made
exclusively via `"simulate"` mode, and no caller inspects a `"submit"`-mode error for
this pattern, so extending it would be a type change with zero current consumer.

A true end-to-end regression test (`evict.test.ts`) proves `evictPlanner` now
returns a fanned-out `CC_EvictSingleReward` leg instead of throwing for the exact
measured failure shape — confirmed red against the pre-fix logic first (reverted the
fix, watched it throw `Gas limit "2000000" exceeded: 2015710` exactly as measured
live), then green. A direct `executor.test.ts` regression test covers the same
case in isolation, plus a non-regression assertion that a genuine (non-gas) failure
still leaves `gasUsed` `undefined`.

Reviewed via nectar (single focused correctness pass, proportionate to a shared
executor-level change affecting three planners' fan-out behavior): no functional
findings — confirmed the regex can't be tricked by any other "exceeded"-containing
message in the codebase, confirmed the already-working `gasUsed > ceiling` branch is
untouched, confirmed `unstall.ts`/`inject.ts`'s own consumption is structurally
unaffected, confirmed no caller inspects a submit-mode result for this pattern, and
independently re-traced (not just trusted) that the new end-to-end test would
genuinely throw without the fix. One doc nit caught and closed: the new code
comment's design-doc citation pointed at a file that didn't exist yet — created.

**Explicitly out of scope (Option C, per the report):** a leg that is ITSELF over
the ceiling needs real slicing (`AQP-EVCT::URHC_BuildEvictSlicePlan`/
`CCp_EvictMultiRewards`) — not needed for the 3 vaults this fix targets, but will be
needed for a future large vault (e.g. `OuroLpFarm`'s own 22-leg/~5M-gas plan READ,
already flagged separately). **1664 specs pass.**

## 0.28.0 — 2026-12-03

**MINOR — breaking addition to `ouronet.aqp-evict`'s params contract: `executor` is now a required field, no longer derived from the step's signer.**

**Symptom, measured on a live dry run of `VaultRewardsEvictor.json` immediately
after 0.27.2 shipped:** the SAME failures, byte-for-byte, on every vault with
anything outstanding —

    Executor k:0ddd... is not the owner of FVT <id> (owner is Ѻ.éXødV...)

**Root cause:** `evictPlanner` derived `executor` as `` `k:${signers[0].publicKey}` ``
and passed it to `CC_FullEvictRewards`/`CC_EvictSingleReward`. Both entrypoints
reach `AQP-FVT::UEV_ExecutorIzFvtOwner`, which enforces EXACT STRING EQUALITY
against the FVT's own glyph owner-konto (`RPS::UR_FVT|OwnerKonto fvt-id`) —
confirmed live that every FVT's owner-konto is a glyph account, never a `k:`
account, so a synthesized `k:<pubkey>` string can structurally never match. This
fails on every FVT, on every chain, the instant that vault has anything
outstanding — vaults reporting "ok 0 legs" were never evidence the planner
worked, only that the broken check was never reached. The exact same bug class
`ouronet.aqp-inject` was fixed for in 0.16.0 (`InjectPlannerParams.executor`, a
required, explicit, glyph-validated param); `aqp-evict` never got the equivalent
fix because it never exposed an `executor` param at all.

**Fixed, mirroring `inject.ts`'s own 0.16.0 fix exactly:** `EvictPlannerParams`
gains a required `executor: string` field; param validation requires it
alongside `fvtId`/`patronAccount`; a shape guard rejects empty or `k:`-prefixed
values before ever touching the chain (same guard logic as `injectPlanner`'s own,
with an evict-specific error message citing `UEV_ExecutorIzFvtOwner`/owner-konto,
not inject's DPTF-balance rationale). The signer-derivation line is deleted;
`signers` is still required (needed to build/sign a leg, and to prove
ownership/guard of the executor glyph account at sign time) but is no longer the
SOURCE of the executor string. `BUILTIN_DESCRIPTORS["ouronet.aqp-evict"]` gains
the matching `executor` param descriptor, so the chained builder UI
renders/validates it automatically — no UI code change needed.

**This is a breaking addition to the planner's params contract** — any existing
`ouronet.aqp-evict` step config must add this field, same as 0.16.0's own
`aqp-inject` breaking addition. The cronoton author supplies the FVT's real
owner-konto value directly — obtainable live via
`(RPS.UR_FVT|OwnerKonto "<fvt-id>")`, a dirty read.

Every existing test fixture across 4 files updated from the signer-derived `k:`
value to an explicit glyph `executor`; 3 new tests mirror `inject.test.ts`'s own
equivalent cases (missing/empty/`k:`-prefixed `executor`, all confirmed to fail
before ever calling the chain). Reviewed via nectar (single focused correctness
pass): no functional findings — one cosmetic wording-parity nit against
`inject.ts`'s own error message, closed. **1662 specs pass.**

**Separately flagged, not fixed here, per the report:** `OuroLpFarm`'s plan READ
alone measures ~5,016,505 gas for 22 legs — over StoaChain's ~2,000,000 ceiling
before any payout is attempted (refines 0.27.2's own note, which described a
single leg at that cost; it is actually the whole plan read). `URHC_BuildEvictSlicePlan`/
`CCp_EvictMultiRewards` exist for this; not prescribed, left for a future pass.

## 0.27.2 — 2026-12-03

**PATCH — `ouronet.aqp-evict`'s plan read validated the WRONG shape, rejecting every real non-empty plan `URHC_BuildEvictPlans` ever returned.**

**Symptom, measured on a live dry run** (`VaultRewardsEvictor.json`): every step with
an outstanding plan failed with `"URHC_BuildEvictPlans returned a malformed plan
entry (expected string beneficiary/scoreEntityId/rewardDptfId and an integer
scoreEntityType)"`, while steps whose plan happened to be empty read "ok 0 legs" —
looking healthy for the wrong reason.

**Root cause:** `isWellFormedEvictLeg` demanded camelCase keys
(`scoreEntityType`/`scoreEntityId`/`rewardDptfId`) and a bare JS number for the score
type. The real on-chain response uses Pact's own canonical JSON encoding — kebab-case
keys and `{"int": n}` for an integer — confirmed live against mainnet block 798788
(`"score-entity-type":{"int":3}`, not `scoreEntityType:3`). Only `beneficiary`
matched by accident. `data.every(isWellFormedEvictLeg)` is vacuously `true` on an
empty array, which is exactly why 5 of 13 steps in the reported dry run looked
healthy while this planner had never once accepted a real leg in production. This
was the planner's own bug, not the contract's — kebab-case keys and `{"int":n}` are
Pact's own encoding and the Ouronet convention; `AQP-EVCT` itself is correct.

**Fixed:** `isWellFormedEvictLeg` (a pure type guard) replaced with
`unwrapPactInt`/`normalizeEvictPlanEntry`, which map kebab → camel and unwrap Pact's
`{int:n}` encoding at the boundary instead of merely gatekeeping the wrong shape.
Same fail-closed, all-or-nothing semantics preserved (one malformed entry still
rejects the whole plan). `pool-id`/`claimable` are read-but-never-touched —
`claimable` specifically is never parsed as a JS number, since it carries up to 24
decimal digits, past `Number`'s safe precision. The two WRITE legs
(`CC_FullEvictRewards`/`CC_EvictSingleReward`) were already sending correct
kebab-case payload keys — only the READ-side validation was wrong.

Every fixture across `evict.test.ts` and the 3 other files that drive the real
`evictPlanner` end-to-end (`runs-driver.test.ts`, `execute.test.ts`,
`steps.test.ts`) had been quietly encoding the SAME wrong shape as "expected" —
exactly how this escaped review — now corrected to the real kebab/`{int:n}` shape,
plus a new test using a fixture captured verbatim from the live mainnet read
(including the two ignored extra fields, proving tolerance of unconsumed data).
`unstall.ts`/`inject.ts`/`stoa-unwrap.ts` were checked and confirmed to have no
analogous bug (none of their own chain reads return a nested, kebab-keyed object).

Reviewed via nectar (single focused correctness pass): one LOW caught — a comment
in `stoa-unwrap.ts` still cross-referenced the removed `isWellFormedEvictLeg` by
name; updated to `normalizeEvictPlanEntry`. All other checks (the int-unwrap
logic's edge cases, fail-closed semantics, no field leakage, fixture accuracy,
extra-field tolerance, the `unstall.ts`/`inject.ts` sweep) came back clean.

**Explicitly out of scope, per the report:** a separate contract-side defect on one
step (ships fixed upstream as Ouronet PureV58, not ours to fix); and the gas-ceiling/
slicing concern for a real vault's full-evict transaction (a single leg can need
~5,000,000 gas, over StoaChain's ~2,000,000 block ceiling — `URHC_BuildEvictSlicePlan`/
`CCp_EvictMultiRewards` exist for this, flagged by the reporter, not prescribed, left
for a future pass). **1659 specs pass.**

## 0.27.1 — 2026-11-29

**PATCH — `ChainedBuilder`'s read-only Raw JSON pane neither scrolled vertically nor wrapped long lines, found on a live 65+-line cronoton (`OuroMinterStageTwoV2`) immediately after 0.25.0 gave the pane its CodeMirror gutter.**

**Bug 1 — no vertical scroll:** `RawJsonCodeMirror.tsx` passed only `height={resolvedHeight}`
to `<CodeMirror>`. Confirmed by reading `@uiw/react-codemirror`'s own source directly (not
guessed): that prop only injects a THEME rule (`EditorView.theme({'&': {height}})`) targeting
the internal `.cm-editor` node — it never sets an inline style on the wrapper `<div>` the
library itself renders. Without an inline height, that wrapper's own height is `auto`, and a
percentage height resolves to `auto` against a non-definite ancestor per CSS — so `.cm-editor`
grew to fit the ENTIRE document instead of being bounded, and `RawJsonViewer.tsx`'s
`overflow: "hidden"` wrapper then clipped the overflow instead of scrolling it. A short
Pact-code snippet never grows large enough to expose this; a full cronoton's raw JSON always
does (`PactCodeMirror.tsx` has the same latent gap, flagged as a backlog note — out of scope
since it was never reported as a visible bug). Fixed: `style={{ height: resolvedHeight }}`
added alongside the existing `height` prop — `style` is confirmed absent from the library's
own excluded-prop list, so it flows straight through to the wrapper `<div>` via its `other`
spread, giving it the definite height the percentage math needs.

**Bug 2 — no line wrapping:** a step's ~1000-char `pactCode` string (one JSON line) overflowed
horizontally with no scrollbar, silently cut off — no extension anywhere set
`EditorView.lineWrapping`. Fixed: `extensions` now built via a new exported
`buildRawJsonEditorExtensions()` (`[json(), EditorView.lineWrapping]`), mirroring
`PactCodeMirror.tsx`'s existing `buildPactEditorExtensions()` precedent exactly (stable
module-level array, avoiding an unnecessary CodeMirror `StateEffect.reconfigure`).

New `RawJsonCodeMirror.test.ts` (plain `.ts`, same jsdom-safe boundary as
`PactCodeMirror.test.ts`) proves the extensions array carries `EditorView.lineWrapping` and
stays a stable reference. The `style`/height half of the fix has no direct test — CodeMirror
cannot be mounted/measured under jsdom at all, the same documented constraint this pane's test
suite already works within. Reviewed via nectar (single focused correctness pass,
proportionate to a small, well-contained fix): no findings — independently re-derived the
`style`-prop reasoning straight from the library's source rather than trusting the brief,
confirmed `resolvedHeight` is computed once and used identically in both props, confirmed the
fix stays entirely inside the lazy-loaded CodeMirror path with zero change to the
SSR/jsdom-safety fallback contract, and confirmed no stale doc comments elsewhere now assert
something false about this pane. **1658 specs pass.**

## 0.27.0 — 2026-11-28

**MINOR — follow-on fix for 0.26.0: `dirtyReadPlan` never set a `gasLimit` at all (silently defaulting to the SDK's own bare 2500, far below what Ouronet's own heavy-read entrypoints need), and `stoa-unwrap.ts` called a renamed, non-existent core member.**

**Bug A — measured on a live dry run immediately after 0.26.0 shipped:** every `ouronet.aqp-unstall`
step now failed with `"Gas limit \"2500\" exceeded: 40001"`. 0.26.0's new `dirtyReadPlan` helper
built its transaction via `setMeta({ chainId })` only — `@kadena/client`'s own builder defaults an
omitted `gasLimit` to 2500, and Pact's LOCAL EXECUTION still enforces whatever limit a command
declares even though a `dirtyRead` buys no gas. Ouronet's `URH_`/`URHC_`-prefixed entrypoints are
heavy reads by convention (measured against mainnet: 85,025-266,061 gas for five real vault scans)
— no fixed default could ever cover them. `stoa-wrap.ts`/`stoa-unwrap.ts` never exposed this by
luck, not design (their own probes cost ~4 gas). Fixed: `dirtyReadPlan` now resolves its `gasLimit`
through the SAME `resolveCeiling` helper `simulate`/`fire`/`submit` already use (override → cached
→ live `getBlockGasLimit()` → `AUTO_GAS_CEILING` fallback) — a dirtyRead buys no gas, so there's no
cost to sizing it at the full block ceiling. `resolveCeiling` itself is now decoupled from a whole
`ExecutorCtx` (takes a plain `ceilingOverride: number | undefined`); `dirtyReadPlan` gained an
optional 5th `ceilingOverride?: number` parameter, threaded through from `ctx.config?.autoGasCeiling`
at all 5 of its planner call sites. New regression tests prove the resolved `gasLimit` is well
above 2500, the live-fetch-preferred and explicit-override-wins branches both work.

**Bug B — `stoa-unwrap.ts` called `ouronet-ns.DALOS.UR_AccountKadena`**, renamed to `UR_AccountStoa`
in Ouronet's own Kadena->Stoa sweep; the old name no longer resolves on the live chain at all (a
RESOLUTION error, which `try` cannot catch — this planner has never worked against a live chain
until this rename). Fixed everywhere it appeared.

Reviewed via nectar (single focused correctness pass — a narrow fix building directly on an
already-fully-reviewed 0.26.0 change): no findings. **1654 specs pass.**

## 0.26.0 — 2026-11-28

**MINOR — fix the three AQP write planners (`ouronet.aqp-unstall`/`ouronet.aqp-inject`/`ouronet.aqp-evict`) calling core Pact modules directly, which Ouronet's architecture refuses two independent ways; and stop every plan read across all AQP/STOA planners from accidentally consulting the gas station at all.**

**Measured on a live 13-step dry run** (`OuroMinterStageTwoV2`, signed `/local` true mode): every
`ouronet.aqp-unstall` step failed with `"Failed to buy gas: Payable Modules / form count not
satisfied"`, while every hand-written `ouronet-ns.DSP`/`TS*` step in the SAME run passed.

**Gate 1/2 — not a payable module, no calling module.** `unstall.ts`/`inject.ts`/`evict.ts` built
WRITE legs calling `ouronet-ns.AQP-FVT`/`AQP-EVCT` entrypoints directly. Ouronet's
`DALOS.GAS_PAYER` whitelists a single-form exec by prefix (`"(coin.C_"`, `"(ouronet-ns.TS"`,
`"(ouronet-ns.DSP"`, `"(ouronet-ns.STOAICO."`) — `AQP-FVT.*`/`AQP-EVCT.*` match none of these, so
gas can never be bought; separately, the core entrypoints themselves refuse any call with no
calling module. `TS02-C3` (Talos) is the only client-reachable path — OuronetUI's own UI already
routes through it. Fixed: every write leg in these three planners now calls through
`TS02-C3.<Module>|<Entrypoint>` (e.g. `TS02-C3.AQP-FVT|CCp_FvtFixSlice`) — the `|` is part of the
literal function name, not a namespace separator; signatures and argument order are identical,
this is a path change only. Plan reads (pure on-chain reads) stay on the core module directly —
Talos exposes client write entrypoints only, by design.

**The read-only bug — the one that actually blocks today.** Measured proof: three of the five
failing vaults have zero stale users, and a zero-stale vault returns `[]` BEFORE ever building a
write leg — yet still failed. Every plan read (`unstall.ts`'s `URH_FvtStalePresentUsers`,
`evict.ts`'s `URHC_BuildEvictPlans`, `stoa-wrap.ts`'s/`stoa-unwrap.ts`'s balance/account probes)
went through `executeCodexTransaction(leg, "simulate", ctx)`, inheriting the step's own AUTO-gas
config. Under AUTO gas that calls `client.preflightRead`, which runs Kadena's full local-preflight
pipeline — including `buy-gas`/`redeem-gas`, exactly where the Gate-1 whitelist is enforced — even
though nothing is being submitted. Switching a step to MANUAL gas does not fix this properly
either; it only happens to land on `dirtyRead` as a side effect of `runSimulate`'s own branch.
Fixed: a new `dirtyReadPlan(runtime, chainId, pactCode, payload)` helper (`executor.ts`, re-exported
from `/server`) builds a bare, unsigned, zero-signer transaction (no gas meta, no gas payer at all)
and reads it via `runtime.createClient(...).dirtyRead(tx)` directly — never through
`executeCodexTransaction`, never `preflightRead`-eligible, regardless of the step's own gas mode.
Applies to every plan read across `unstall.ts`/`evict.ts`/`stoa-wrap.ts`/`stoa-unwrap.ts`. NOT
applied to `inject.ts`, which has no plan read — its two `simulate` calls are real candidate WRITE
transactions being probed to decide which to submit, and correctly keep their gas-sponsorship
measurement.

Reviewed via nectar (full correctness + conventions lens dispatch — business-logic changes across
5 planner files plus a new executor primitive warranted the full pass, not a single focused one).
Correctness: no findings. Conventions: 2 MEDIUM — two test files had a leftover comment still
describing the OLD direct-module call target two lines above an already-updated, Talos-routed
assertion; both rewritten. **1650 specs pass.**

## 0.25.0 — 2026-11-28

**MINOR — two ChainedBuilder UX follow-ups (post-0.24.0): a bounded "Result" pane fixing a real page-height-blowout bug, and a Raw JSON pane line-number gutter via CodeMirror.**

**Bug fix (priority) — the Simulate/Run-history output no longer blows out the page on long chains.**
The dry-run `SimPanel` output and the 0.24.0 `RunHistory` block both used to render as unbounded,
full-width `<div>`s appended BELOW the whole pane filmstrip. On a short chain this was a few lines
and unnoticeable; on a 13+ step chain either block could be taller than the viewport, so the
builder's overall height ballooned and the rail + panes (sized to fill a bounded parent, by this
component's own documented mount contract) got dragged into one giant page-level scroll instead of
each scrolling independently. Fixed by adding a 4th toggleable pane, `"Result"`, inserted into the
existing pane filmstrip between Pact code and Fields — a strict extension of the already-generic
`panes`/`fit`/eviction machinery (confirmed by reading it first: none of that math was hardcoded to
3 panes, only the manual Fit-selector's button list is a fixed `[1,2,3]` set, unaffected since
"Auto" already scales to `panes.length`). The pane's content gets a bounded, internally-scrollable
box — a tall run history now scrolls INSIDE its own pane and never changes the builder's height.
Discoverability preserved deliberately, not via a blanket "always show Result": a new
`ensurePaneVisible("result")` fires right after a successful Simulate (mirroring a manual
toggle-click), and the default `visiblePanes` seed swaps "pact" for "result" specifically in edit
mode when the adapter supports `listRuns`/`listRunLegs` — exactly the condition under which
`RunHistory` used to render unconditionally before this release.

**Addition — the Raw JSON pane renders through CodeMirror with a line-number gutter.** New
`RawJsonCodeMirror.tsx`/`RawJsonViewer.tsx`, mirroring the existing `PactCodeMirror.tsx`/
`PactCodeEditor.tsx` SSR-safety split exactly (dynamic `import()`, mounted-gate, `forceFallback`
test seam) — a real browser gets a read-only (`editable={false}`), JSON-mode, line-numbered
CodeMirror instance (new peer dep `@codemirror/lang-json`, optional, same family as the
already-required `@codemirror/*` packages); jsdom/SSR/`forceFallback` keep rendering the exact same
`<pre data-testid="chained-builder-raw-json-pre">` this pane always has, so every pre-existing
Raw-JSON-pane test passes unmodified.

Reviewed via nectar (single focused correctness pass): one MEDIUM caught and fixed — two doc
comments went stale the moment the implementation changed, with `RunHistory`'s own comment
asserting the OPPOSITE of the new code (claiming it's "never a 4th toggleable pane" when that's
now exactly what it is); rewritten to describe the real bounded-pane behavior. No logic bugs found:
explicitly re-verified the `visiblePanes` lazy initializer reads real `editId`/`adapter` values, the
Result pane's empty-state condition is the exact negation of its sibling render conditions, the old
below-the-track blocks are genuinely removed (not duplicated), and the CodeMirror read-only wiring
has no duplicate-testid break. One pre-existing test needed a one-line adaptation (re-opening
"Fields" after a Simulate+Raw-JSON-toggle sequence, since Simulate now legitimately competes for a
pane slot) — a real, intentional behavior tradeoff, not a coverage weakening. **1636 specs pass.**

## 0.24.0 — 2026-11-28

**MINOR — surface a chained cronoton's EXECUTED run history in the packaged `ChainedBuilder`: a real "which step stopped it and why" view, distinct from the existing dry-run preview. Purely additive — absent adapter support, or outside edit mode, nothing changes.**

**Context.** The run/leg store readers (`getRun`/`listRunsForCronoton`/`listRunLegs`/`listInFlightRuns`) and
their handler-layer counterparts (`runsHandler`/`runLegsHandler`, re-exported as `fetchRuns`/`fetchRunLegs`)
already existed and were already re-exported from `/server` and `/handlers` — verified directly against the
built `dist/` output before touching anything, rather than assuming a reported gap was real. The genuine gap
was the client/UI layer: no `KhronotonAdapter` method reached those handlers, and `ChainedBuilder` had no
run-history rendering at all. A multi-step chain only ever showed "succeeded or failed" for the WHOLE run;
there was no way to see which step stopped it, why, how many legs a planner step planned, or the deterministic
result sentence a confirmed step's captured yield produces.

**`KhronotonAdapter` gains two optional read methods**, `listRuns?(id, query?)` and `listRunLegs?(id, runId)`,
following the exact precedent of `commitChain?`/`updateChain?` — optional, not in `REQUIRED_METHODS`, left
unimplemented by both reference adapters (a consumer wires its own routes). `runLegsHandler`'s response body
also now carries the run's named-yield pool (`yields`) alongside `legs` — a "NICE TO HAVE" made possible with
zero new endpoints, since `getYieldPool` already existed and the engine already populates it; this just rides
it along on the one read a UI already has to make per run, instead of a second round trip for step metadata.

**`ChainedBuilder` (edit mode only)** renders a new "Run history" block below the pane filmstrip — deliberately
NOT a 4th toggleable pane (that layout's fit/width math is fixed and heavily tuned for exactly 3; a full-width
block below it, the same tier the dry-run `SimPanel` already lives at, is zero-risk to that math). Gated on
`isEdit && editId && adapter.listRuns && adapter.listRunLegs`; absent any of these, nothing renders. Shows one
row per leg grouped by step, colour-coded by status (`LegStatusBadge`, new — `badges.tsx`), the error message on
a failed leg, an `ExplorerLink` for a landed request key (the same atom `FireHistory` already uses), a leg-count
line for a planner step ("N legs planned"), and `formatStepResult`'s deterministic sentence once a yield-bearing
step's legs are all confirmed — reusing the SAME formatter the dry-run preview already uses, exactly per its own
doc comment's stated intent ("reusable from either the UI... or a server-side fire log").

**Nectar review (single correctness-lens pass) caught one real HIGH bug before it shipped**: the original
zero-legs handling treated "0 legs" as unconditionally healthy, so a step where the run FAILED before planning
any legs at all (`runs-driver.ts`'s `handleReplanStep` terminalizes exactly this way on a plan-time throw with
no prior legs) rendered as "(nothing to do)" with a fabricated `ok: true` result sentence — the one step that
aborted the run was the one step shown as succeeding, precisely inverting the feature's own purpose. Fixed by
consulting the selected run's own `status`/`step_index`: a zero-leg step reads as healthy only once the run is
genuinely past it (or succeeded there); as a real, highlighted failure when the run terminalized `failed` at
that exact step; and as "not yet planned" for an in-flight run still sitting at that barrier. Confirmed red
against the pre-fix logic, then green, via a dedicated regression test.

## 0.23.0 — 2026-11-28

**MINOR — two small `ChainedBuilder` follow-ups found after the hub wired up 0.22.0: a bug fix (the Raw JSON pane was silently crammed onto one unreadable line) and a small additive visibility nicety (a resolver pill visible outside the Fields tab). Purely cosmetic; no other behavior change.**

**Bug fix — the Raw JSON pane's pretty-printing was a self-introduced regression.** `codeText`'s
original (0.19.1-era) implementation called `JSON.stringify(value, null, 2)` directly. During
0.21.0's edit-mode work, that call was factored into a shared `safeStringifyOrNull(value)` helper
(reused by the dirty-check's own comparison values) — and the pretty-print arguments were silently
dropped in the process, regressing the pane back to one long, unreadable line (later keys like
`serverResolver` scrolled off the right edge, invisible). This went unnoticed through two full
nectar review cycles because every test asserting on this pane's content used a substring/regex
match, and `@testing-library`'s default text matching normalizes whitespace (including newlines)
before comparing — a regex check passes identically whether the underlying text is pretty-printed
or crammed onto one line. The hub's own live usage, not this package's test suite, is what actually
surfaced it. Fixed: `safeStringifyOrNull` gains an optional `pretty` parameter (default `false`,
so the dirty-check's two comparison values stay exactly as compact as before — unchanged, and
critically, both sides of that string-equality check still use the identical format); `codeText`'s
own call site now passes `pretty: true`. The new regression test reads `.textContent` directly off
the `<pre>` element rather than using a whitespace-normalizing matcher — the same gap that let the
original regression through.

**A visible resolver pill outside the Fields tab.** `state.serverResolver` was previously visible
only on the Fields tab's "Whole cronoton" sub-tab — an operator viewing the Pact-code pane had no
signal the cronoton was resolver-bound at all. A small pill (`⟳ <resolver>`) now renders in the
always-visible title row (a sibling of the whole pane-toggle block, never nested inside any pane),
so it's visible regardless of which pane(s) are currently shown. Read-only; the editable select
stays on Fields, unchanged. Renders nothing for an ordinary cronoton.

Reviewed via nectar (a single focused correctness pass, proportionate to this change's small size
rather than a full lens dispatch): no findings — directly verified the dirty-check's two comparison
values still use the identical compact format, that `pretty` only changes whitespace never the
underlying value, that the pill's JSX is structurally outside every pane, that the pill and the
Fields-tab select read the exact same `state.serverResolver` scalar, and that pretty-printing
doesn't weaken the existing 0.19.1-era deep-nesting stack-overflow guard.

**1609 specs pass.** `npx tsc --noEmit` clean; `npm run build` clean.

## 0.22.0 — 2026-11-28

**MINOR — `ChainedBuilder` surfaces the fire-time SERVER RESOLVER, so system cronotons (`pool-payout`, `stoicism-mint`, …) can finally be edited in the packaged builder instead of being shunted to the hub's legacy editor. Purely additive; create + ordinary edit are unchanged when the new field/prop are absent.**

Builds on 0.21.0's `ChainedBuilder` edit mode. `ChainCommitBody` gains `serverResolver?: string |
null` (mirrors `description`'s own nullable convention in this interface); `chainedBuilderToCommit`
writes it, `jsonToChainedBuilderState` reads it leniently (null/absent/any non-string JSON type all
degrade to unset, never a hard error). `ChainedBuilder` gains a `serverResolverOptions?:
ServerResolverOption[]` prop — the SAME type the single-tx `Builder`'s own `BuilderHeader` already
uses, falling back to the provider config when omitted — rendering a "Server resolver" select at the
envelope level (Whole-cronoton tab): a package-owned "None (ordinary cronoton)" base option a host
never has to remember to include; pre-selects from `initialDocument.serverResolver`; and, critically,
a persisted resolver absent from the options list (a system-only binding an operator can't pick
fresh) gets a synthetic `"<value> (system cronoton)"` option appended rather than silently falling
back to "None" and mislabeling a system cronoton — exactly the mislabel bug the hub had just fixed in
its own legacy editor. A hint line appears once a resolver is selected, preferring the option's own
`note` (reusing the existing `ServerResolverOption.note` field) over a generic fallback. A resolver
and real chain `steps` are never mutually exclusive anywhere in this implementation — deliberately,
per the design doc's own forward-looking note: `pool-payout` is really a dynamic multi-tx
cross-chain flow that belongs as a multichained planner cronoton eventually, not a single
placeholder tx, and this field must not paint that future migration into a corner.

**Two real bugs caught by nectar review, both now fixed, both in the "silently drops the resolver"
class — the second considerably more severe than the first:**
- A MEDIUM found while building the UI tests themselves: `singleCronotonBody()` (the CREATE-mode
  single-tx commit body AND its own Raw JSON preview, for a single-step cronoton) never threaded
  `state.serverResolver` through its synthetic `BuilderState` — selecting a resolver on a brand-new,
  exactly-one-step cronoton would have been silently dropped from both the commit body and its own
  preview.
- A **CRITICAL** found by the correctness lens: `commitChainedCronoton` (the CREATE-path store
  function for the CHAIN shape — any multi-step cronoton, or one with a single-tx-first variant)
  silently discarded `serverResolver` across all three layers it passes through (the handler adapter
  never read it off the wire body; the store input type had no such field; the parent-row input built
  for `commitCodexCronoton` never set it) — even though the single-tx `commitCodexCronoton` path has
  supported `serverResolver` (including its one-resolver-per-cronoton uniqueness guard and `evented`
  auto-detection) for a long time. Exactly the handoff's own §6 scenario: a resolver-bound cronoton
  created as a genuine multi-step chain would have persisted as an ordinary cronoton, the binding
  silently gone. Fixed by threading `serverResolver` through `handlers/chain.ts`'s
  `toCommitChainInput` → `store/chain.ts`'s `CommitChainedCronotonInput` → the `parentInput` passed
  to `commitCodexCronoton`, with a new store-level regression test against a real in-memory DB.

Also: the gas-gate waiver (`validateConfig`'s existing `autoGasWaived = Boolean(serverResolver) ||
isTriggerOnly(...)`, already shipped for the single-tx builder) is threaded through
`stepBuilderState`/`validateStep`/`canCommitChain` for forward-compatibility — currently redundant
with `validateStep`'s own unconditional `simulateCalibrated: true` bypass (AUTO gas is never blocked
by the chained gate today, resolver or not), but wired through anyway so a future change that makes
per-step calibration conditional won't silently start blocking server-resolver cronotons.

Reviewed via nectar (correctness/conventions/tests): conventions found 2 MEDIUM + 1 LOW doc-comment
accuracy issues (two false "mirrors an existing precedent" claims, one overstated parity claim),
fixed. Tests found 1 HIGH + 4 MEDIUM + 1 LOW coverage gaps (the `singleCronotonBody()` fix was only
proven via preview text, never the real `adapter.commit` call args; the per-option `note` hint
override and the synthetic-option logic's negative case were both completely untested; clearing a
resolver back to "None" was untested; lenient-degrade coverage only covered primitives, not nested
object/array values) — all closed except one, left honestly undone rather than faked: proving
`canCommitChain`/`validateStep` forward `state.serverResolver` into `stepBuilderState` requires
intercepting an internal same-module call, which native ESM's live-binding semantics make
unobservable via `vi.spyOn` on a namespace import (confirmed empirically) — the gap is explained in
a comment at the test site rather than papered over.

**1605 specs pass.** `npx tsc --noEmit` clean; `npm run build` clean (the regenerated schema/field
reference correctly discover `serverResolver` as a new top-level field, confirming the generator's
own "generate from types, never hand-write" guarantee — one existing hardcoded-keys-list test needed
a one-line update to include it).

## 0.21.0 — 2026-11-27

**MINOR — `ChainedBuilder` gains an EDIT MODE: editing an existing cronoton now opens the SAME builder used to create, pre-loaded, with an explicit "Save changes" that updates it in place — mirroring the single-tx `Builder`'s own `editId` precedent. Purely additive; the create path is unchanged when the new props are absent.**

`ChainedBuilder` was uncontrolled + create-only: no `editId`/`initialState`, always seeded
`makeEmptyChainedBuilderState()`, and Save always called `adapter.commitChain` (create). A host had
no way to inject an existing cronoton's state or update it in place.

- **`ChainedBuilderProps` gains `editId?: string` + `initialDocument?: ChainCommitBody`.** The
  document is read ONCE at mount (reusing the SAME `jsonToChainedBuilderState` import logic the
  in-builder "Paste / import" affordance already uses — an existing cronoton's chain-JSON projection
  round-trips through the exact same parser a pasted document would), never re-seeded on a later
  prop change. A host that needs to switch edit targets on an already-mounted instance should
  `key={editId}` the element to force a remount — re-seeding reactively would risk silently
  discarding in-progress edits on any render where the host passes a fresh (even logically
  identical) object reference.
- **`KhronotonAdapter` gains an optional `updateChain?(id, body, opts): Promise<ChainCommitView>`**,
  same optionality convention as `commitChain?`/`simulateChain?` — a host whose backend has no
  chained-update route omits it and Save disables with a clear message.
- **Save, in edit mode:** labelled "Save changes", enabled only once the commit gate passes AND the
  state has genuinely diverged from the loaded baseline (a dirty check — never implicitly armed on
  a no-op load). Always sends the CHAIN shape via `updateChain`, regardless of step count — the
  existing row was created through the chain store, so an edit must update through the same store
  even if it's been edited down to a single step (routing it through the single-tx `adapter.commit`
  would target the wrong store entirely). Goes through the exact same `runGated`/`onNeedConfirm`
  path create already uses — a stale confirm re-prompts identically, no new client plumbing. `onDone`
  receives the KNOWN `editId`, never whatever the response happens to echo.
- **Gating:** `editId` set without `initialDocument` yet (a host that mounts eagerly rather than
  waiting on its own fetch) renders a loading placeholder, never a blank CREATE-shaped form under an
  "edit" label; a document that fails to parse renders a distinct, clear error.

Reviewed via nectar (correctness/conventions/tests; security omitted — pure client-side React state
wiring reusing existing gated call paths). Correctness affirmatively verified the owner's two hardest
requirements hold — "no-save ⇒ no-update" (no code path calls any adapter mutation method outside the
explicit Save click) and the password/fresh-confirm gate (the edit branch's `runGated` wiring is
identical to create's) — and caught one real MEDIUM: the Raw JSON preview and header title both
branched on the raw single-vs-chain predicate unconditionally, so editing a chain down to exactly one
step would have SHOWN a single-cronoton preview while a different (chain-shaped) document was what
actually got saved; fixed. Conventions found 3 MEDIUM + 1 LOW doc-comment gaps (a stale "Commit
routing" summary; the `Builder.tsx` `EDIT_BANNER` precedent silently dropped with no scope note; the
test file's own docblock not mentioning the new coverage) — all fixed. Tests found 3 HIGH + 3 MEDIUM
coverage gaps: the round-trip test only checked step count/one Pact-code string, not
config/gasPayer/signers; the "Save sends the exact body" test's own comment claimed "everything else
survived untouched" while never asserting on config/gasPayer/signers; no test proved "no-save ⇒
no-update" or the fresh-confirm retry directly for the new branch; no test proved the documented
one-time-seed contract or edit mode composing correctly with the pre-existing Raw JSON import
affordance — all closed with new/strengthened tests, each confirmed to fail against the pre-fix code
first.

**1592 specs pass** (14 new/strengthened across `ChainedBuilder.test.tsx`). `npx tsc --noEmit` clean;
`npm run build` clean.

## 0.20.0 — 2026-11-26

**MINOR — two `ChainedBuilder` layout refinements: fixes the Pact editor not filling its pane's height, and adds three optional, backward-compatible props letting an integrator control pane/rail sizing instead of three hard-coded constants.**

### Pact editor fill-height fix

**Symptom:** on a live full-page mount, a short Pact program rendered at its own content height with empty dead space below it, down to the pane's bottom edge — the pane filled correctly; the editor inside it didn't grow to match.

**Root cause, confirmed by reading (not guessing):** `@uiw/react-codemirror`'s own installed source already handles CodeMirror-internal height correctly out of the box — an unconditional `scrollerTheme` (`.cm-scroller {height:'100% !important'}`) plus a per-call dimension theme (`&{height:...}`, applied whenever a truthy `height` prop is passed) — ruling out a CodeMirror-side cause entirely. The real bug: `StepWorkspace.tsx`'s `editorPane` wrapper used `height: "100%"` on what is a **flex item** of a flex-column parent — the textbook flexbox gotcha where a percentage height on a flex item doesn't reliably propagate the way `flex: 1` does (the item's own height resolution and the parent's definite-height resolution are both mid-flight in the same layout pass). Every OTHER layer in this exact chain (the Pact pane's own `panel` card; `PactCodeEditor.tsx`'s inner wrapper around the real CodeMirror mount) already used the correct `flex:1 + minHeight:0` idiom — `editorPane` was the one link that didn't.

**Fix:** `editorPane`'s wrapper is now `flex: 1, minHeight: 0` (dropping `height: "100%"`), matching the idiom used everywhere else in this chain. No change needed to `PactCodeEditor.tsx`/`PactCodeMirror.tsx`. Verified via the real rendered DOM node's own inline style (jsdom has no layout engine, so a pixel-fill assertion isn't reachable — this is the closest reachable guard, matching this package's own established precedent for this exact class of CSS problem) — a new regression test (`StepWorkspace.test.tsx`, new file) confirmed red against the pre-fix code before the one-line style change, green after.

### Integrator-settable pane sizing props

`PANE_MIN`/`PANE_MAX`/`RAIL` (360/600/210) were hard-coded constants inside `ChainedBuilder` — the "Fit" control only ever changed pane *count*, never width, so a wide monitor showing just Pact code + Raw JSON still capped each pane at 600px with a large void centred around them, and the consuming integrator had no way to influence this. `ChainedBuilderProps` gains three optional props, all defaulting to today's exact values (omitting all three reproduces the current layout byte-for-byte):
- `paneMaxWidth?: number` (default `600`) — the per-pane width cap.
- `paneMinWidth?: number` (default `360`) — feeds `autoFit`; a larger value naturally lowers the automatic pane count.
- `railWidth?: number` (default `210`) — the left rail column's width.

A real landmine was found and closed while wiring this up: the rail column's *actually-rendered* `<div style={{width:210,...}}>` was a **separate hardcoded literal**, independent of the `RAIL` constant the width math used — wiring `railWidth` through the math alone, without also fixing this JSX literal, would have silently desynced the math's assumed rail width from the actually-rendered one the moment anyone passed a non-default `railWidth`, breaking the no-horizontal-scroll invariant. Both now read the same resolved value. The Hub can now pass e.g. `paneMaxWidth={1200}` from its full-page mount — no package change needed next time the preferred width shifts.

**Reviewed via nectar (correctness/conventions/tests lenses; security omitted — pure client-side layout/props, no external input):** conventions came back clean. The tests lens found 4 MEDIUM + 1 LOW coverage gaps (a clamp test that would pass identically with the clamp deleted; no assertion that the "fields" pane gets the same width as "pact"; an `autoFit` test pinned at breakpoints a GAP-naive mutant formula would also pass; no test near the `availPanes → 0` edge; no smoke test for `StepWorkspace`'s unused `pane="both"` value) — all closed. The correctness lens caught a genuine **HIGH**: `paneW`'s floor (`Math.max(PANE_MIN, …)`) unconditionally rescued the result UP to `paneMinWidth` regardless of what the measured width could actually hold — so a `paneMinWidth` (or `railWidth`) configured larger than the available space forced a real, measured horizontal overflow on the rendered pane (`flex: 0 0 …px` never shrinks), directly contradicting this release's own "no horizontal scroll at ANY prop values" promise. Fixed: the preference now never wins over the actual per-pane share of the measured width, down to and including zero (an unusably narrow, but never overflowing, pane) — the only configuration this still can't rescue is a `railWidth` that alone exceeds the whole mount's width, a deliberately out-of-scope misconfiguration no pane-width clamp could fix anyway. The now-redundant separate `PANE_MAX` clamp (`Math.max(paneMinWidth, paneMaxWidth)`) was removed — `paneW`'s own floor already fully absorbs a `paneMaxWidth < paneMinWidth` misconfiguration on its own, confirmed by hand-tracing every consumer of `PANE_MAX` (there is exactly one).

Verified via 9 tests in `ChainedBuilder.test.tsx` (7 original + 2 from the review round) and 2 in `StepWorkspace.test.tsx` (1 original + 1 from the review round): the backward-compat pin, now also checking the "fields" pane matches "pact"'s width; `railWidth` changing BOTH the rendered rail width AND the pane-width math; `paneMaxWidth` raising/lowering the cap; the HIGH regression itself (`paneMinWidth` larger than the measured width no longer overflows); `autoFit` at a GAP-discriminating breakpoint; and the no-horizontal-scroll invariant swept across three distinct edge-case prop combinations, including the `availPanes → 0` boundary. Every new/changed test confirmed red against the pre-fix code before its corresponding fix landed (via a scoped `git stash` of just the two implementation files for the review-round fixes).

**1581 specs pass** (10 new total). `npx tsc --noEmit` clean; `npm run build` clean.

## 0.19.1 — 2026-11-26

**PATCH — fixes a real crash in `ChainedBuilder`'s Raw JSON pane: a pathologically deep (but otherwise valid) payload or planner-params value could overflow the call stack during the pane's own live preview render, crashing the whole component.**

Flagged by a security-lens finding on 0.19.0's Raw JSON import work: that review's own fix already made `jsonToChainedBuilderState` genuinely never-throwing (a deep IMPORT target is rejected with a clean parse error, since the importer eagerly re-serializes each step's raw payload/plannerParams to populate their own text fields — a deep-enough value overflows THAT guarded call first). But the Raw JSON pane's own live preview (`codeText`, a `useMemo` that re-`JSON.stringify`s the whole commit body on every render) had no equivalent guard, and — critically — is reachable through a completely different path than import: typing or pasting a deeply nested value directly into the PRE-EXISTING Payload tab's raw-JSON textarea (`PayloadTab.tsx`, nothing to do with the 0.19.0 import feature) stores it as plain text with no serialize step at all, so nothing rejects it on the way in. The next render's `codeText` computation then tries to `JSON.stringify` that reconstructed deep value as part of the whole document and throws `RangeError: Maximum call stack size exceeded`, uncaught, crashing `ChainedBuilder` entirely.

Confirmed via a real reproduction (not just code reading): mounted `ChainedBuilder`, switched a step's Payload tab to raw-JSON mode, typed a ~50,000-level-deep nested array as the payload — reliably reproduced the exact `RangeError` at `ChainedBuilder.tsx`'s `codeText` computation against the unfixed code. Fixed by wrapping `codeText`'s computation in a try/catch, falling back to a clear `"Could not render the Raw JSON preview: <message>"` string instead of propagating the exception — the pane degrades gracefully; nothing else in the component is affected (committing/simulating already went through `handleCommit`/`handleSimulate`'s own existing try/catch, unaffected by this gap). Checked for the same pattern elsewhere in the package: no equivalent unguarded live-preview `JSON.stringify` exists in the sibling single-tx `Builder.tsx` — this gap was unique to `ChainedBuilder`'s Raw JSON pane.

**1571 specs pass** (1 new, the crash reproduction + fix verification). `npx tsc --noEmit` clean; `npm run build` clean.

## 0.19.0 — 2026-11-26

**MINOR (two deliverables on the `ChainedBuilder` UI's Raw JSON pane: the "paste/import" follow-on 0.17.0 deferred, plus a brand-new generated raw-cronoton-JSON schema + field reference) — the Raw JSON pane gains a paste/upload/capture affordance that loads parsed JSON straight into builder state, and the package now publishes a machine-readable JSON Schema + human field reference for the raw chained-cronoton JSON document, generated from the package's own types and `BUILTIN_DESCRIPTORS` rather than hand-written.**

### In-builder Raw JSON unlock / paste / import

The Raw JSON pane stayed read-only (no accidental typing) but gained a "Paste / import" toggle that reveals a textarea + `.json` file upload + Capture/Cancel controls. "Capture & parse" is the whole new capability: a pure, browser-safe, never-throwing `jsonToChainedBuilderState(text)` (the inverse of `chainedBuilderToCommit`, new in `chained-builder-state.ts`) parses the pasted/uploaded document and, on success, fully replaces the builder's state — every field, step, config, payload, gas payer, signer, schedule, and `singleTxFirst` variant fills in, with `selected`/`fieldsTab`/`wholeField`/`sim` all reset to fresh-mount defaults since the new state's shape may not match the prior selection at all. On a parse error the pane shows a clear message and leaves the current state completely untouched — the author can fix the pasted text and retry without losing it. Strict (hard error, wording matching `chained-validation.ts` verbatim) on load-bearing shape — invalid JSON syntax, a non-object top level, a missing/empty/non-array `steps`, an invalid per-step `mode`; lenient (default via `makeEmptyBuilderState()`/`makeEmptyStepState()`) on everything else, including dropping an individual malformed `signers[]` entry rather than failing the whole step. `toGasPayerState`/`freshSignerId` (previously private to `builder-state.ts`) are now exported and reused by the importer rather than reimplemented. No package-side codex/signature check — the Hub's own standalone "Import Raw Cronoton" path already does that at create time; this is the nicer in-builder UX for reviewing/tweaking + Simulating a pasted draft before creating.

### Generated raw-cronoton-JSON schema + field reference

Published as new `package.json` exports entries (`./schema/raw-cronoton.schema.json`, `./schema/raw-cronoton.md`, mirroring the existing `./ui.css` static-asset precedent): a machine-readable JSON Schema and a human field reference covering the top-level shape, every step/config/gasPayer/signer field with units and ranges, the `{"$yield":"name"}` placeholder form, every schedule mode's config shape, and every registered planner's name + `plannerParams` schema. Both are build artifacts only (`npm run build`'s new `scripts/generate-raw-cronoton-schema.mjs` step) — never git-committed, so there is no second copy that can ever go stale. Generated via the **TypeScript Compiler API** walking the package's own real exported types (`ChainCommitBody`/`CodexTxConfig`/`CodexGasPayer`/`CodexSigner`/`ScheduleConfig`, …) plus `BUILTIN_DESCRIPTORS`' own runtime param metadata for the planner-params slice — never a hand-maintained schema literal. Numeric ranges that previously existed only as magic numbers inside validator code (`ttl`/`gasLimit`/`gasPriceBufferAnu` on `CodexTxConfig`; `hour`/`minute`/`daysOfWeek`/`daysOfMonth`/`intervalMinutes` on the schedule configs) are now declared once via `@minimum`/`@maximum` JSDoc tags directly on the real source types, read by the generator. A dev-only `ajv` cross-check test (never a runtime dependency of the published package) proves the generated schema and the hand-written `jsonToChainedBuilderState` parser agree on every hard-error case the parser's own suite covers.

Reviewed via nectar: deliverable 1 across 4 lenses + 3 validators + 2 fix rounds (1 STYLISTIC and 1 REFUTED left alone, every CONFIRMED finding fixed). Deliverable 2 across 3 lenses (correctness/conventions/tests — security deliberately omitted as build-time-only tooling with no external/untrusted input) + 4 parallel validators + 4 parallel fix rounds, surfacing 2 HIGH + 7 MEDIUM + 3 LOW findings, all CONFIRMED (0 REFUTED): `@minimum`/`@maximum` tags on array-typed fields were landing on the array container instead of `items`, silently making range constraints on `hours`/`daysOfWeek`/`daysOfMonth` inert; a planner-param's author-written `help` text (often safety-critical, e.g. a DPTF-revert warning) was unconditionally overridden by a generic type-shape description for `decimal`/`account`/`glyph-account` fields, silently dropping it from the published docs; the markdown renderer's nested-section walker never recursed into `oneOf`/`anyOf` branches, leaving a dead "(see below)" promise for `schedule.config`'s `several-times-per-day` variant's `times` field. Also fixed: a wrong Unicode glyph-account example (Greek kappa + colon instead of the real `Ѻ.…`/`Σ.…` convention), an error message mis-prefixed with the build script's name instead of its own module's, a hand-duplicated root-file list + `buildProgram()` helper across two test files (now a shared `test-support.ts`, also collapsing 17 redundant `ts.Program` constructions into 2 via `beforeAll` — cut that pair of test files' own runtime from 5.91s to ~1.9s), and new coverage for a previously-untested drift-protection throw and the non-object-top-level cross-check case. One meta-catch during final verification: a structural markdown-table test added by one fix round had its own pipe-count arithmetic wrong (asserted 3 unescaped `|` for a 4-column row, which needs 5) — caught by re-running the suite directly rather than trusting an individual fix round's own "green" report, given several rounds concurrently editing the same test file.

**1570 specs pass** (104 test files). `npx tsc --noEmit` clean; `npm run build` clean (including the new schema-generation step, confirmed against the real built `dist/schema/raw-cronoton.schema.json`/`.md`).

## 0.18.0 — 2026-11-25

**MINOR (the `ChainedBuilder` UI layout, settled over two owner-reviewed refinement rounds in the Hub's own browser-pane preview) — a centered, width-capped, no-horizontal-scroll-ever layout with a real flex-filling Pact editor, a split Fields pane, and a new mount-height contract.**

`ChainedBuilder` (0.17.0) shipped as a scroll-snap filmstrip with a fixed-pixel Pact-editor height and an "extended"-gated Raw JSON pane. The owner's two refinement rounds replaced that shape outright: a measured, capped, centered layout with toggle-chip panes (never more shown than the width can hold — no horizontal scroll at any width), a Pact editor that flex-fills its pane instead of clipping ~55px short, and a Fields pane split into "Step config" (default) / "Whole cronoton" tabs so step editing isn't crowded by cronoton-level fields.

- **Centered, width-capped filmstrip.** The whole rail+panes block is measured via a `ResizeObserver` and capped at `bodyMaxWidth`, then centred — the void on an ultrawide now splits evenly instead of all trailing on the right.
- **No horizontal scroll, ever.** At most `fit` panes render at once (`renderedPanes = panes.filter(visible).slice(-fit)`); Pact/Fields/Raw JSON are toggle chips (show/hide), and showing one past capacity drops the oldest. Panes size to the count actually shown, not to capacity, so two visible panes each get full width rather than a third's share.
- **The Pact editor flex-fills its pane — no clip, no vertical scroll.** `PactCodeMirror.height` widened from `number` to `number | string` (`${height}px` only for the numeric case, passed through as-is otherwise); `PactCodeEditor` gained a `fill?: boolean` prop; `StepWorkspace` gained a `fillEditor?: boolean` prop threading it through. All three are optional and default to the prior fixed-pixel behavior — no change for any OTHER consumer of these components (the single-tx `Builder`'s own Pact editor is untouched).
- **Fields pane = two tabs: `Step config` (default) | `Whole cronoton`.** Schedule moved into the Whole-cronoton tab so it no longer competes with step config for vertical space; the tab flashes amber (plus a `•` dot) while the cronoton has no name yet, clearing the instant one is typed. Name and Description now share one field via a sub-toggle.
- **New `step-result-text.ts` (`formatStepResult`/`stableStringify`), with its own test file.** A pure, zero-import, deterministic one-line rendering of a chained step's dry-run outcome, built from the already-structured yield the engine captures — never parsed back out of a formatted string. Used by the dry-run panel; reusable from a server-side fire log too.
- **New mount contract: `ChainedBuilder` now renders `height: 100%` and requires a bounded parent.** The 0.17.0 shape grew with its content in normal page flow; this shape flex-fills whatever height it's given instead, so an unbounded ancestor chain (`height: auto` all the way up) collapses it to zero height. Document this at the mount site — the reference preview harness uses `#root { height: calc(100vh - 40px); overflow: hidden }`.
- `commitChain`/`simulateChain` adapter methods remain optional, unchanged from 0.17.0.

Verification beyond the owner's own DOM-measurement + screenshot review (done against a textarea stub, since the authoring session's box couldn't load real CodeMirror): the real `PactCodeMirror`/CodeMirror was mounted end-to-end in `fill` mode inside a bounded ancestor and confirmed to render without throwing, with the `height: 100%` panel genuinely present in the DOM chain (`panel → header → flex:1 body → cm-editor`) — stronger confidence than the textarea-stub review alone could give. A pre-existing commit-routing test (`ChainedBuilder.test.tsx`, added in a prior round) needed two fixes for this refactor: a `ResizeObserver` polyfill (jsdom implements neither `ResizeObserver` nor real layout, and this component now measures its own width — without a polyfill `fit` degenerates to showing only the last visible pane, never "Pact code"), and following the moved Name field into its new "Whole cronoton" tab. Also fixed an intermittent (~1-in-5) full-suite-only flake in that file, traced to its exact cause rather than papered over: `waitFor`'s own internal polling timeout and vitest's per-test timeout both defaulted to the identical 5000ms, so under full-suite parallel load (101+ files) they could race — a `Test timed out in 5000ms` failure fired even though `waitFor`'s own timeout should have "won" first. Fixed by separating the two (an explicit, longer per-test timeout via `it(..., 15000)`, comfortably above the `waitFor` calls' own widened 8000ms), not by raising numbers at random (12/12 clean full-suite runs after the real fix, versus the earlier numbers-only widening that still flaked once more under the same stress test). Separately tightened this file's own stale header doc comment, which still described the superseded scroll-snap/"extended"-gated shape.

**1519 specs pass** (10 new, all in `step-result-text.test.ts`). `npx tsc --noEmit` clean; `npm run build` clean. (No `lint` script or ESLint config exists in this repo — `typecheck` is the configured static-analysis gate.)

## 0.17.0 — 2026-11-24

**MINOR (additive across three topics; nothing existing changes) — the package now ships the chained-cronoton BUILDER as a mountable screen (`ui/chained/ChainedBuilder`) with a signed whole-chain dry-run SIMULATOR, a closed-form gas-declaration model ported from OuronetUI replacing three hand-set gas constants/fractions, and two new composable built-ins (`Transmit`/`TransmitAnew`) plus the fragment layer the chained builder composes them through.**

### Chained-cronoton builder UI + whole-chain simulator

Until now the package shipped only the single-tx `Builder` screen; a host that wanted to author a CHAINED cronoton (the 0.13.0 engine feature) had to hand-build its own multi-step UI and hand-assemble the `codex_cronoton_steps` rows. This release moves that authoring surface INTO the package, reusing the single-tx builder's own tabs so there is exactly one implementation of every dial.

- **`ChainedBuilder` (new, exported from `/ui`).** The full-page multi-step builder: a step rail (left) + the selected step's workspace (right) + the cronoton-level section (name / description / schedule / trigger-only) + **Form / Code / Side-by-side** views. It implements the **"Step 0" model by label** (one step → it is "Step 0", a plain single cronoton committed via `adapter.commit`; adding a second → the steps become "Step 1…N" and a single-tx-first variant slot appears as "Step 0", committed via `adapter.commitChain`). The per-step workspace (`StepWorkspace`) REUSES the real single-tx `ConfigTab`/`PayloadTab`/`GasPayerTab`/`SignaturesTab` + the `PactCodeEditor` (so the Ouronet-style Pact highlighting + `--khr-*` theming come for free) by synthesizing a `BuilderState` from each step — a step is byte-identical to a single cronoton on the wire. A `mode:'planner'` step omits Pact + Payload and offers a planner picker + params JSON. Also exported: `makeEmptyChainedBuilderState`/`makeEmptyStepState`/`chainedBuilderToCommit`/`canCommitChain`/`KNOWN_PLANNERS` + the `ChainedBuilderState`/`StepState` types.
- **`simulateChainBody` (new, exported from `/server`).** The SIMULATE sibling of `store/chain.ts`'s `commitChainedCronoton`: a signed whole-chain dry run that replays the chain against the live node without ever submitting. It is faithful to the real `runs-driver.ts` semantics rather than a parallel model — a `mode:'single'` step is signed-simulated and its result data captured as its yield (exactly like the driver's confirm-path `landed.result.data`); a `mode:'planner'` step is resolved through the SAME `resolvePlannerFor` + `normalizePlannerResult` the driver uses and the planner's own reported `yield` is threaded; yields flow forward through the SAME pure `resolveYieldRefs` + a prototype-less pool. "With signatures / true mode" (a signed `/local` via the injected `KeyResolver`) is the only mode — an unsigned `/local` is a shallower, app-local path the executor seam does not expose. The single-tx-first variant's dry-run verdict distinguishes a gas-ceiling refusal (`fits:false`, falls through to the chain at real fire time) from any other simulate failure (`fits:false, hardFailure:true` — the real engine THROWS rather than falling back in this case). Never throws itself: a per-step failure rides in that step's `error`, so one pass shows every step's verdict.
- **Confirm-gated handlers (`handlers/chain.ts`).** `commitChainedCronoton`/`simulateChain`, wrapped in the same `withConfirm` + audit-event discipline every other mutating/execution handler in the package already uses — this release closes the one gap where the chained-commit/whole-chain-simulate store functions had no handler-layer wrapper at all.
- **Two optional adapter methods (`commitChain?`/`simulateChain?`).** Added to the `KhronotonAdapter` seam, deliberately NOT in `REQUIRED_METHODS` — an adapter whose backend has no chained routes simply omits them and the chained builder degrades gracefully (its commit/simulate buttons announce the missing capability). Every existing single-tx consumer and fake adapter is unaffected.
- **Wire + store contract (`handlers/chain.ts`, `server/store/chain.ts`).** `ChainCommitBody`/`ChainCommitView`/`ChainSimulateView` wire types + `commitChainedCronoton` (parent row + `insertStep`×N + enable single-tx-first). The store helper is deliberately NON-atomic — the package `Database` seam omits `transaction`, so the CONSUMER wraps the call in its own real transaction. Every step's own `config` now runs through the same `assertGasPriceBufferAnu`/`assertAutoGasGate` guards the plain single-tx commit path already enforces, closing a gap where a step could silently underprice a future fire.

Deferred, flagged in the source: per-step `serverResolver` (needs a `server_resolver` column on `codex_cronoton_steps` + engine support) and raw-code **unlock/paste-to-form** (needs a JSON→state inverse parser) — neither blocks the core.

Reviewed via nectar across 4 full rounds (correctness/conventions/security/tests lenses each round, plus a 5th targeted correctness-only pass, adversarial validation throughout): round 1 (15 findings) and round 2 (8 findings) covered the original build, closing gaps including a `$yield` placeholder validated more loosely than it was resolved (a malformed ref with sibling keys could ship as a raw literal object into a live transaction) and a missing confirm-gate on the two new handlers. Round 3 (6 findings) caught a genuine HIGH-severity, pre-existing bug independent of any prior round's fixes: reordering a selected step via the rail's move control did not move the selection with it, silently leaving the editor pane showing/editing a DIFFERENT step's content under the moved step's new label — fixed by a new pure `selectedAfterMove` helper kept in lockstep with `moveStep`'s own clamping. The same round also found the local confirm-retry callback in `ChainedBuilder.tsx` diverged from the package's own canonical, tested `runGated` helper and failed OPEN (silently retried without ever gating) when a host hadn't wired a reconfirm UI — swapped for `runGated` directly, matching every other mutate path in the package. A 4th targeted pass caught the resulting compile-time mirror-type guard (keeping the hand-duplicated `ChainSimulateView`/`ChainSingleTxSimOutcome` wire/server types in sync) was itself one-directional and would miss a realistic divergence — made bidirectional. This topic was authored outside the usual nectar design/plan lifecycle (no `docs/work/` design doc precedes it, unlike the other two topics in this release); its review history lives in this release's review record rather than a `docs/work/<topic>/review.md` file.

### Closed-form gas declaration, ported from OuronetUI

Three gas-ceiling decisions used hand-set constants/fractions that OuronetUI had already proven go stale: AUTO-gas calibration (`executor.ts`) was wired to `@stoachain/stoa-core/gas`'s old nine-band multiplier ladder; the single-tx-first gas guard (`seams.ts`'s `SINGLE_TX_GAS_GUARD = 1_600_000`) left ~400,000 gas (20% of a 2,000,000 ceiling) unused on every attempt; and the fan-out planners' batch-sizing margins (`split-plan.ts`'s flat `PLANNING_MARGIN`/`CONFIRMED_MARGIN` fractions) had the same flat-fraction-of-the-whole-ceiling problem. This release ports OuronetUI's measured, closed-form model (`declareGasLimit`, built from 30 real mined transactions) directly into a new pure module and rewires all three consumers to it.

- **`pure/gas-declaration.ts` (new, internal).** `declareGasLimit`/`maxSimulatedGasAtLimit`/`maxSimulatedGasFor`/`estimateSizeChargeGas`, byte-identical in formula to OuronetUI's own, with a documented `EVIDENCE_FLOOR` below which the model defers unchanged to the legacy ladder (so very-cheap transactions keep their existing behavior exactly).
- **`executor.ts`'s AUTO-gas path** now calibrates via `declareGasLimit` instead of the old ladder for both the real fire/submit declaration AND the `simulate` preview (previously the two could disagree — the preview showed a different number than what a subsequent fire would actually declare). `simulate`'s AUTO-gas branch was also found to be signing a transaction it never needed to (only `preflightRead`s the unsigned build) — fixed to never sign at all in that branch, saving a redundant resolver/sign round-trip on every AUTO-gas preview.
- **`resolvers.ts`'s single-tx guard** now defaults to `maxSimulatedGasAtLimit(ceiling)` instead of the hand-set `1,600,000`, recovering the ~400,000 gas of headroom described above; an explicit `config.singleTxGasGuard` override still takes priority.
- **`split-plan.ts`'s batch sizing** now derives its headroom from the same model; the old flat `PLANNING_MARGIN`/`CONFIRMED_MARGIN` fractions are fully removed.

Reviewed via nectar across 5 rounds (correctness/conventions/security/tests lenses each round, adversarial validation throughout): 4 CONFIRMED findings fixed across the fix rounds, 0 REFUTED. Standout findings: `declareGasLimit`'s sub-floor path never reported a ceiling clamp even when the legacy ladder's output genuinely was clamped, contradicting the `clampedToCeiling` field's own documented contract; `executor.ts`'s `calibrateAutoGas` construction was duplicated verbatim between `runSimulate` and `submitTransaction` instead of a shared helper — exactly the drift risk that caused the original preview/declaration mismatch; and the `runSimulate` unconditional-sign gap described above. Behavioral verification drove the real compiled `dist/` artifact, confirming the new formula disagrees with the legacy ladder at `EVIDENCE_FLOOR` (21,150 vs. 27,000) and that `maxSimulatedGasAtLimit(2,000,000) = 1,999,350` (was the hand-set 1,600,000). Full history in `docs/work/ouronet-gas-declaration-port/`.

### `Transmit`/`TransmitAnew` built-ins + the composable fragment layer

The chained builder UI needed a real per-field param form for a chosen built-in (not a raw JSON blob), a read-only preview of what it will execute, and a way to COMPOSE `stoa-wrap`/`stoa-unwrap` into a larger hand-written Pact block for a single-tx step — today every registered planner owns its whole transaction and can't be spliced into anything else.

- **`builtins/descriptors.ts` (new, exported from `/ui`).** `BUILTIN_DESCRIPTORS` describing all 5 existing registered planners (`ouronet.aqp-evict`/`aqp-inject`/`aqp-unstall`/`stoa-wrap`/`stoa-unwrap`) as real per-field param forms with a `preview()` of the real entrypoints in their real try-order, plus 2 new composable-only built-ins added specifically for this: **`ouronet.stoa-transmit`/`ouronet.urstoa-transmit`** — `coin.TRANSMIT`/`coin.UR|TRANSMIT` with a `transmit`/`transmit-anew` variant (the latter for when the target account doesn't exist yet, requiring a `receiverPublicKey` to build the receiver-guard keyset). The composable built-ins' `toFragment()` produces a Pact expression + required capability lines with zero interpolated values spliced unvalidated into signed Pact source — every account/amount/namespace field is shape-validated (matching the real planners' own `ACCOUNT_SHAPE` idiom) before it can reach a capability line or the executed expression.
- Zero imports from `server/executor.js`/`@stoachain/*`/`node:crypto` — this module is pure, browser-safe data, re-exported from the existing `/ui` barrel rather than a new `package.json` exports-map entry.

Reviewed via nectar across 2 rounds (correctness/conventions/security/tests lenses each round, adversarial validation throughout): 4 CONFIRMED findings fixed (1 MEDIUM correctness, 3 MEDIUM security), 1 REFUTED, 1 STYLISTIC left open. The security findings were the most significant: `patronAccount`/`targetAccount`/`sender`/`receiver` account fields, `amountCeiling`/`capAmount` decimal fields, and the `namespace` field were all being spliced into capability lines or the executed `pactExpr` with no validation — a value containing a quote or paren could restructure the signed capability a signer actually grants. Fixed by validating every one of these fields against a shape regex (mirroring the real planners' own `ACCOUNT_SHAPE` guard) before any splice, with a dedicated regression test per field across all 4 composable descriptors proving the exact attacker-controlled-quote/paren payloads now throw before any fragment is built. Behavioral verification drove the real compiled `dist/ui/index.js` → `dist/builtins/descriptors.js` artifact through all 4 of design.md's core scenarios. Full history in `docs/work/builtin-descriptors/`.

Verified together across all three topics: `npx tsc --noEmit` clean, `npx vitest run` clean, `npm run build` clean (`tsc -p tsconfig.build.json && tsup && node scripts/bundle-css.mjs`).

**1509 specs pass.**

## 0.16.0 — 2026-11-23

**MINOR (fixes a bug that made every real `ouronet.aqp-inject` reward injection revert, plus a small required-field addition) — `injectPlanner` now sources `executor` from `planner_params_json` instead of deriving it from the step's signer, and distinguishes a too-stale-to-inject failure from a genuine error.**

`injectPlanner` (`server/planners/inject.ts`) derived the Pact `executor` argument it sends to `CC_InjectFinalize`/`CC_Inject` from the step's own first signer's public key (`` `k:${signers[0].publicKey}` ``). Verified directly against the deployed Ouronet contracts (`05_FVT.pact`/`04_RPS.pact`): the reward debit this `executor` names bottoms out in `XI_FvtInjectCore`'s `(ref-TFT::C_Transfer patron injector AQP|SC_NAME reward-dptf-id amount true)`, a DPTF (True-Fungible) transfer whose balances are keyed by `(token-id, Ouronet glyph account)`. A `k:` native account has no DPTF balance row for any token, so every real inject this planner has ever driven reverted — it has never actually been able to move a reward. `patron` carries only the IGNIS fee and is validated for existence only; it holds nothing.

- **`InjectPlannerParams` gains a required `executor: string`** (a glyph Ouronet account, e.g. `Ѻ.…`/`Σ.…`) — a **breaking addition** to the planner's `planner_params_json` contract: any existing step configuration must add this field (its reward injections were silently reverting anyway, so there is no working prior configuration this could regress). Validated non-empty and rejected if `k:`-prefixed (the exact bug class being fixed) — shape-only, matching every sibling planner's "trust the contract beyond shape" posture; there is no established glyph-account-format validator anywhere in this codebase to reuse. `signers[0]` is still required (a step with zero signers can never build or sign a leg at all) but is no longer the source of the `executor` value — it still proves ownership/guard of that glyph account at sign time.
- **A new distinguishable `InjectRequiresUnstallError`** (exported from `server/planners/inject.js`, public via the existing `export * from "./planners/inject.js"` barrel) is thrown when `CC_InjectFinalize` fails (stale present users remain) AND the heavier `CC_Inject` fallback is *also* refused specifically for exceeding the gas ceiling — a numeric `gasUsed` on an `{ok:false}` simulate result, the same refuse-unmineable signal `evictPlanner` already reads. Any OTHER second-failure reason still throws a plain `Error`, unchanged. This deliberately does **not** fan out within the same step the way `evictPlanner` does: `CC_Inject`'s cost is driven by an inline stale-user-fix loop running *inside one atomic Pact transaction* (confirmed directly against `05_FVT.pact`'s `CC_Inject` body) — there is no on-chain entrypoint splitting `CC_Inject` itself into independent legs the way `URHC_BuildEvictPlans` hands evict a ready-made array of independent per-beneficiary legs, and this package's chained-run engine submits every leg of one `mode:'planner'` step in parallel with no serial-then-parallel mixing within a single step — a same-step fan-out would race `CC_InjectFinalize` against the fix-slices and revert against stale state that hasn't landed yet. Instead, `InjectRequiresUnstallError` is a signal: the caller reacts by inserting an `ouronet.aqp-unstall` step before this one in the chain (the mechanism already built for exactly this, via `CCp_FvtFixSlice`/`splitPlan`), rather than this planner inventing new cross-cutting engine machinery.

Reviewed via nectar (2 rounds, correctness/conventions/security/tests lenses each round, adversarial validation throughout): 1 CONFIRMED finding — two pre-existing "missing fvtId"/"missing amount" tests also omitted the new `executor` field, so the combined guard's static error message (naming all five required fields regardless of which are missing) meant both tests would keep passing even if the `fvtId`/`amount` checks themselves were silently dropped from the guard — fixed by supplying every other required field in both fixtures, properly isolating the one field each claims to test. 0 REFUTED. Round 2's terminal pass came back fully clean across all four lenses. Behavioral verification drove the real compiled `dist/` artifact through all four of the design's core scenarios (executor sourced from params, `k:`-prefixed rejection, the `InjectRequiresUnstallError`-vs-plain-`Error` distinction on gas-refused vs. genuine failure). Full history in `docs/work/inject-executor-fix/`.

**1360 specs pass.**

## 0.15.0 — 2026-11-21

**MINOR — a chained cronoton can now optionally try a single-transaction variant first, falling back to the proven step-by-step chain only when that one transaction is specifically too expensive to mine.**

Every chained cronoton (0.13.0) always drove its work as N separate transactions, one per step, even for a chain cheap enough to easily fit in a single transaction with room to spare. There was no way to attempt a cheaper, faster single-transaction execution and fall back to the step-by-step chain only when genuinely needed. This release adds that as a new, opt-in decision — never mandatory, off by default — ahead of the existing chained/plain branch, implementing the `'custom'` mode (the sibling Default-mode topic, auto-composing the single-tx Pact code from the chain's own steps, stays explicitly deferred).

- **Two new `codex_cronotons` columns.** `try_single_tx_first INTEGER NOT NULL DEFAULT 0` and `single_tx_mode TEXT CHECK (single_tx_mode IN ('custom', 'default'))`, validated against the full allowed set (not just the literal `'default'`) at both commit and edit time — a raw out-of-enum string must never reach the SQL `CHECK` uncaught. When on, the row's own existing top-level `pact_code`/`payload_json`/`config_json`/`gas_payer_json`/`signers_json` fields — already required, `NOT NULL`, and confirmed dead-weight placeholder data for any row that also has `codex_cronoton_steps` rows — are reinterpreted as the single-tx variant the operator hand-composes directly, exactly as for a plain one-shot cronoton. `editCodexCronoton` rejects enabling the flag on a zero-step row (nothing to fall back to) and now also requires `singleTxMode: 'custom'` to be set (or already persisted) whenever the flag is on, so the mode selector is never left meaningfully unset.
- **The decision, mirroring `ouronet.aqp-evict`'s own established try-then-fan-out precedent one level up.** At the exact point a chained row's work would normally begin (`tick.ts`'s due-row branch, `handlers/execute.ts`'s `executeNow` manual-trigger branch), a new shared `attemptSingleTxFirst` helper (`server/single-tx.ts`) simulates the row's own definition first: fits under the gas ceiling → fires it via the exact same plain one-shot path (`fireByServerResolver`/`recordFire`) a non-chained cronoton already uses, recorded as an ordinary fire row, the chained run/step machinery never touched; refused specifically for being too expensive (the executor's existing numeric-`gasUsed`-on-`{ok:false}` refuse-unmineable signal) → falls through to the existing chained-run path unchanged; any other simulate failure → propagates as a real error, never silently treated as "fall back to the chain"; fires but genuinely reverts for real → recorded as a failed fire, no chain retry in the same pass (Pact transactions are atomic — no partial state to recover from). A row bound to a registered **multi-tx** server resolver is refused by this decision before ever simulating or firing — inline-dispatching a multi-tx orchestrator would bypass `executeNow`'s own documented "never fire multi-tx inline" invariant (202-queued) on both the scheduler tick and the manual-trigger endpoint.
- **Shared fire-record-finalize-audit sequence, not a third hand-copy.** `handlers/execute.ts`'s own on-demand fire path and the new `attemptSingleTxFirst` both delegate to a new shared `server/fire-and-record.ts` (`recordAndFinalizeFire`/`fireAndRecord`) rather than each independently re-deriving the fire→record→finalize→audit sequence — split into two layers specifically because the single-tx path needs to inspect the `FireResult` (via the new `FireResult.postponed` field, set only by `resolvers.ts`'s own never-submitted-to-chain paths) before deciding whether to record anything at all, distinguishing a genuinely-never-submitted postpone from a real on-chain fire failure that would otherwise permanently orphan a one-time row. Both `tick.ts` and `handlers/execute.ts` thread an `actor` (`"scheduler"`/`"ancient"`) into the resulting `codex_cronoton.single_tx.fire`/`.fire_failed` audit event, matching every other fire path's own attribution.
- **The manual-batch "Execute Now ×N" rail now stops rather than bypasses the new guard.** `processDueManualBatchesOnce` fires a chained cronoton's raw top-level definition with no steps/single-tx awareness of its own; for a `try_single_tx_first=1` row this would have bypassed the gas-ceiling simulate-then-decide check entirely now that those fields are live operator code, not inert placeholder data. The batch is now auto-cancelled (mirroring the existing parent-inactive cancellation) rather than firing unchecked.
- Both existing gas-payer types (`type: "codex"` self-paid, `type: "gas-station"` sponsored) work for the single-tx attempt via the exact same executor/signer-planning path a plain one-shot cronoton already uses — no new gas-payer-specific code needed.

Reviewed via nectar across 6 rounds (correctness/conventions/security/tests lenses each round, adversarial validation throughout): **10 CONFIRMED findings fixed, 0 REFUTED, 1 left open as a harmless STYLISTIC nit** (an escaped-quote string literal instead of this file's usual backtick-template idiom). Standout findings: a **HIGH** in round 1 caught a server-resolver's "postponed, never submitted" fire result as structurally indistinguishable from a genuine on-chain failure, risking a permanently orphaned one-time row (fixed via the new `FireResult.postponed` field); a **HIGH** in round 2 caught `attemptSingleTxFirst` able to inline-dispatch a registered multi-tx orchestrator, bypassing `executeNow`'s own 202-queued invariant (fixed with an explicit kind guard); a **MEDIUM**-severity correctness finding in round 3 (initially flagged HIGH, narrowed on adversarial validation to the genuinely new risk only) caught the manual-batch rail's gas-ceiling bypass described above; a **MEDIUM** security finding in the same round caught single-tx fires carrying no `actor` attribution in their audit events, unlike every other fire path. Two findings were duplication/test-coverage gaps closed by extracting the shared `fire-and-record.ts` module and adding its own direct test file. Full history in `docs/work/khronoton-single-tx-custom/review.md`. Behavioral verification drove the real compiled `dist/` artifact through all three core decision-tree branches (off/fits/gas-refused) against a real in-memory DB and fake chain client, confirming each against design.md's acceptance criteria. Full design/plan/review in `docs/work/khronoton-single-tx-custom/` (Topic 1 of `docs/work/khronoton-single-tx-chain/design.md` — the sibling Default-mode topic stays deferred).

**1356 specs pass.**

## 0.14.0 — 2026-11-20

**MINOR — step-to-step yield carry: a chained run's steps can now hand a specific computed value forward to a later step, closing the one real gap 0.13.0's chained-runs feature shipped with.**

0.13.0 let each step either use a fixed baked-in value or re-probe live chain state at its own fire time — which works for a self-correcting planner like `ouronet.stoa-wrap` (it just wraps whatever balance currently sits in an account) but not for a drain → wrap → inject pipeline where wrap and inject both need the *exact* amount the previous step actually moved, since the intermediate/target accounts can independently hold their own pre-existing balance. This release adds a generic, flat, named-yield pool per run: any step can produce a value under a name it declares itself (`yield_as`), and any later step references it with a structured `{"$yield": "<name>"}` placeholder written directly into its own stored `payload_json`/`planner_params_json`, resolved transparently before that step ever executes.

- **Storage.** New `codex_cronoton_run_yields(run_id, name, value_json, step_index, created_at)` table, unique on `(run_id, name)`, upserted on every write — a replanned step's freshest computed value always wins. New nullable `codex_cronoton_steps.yield_as` column, applying uniformly to both step modes: the step row itself always owns the yield's name, never the planner.
- **Producing a yield.** A `mode:'planner'` step's `StepPlanner` can now optionally return `{ legs, yield }` instead of a bare leg array (the old bare-array return stays valid forever — none of the 5 existing built-ins were forced to change). A `mode:'single'` step with `yield_as` set captures the real on-chain return value the moment its leg confirms — that value already flowed through the confirm path, previously just discarded. `ouronet.stoa-wrap` is the one built-in planner that changed: it gained an `amountOverride` param (skipping its live balance probe when given, including a zero-amount short-circuit matching the probed path's own) and now always reports back the exact amount it used.
- **Consuming a yield.** A `{"$yield": "<name>"}` placeholder is resolved recursively against the run's pool right before a step executes — for planner-mode steps this means **zero code changes to any planner, built-in or custom**: `ouronet.aqp-inject` still just parses `planner_params_json` normally and sees an already-resolved decimal string. An unresolvable reference throws a named `YieldNotFoundError` (now a public export) rather than silently resolving to `null`.
- Standalone per-step fire/simulate (`handlers/steps.ts`) always resolves against an empty pool — there's no run to source a yield from there, so a `$yield` reference fails loudly instead of reaching the chain as a literal placeholder.

Reviewed via nectar across 4 rounds (correctness/conventions/security/tests/performance lenses each round, adversarial validation throughout): **12 CONFIRMED findings fixed, 0 REFUTED, 2 validator-adjusted severity downgrades.** Two HIGH findings in round 1: a confirmed single-mode leg with an `undefined` on-chain result crashed yield capture *after* the leg was already marked confirmed, permanently stranding an otherwise-successful run; and the yield pool's `name in pool` membership check walked the prototype chain, silently resolving a never-produced name like `"toString"`/`"constructor"` to an inherited `Object.prototype` member instead of throwing (plus a `"__proto__"`-named yield risking prototype reassignment) — both fixed (`undefined` → `null` normalization; `Object.create(null)` pools plus `hasOwnProperty`-based lookups). Round 2's terminal pass caught that the identical prototype-chain gap existed in the sibling `StepPlanner` registry, unfixed; round 3's pass then caught that two concurrent `driveRunOnce` callers racing a genuine re-plan could both bump the run's retry-attempt counter even though only one's legs ever land, silently burning through `maxReplanAttempts` roughly twice as fast as configured — both fixed following the same ordering principle (second-order writes only commit after the leg insert that proves this caller actually won the race). Round 4's terminal pass came back fully clean. Behavioral verification drove the real `ouronet.stoa-wrap` → `ouronet.aqp-inject` chain against the actual compiled `dist/` artifact (not source, not a fully mocked DB): the run reached `succeeded` with inject's amount exactly matching wrap's actual used amount, never re-probed or statically pre-set. Full history in `docs/work/khronoton-step-yield-carry/`.

**1317 specs pass.**

## 0.13.0 — 2026-11-20

**MINOR — chained multi-step cronoton runs: a cronoton can now express a sequential "drain→wrap→inject→evict"-shaped multi-action workflow as one unit, with a non-blocking driver, five registered built-in planners, and new per-run/per-step observability and standalone-fire routes.**

A cronoton has always been one scheduled Pact transaction. A workflow that genuinely needs several transactions in sequence — some of which fan out into N legs decided only at fire time (how many reward lanes need paying, how many stale member scores need repair) — had no way to express itself as a single schedulable unit. This release adds that as a new, fully additive capability alongside the existing one-shot cronoton; nothing about a plain cronoton's behavior changes.

- **Non-blocking submit, the keystone.** The scheduler's tick awaits a fire's confirmation inline inside a single `running`-boolean-guarded pass — fine for one transaction, impossible for a chained run (four evict legs awaited serially would freeze the *entire* scheduler, every cronoton, for up to twenty minutes). A new `"submit"` executor mode builds/signs/preflights/submits and returns immediately, never calling `listenWithTimeout`; a new optional `ChainClient.pollRequestKeys(keys, chainId)` seam polls many request keys per chain in one call (one request per chain per tick, not one per leg). `runFire`'s internals were extracted into a shared `submitTransaction` helper with zero change to `fire`'s own external behavior.
- **Schema: three new tables.** `codex_cronoton_steps` (a cronoton's static step definitions — `mode: 'single' | 'planner'`), `codex_cronoton_runs` (one run's lifecycle: `status`, `step_index`/`step_count`, `deadline_at`, `attempt`), and `codex_cronoton_run_legs` (one step's individual transactions: `status: 'pending' | 'submitted' | 'confirmed' | 'failed'`, plus a `claimed_at` lease column — see the concurrency fix below). A partial unique index self-blocks a second concurrent run per cronoton at the DB layer (`RunAlreadyInFlightError`, not a raw constraint leak); a leg row is written `pending` before it is ever submitted, mirroring the existing claim-before-fire discipline one level down.
- **Pure decision core.** `pure/run-advance.ts`'s `advanceRun(run, legs, now, policy)` is a stateless function deciding, from a run's and its legs' current state alone, one of six actions (`submit-leg`, `poll`, `advance-step`, `replan-step`, `fail-run`, `wait`) — barrier-met-before-deadline ordering, serial-vs-parallel fan handling, and the "3 of 4 legs confirm, one fails" re-plan-only-once-fully-resolved rule are all independently unit-tested branches, plus a cross-cutting invariant test proving a run can never advance past an unconfirmed leg.
- **The driver.** `runs-driver.ts`'s `driveRunOnce`/`advanceInFlightRunsOnce` execute `advanceRun`'s actions against the store and chain, wired into `startKhronotonLoop` as a third pass alongside the existing tick and manual-batch passes. A newly-due chained cronoton gets its run created and step 0 submitted within the same tick pass that created it, not merely at the next loop interval; the schedule's own `next_fire_at` keeps advancing independently of a long-lived run's self-block, by design — two independent clocks, not one gated by the other.
- **The `StepPlanner` registry + five built-in planners.** `registerStepPlanner`/`getStepPlanner` (a plain module-level map, mirroring the existing server-resolver registry) let a `mode: 'planner'` step fan out into N legs decided fresh at fire time, ported faithfully from OuronetUI's real transaction-construction logic: `ouronet.aqp-evict` (reads an on-chain evict plan, tries one `CC_FullEvictRewards` leg, fans out to one `CC_EvictSingleReward` leg per beneficiary only on a genuine gas-ceiling refusal), `ouronet.aqp-inject` (tries `CC_InjectFinalize` then `CC_Inject`, and — unlike the human-facing UI it's ported from — never refuses, propagating a genuine error instead since there's no human to hand a refusal to), `ouronet.aqp-unstall` (fans stale-member-score repair into `CCp_FvtFixSlice` batches via a newly-ported generic gas-probe-and-pack algorithm, `pure/split-plan.ts`), and `ouronet.stoa-wrap`/`ouronet.stoa-unwrap` (built as capability-construction built-ins, not fan-out built-ins — getting a Pact signer capability's scope right by hand is the dangerous part, independent of leg count; `stoa-wrap` reads the patron's live balance rather than trusting any inter-step-carried value). Every planner builds Pact code with zero interpolated values in the executed code itself — every dynamic value flows through transaction payload and a `read-string`/`read-integer`/`read-msg` placeholder; only a signer's capability line (which Pact's own signing mechanism has no env-data equivalent for) is the one documented, shape-guarded exception.
- **A run can now genuinely re-plan after a failure**, not just on its first entry — a prerequisite fix (generation-scoped legs, using the previously-unwritten `codex_cronoton_run_legs.attempt` column as a generation marker plus a new `bumpRunAttempt` store write) was needed because every planner driven before this fix would otherwise permanently defeat the barrier check the instant any single leg ever failed once — a step could never advance again, for any future attempt. This retroactively corrected a latent gap in the already-shipped `ouronet.aqp-evict` re-plan path too, not just the newly-added planners.
- **New per-run/per-step observability and standalone-fire routes.** `executeNow` now recognizes a chained row (≥1 `codex_cronoton_steps` row), starts a real run, and reports HTTP 409 (not a crash) when one is already in flight — an explicit on-demand request deserves to know it didn't happen, unlike the scheduler's own silent tick-skip. `adaptMultiTxSummary` now reads an optional per-batch `ok` field (recognizing real booleans and common stringified/numeric truthy forms, never a naive `Boolean()` coercion) to report genuine multi-tx failure instead of hardcoding success — strictly additive, falling back to today's behavior when no batch supplies the field. A new standalone `POST /cronotons/:id/steps/:index/{simulate,fire}` lets an operator preview or fire one step of a chained cronoton by index, in isolation from the run/leg lifecycle (deliberately never writing a run/leg row), behind the same confirm gate `executeNow` uses. New `GET /[id]/runs` (paginated) and `GET /[id]/runs/[runId]/legs` (404 if the run belongs to a different cronoton) make a run's full lifecycle and every leg's fire history visible through this package's own surface for the first time.
- **A genuine concurrency race was found and fixed in already-shipped Phase 3 code.** Before this release's final phase, `driveRunOnce` was only ever invoked from inside the scheduler loop's single-process re-entrancy guard; wiring `executeNow` to call it directly from an HTTP handler made a previously-deferred, previously-documented gap real: the background loop's sweep could pick up the same newly-created run and both callers could submit the same leg before either write landed. Fixed with a genuine claim-before-submit step — a new nullable `claimed_at` column plus `claimLegForSubmit`/`releaseLegClaim` (a conditional `UPDATE ... WHERE status='pending' AND claimed_at IS NULL`, mirroring the existing due-row claim idiom one level down) — proven by a dedicated end-to-end test driving two concurrent `driveRunOnce` calls on the same run and asserting the chain submit happens exactly once.
- **A follow-up cross-phase review, run after all six phases shipped, found and fixed one more CRITICAL and several more real bugs.** A planner throw on a run's very first pass (every real planner's first action is a live chain read, so a bad `planner_params_json`, a genuine Pact failure, or a transient chain outage all trigger this) left the run stuck non-terminal forever: `deadline_at` is never stamped before that point, so the deadline-based recovery path could never engage, and no code path ever marked the run terminal — permanently occupying that cronoton's one-run-at-a-time slot with no recovery short of direct DB surgery. Fixed by terminalizing the run on an unrecoverable first-entry throw, while carefully preserving the existing `maxReplanAttempts` retry budget for a transient failure during a genuine later re-plan (a first attempt at this fix was itself too broad — see below). The same round also found `runLegsHandler` leaking real transfer amounts, account identifiers, and Pact capability lines through the read-tier `GET /[id]/runs/[runId]/legs` route (now redacted, mirroring `toPublicCronotonView`'s field-by-field convention) and an uncached live `getBlockGasLimit()` fetch repeated on every leg submit and planner probe within one driver pass (now cached per chain with a short TTL) — both HIGH. A dedicated terminal re-review of the CRITICAL fix then caught a real regression in it: the new terminalize-on-throw catch was broader than intended, turning a benign concurrent-insert race into a permanent run failure and silently discarding the replan retry budget on any transient re-plan error — both fixed by narrowing the catch to only the genuinely-unrecoverable first-entry case.

Reviewed via nectar across all seven phases (base/Phase 0+1, Phase 2, Phase 3, Phase 4, Phase 4.1, Phase 4b, Phase 5) plus one additional cross-phase round after all six shipped — **33 review rounds total, 73 CONFIRMED findings fixed (or resolved via documentation where that was the proportionate response), 4 REFUTED on adversarial validation, 2 downgraded to STYLISTIC.** Standout findings: two **CRITICAL** findings (a missing Pact module-namespace prefix; a Pact-code-injection vulnerability via unescaped, unvalidated chain-read fields spliced directly into signed Pact source) were caught in round 1 of the `ouronet.aqp-evict` planner's own review, before ever shipping; a **HIGH** finding in Phase 5 caught `fireStep` firing real Pact code against a paused or terminal cronoton, bypassing the guard every other fire-capable route already enforces; a second **HIGH** in that phase is the `driveRunOnce` concurrency race described above. The follow-up cross-phase round then found a third **CRITICAL** (the stuck-run bug above) plus a **HIGH** transaction-detail leak through `runLegsHandler` — and, reviewing its own CRITICAL fix a second time, a fourth **CRITICAL** regression in that very fix (the overly-broad catch). One further real bug (floating-point noise leaking into a signed capability line and payload for realistic token balances) was caught only by behavioral verification against the real built artifact using a real measured value — no lens or unit test (all of which used clean round numbers) found it. Full history in `docs/work/khronoton-chained-runs/review.md`, its six phase-numbered siblings (`-phase-2`, `-phase-3`, `-phase-4`, `-phase-4.1`, `-phase-4b`, `-phase-5`), and `docs/work/khronoton-chained-runs-cross-phase-review/review.md`.

**1265 specs pass.**

## 0.12.0 — 2026-11-11

**MINOR — an opt-in public observability surface: any codex-cronoton can now expose a sanitized, token-gated, unauthenticated read-only view of its schedule, health, and fire history.**

Today a cronoton's state is only visible through the authenticated admin surface (`listHandler`/`getHandler`/`firesHandler` behind `withRead` + the host's own `AuthSeam`). Nothing lets a host expose one cronoton's state to an unauthenticated, cross-origin caller — the concrete driver is embedding a mint's next-fire time and recent executions in a public-facing page — but the capability is general: every cronoton can opt in, not just one.

- **Schema.** Two new `codex_cronotons` columns: `public_token TEXT` (unique, nullable) and `public_observable INTEGER NOT NULL DEFAULT 0` (off by default). This is the first time `installSchema` has needed to add a column to an **already-provisioned** database, not just a fresh install — SQLite has no `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, so `installSchema` gains a small reusable `ensureColumn(db, table, column, columnDefSql)` helper (`PRAGMA table_info` → conditional `ALTER TABLE ADD COLUMN`) called once per column, plus a `CREATE UNIQUE INDEX IF NOT EXISTS` on `public_token` (SQLite's unique index already permits multiple `NULL`s, so non-observable rows never collide). Both a fresh install and an existing host's DB go through the identical call.
- **New `server/store/public.ts` surface.** `setPublicObservable(id, { observable, regenerate? }, dep)` toggles the flag and mints a token lazily — once, the first time a row is made observable; stable across an observable → non-observable → observable toggle (no silent rotation), with an explicit `regenerate: true` the only way to mint a new one. `getCodexCronotonByPublicToken(token, dep)` resolves a row by token, returning `null` for both an unknown token and a known-but-non-observable one — the two cases are never distinguishable, by design. `getCronotonFireCounts(id, dep)` reports whole-history aggregates (`fired`/`succeeded`/`failed`, `lastSuccessAt`/`lastFailureAt`, and a `currentFailStreak` counting only the consecutive failures immediately preceding the most recent fire). `deriveCronotonHealth({ currentFailStreak, isOverdue })` is a pure `"healthy" | "degraded" | "down"` traffic-light rule. `toPublicCronotonView(row, counts, firesPage, now?)` is the sanitizing projector — it builds the public DTO field-by-field and never spreads the row or a fire, so `pact_code`, `payload_json`, `signers_json`, `gas_payer_json`, `server_resolver`, `created_by`, `config_json`, a fire's raw `errorMessage`/`chainResponse`, and the internal row `id` can never leak through it; the public token is the only public identifier.
- **New `handlers/public.ts` → `publicCronotonHandler`.** A framework-agnostic `GET /<token>` handler, added to the barrel, that is **unauthenticated by design**: it never calls the host's `ctx.auth`/`AuthSeam` at all — a different trust tier than the admin read/confirm gates, gated purely on token validity plus the `public_observable` flag. Returns 404 for an unknown or non-observable token (identical shape, never distinguishable), 200 with the sanitized view otherwise. Paginates over the cronoton's **complete** fire history (not a fixed "last 20") via `limit`/`offset`, clamped with the same 1..100/default-50 bounds the admin `firesHandler` already uses.

New public surface is entirely additive; no existing export, column default, or response shape changes for a non-opted-in cronoton.

Reviewed via nectar across 4 rounds (correctness/conventions/security/tests lenses each round, adversarial validation throughout, 16 CONFIRMED findings total, zero REFUTED, zero STYLISTIC): round 1 (7 findings) caught the two most significant — a `triggerOnly` gap that missed a plain-`eventDriven` cronoton (no persisted column distinguishes it; fixed by gating on `next_fire_at === null` excluding terminal one-time rows) and a clamp-default mismatch (the handler's own doc comment and CHANGELOG claimed parity with the admin `firesHandler`'s default of 50 while actually defaulting to 20) — plus an `ORDER BY` tiebreak gap, a `modified_at` omission, and two test-coverage gaps; round 2 re-verified round 1's fixes and caught that the `triggerOnly` fix's own comment asserted a false invariant (`claimDueCodexCronoton` also nulls `next_fire_at` on an ordinary row, not just the terminal-intent writer), plus two more test gaps; round 3 found the round-1 `ORDER BY` tiebreak itself was wrong — it sorted on the fire row's random `crypto.randomUUID()` id instead of a chronological key, fixed to SQLite's implicit `rowid` — plus two more test-coverage gaps; round 4 added a `mapStoreError` safety net this one unauthenticated handler had been missing (every sibling handler gets it for free from `withRead`/`withConfirm`) and closed the last two test gaps (`health`'s wiring inside the projector, and the fail-streak's 1000-row cap); round 5 found that round 4's own safety net had a real (if narrow) hole — a malformed `chain_response_json` row's `JSON.parse` failure was uncaught in `server/store/fires.ts`'s shared `listFires` (unlike its sibling `parseTxKeys`, which already tolerated bad input), and Node 20+'s V8 embeds a snippet of the actual malformed input text in that error's message — which `mapStoreError`'s generic passthrough would then have forwarded verbatim into the public route's 500 body, bypassing `toPublicCronotonView`'s sanitization entirely. Fixed at the root (`fires.ts` gains the same try/catch-degrade-to-null guard as `parseTxKeys`, benefiting every current and future caller of `listFires`, not just this one route) rather than only patched at this one call site. Full history in `docs/work/public-cronoton-observability/review.md`.

**1027 specs pass.**

## 0.11.0 — 2026-09-17

**MINOR — a discoverable edit-mode Save affordance, and auto self-calibrating gas as the default for every new cronoton.**

Two independent handoffs, built and shipped together. **(1) Editor Save.** Editing an existing cronoton had no discoverable Save — the only save action was the "Commit Codex Cronoton" button on the last (Execute) tab, silently disabled under AUTO gas until a Simulate ran, with no explanation visible from any other tab. Adds an always-visible edit-mode **`SaveBar`** — Simulate, Save changes, and a live status line — rendered above the Pact editor/tabs on every tab, gated on the edited row having actually loaded (`editReady`) so it can never fire a Simulate against a blank default state during the load window. The Execute tab's own Commit button is now edit-aware ("Save changes" / "Saving…"); create mode is unaffected. A new shared `useCommitGate(state, sim)` hook (called once in `Builder.tsx`, threaded as props) keeps `SaveBar` and `ExecuteTab` reading the identical commit body and gate — no risk of two independent `builderToCommit`/`canCommit` call sites drifting apart, and no duplicate computation on every keystroke. `SaveBar`'s Save AND Simulate buttons are both `canMutate(access)`-gated in their click handlers, not just their `disabled` attribute.

**(2) Auto self-calibrating gas.** Khronoton transactions defaulted to a fixed, manually-set gas limit, so fires over-reserved gas wildly (a real pool-payout fire measured 594 gas used against a 600,000 limit). `makeEmptyBuilderState()` now defaults `autoGasLimit` to `true`. `ChainClient` gains two new optional methods: `preflightRead` (the SDK's `local` with `{preflight:true, signatureVerification:false}` — accurate gas including the transaction-size charge that plain `dirtyRead` omits) and `getBlockGasLimit` (a live `/config` fetch, best-effort with the existing static fallback). AUTO-gas fires now calibrate from `preflightRead` instead of `dirtyRead`; a runtime missing it hard-throws on an AUTO-gas fire (mirroring the 0.9.0 `gasMeta` precedent) while a MANUAL-gas fire on the same runtime is completely unaffected. A new refuse-unmineable check returns a structured failure — never a silent cap or submit — when measured gas exceeds the resolved ceiling, for both AUTO and MANUAL fires. The ceiling itself is validated (`Number.isFinite && > 0`) before use, so a buggy adapter returning `NaN`/`0`/negative can never silently defeat the refuse check.

Reviewed via nectar (2 rounds, 5 lenses then a targeted 2-lens re-pass, adversarial validation throughout): 9 CONFIRMED findings fixed — two initially-HIGH findings (SaveBar's pre-load readiness gap; its unguarded Simulate click) were validated down to MEDIUM once the actual blast radius was traced (Save itself stayed correctly disabled; the server has its own independent auth gate); the rest were MEDIUM/LOW test-coverage, duplication, and stale-doc gaps. Zero REFUTED, zero STYLISTIC. Full history in `docs/work/khronoton-editor-save-and-auto-gas/review.md`.

**980 specs pass.**

## 0.10.0 — 2026-09-08

**MINOR — the Builder's absolute "Gas Price (ANU)" field is gone; a cronoton now always pays the live network floor plus an optional priority buffer.**

0.9.0 made the executor floor a *stored* absolute price against the live Yin Engine floor, so a fire could no longer underprice — but the Builder UI still framed gas price as something an operator *sets*, which is the wrong model for a recurring transaction: any absolute number typed today is guaranteed to go stale as the live floor keeps rising. This finishes the redesign: the UI shows a read-only, live-refreshing "Live Network Floor" display plus an editable "Priority Buffer (ANU above floor)" (default 0), and every fire prices as `liveFloor(creationTime) + buffer`, derived fresh at build time.

- **`CodexTxConfig.gasPriceBufferAnu`** (optional, additive) — ANU to pay above the live floor; absent (every pre-migration row) defaults to 0, so existing cronotons self-heal with no DB migration. `gasPrice` is kept, `@deprecated`, read-only, for parsing historical `config_json`.
- **`ChainRuntime.gasMeta(floorAnu, bufferAnu?)`** — the buffer is a new optional 2nd parameter, non-breaking. The adapter (`blockchain/stoachain.ts`) sums `floorAnu + bufferAnu` **in ANU**, inside the adapter, before the **one** `anuToStoaNumber` conversion — summing two independently-converted STOA floats instead produces a different serialized value in roughly 1 in 5 floor/buffer pairs, reintroducing exactly the precision bug 0.9.0 fixed. `buildTransaction` always calls `gasMeta(0, config.gasPriceBufferAnu ?? 0)` now — there is no more stored absolute value to raise to a floor.
- **A negative or non-finite buffer can never underprice a fire — enforced at three independent layers**, not just the UI: `ui/builder-state.ts`'s `validateConfig` blocks commit client-side; `server/store/cronoton.ts`'s `commitCodexCronoton`/`editCodexCronoton` reject a present-and-invalid `gasPriceBufferAnu` before any write (so a caller reaching the store directly, bypassing the Builder UI, can't persist a row that silently underprices every future fire); and `blockchain/stoachain.ts`'s `gasMeta` clamps a bad buffer to 0 as a third line of defense for any `CodexTxDefinition` built outside the store entirely.
- **New `useLiveGasFloor()` hook** (`ui/builder/live-gas-floor.ts`) polls the live floor every 30s plus a `visibilitychange`/`focus` refresh (browsers throttle `setInterval` in backgrounded tabs, and this screen is routinely left open for hours) — called once in `Builder.tsx`, threaded to `ConfigTab` and `ExecuteTab`.
- **Precision fix applied a second place**: `ui/tx-size.ts`'s size estimator now computes the same floor+buffer-summed-in-ANU-then-converted-once formula the executor uses, instead of the deprecated absolute `gasPrice`.
- **Not purely additive at the UI-type layer**: `BuilderConfig.gasPriceAnu` and `CommitGateOptions.minGasPriceAnu` are **removed**, not deprecated-in-place — both lose all meaning once there is no absolute price to floor-check, and keeping them would be actively misleading. `CodexTxConfig` itself stays additive.

Reviewed via nectar (3 rounds, 5 lenses each, adversarial validation): round 1 found and fixed a HIGH gap (a negative buffer could underprice below the live floor — server-side validation was entirely absent) plus 5 lower-severity gaps in the fix's own test coverage and a minor UI re-render inefficiency; round 2 re-verified round 1's fixes and found 3 more small issues (a misleading UI label for a transient invalid state, duplicated validation logic, a test-loop robustness nit) plus 2 STYLISTIC items the validator concluded were actually already-consistent with each file's own convention; round 3 caught one last barrel-export asymmetry. All CONFIRMED findings fixed; full history in `docs/work/gas-price-buffer/review.md`.

**938 specs pass**, plus 5 real-runtime integration specs against the installed `@stoachain/*@4.4.0`. Behavioral verification against the real compiled package + a real SQLite DB confirms: a pre-migration row self-heals to buffer 0; a negative buffer is rejected at commit AND edit time with the row genuinely left unwritten/unchanged, not just "throws".

## 0.9.0 — 2026-09-07

**MINOR — scheduled transactions are priced against the chain's LIVE gas floor at fire time, not a static value stored at creation time.**

A cronoton's `gasPrice` was a plain ANU number persisted once at creation time and read back verbatim on every tick — never re-derived. Post-fork, chainweb validates a signed transaction's price against the **rising** Yin Engine floor as of that transaction's own `creationTime`, so a long-lived cronoton silently drifts below the floor and its fire is rejected. This is unattended automation: nobody is watching a 3am tick.

This was **live, not theoretical** — at the time of this release the floor stood at **11,569 ANU** while the builder's stored default was **10,000**, leaving every default-priced cronoton ~15.7% underpriced.

- **New OPTIONAL `ChainRuntime.gasMeta(floorAnu)` seam.** Returns `{ creationTime, gasPrice }` from **one** clock read. Optional so the package stays chain-POLYGLOT and `@stoachain/*` stays an optional peer dependency — a chain with no rising floor omits it. It is *not* optional in effect for a StoaChain fire: the executor **hard throws** when it is absent rather than falling back to the stored price, because a silent fallback ships the original bug to anyone who does not notice they must upgrade their runtime adapter.
- **The stored price is now a FLOOR, not a final price.** `max(stored, liveFloor(creationTime))` — an operator can still raise it above the minimum, and it can never hold a transaction below one. **Existing rows self-heal with no database migration.**
- **`creationTime` is now stamped explicitly.** `setMeta` previously omitted it, letting the Pact builder auto-stamp its own at `createTransaction()` — a second, independent clock read the price no longer corresponded to. Both fields now come from the same call, closing a tick-boundary race.
- **The AUTO-gas rebuild re-derives gas meta fresh.** The calibrated rebuild+re-sign calls the seam again rather than reusing the pre-flight build's values, so the two builds cannot straddle a tick boundary and underprice the transaction that actually gets submitted. Pinned by a regression spec that fails if the call is hoisted out of `buildTransaction`.
- **Precision.** Transaction meta now uses `anuToStoaNumber` (exact padded-decimal conversion) instead of `anuToStoa` (float division), which upstream documents as unsafe for a value chainweb hashes and validates exactly. Fixed at the meta site and at `ui/tx-size.ts`'s fee meter, whose whole job is predicting the real signed transaction's size.
- **`validateConfig` accepts an optional live floor.** `CommitGateOptions.minGasPriceAnu` replaces a hardcoded `>= 10000` gate that happily accepted an already-underpriced price; the message names the floor actually applied. Omitting it validates against the genesis floor as before — it under-rejects rather than over-rejects, and the executor raises the price at fire time regardless.
- **`blockchain/stoachain.ts` is the only place that knows the Yin Engine exists**, wrapping `@stoachain/stoa-core/gas` rather than reimplementing the arithmetic — a formula already independently reimplemented four times across the ecosystem.

**Dependencies — a coordinated family bump, not a standalone repin.** `@stoachain/stoa-core@4.4.0` peer-pins `@stoachain/kadena-stoic-legacy@4.4.0` exactly, and only `@ouronet/ouronet-core@4.6.0` accepts stoa-core 4.4.0; the three must move together or `npm install` fails to resolve. Peer + dev ranges: stoa-core `^4.3.6 → ^4.4.0`, kadena-stoic-legacy `^4.3.6 → ^4.4.0`, ouronet-core `^4.3.6 → ^4.6.0`.

New public surface — `StoaGasMeta`, the optional `ChainRuntime.gasMeta`, and `CommitGateOptions.minGasPriceAnu` — is entirely additive. A consumer injecting its own `ChainRuntime` for a StoaChain fire must add `gasMeta` (the bundled `createStoachainRuntime` supplies it); a consumer wrapping the adapter by spread picks it up with no change.

**907 specs pass, plus 5 real-runtime integration specs against the installed `@stoachain/*@4.4.0`.**

## 0.8.0 — 2026-08-03

**MINOR — the last two evented-server-resolver UI fixes: DETAIL "Schedule" reads "Evented", and a system cronoton is deletable behind a confirm-gated warning.**

Finalizes the Pythia automatic-link work. 0.7.0 made the store server-authoritative for evented resolvers; two UI gaps remained (verified live against Pythia v2.7.22–2.7.25).

- **Fix 1 — the cronoton DETAIL card's "Schedule" now reads "Evented" for a trigger-only/evented row.** It previously rendered the stored `schedule_config` ("Daily at 12:00 UTC") for a row that never fires on a clock — while Next Fire already showed "—" and the edit form already disabled the scheduler. Root cause: `Detail.tsx` computed `triggerOnly` from runtime-arg keys only, ignoring `external_fireable`. The list's trigger-only predicate is now extracted to a shared `isTriggerOnly(row)` (`external_fireable === 1 || runtime-arg keys present`) used by **both** the list next-fire cell and the detail Schedule cell, so they can never drift again.
- **Fix 2 — a system (server-resolver) cronoton is deletable with a warning, not hard-blocked.** `DELETE /[id]` previously refused any `server_resolver` row with `409 { protected: true }`. It now accepts a confirm-gated `?force=1` that permits the delete (the 409 still stands without force). Threaded end-to-end: `ConfirmOpts.force` → both reference adapters send `?force=1` → the widened `remove.run({ force })` action. In the bundled Builder, the Delete button is now **enabled** for an admin on a system cronoton (still admin-only) and, on click, shows a warning naming the resolver — *"This is the automaton's `<name>` template. Deleting it stops that capability until it's recreated. Delete anyway?"* — before the existing password confirm. The audit trail is preserved and a forced system delete records `forced: true`.

Behavior for ordinary scheduled cronotons is unchanged; a non-system delete and a `delete(id)`/`remove.run()` without force are byte-identical to 0.7.0, and a system delete without force still 409s. New public surface: `ConfirmOpts.force`, the widened `DeleteAction` run arg (`DeleteRunOpts`), the `deleteSystemConfirm` export, and the shared `isTriggerOnly`/`row-derive` module — all additive.

**893 specs pass.**

## 0.7.0 — 2026-08-03

**MINOR — server-authoritative evented resolvers: scheduleless + external-fireable enforced in the store, `GET /resolvers`, one-resolver-one-cronoton.**

0.6.0 shipped event-driven resolvers behind a **client-side** `eventDriven` flag — the guarantee lived in each consumer's proxy, not the package. 0.7.0 makes the **resolver registry** the source of truth and enforces the scheduleless contract in the **store**, so it holds for every consumer regardless of what the client sends.

- **`evented` on the resolver registry.** `SingleTxResolver` and `MultiTxResolver` gain an optional `evented?: boolean`. `createCodexCronoton`/`editCodexCronoton` derive it via `getServerResolver(name)?.evented` (a safe, acyclic store→resolvers import) and force the persisted row **scheduleless** (`next_fire_at = NULL`, excluded from `fetchDueCodexCronotons`) **and `external_fireable = 1`** — even when the caller sends a real schedule. An evented→non-evented edit correctly re-arms `next_fire_at` from the stored schedule and clears `external_fireable`; a genuine (non-evented) external-fireable row is never clobbered.
- **`GET /resolvers`.** New `listServerResolvers()` + `resolversHandler` return `{ ok: true, resolvers: [{ name, kind, evented }] }` listing every registered resolver with its flag. Exposed as a new **OPTIONAL** `resolvers()` method on the `KhronotonAdapter` read tier (implemented by both reference adapters) — deliberately **not** added to `REQUIRED_METHODS`, so pre-0.7.0 adapters still pass `assertAdapter` and the Builder degrades gracefully (falls back to the 0.6.0 `serverResolverOptions.eventDriven`) via the new `useServerResolvers` hook.
- **Builder is server-authoritative.** `eventDrivenResolver` is now `registry.evented(name) || serverResolverOptions.eventDriven` — a resolver the server marks evented hides the schedule editor, shows the event-driven notice, and commits `externalFireable: true` (derived at commit time, so switching to a non-evented resolver never leaves the flag stuck on).
- **List shows "Evented".** `CronotonList`'s next-fire cell reads **"Evented"** for a trigger-only row (`external_fireable === 1` or runtime-arg keys) instead of a blank/timestamp.
- **One resolver, one cronoton.** `createCodexCronoton` rejects a second commit reusing an already-bound `server_resolver` with `CodexCronotonValidationError` naming the existing cronoton id (→ HTTP 400).

**Note — deliberate HMAC-exposure reversal.** An evented resolver now forces `external_fireable = 1`, which makes the row HMAC-fireable. This reverses 0.6.0's "don't reuse `externalFireable`" stance and is a conscious choice: it **codifies Pythia's already-shipped production behavior** (v2.7.19/2.7.20 already force this) rather than introducing new exposure, and gives one persisted signal that the store, Builder, and list all read consistently. Manually HMAC-firing an evented resolver just re-runs its idempotent resolve, which no-ops when nothing is ready.

The published 0.6.0 `eventDriven` surface (`ServerResolverOption.eventDriven`, `CommitEnvelope.eventDriven`, the store input/patch fields, `builderToCommit` opts) is kept intact as an additive fallback; no breaking removals. Ordinary scheduled resolvers are unchanged.

**871 specs pass.**

## 0.6.1 — 2026-08-02

**PATCH — fix a CronotonList crash (white-screen) on any non-empty list.**

Opening the Khronoton admin list with ≥1 cronoton threw `TypeError: Cannot read properties of undefined (reading 'replace')` and white-screened the page — hitting every consumer the moment they had a cronoton.

- **Root cause:** `listCodexCronotons` returned a hand-picked **camelCase 9-field projection**, but the read handler declares the response as `CodexCronotonRow[]` and `CronotonList` renders full **snake_case** row fields. Only `id`/`name`/`status` (identical in both casings) actually worked; `schedule_mode`, `schedule_config_json`, `next_fire_at`, `last_fire_at`, `runtime_arg_keys`, `description`, and `server_resolver` were all silently `undefined`, and `pact_code` additionally **crashed** the unguarded `pactPreview(row.pact_code).replace(...)`. Latent since 0.3.0; surfaced once consumers had cronotons and opened the list.
- **Fix:** `listCodexCronotons` now returns full snake_case rows via `SELECT *` (mirroring `getCodexCronoton`), matching the handler's declared type and exactly what the UI reads — so the whole list renders correctly (pact preview, schedule line, last-fire badge, trigger-only detection, description, server-resolver pill), not just the crash. Plus a defensive guard so `pactPreview` treats a missing/non-string `pact_code` as `"(empty)"` and can never white-screen the page.
- `CodexCronotonListItem` is now a deprecated alias of `CodexCronotonRow` (kept so any importer still resolves). Consumers reading the list response as `CodexCronotonRow[]` (the declared type) need no change.

**850 specs pass.**

## 0.6.0 — 2026-08-02

**MINOR — event-driven server resolvers (scheduler-off, host-fired).**

Some server-resolver cronotons are conceptually event-driven, not time-based (they fire when an external condition becomes ready, on no meaningful clock). Previously such a resolver had to masquerade as a scheduled cronoton that polls every tick, and the Builder misleadingly showed a schedule editor for it.

- **`ServerResolverOption` gains an optional `eventDriven?: boolean`.** A consumer tags a resolver option event-driven; selecting it in the Builder commits the cronoton **scheduler-off** (`next_fire_at = NULL`, so the tick loop never auto-fires it) and replaces the schedule editor with an honest "Event-driven — the host application fires this when its trigger condition is met; there is no schedule." notice, with the schedule summary reading "Event-driven (host-fired)".
- **The host fires such a cronoton via the existing `executeNow` primitive** — no new firing primitive, no change to `executeNow`. Event-driven is threaded as its own dedicated `eventDriven` flag on the commit envelope (NOT by reusing `externalFireable`, which would wrongly expose the public HMAC trigger endpoint) — an event-driven cronoton is fired in-process by the host, never over HMAC. No new DB column: `next_fire_at = NULL` already carries the scheduler-off state, and the edit/resume paths keep it NULL correctly.
- **`server_resolver` + event-driven is allowed** (the whole feature); `server_resolver` + `runtime_arg_keys` stays forbidden.
- Also fixed in the same pass: pausing then resuming an event-driven cronoton no longer resurrects a schedule (resume now recognizes a scheduler-off row by its `next_fire_at = NULL`); and the Builder's trigger-only notice no longer wrongly claims an externally-fireable-only cronoton "declares runtime arguments".

Ordinary scheduled resolver cronotons (e.g. `pyth-flush`) are unchanged — same schedule, same UI. A non-event-driven commit body is byte-identical to 0.5.0.

**848 specs pass.**

## 0.5.0 — 2026-08-02

**MINOR — Builder screen: syntax-highlighted Pact editor, top/bottom layout, live tx-size/gas meter.**

- **Syntax highlighting on the Pact-code editor.** Keywords, definitions (`defun`/`defcap`/`defschema`/…),
  types, strings, numbers, booleans, `;;` comments, `@doc`/`@model` annotations, symbols, and
  parens/brackets/braces are now colored distinctly instead of one flat color. Colors are driven entirely
  by the package's existing `--khr-*` theme-token convention (extended with five new tokens, below), so a
  consumer's existing `body .khronoton-ui { --khr-*: ... }` override pattern applies unchanged.
- **New `--khr-*` tokens:** `--khr-syntax-keyword`, `--khr-syntax-type`, `--khr-syntax-string`,
  `--khr-syntax-number`, `--khr-syntax-atom` (Pact-code syntax coloring — see `THEMING.md`), and
  `--khr-selection` (the Pact editor's text-selection background — previously reused `--khr-accent-tint`,
  which read as nearly invisible against the editor's own background; now its own token, defaulting to a
  visible `#1e3a5f`).
- **Builder layout: top/bottom, not left/right.** The Pact-code editor now renders full-width at the top of
  the Builder screen, clamped to ~7 visible lines with internal scroll, with the header/tab bar/tab content
  full-width below it — the one standard layout for every cronoton, not a per-consumer option.
- **Live Tx Size + Gas metering strip**, between the editor's header and its code body: a byte-size bar
  against StoaChain's fixed 2 MB Chainweb ceiling (live, recomputed as you type/configure — a local
  estimate only, never signed or submitted), and a gas-used-vs-gas-limit bar once a Simulate result exists.
- **Dependency fix:** `@uiw/react-codemirror`, `@codemirror/state`, `@codemirror/view`,
  `@codemirror/language`, `@lezer/highlight` are now real (optional) `peerDependencies` instead of
  `devDependencies` silently relied on via hoisting from an unrelated dependency — a consumer without them
  now sees an honest unmet-peer warning instead of a silent fallback to the plain-textarea editor.
- **Build fix (pre-existing, found in the same pass):** `tsup.config.ts`'s `external` list was missing
  `@ouronet/ouronet-core` — `/blockchain/stoachain`'s lazy `@ouronet/ouronet-core/constants` import was
  being bundled into `dist/blockchain/stoachain.js` instead of resolving from the consumer's own install,
  reintroducing the version-pinning conflict 0.4.1 existed to fix. No behavior change for anyone not using
  `/blockchain/stoachain`.

**832 specs pass.**

## 0.4.2 — 2026-07-22

**PATCH — fix a dangling peerDependenciesMeta key.**

0.4.1 renamed the Ouronet peer dependency to `@ouronet/ouronet-core` in
`peerDependencies` but left the matching `peerDependenciesMeta` entry under the
old `@stoachain/ouronet-core` name. The result was a meta entry marking a peer
that no longer exists as optional, while the real `@ouronet/ouronet-core` peer
carried no `optional: true` flag — so a consumer without it installed would see
a spurious unmet-peer warning. This aligns the meta key with the peer.

No code change; **799 specs pass**.

## 0.4.1 — 2026-07-22

**PATCH — dependency rename, no code change.**

The Ouronet protocol dependency moved scope: `@stoachain/ouronet-core` → **`@ouronet/ouronet-core`**. Same code and version line; the package was split out of `StoaChain/stoa-js` into [`OuroborosNetwork/ouronet-libs`](https://github.com/OuroborosNetwork/ouronet-libs) in the Phase-4 reorganisation so that published identity matches org ownership. The old name is deprecated on npm.

This needs a release rather than a local edit: the published `0.4.0` peer-depends on the old name, and a consumer that also depends on the new one ends up demanding two different chain versions at once — `@ouronet/ouronet-core` pins `@stoachain/kadena-stoic-legacy` exactly, so the two cannot coexist. Anyone consuming this package alongside the renamed stack should move to 0.4.1.

**799 specs pass.**

## 0.4.0 — 2026-07-13

Made khronoton **chain-polyglot**: the package now ships the chain adapters it needs to talk to each supported chain, as a `/blockchain/<chain>` subpath family — rather than a separate npm package per chain. This keeps khronoton a single drop-in for every automaton while it speaks each chain's language natively. Root `.`/`/server`/`/handlers` outputs are unchanged.

- **`/blockchain/stoachain`** — `createStoachainRuntime(config?) → Promise<ChainRuntime>` wraps the `@stoachain/*` runtime (client, signing, gas, constants) into the core `ChainRuntime` seam, so a StoaChain automaton (Mnemosyne, Caduceus, Aletheia, …) injects one object instead of reaching for `@stoachain/*` directly. Loads the SDK via SEQUENTIAL `await import()` (concurrent `Promise.all` crashes Node 24 with `ERR_INTERNAL_ASSERTION`); an optional `nodeBaseUrl` routes `getPactUrl`. Future chains land as sibling `/blockchain/<chain>` subpaths.
- **Optional-peer model.** Each chain's SDK is an **optional peer dependency** (`@stoachain/*@^4.3.6` for `/blockchain/stoachain`) and is imported LAZILY inside the factory. So `npm install @ancientpantheon/khronoton-core` pulls zero chain SDKs, importing the subpath costs nothing, and only calling the factory needs the SDK — a consumer carries only the chain(s) it actually uses. `react` remains an optional peer for the `/provider`/`/hooks`/`/ui` subpaths.
- **Consolidation.** This folds in the previously-separate `@ancientpantheon/khronoton-stoachain` package (built + tested but never published to npm); that package is removed. Its tests move into core under `src/blockchain/`: 8 mocked adapter tests run in the normal gate, while the 2 real-`@stoachain` integration tests (`*.real.test.ts`) run via `npm run test:integration` — kept OUT of the publish/CI gate so a release never depends on the external chain SDK's behaviour in the CI environment.
- **Packaging.** `/blockchain/stoachain` carries dual `{ types, import, require }` conditions and is dist-smoked under both; it builds via tsup with `@stoachain/*` external, so the byte-stable `tsc` core (`.`/`/server`/`/handlers`) is untouched.

## 0.3.0 — 2026-07-13

Added the complete drop-in **codex-cronoton experience layer** — the UI, API handlers, and React data layer a consumer needs to reproduce the AncientHoldings Hub's cronoton UX end to end. The root `.` schedule engine and the `/server` automaton engine are **byte-unchanged** from 0.2.0 (verified by SHA-256 over the `dist/index.*` + `dist/server/**` outputs); this release is purely additive on new subpaths.

- **`/handlers` — framework-agnostic HTTP route handlers.** The full route surface over the `/server` store + executor — list / get / fires / signers / commit / edit / pause / resume / delete / simulate / execute-now / trigger / start-batch / get-batch / cancel-batch / recover — driven by a tiny `HandlerRequest`/`HandlerResponse` + `AuthSeam` contract so any router (Next.js route handlers, Express, …) mounts them without adaptation. Confirm-gated mutations raise a `NeedsConfirmError` the client layer re-prompts on.
- **`/provider` + `/hooks` — the React data layer.** `<KhronotonProvider adapter={…}>`, the 16-method `KhronotonAdapter` seam, two reference adapters (`createFetchAdapter` over HTTP, `createMemoryAdapter` over an in-process handler context), the shared `runGated` confirm→retry-once helper, and the data + action hooks (`useCronotons` / `useCronoton` / `useCronotonFires` [50/page + fires-while-running poller] / `useManualBatch` [batch poller] / `useCronotonActions` / the execute tier). Reference adapters keep their error contract via a shared status→seam map.
- **`/ui` + `/ui.css` — the React UI at full Hub parity.** Four screens: **List** (three access tiers, resolver pill, confirm-gated row actions), **Detail/Observe** (header actions with shared disable predicates, two-column metadata, the fire-history card with a 50/page pager, definition-drift flag, result tooltip, pluggable multi-tx renderer, and the wired recover affordance, plus the manual-batch and runtime-arg-trigger cards), **Builder** (two-pane Pact editor + Config/Payload/Gas Payer/Signatures/Execute tabs, create and edit, Simulate→AUTO-gas calibrate, commit gate), and a **Public** read-only transparency view. Styled entirely through `--khr-*` CSS variables scoped to `<KhronotonUiRoot>` — no Tailwind, no bundled assets.
- **Chain edge stays separate.** The `@stoachain/*` `ChainRuntime` implementation ships as the standalone `@ancientpantheon/khronoton-stoachain` adapter (peer-depending `@stoachain/*`), so `@ancientpantheon/khronoton-core` remains zero-runtime-dependency and chain-agnostic. `react` is an **optional peer** used only by the `/provider`, `/hooks`, and `/ui` subpaths.
- **Packaging.** All 6 JS subpaths carry dual `{ types, import, require }` conditions (dist-smoked under both `require` and `import`); `/ui.css` is a plain stylesheet export. `.tsx`/CSS entries build via tsup; `.`/`/server`/`/handlers` stay on plain `tsc` so the pre-existing outputs never move.

## 0.2.0 — 2026-07-12

Added the **server/automaton engine** on a new `@ancientpantheon/khronoton-core/server` subpath — the stand-alone layer a consuming Automaton (e.g. Mnemosyne) needs to run scheduled, signed, on-chain firing. The root `.` schedule engine (7-mode math + `tickOnce`) is byte-unchanged; this is purely additive.

Lifted faithfully from the AncientHoldings hub's inline `codex-cronoton` system (~4,250 lines) and generalised behind **six injection seams** — `KeyResolver` (codex signing), `ChainRuntime` (chain client + constants), `Database` (a minimal structural handle; `better-sqlite3` satisfies it), `onAudit`, `resolveFireMode`, and a 6-field `Config` — so the package pulls no `@stoachain/*` symbol, no database driver, and no framework. What ships:

- **Store + atomic claim-before-fire (exactly-once).** The load-bearing invariant: a due fire is claimed by a conditional `UPDATE` that re-asserts the due predicate and advances `next_fire_at` in the same statement, firing only on `changes === 1`. Two overlapping ticks fire a row once — the primary double-fire guard, no leader election. Proven at the store layer and again end-to-end.
- **Headless single-transaction executor.** `executeCodexTransaction(definition, mode, ctx)` behind the `ChainRuntime` + `KeyResolver` seams: fire never throws (structured failure), dirty-read pre-flight gate (no submit on a failing pre-flight), AUTO-gas calibrate (rebuild + re-sign at the calibrated limit), and 504/derived-request-key recovery. The Hub's cross-chain SPV block is intentionally dropped.
- **Server tick + loop.** `codexCronotonTickOnce` / `processDueManualBatchesOnce` take an injected `ctx`; `startKhronotonLoop(ctx) → stop()` drives them on `config.tickIntervalMs` with a single-instance re-entrancy guard (a multi-minute inline fire never launches an overlapping tick).
- **Server-resolver registry/dispatcher.** A generic `registerServerResolver` / `fireByServerResolver` mechanism (single-tx and multi-tx kinds) between the tick and the executor; no concrete host resolvers are shipped.
- **`installSchema(db)`** — one driver-free installer for the three tables (`codex_cronotons`, `codex_cronoton_fires`, `codex_cronoton_manual_batches`), consolidating the Hub's migration chain and genericised (no host FKs/CHECKs).
- **Two definition-of-done integration tests** — a double-fire once-only proof and a codex-signs-a-scheduled-tx proof, both end-to-end against a real in-memory SQLite with mock seams.

The subpath carries the same dual `{ types, import, require }` exports condition as the root (the 0.1.1 CJS lesson), so a `tsx`/CommonJS host can `require('@ancientpantheon/khronoton-core/server')`. `better-sqlite3` is an optional dependency (reference/test backend only); the package keeps zero required runtime dependencies. Proprietary / all-rights-reserved posture unchanged.

## 0.1.1 — 2026-07-04

Packaging fix — no API or behaviour change. Added a `require` condition to the package `exports` map (`"." → { types, import, require }`, all resolving to the ESM `dist/index.js`) so the package is a drop-in for CommonJS consumers as well as ESM ones. This makes it loadable by hosts whose runtime resolves bare specifiers through CommonJS `require` — notably the AncientHoldings hub's worker, which runs via `tsx` in CJS mode; under 0.1.0's `import`-only exports it hit `ERR_PACKAGE_PATH_NOT_EXPORTED` on a static import. Node 22.12+ (`require(esm)`) loads the ESM build synchronously; no separate CJS build is shipped. The engine code, types, and `dist/` output are byte-identical to 0.1.0. 0.1.0 is superseded (deprecate recommended).

## 0.1.0 — 2026-07-04

First public version. The schedule engine was lifted from the AncientHoldings hub's inline scheduler ("Cronoton") and generalised into pure, framework-agnostic functions — the 7-mode `ScheduleMode`/`ScheduleConfig` model, `computeNextFire` (TOTAL / MONOTONIC / PURE), `summariseSchedule`, `InvalidScheduleConfigError`, and an in-tree 5-field UTC cron parser — locked by four contract suites. The injectable `tickOnce(now, deps)` tick engine was generalised from the hub's tick loop: three host-injected hooks (`loadDue` / `enqueueFire` / `persistNextFire`), enqueue-strictly-before-persist firing, per-row isolation, an engine-enforced batch cap (default 100, `RangeError` on a non-positive-integer override), and disjoint `{ firedIds, skippedIds }` membership — locked by two more contract suites. Zero runtime dependencies, plain-`tsc` ESM build to `dist/`. Consumed by the AncientHoldings hub, which injects storage and firing through the three hooks.

## 0.0.1 — 2026-07-04

Initial package skeleton — empty but buildable. ESM-only package with an `export {};` entry point, plain-`tsc` emit to `dist/` (`.js` + `.d.ts`), vitest wired with `--passWithNoTests`, and a publish-eligible manifest (public access, `sideEffects: false`). No public API yet; the schedule math and the injectable `tickOnce` tick engine arrive in later phases. Unpublished.
