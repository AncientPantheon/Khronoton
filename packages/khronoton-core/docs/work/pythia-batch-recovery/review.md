# Review: `pythia-batch-recovery` (topic 4 of 4)

Scope: `src/server/store/runs.ts` (`recoverExpiredBatchLeg`), `src/server/runs-driver.ts`
(`reconcileExpiredBatchLegs`), both files' test suites. Reviewed against
`docs/work/pythia-batch-recovery/design.md`/`plan.md`.

## Round 1 — self-caught during post-build verification (before dispatching the adversarial review)

Reading the implementer's own `reconcileExpiredBatchLegs` code directly (not just trusting its
test-pass summary) before marking the topic done surfaced one real bug:

- **The terminal-run branch counted/audited unconditionally, even on a lost race.** When a
  run's owning status was terminal, `markLegFailed` was called inside a `try`/`catch` that
  correctly swallowed `LegNotSubmittedError` as a safe no-op (the leg resolved via some other
  path a moment earlier) — but the `failed += 1` counter increment and the
  `pythia_expired_on_terminal_run` audit call sat OUTSIDE that gating, firing regardless of
  whether `markLegFailed` actually touched the row. Fixed by introducing a `markedFailed` flag,
  set `false` only in the catch, and moving both the counter and the audit inside `if
  (markedFailed)` — mirroring the sibling `recoverExpiredBatchLeg` branch's own already-correct
  `if (recoverExpiredBatchLeg(...))` gating. Verified: full suite 1865/1865 after the fix,
  `tsc --noEmit` clean, `npm run build` clean.

## Round 2 — adversarial review (`nectar:lens`)

Dispatched after Round 1's fix, specifically asked to (a) verify that fix, (b) independently
re-derive whether the "lost race between the fencing read and the write" scenario is reachable
within a single Node process at all (concluding it is NOT, for the reasons given in the design —
confirmed correct by the reviewer too), and (c) look for anything similar that might have been
missed.

Two findings came back:

### [HIGH, CONFIRMED] `recoverExpiredBatchLeg` never cleared `claimed_at`

Every real `submitted` leg carries a non-null `claimed_at`, stamped by `claimLegForSubmit` before
`markLegSubmitted` ever runs (`handleSubmitLeg`'s real production sequence). `markLegSubmitted`
deliberately never clears it, on the documented theory that once `status` leaves `'pending'`,
`claimed_at` is "irrelevant forever" — true only as long as nothing ever moves `status` back to
`'pending'` again. `recoverExpiredBatchLeg` is exactly that function, and its original `SET`
clause didn't include `claimed_at = NULL`. The result: a recovered leg sat `pending` with a
STALE non-null `claimed_at`, failing `claimLegForSubmit`'s own `WHERE status = 'pending' AND
claimed_at IS NULL` guard — so it could not actually be re-claimed until the unrelated
`releaseExpiredLegClaims` lease sweep happened to clear that stale claim on its own schedule
(default `CLAIM_LEASE_MS` = 60s, but host-configurable to any value). This directly contradicted
the design's own stated guarantee ("the NEXT `driveRunOnce` pass naturally re-claims this
now-`pending` leg").

**Fixed**: added `claimed_at = NULL` to the `SET` clause, mirroring `releaseLegClaim`'s own reset.

**Verification, not just a fix**: this finding came with a paired process concern — none of the
8 existing `reconcileExpiredBatchLegs` tests, nor the 4 original `recoverExpiredBatchLeg` tests,
ever set a non-null `claimed_at` in their fixtures (none called `claimLegForSubmit`), so the bug
shipped undetected by the test suite itself. Closed with two NEW tests, both proved non-vacuous
by reverting the fix and re-running them against the broken code first:
- `store/runs.test.ts` — a new `recoverExpiredBatchLeg` case seeding through the real
  `claimLegForSubmit` → `markLegSubmitted({claimedAt})` sequence, asserting `claimed_at` is
  cleared AND that `claimLegForSubmit` can immediately re-claim the row afterward (not just that
  the column reads `null`). Reverted-and-reran: genuinely failed
  (`expected '...' to be null`) against the pre-fix code; passes after.
- `runs-driver.test.ts` — a new end-to-end case (i) seeding the SAME real claim path, calling
  `reconcileExpiredBatchLegs` then the real `driveRunOnce` entrypoint (no manual claim/submit
  calls), asserting `submit` is actually called again and the leg ends up `submitted` with a
  FRESH request key (`"RK-1"`, not the old `"RK-OLD-EXPIRED"`) — the literal "rebuild, not
  resend" contract. Reverted-and-reran: genuinely failed the SAME way against the pre-fix code
  (caught at the `claimed_at` assertion before even reaching `driveRunOnce`); passes after.

### [MEDIUM, ADDRESSED BY THE ABOVE] Original 8 tests didn't exercise the real claim path

The reviewer separately flagged that all 8 of the implementer's original tests used
`markLegSubmitted` with no `claimedAt` argument, so `claimed_at` stayed `NULL` throughout every
fixture — never exercising the actual production sequence, which is exactly how the HIGH finding
shipped unnoticed. The two new tests above close this gap directly rather than retrofitting the
existing 8 (which remain valid for what they do test — the store-row-shape and
audit/counting/grouping/isolation behaviors — just not claim-reclaimability, which is now
covered separately and explicitly).

## Final verification

- `npx tsc --noEmit` — clean.
- `npx vitest run` (full suite, no path filter), run twice: `117 files / 1867 tests` passed both
  times (1865 at the end of Round 1, +2 new regression tests in Round 2 = 1867).
- `npm run build` — clean (ESM + DTS + CSS bundle + schema doc regeneration all succeeded).
- `docs/work/pythia-batch-recovery/plan.md` and `design.md` acceptance checklists both fully
  ticked, reflecting the final (post-fix) state.

No outstanding findings. Topic 4 of 4 — and with it, the full `pythia-batch-delivery` umbrella
project — is complete.
