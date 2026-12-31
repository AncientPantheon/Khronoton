# `chainweb-330-stoa1-mempool-reaper` — Design

## Problem

A `submitted` leg whose transaction never actually lands (dropped from the mempool, never
accepted, or expired before mining) sits `submitted` FOREVER today: `reconcileStrandedLegs` polls
`pollRequestKeys` for every stranded leg's request key, and Kadena's `/poll` only ever returns an
entry for a LANDED transaction — an absent key is treated as "still pending" with no way to
distinguish genuinely-in-flight from genuinely-dead. This is the long-standing "evict wedge": a run
with a barrier/gate waiting for every leg of a step to reach a terminal state can freeze forever on
one tail-dropped leg.

The fleet is now on Chainweb 3.3.0-stoa1, which closes most of this gap. Verified directly against
the real node source (`/home/ancientbox/ClaudeWS/StoaChain/_infra/stoa-chain-wt/rel330/src/
Chainweb/Pact/RestAPI/Mempool.hs` and `.../RestAPI/Server.hs`), not just the handoff's paraphrase:

- **`/poll` now proactively reports a `TxExpired` failure.** `Server.hs`'s `hasExpired` synthesizes
  a real `CommandResult` with `PactResultErr`/`ErrorType "TxExpired"` for a TTL-expired tx that was
  never mined — where before, exactly like a still-pending tx, it was silently omitted. Since
  `ChainClient.ListenResult.result.status` is a bare `string` (not a literal union) in this
  package's own types, **this requires zero code change** — `reconcileStrandedLegs`'s existing
  "any non-`success` status → `markLegFailed`" branch already handles it, automatically, the moment
  a host's node fleet runs this version. The only khronoton-core work here is a regression test
  proving a `TxExpired`-shaped raw poll response flows through this existing branch correctly.
- **A genuinely NEW read, `POST .../pact/api/v1/mempool/member`**, body `{"requestKeys": [...]}` ,
  response `{"<rk>": "pending" | "badlisted" | "unknown", ...}` (confirmed exact wire shape from
  `Mempool.hs`'s own `MempoolMemberRequest`/`MempoolMemberResponse` types). This is the piece that
  actually closes the wedge: a key that is NEITHER landed (`/poll`) NOR held in the mempool
  (`"unknown"`/`"badlisted"`) is definitively dead — it will never be mined, by this node or any
  other, and sitting on it forever serves nothing.

`gasConsumed` (new field on `/local`'s response, confirmed in `Pact/Types.hs`'s
`LocalCommandResult`) is a separate, smaller opportunity the same handoff mentions in passing — see
"Out of scope" below for why it's deliberately not bundled into this topic.

## Approach

**New optional `ChainClient.mempoolMember?` capability.** The installed `@stoachain/*` SDK has no
primitive for this route at all (confirmed by grep — zero "mempool" references anywhere in
`node_modules/@stoachain/*/dist/`), so this is implemented as a raw `fetch` in
`blockchain/stoachain.ts`, mirroring `getBlockGasLimit`'s own existing precedent for "the SDK has no
client-side primitive for this, so this seam fetches it directly":
`mempoolMember(requestKeys, chainId): Promise<Record<string, "pending" | "badlisted" | "unknown">>`,
POSTing `{requestKeys}` to `.../chain/<chainId>/pact/api/v1/mempool/member` and returning the
response object as-is (already keyed exactly the way the caller needs — no reshaping).

**Extend `reconcileStrandedLegs` with a second tier — not a new, separate sweep function.** This is
the SAME reconciliation concern (a stranded `submitted` leg) with one more source of truth now
available, not a different one — same host-driven cadence, same caller. Today's function already
groups stranded legs by chain and calls `pollRequestKeys` once per chain; every leg whose key comes
back ABSENT is currently just `continue`d. This topic adds: collect every still-absent leg's request
key (per chain, across ALL chains in the sweep), call `client.mempoolMember?(keys, chainId)` ONCE
per chain for them (skipped entirely — zero behavior change — if the resolved client doesn't
implement it), and for every leg whose membership comes back `"unknown"` or `"badlisted"`, apply the
EXACT SAME dual-outcome pattern `reconcileExpiredBatchLegs` already established for the Pythia-batch
case: if the leg's run has already reached a terminal state, `markLegFailed` directly (same
`LegNotSubmittedError`-swallowing lost-race handling); if the run is still live, reset the leg to
`pending` via a new, generalized store function so the next `driveRunOnce` pass naturally rebuilds,
re-signs, and resubmits it. A `"pending"` membership leg is left alone — genuinely still in flight.

**Why resubmitting a revived leg is safe even after a `"badlisted"` verdict.** The badlist is keyed
by the ORIGINAL transaction's hash; reviving a leg resets `request_key`/`chain_id`/`submitted_at` and
clears its claim so the next pass rebuilds the Pact command from scratch — a fresh build produces a
genuinely new signed artifact (new `creationTime`, new hash), which the badlist has never seen and
is not the "same bad transaction" it remembers. No special-casing needed between `"unknown"` and
`"badlisted"` — both get the identical dual-outcome treatment.

