# `pythia-manual-gas-batching` — Design

## Problem

A handoff from the Ouronet Hub reports that `VaultRewardsEvictor`'s 502-leg evict step shows
**no measurable speedup** from `Config.pythiaSimulateBatchGas` (0.37.4): ~0.16 legs/sec with the
flag on vs. ~0.21 legs/sec off — the same, within noise. 0.37.4's own batching only ever applies to
**AUTO-gas** legs (`definition.config.autoGasLimit: true`) — an explicit, documented scope decision
in that topic's design. Evict's step almost certainly runs **manual gas** (a planner-computed fixed
`gasLimit`, not auto-sized), which would fully explain the measurement: the flag has nothing to act
on for this step.

Verified directly against the real code and the real signing SDK (not assumed):

- `buildAndSignTransaction`'s manual-gas branch has *always* done, and — before this topic —
  *still* does, for every manual-gas leg, completely untouched by 0.37.4/0.37.5:
  `signed = await signTransaction(...)` (which calls `resolver.getKeyPairByPublicKey` per signer)
  then `preflight = await client.dirtyRead(signed)` — a real per-leg network round trip to the
  node, never batched.
- `@stoachain/kadena-stoic-legacy`'s real client (`node_modules/@stoachain/kadena-stoic-legacy/
  dist/client/client/client.cjs`): `dirtyRead(body) = local(body, { preflight: false,
  signatureVerification: false })`. Pythia's own `simulate-batch` route
  (`constructors/Pythia/apps/pythia/src/routes/simulateBatch.ts`, `localSimulatePath`) hardcodes
  the identical node-side mode: `?preflight=false&signatureVerification=false`. **Byte-for-byte the
  same operation** — zero semantic difference between asking the node one-at-a-time via `dirtyRead`
  and asking it batched via `simulateBatch`.
- `resolver.getKeyPairByPublicKey(signer.publicKey)` is called once per signer, per leg, inside
  `signTransaction` — and `planners/evict.ts`'s own leg-construction loop (`legs.map(...)`) passes
  the **identical** `signers`/`gasPayer` reference to every one of the 502 legs. A real
  "same answer, asked 502 times" cost, independent of gas mode.

**Found while verifying the above, not originally asked for — a real but currently-harmless latent
bug in already-shipped 0.37.4 code.** `buildAndSignAutoGasGroup`'s calibration call
(`calibrateAutoGas` → `declareGasLimit`) hardcodes `simIncludesSize: true`. That flag's own doc
comment is explicit: `true` for a `preflight=true` reading (which is what the *original*,
pre-0.37.4 `client.preflightRead` call always was); `false` for a dirty read (execution gas only).
`simulateBatch`'s gas figure comes from the node dialed at `preflight=false` (confirmed above, the
same reason Pythia's own route comment gives: *"a pre-signature gas probe carries no valid
signatures and must not be preflighted"*) — so it belongs in the `false` category, not `true`.
Hardcoding `true` for a `simulateBatch`-sourced figure causes `declareGasLimit` to add only the
small signature-byte *delta* (`estimateSizeChargeGas(signedBytes) - estimateSizeChargeGas(bytes)`,
~60-90 gas for a typical cmd) instead of the *full* size charge a `preflight=false` reading needs.
**Magnitude check, per the handoff's own discipline** ("check the magnitude, not just the
direction"): the existing safety margin is `DRIFT_FLOOR (1,000) + FIXED_OVERHEAD (150) = 1,150` gas,
over 10x the omitted ~60-90 gas — harmless today, not a live production bug, but a real semantic
inconsistency worth fixing before it could ever combine with something else that erodes the margin.

Full handoff text is in this conversation's own history (no separate handoff file was written to
disk for this one — it was delivered inline). Builds directly on
`docs/work/pythia-simulate-batch-gas/design.md`'s own explicitly-deferred alternative #3 ("Also
batching the manual-gas correctness preflight — rejected: wider blast radius for an un-asked-for
win... revisit if a real planner ever needs it") — a real planner now does.

## Approach

**Change `submitBatchViaPythia`'s gating.** Today: `useBatchedSim` requires
`claimed.some((c) => c.definition.config.autoGasLimit)` — at least one AUTO-gas leg. This is why the
flag was a structural no-op for an all-manual-gas evict step: the batched path was never entered at
all. Once `buildAndSignBatchForDelivery` handles BOTH gas modes (below), that requirement is
removed — the gate becomes flag-on AND capability-present AND at least one claimed leg (the
pre-existing `claimed.length > 0` guard already covers the "nothing survived" case).

**Batch the manual-gas correctness check through the same `simulateBatch` call, combined with the
AUTO-gas sentinel-gas probe in ONE request per chainId group.** For a manual-gas leg: build its
`tx` with the definition's own declared `gasLimit` unchanged (no sentinel/ceiling override — manual
gas is never recalibrated), sign it for real (`signTransaction`, same as today), then include its
REAL signed `{cmd, hash, sigs}` envelope in the SAME `simulateBatch(chainId, cmds)` call the
AUTO-gas group already makes for that chain (one combined array, one request/chunked-request per
chain, not two separate calls). Read ONLY `result.response.result.status` for these entries — NEVER
`.gas` (a manual-gas leg's declared limit is never touched). `status === "success"` → the
already-signed result is the final `BuildAndSignResult`, unchanged from what `signTransaction`
produced (no rebuild needed — manual gas has nothing to recalibrate). Any other outcome (dial error,
missing response, non-success status) → a `BuildAndSignFailure` with the EXACT same message
`dirtyReadError` would already produce for that raw result (or the dial-error/missing-result
messages the AUTO-gas group's own three-way handling already uses) — so a manual-gas leg's failure
message is unchanged in wording from what a live `dirtyRead` failure would have said.

Passing REAL signatures to `simulateBatch` is safe and intentional: the node call underneath is
`signatureVerification: false` regardless (confirmed above, same as today's `dirtyRead`), so this
introduces no new verification-bypass risk — it is the exact same semantics as today's per-leg
`dirtyRead`, just batched.

**Cache `resolver.getKeyPairByPublicKey` within one `buildAndSignBatchForDelivery` call.** A
short-lived `Map<string, Promise<UniversalKeypair>>` (keyed by `publicKey`, populated lazily — the
FIRST call for a given key starts the resolution and every subsequent request for the SAME key
within this call awaits the SAME in-flight promise rather than issuing a second resolver call),
scoped to the lifetime of one `buildAndSignBatchForDelivery` invocation — never a module-level or
cross-call cache, so there's no staleness/key-rotation risk. Applies to every signing call this
function makes, across both gas modes. `signTransaction` itself is unchanged (still a thin "resolve
each signer, call `universalSignTransaction`" function) — the cache lives in a new small wrapper
this function threads its own resolver calls through.

**Fix the `simIncludesSize` bug.** `buildAndSignAutoGasGroup`'s calibration call changes from
`simIncludesSize: true` to `simIncludesSize: false`, matching `simulateBatch`'s real
`preflight: false` node-side mode. The ORIGINAL single-leg `buildAndSignTransaction`'s own AUTO-gas
branch (which genuinely still calls `client.preflightRead`, `preflight: true`) is UNCHANGED — it
correctly keeps `simIncludesSize: true`. Only the batched path's own calibration call changes.

### Alternatives considered

1. **Leave the manual-gas correctness check per-leg, only cache the resolver** — rejected: the
   resolver cache alone does not address the dominant-magnitude suspect (the per-leg `dirtyRead`
   network round trip itself), and the handoff explicitly asks for the per-leg node round trips to
   be hoisted, not just the signer lookup.
2. **Two separate `simulateBatch` calls per chain (one for AUTO-gas sentinel probes, one for
   manual-gas correctness checks)** — rejected: strictly more round trips for no benefit; the
   endpoint already accepts a mixed batch of cmds and returns index-aligned results regardless of
   why each cmd was included.
3. **A cross-call/module-level keypair cache** — rejected: a resolver that ever supports key
   rotation mid-process would then silently serve a stale keypair across unrelated runs; scoping
   the cache to one `buildAndSignBatchForDelivery` call has the same win (one real resolver call per
   distinct key per 502-leg batch) with none of that risk.

## Acceptance criteria

- [x] `submitBatchViaPythia` enters the batched path whenever `Config.pythiaSimulateBatchGas` is
      true AND the client is simulate-capable AND at least one leg was claimed — regardless of
      whether any claimed leg is AUTO-gas, manual-gas, or a mix.
- [x] A manual-gas leg built via the batched path produces the IDENTICAL `signed` value (same
      bytes) a direct `buildAndSignForDelivery` call on the same definition/mocked signer would —
      only the correctness-check MECHANISM changes (batched `simulateBatch` vs. per-leg
      `dirtyRead`), never the signing itself.
- [x] A manual-gas leg whose batched correctness check fails produces the EXACT same error message
      wording a per-leg `dirtyRead` failure would have produced for the same raw result.
- [x] `resolver.getKeyPairByPublicKey` is called at most ONCE per distinct public key within one
      `buildAndSignBatchForDelivery` call, regardless of how many legs (of either gas mode) share
      that key.
- [x] AUTO-gas legs built via the batched path calibrate with `simIncludesSize: false`; the
      ORIGINAL single-leg `buildAndSignTransaction` AUTO-gas branch (still using real
      `preflightRead`) is unchanged and still uses `simIncludesSize: true`.
- [x] A single chain's AUTO-gas and manual-gas legs in one claimed batch combine into ONE
      `simulateBatch` call (per `simulateBatch`'s own internal chunking/concurrency, already built)
      — never two separate calls for the same chainId group.
- [x] `onLegBuilt` (0.37.5) fires for a successful manual-gas leg built via the batched path too,
      under the same `requestKey`-truthy gate already applied to AUTO-gas legs.
- [x] Full suite green, `tsc --noEmit` clean, `npm run build` clean.

## Out of scope

- `handleSubmitLeg` (the non-Pythia, one-leg-at-a-time path) — unaffected; this topic only touches
  the Pythia-capable batched build path, matching every prior Pythia-batching topic's own scope.
- The Chainweb 3.3.0-stoa1 features named in the same handoff (`/local` `gasConsumed`, `mempool/
  member`, `/poll` `TxExpired`-based reaper) — tracked as a separate topic
  (`docs/work/chainweb-330-stoa1-reaper/`).
- Any change to `getBlockGasLimit`/`resolveCeiling`'s own caching (already covered by the existing
  `ceilingCache`, unrelated to this topic's resolver cache).
