# Pythia batch delivery contract — Design

## Problem

Pythia (v3.3.14/v3.3.15) introduced a connector-gated `broadcast` endpoint (2-50 txs) and a
full custody-until-mined `batch` lifecycle (50+ txs: open → chunked append → finalize → poll),
replacing silent fire-and-forget delivery for high-volume unattended producers. Khronoton is
named as one of the two largest such producers — a single cronoton fire can already fan out
hundreds of legs (`VaultRewardsEvictor`'s evict step: ~500-750), and today every leg submits
individually via `ChainClient.submit()`, one HTTP round-trip per transaction, regardless of
fan-out size (0.35.0's bounded-concurrency fix made this *concurrent*, not *batched* — it is
still N individual submits, never a multi-cmd Pythia append).

This package has **zero existing Pythia integration** — `src/blockchain/stoachain.ts` talks
directly to a chainweb node via the `@stoachain/*` SDK's own endpoint shapes, structurally
unrelated to Pythia's `/stoachain/send|broadcast|batch*` REST surface. Three of Pythia's changes
are breaking for any producer that doesn't adapt: missing the connector API key on
broadcast/batch (silent 401 at the next unattended fire), a non-string `referenceTag` (opaque
500 pre-3.3.15, silently-wrong storage after), and treating an expired transaction as resendable
(it structurally cannot be — `creationTime`/`ttl` are signed).

## Approach

Add Pythia as a new **optional capability** on the existing `ChainClient` seam, decorator-style —
the same pattern `stoachain.ts` already uses to add `preflightRead`/`getBlockGasLimit`/
`pollRequestKeys` onto the raw SDK client (see that file's `createClient` wrapper). A new
`src/blockchain/pythia.ts` adapter implements the new methods (`broadcast`, `openBatch`,
`appendToBatch`, `finalizeBatch`, `getBatchStatus`) by calling Pythia's REST API directly with
the `x-pythia-key` header; `runs-driver.ts` consults the capability's presence and a step's leg
count to route 1 leg → existing `submit`, 2-50 → `broadcast`, 50+ → the batch lifecycle, falling
back to today's bounded-concurrent individual `submit()` whenever the capability is absent (so a
host that never configures Pythia sees zero behavior change).

The key simplification: Kadena request keys are deterministic hashes of the signed command,
computable client-side at sign time (the executor already does this for the existing `submit`
path). So per-leg on-chain **confirmation** stays entirely on the existing, unchanged
`pollRequestKeys`/`listen` path — a batch's `getBatchStatus` poll is consulted *only* for "is
Pythia's own delivery custody finished" and "which `referenceTag`s expired undelivered," never
for which specific leg mined. This keeps the blast radius on the confirm path at zero.

Two alternatives considered and rejected:
- **Bake Pythia into a drop-in `ChainRuntime` replacement, no new interface.** Doesn't actually
  deliver the value: `runs-driver` calls `submit()` once per leg today, so without a way to pass
  it *many* cmds at once there's nothing to coalesce into one chunked append — same HTTP volume
  as today, just renamed.
- **Push all of it to the host's own `ChainRuntime`, no khronoton-core changes.** This was the
  scope explicitly declined in shaping (option B) — the host cannot single-handedly add a
  multi-cmd batch *call shape* the driver never offers to make.

## Acceptance criteria

- [x] A host that never configures a Pythia-capable `ChainClient` sees zero behavior change —
      every existing test, every existing submission path, byte-identical.
- [x] A fan-out step's legs route to `submit`/`broadcast`/`batch` purely by leg count against the
      handoff's thresholds (1 / 2-50 / 50+), only when the capability exists.
- [x] `referenceTag`s sent to Pythia are always strings (or omitted), built from
      `cronoton id + run + leg index`, never a bare number or object.
- [x] A batch's `appendToBatch` calls are chunked under Pythia's 1MB/request limit; `finalize`'s
      `totalExpected` always matches the real number of legs appended.
- [x] Legs route through the batch lifecycle sign their transaction at *fire time* (close to the
      actual submit), not at plan time, and the batch's overall TTL is sized to estimated drain
      time (capped at chainweb's 172,800s ceiling), not per-transaction submit time.
- [x] A run whose batch reports `expiredUndelivered` legs never silently resubmits the original
      signed command (structurally impossible per Pythia's contract) — it rebuilds a fresh
      transaction (new `creationTime`/`ttl`/hash) for each expired leg on a later pass.
  - [x] A batch-delivered run's terminal state distinguishes "Pythia accepted custody" (finalize
      200) from "actually delivered" (mined + expired == total) — `finalize` succeeding alone
      never marks a run `succeeded`.

All four topics (`pythia-batch-seam`, `pythia-batch-store-model`, `pythia-batch-routing`,
`pythia-batch-recovery`) are now designed, planned, built, and reviewed. See each topic's own
`design.md`/`plan.md`/`review.md` for full detail. `pythia-batch-recovery`'s review is the last
one in flight as of this checklist update.

## Out of scope

- **Scheduling-spacing guidance** (handoff §9: don't stack heavy cronotons close together) — a
  pure scheduling/advisory concern independent of the batch-delivery mechanics above, with no
  dependency on any of the topics below. Tracked separately, shaped later if wanted.
- **Growing Pythia's own per-transaction HTTP ceiling** — explicitly Pythia's own scoped future
  work per the handoff, not something khronoton-core can affect.
- **Replying to Pythia's open volume question** — an operational/business answer for the Hub to
  give directly, not a code deliverable of this design.

## Topics

1. `pythia-batch-seam` — the `ChainClient` batch-capability interface (`broadcast`/`openBatch`/
   `appendToBatch`/`finalizeBatch`/`getBatchStatus`) plus the `src/blockchain/pythia.ts` HTTP
   adapter implementing it against Pythia's REST API (key header, chunking, string-only
   `referenceTag` validation). No runs-driver wiring yet — this topic only makes the capability
   exist and be independently testable.
2. `pythia-batch-store-model` — `batch_id`/`reference_tag` columns on `codex_cronoton_run_legs`
   via the existing `ensureColumn` migration precedent, plus the store read/write functions a
   driver needs to persist and query them.
3. `pythia-batch-routing` — wires `runs-driver.ts` to route a step's fan-out by leg count using
   topic 1's capability and topic 2's storage; sign-at-fire-time ordering; TTL sized to estimated
   drain time.
4. `pythia-batch-recovery` — the expired-leg rebuild-not-resend path and the run terminal-state
   distinction (delivered vs. partially-delivered vs. Pythia-accepted-but-unconfirmed).

Shaped one at a time; only `pythia-batch-seam`'s own `docs/work/pythia-batch-seam/design.md` is
written now.