**New store function, generalizing `recoverExpiredBatchLeg`.** `recoverExpiredBatchLeg`'s reset SQL
fences on `batch_id = ?`, since it's specific to the Pythia-batch-recovery case. This topic's revival
is NOT batch-specific (a stranded leg that never went through Pythia's batch lifecycle at all can
also be mempool-dead) — new `reviveStrandedLeg(legId: string, dep: DbDep): boolean`, the SAME
`SET status='pending', request_key=NULL, chain_id=NULL, submitted_at=NULL, batch_id=NULL,
claimed_at=NULL` reset, fenced only on `WHERE id = ? AND status = 'submitted'` (no `batch_id` fence
— this leg may or may not have one; clearing it unconditionally on revival is harmless either way,
matching `recoverExpiredBatchLeg`'s own existing choice to always clear it).

**Return shape.** `reconcileStrandedLegs`'s return type gains one new field:
`{ confirmed: number; failed: number; revived: number }` — additive, not breaking (every existing
caller that destructures `{ confirmed, failed }` is unaffected by TypeScript's own structural
typing).

### Alternatives considered

1. **A brand-new, separate `reconcileDeadMempoolLegs(ctx)` function** — rejected: this is the exact
   same "a stranded `submitted` leg might be permanently unresolvable" concern `reconcileStrandedLegs`
   already owns, just with one more tier of evidence; a host already calling the existing function
   on a schedule gets the new capability for free the moment it bumps the dependency and its own
   `ChainClient` implements `mempoolMember`, with no new call to wire in.
2. **Bundling `gasConsumed` adoption into this same topic** — rejected, see "Out of scope."
3. **Treating `"badlisted"` more cautiously than `"unknown"` (e.g., a longer grace period before
   reviving)** — rejected: the badlist is per-transaction-hash, and a revival always produces a
   fresh transaction with a new hash, so there's no real risk a revived leg collides with its own
   past badlist entry; a uniform rule is simpler and equally safe.

## Acceptance criteria

- [x] A new `ChainClient.mempoolMember?(requestKeys: string[], chainId: string): Promise<Record<string, "pending" | "badlisted" | "unknown">>` exists, implemented via raw `fetch` in
      `blockchain/stoachain.ts` against the real route confirmed in the node source.
- [x] `reconcileStrandedLegs` additionally checks mempool membership for every leg `pollRequestKeys`
      did NOT report landed, ONE call per chain, only when `client.mempoolMember` exists — a client
      lacking it sees byte-identical behavior to today.
- [x] A leg whose membership is `"unknown"` or `"badlisted"` and whose run is still live is reset to
      `pending` (new `reviveStrandedLeg`) for the next `driveRunOnce` pass to rebuild/resign/resubmit;
      one whose run has already terminalized is marked `failed` directly instead — mirroring
      `reconcileExpiredBatchLegs`'s existing dual-outcome pattern exactly, including its lost-race
      handling.
- [x] A leg whose membership is `"pending"` is left untouched.
- [x] A regression test proves a `TxExpired`-shaped raw `/poll` response (a `CommandResult` with
      `status !== "success"` and an error naming `TxExpired`) flows through `reconcileStrandedLegs`'s
      EXISTING `markLegFailed` branch correctly, with zero new code required for that path —
      documenting that this part of the ask was already closed before this topic started.
- [x] `reconcileStrandedLegs`'s return type gains `revived: number`, additive only.
- [x] Full suite green, `tsc --noEmit` clean, `npm run build` clean.

## Out of scope

- **`gasConsumed` adoption.** `/local`'s new `gasConsumed` field reports the real metered gas even
  for a FAILED simulation (vs. the existing `gas` field, which reports the whole declared ceiling on
  failure — the exact "trust this blindly and you'll over-mint" trap `gasFromLocalResponse`/this
  package's own AUTO-gas gas-adoption guard already defends against). Whether this lets
  `preflightRead`'s separate, more expensive preflight mode be retired in favor of a universal
  `dirtyRead`-mode call plus a client-side size-charge calculation is a real, separate question that
  interacts directly with `declareGasLimit`'s `simIncludesSize` semantics (just revisited in
  `docs/work/pythia-manual-gas-batching/`) and deserves its own careful topic, not a bundled
  addition here.
- `mempool/status` (`GET .../mempool/status`, pending/capacity counts) — confirmed to exist in the
  same node source, not asked for, not built.
- Any change to the claim-lease sweep (`releaseExpiredLegClaims`) or the Pythia-batch-specific
  recovery path (`reconcileExpiredBatchLegs`) — both already correct for their own cases, untouched.
