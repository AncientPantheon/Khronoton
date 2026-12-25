# `pythia-batch-recovery` design (topic 4 of 4)

## Problem

Topic 3 (`pythia-batch-routing`) made `runs-driver.ts` route a step's fan-out through Pythia's
`broadcast`/batch-lifecycle REST surface, and marks every surviving leg `submitted` once Pythia
has accepted/delivered it. But Pythia's own custody is NOT the same thing as "will eventually
mine" — per the verification spec (§7.5) and its addendum, an item whose signed `ttl` lapses
while Pythia still holds it in custody is reported back as `expiredUndelivered` on that batch's
status read, and **cannot be resent**: `creationTime`/`ttl` are inside the signed payload, so
recovery is always a brand-new transaction (new `creationTime`/`ttl`/hash, re-signed).

Nothing in this package reads `expiredUndelivered` today. A leg whose batch-lifecycle delivery
genuinely expires in Pythia's custody stays `submitted` forever: `handlePoll`'s own
`pollRequestKeys` call polls the REAL chain for a request key that will never land (the
transaction was never actually mined — it expired in Pythia's queue), so it is never
observed as `confirmed` or `failed` either. The run is left waiting on a leg that can
mathematically never resolve, with no human notified — exactly the "silently under-deliver and
nothing alerts you" failure mode the whole handoff exists to close (§7.5, §11 checklist: "There
is an explicit code path that reads `expiredUndelivered` after a run and rebuilds + re-signs...
this must not depend on a human noticing").

## What's already closed (verified, not built this topic)

The design umbrella doc (`docs/work/pythia-batch-delivery/design.md`) lists a second acceptance
criterion for this topic: "A batch-delivered run's terminal state distinguishes 'Pythia accepted
custody' (finalize 200) from 'actually delivered' (mined + expired == total) — `finalize`
succeeding alone never marks a run `succeeded`." Tracing the actual architecture confirms this is
**already true, with no code change needed**:

- A leg transitions to `confirmed` **only** via `markLegConfirmed`, called **only** from
  `handlePoll`/`reconcileStrandedLegs` on a real `pollRequestKeys` result against the chain
  itself — never from anything Pythia-side (`submitBatchViaPythia` never calls
  `markLegConfirmed`, only `markLegSubmitted`).
- A step's barrier (`pure/run-advance.ts` step 3: `legs.every(l => l.status === "confirmed")`)
  and a run's `succeeded` terminal state are therefore gated exclusively on real on-chain
  confirmation, regardless of how the leg was delivered (individual `submit`, `broadcast`, or
  the batch lifecycle). `finalizeBatch` returning 200 only ever sets `status: 'submitted'` — the
  same status an individual `client.submit()` call produces — so there is no path by which
  Pythia accepting custody alone can make a run `succeeded`.

So "submitted" already means exactly "handed off for delivery, not yet confirmed on-chain" for
every delivery path alike, and "confirmed" already means exactly "actually mined." No new leg
status, run status, or schema change is needed for this half of the topic.

## Approach

Add a host-driven reconciliation sweep, `reconcileExpiredBatchLegs(ctx)`, in the same spirit and
calling convention as the existing `reconcileStrandedLegs(ctx)` (0.31.0) — a standalone exported
function this package does **not** wire into its own `loop.ts` cadence, mirroring that function's
own precedent exactly ("host-driven cadence, same posture as `codexCronotonTickOnce`/
`advanceInFlightRunsOnce` — this package does not wire its own schedule for it," README v0.31.0).
Topic 2 already anticipated this topic's exact query shape and left two store functions in place
unused (`listRunLegsByBatchId`, `getRunLegByReferenceTag`, both already doc-commented "Backs
topic 4's recovery path") — this topic is the first and only consumer of `getRunLegByReferenceTag`
(mapping an `expiredUndelivered` entry's `referenceTag` back to the exact leg that needs
rebuilding, per the handoff's own explicit guidance: "map each entry back to your own work item
via referenceTag — that is what the field is for").

Concretely:

1. Find every currently-`submitted` leg that carries a non-null `batch_id` — reusing the existing
   `listStrandedSubmittedLegs()` query (already "every `submitted` leg with a request key, across
   ALL runs, including an already-terminal one") filtered to `batch_id != null`, rather than
   adding a new store query for a subset of the same rows.
2. Group by `batch_id` (every leg of one batch shares one `chain_id`, the same invariant
   `submitBatchViaPythia` already relies on) and call `client.getBatchStatus(batchId)` **once per
   distinct batch** — "poll the batch, not the keys" (handoff §9.2), the same economy
   `reconcileStrandedLegs` already applies to `pollRequestKeys` (once per chain, not once per
   leg). Skip a batch entirely (no throw) if the resolved client lacks `getBatchStatus` this pass
   (a host's chain-client config could change between submit and now), and isolate one batch's
   poll failure from every other batch's — a single Pythia outage must not block reconciling
   every OTHER batch in the same sweep call.
3. For each `expiredUndelivered` entry that carries a `referenceTag`, resolve the owning leg via
   `getRunLegByReferenceTag`. Re-check, at this point, that the leg is STILL `submitted` under
   THIS SAME `batch_id` (a leg could have already confirmed via the ordinary chain-poll path in
   the time between Pythia's own bookkeeping and this sweep running, or could already have been
   recovered by a previous, concurrent sweep call) — if not, skip; this is the exact same
   fencing discipline `releaseLegClaim`/`markLegSubmitted` already apply elsewhere in this file.
4. **Branch on the OWNING RUN's own status** — the one genuinely new decision this topic
   introduces:
   - **Run still live** (`planning`/`awaiting`/`advancing`): reset the leg back to `pending`,
     clearing `request_key`/`chain_id`/`submitted_at`/`batch_id` (the exact inverse of
     `markLegSubmitted`, plus the batch linkage) — `reference_tag` is deliberately left
     UNCHANGED (Pythia treats tags as opaque with no documented uniqueness requirement; reusing
     the same tag string against a later, different `batchId` is harmless and saves a second
     tag-construction call site). The next `driveRunOnce` pass naturally re-claims this now-
     `pending` leg and calls `buildAndSignForDelivery` again — a genuinely fresh transaction
     (new `creationTime`/`ttl`/hash, re-signed), never the expired signed command. This is the
     literal "rebuild, not resend" the handoff mandates.
   - **Run already terminal** (`succeeded`/`failed`/`abandoned`): resetting to `pending` would be
     actively wrong here — nothing will ever drive a terminal run again
     (`advanceInFlightRunsOnce` never revisits one, same reasoning `reconcileStrandedLegs`'s own
     doc comment already relies on), so the leg would sit `pending` forever, inert and
     misleading. Instead, call the existing `markLegFailed` with a clear `error_message`
     explaining Pythia reported it expired-undelivered after the run had already terminated —
     giving the row an honest, accurate terminal status instead of a silently-stuck one.
5. Audit both outcomes (`codex_cronoton_run_leg.pythia_expired_recovered` /
   `codex_cronoton_run_leg.pythia_expired_on_terminal_run`), matching the existing
   `codex_cronoton_run_leg.submit_failed` naming convention — the handoff's own repeated emphasis
   is that this must be visible, not merely correct.

An entry with no `referenceTag` at all (the spec's documented "never tagged" case) is skipped —
every leg THIS package ever submits through the batch lifecycle is tagged unconditionally
(`pythia-batch-routing`'s own T3), so this case can only arise from a foreign/pre-existing
tag-less batch item this package never created in the first place; there is nothing to map it
back to.

## Alternative considered and rejected

**Auto-wire the sweep into `driveRunOnce`/`settleNonTerminalStepLegs` itself**, so recovery
happens with zero host integration. Rejected for consistency with this package's own existing,
shipped precedent: `reconcileStrandedLegs` — solving the structurally identical problem
("a leg's true delivery outcome can only be discovered by an external poll, and must be
discoverable even under a terminal run") — was deliberately kept host-driven, specifically so
a slow/rate-limited external poll (one `getBatchStatus` HTTP call per open batch) never adds
latency or failure surface to the hot per-run-tick path, and so a host can tune the cadence
independently of `tickIntervalMs`. Introducing a second, inconsistent wiring convention for the
same class of problem would be a worse outcome than asking the host to call one more function on
a schedule it already owns for the sibling sweep.

## Acceptance criteria

- [x] `reconcileExpiredBatchLegs(ctx)` finds every `submitted` leg with a `batch_id`, polls each
      distinct batch's status exactly once via `getBatchStatus`, and never throws out of the
      whole sweep because one batch's poll failed.
- [x] An `expiredUndelivered` entry with a `referenceTag` matching a leg still `submitted` under
      a still-live run resets that leg to `pending` (clearing `request_key`/`chain_id`/
      `submitted_at`/`batch_id`) — proved via a test that the NEXT `driveRunOnce`/
      `buildAndSignForDelivery` call genuinely re-signs a fresh transaction, not the stale one.
- [x] The same entry, when its owning run is already terminal, flips the leg to `failed` with a
      clear `error_message` instead — proved via a test that it is never left `pending` under a
      run nothing will ever drive again.
- [x] A leg already resolved by the ordinary chain-poll path (or a previous sweep call) between
      Pythia's bookkeeping and this sweep running is left untouched (fenced by `status='submitted'
      AND batch_id=?` at the point of mutation).
- [x] Both outcomes are audited with a clear, distinct action name.
- [x] A host that never calls `reconcileExpiredBatchLegs` sees zero behavior change from this
      topic — it is purely additive, matching `reconcileStrandedLegs`'s own precedent.
- [x] Full suite green, `tsc --noEmit` clean, `npm run build` clean.

## Out of scope

- **Auto-alerting when a batch is "incomplete after several days"** (handoff §9.3's own
  explicitly-named alarm condition). This package has no existing notification/webhook
  primitive to hook into (confirmed: `OnAudit` is a synchronous/async sink the host already
  owns, not a paging system) — the audit event this topic emits on every recovered/failed leg
  IS the visibility mechanism this package offers; building actual alerting is a host concern,
  same posture as every other `OnAudit` consumer decision in this package.
- **Tracking batch-level completion** (`queued == 0 && placed == 0`, then
  `mined + expiredUndelivered.length == total`, handoff §9.1) as its own stored/queryable state.
  Not needed: this package's own per-leg terminal status (`confirmed` via the real chain poll,
  or `failed`/recovered-to-`pending` via this topic) is already a complete, self-sufficient
  description of every leg's true outcome without needing Pythia's own aggregate counters at
  all — they would be redundant bookkeeping, not a missing capability.
- **Retrying `getBatchStatus` within the sweep itself.** A failed poll this pass is simply
  retried net the HOST's own next scheduled call — the same posture `reconcileStrandedLegs`
  already takes on a failed `pollRequestKeys` call.
