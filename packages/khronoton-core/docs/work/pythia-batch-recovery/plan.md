# Plan: `pythia-batch-recovery` (topic 4 of 4)

Full design: `docs/work/pythia-batch-recovery/design.md`. Two waves, two tasks — T2 depends on
T1's new store function existing, so they cannot run in the same wave.

## Wave 1

### T1 — `recoverExpiredBatchLeg` store function — [x] DONE

`npx vitest run src/server/store/runs.test.ts`: 56/56 (52 pre-existing + 4 new). `tsc --noEmit`:
clean.

- **Files:** `src/server/store/runs.ts`, `src/server/store/runs.test.ts`
- **What:** Add

  ```ts
  export function recoverExpiredBatchLeg(legId: string, batchId: string, dep: DbDep): boolean
  ```

  directly below `setLegBatchId` (same file region as the other leg-mutation functions it's a
  sibling of). Fenced `UPDATE codex_cronoton_run_legs SET status = 'pending', request_key = NULL,
  chain_id = NULL, submitted_at = NULL, batch_id = NULL WHERE id = ? AND status = 'submitted' AND
  batch_id = ?` — returns `result.changes === 1`. Deliberately leaves `reference_tag` untouched
  (see design.md's rationale — reusing the same tag string against a later batch is harmless and
  intentional). Doc comment: explain the fencing (status+batch_id both must match, so a leg
  already resolved by the ordinary chain-poll path, or already recovered by a concurrent sweep
  call, safely no-ops instead of double-processing), and cross-reference
  `docs/work/pythia-batch-recovery/design.md` and the sibling functions this mirrors
  (`markLegSubmitted`'s inverse, `releaseLegClaim`'s fencing-token discipline).

  Tests (read `runs.test.ts`'s existing `setLegBatchId`/`markLegSubmitted` test blocks first and
  match their exact fixture-setup style — insert a run, step, and leg via the existing test
  helpers, don't invent a new fixture style):
  (a) a `submitted` leg with `batch_id` set to the given id: the call returns `true`, and a
  fresh read shows `status: 'pending'`, `request_key: null`, `chain_id: null`,
  `submitted_at: null`, `batch_id: null`, with `reference_tag` UNCHANGED from before the call;
  (b) a `submitted` leg whose `batch_id` is a DIFFERENT value than the one passed in: the call
  returns `false` and the row is completely unchanged (read it back to confirm — this is the
  fencing proof);
  (c) a `pending` leg (never submitted) with no `batch_id`: the call (with any batchId argument)
  returns `false`, row unchanged;
  (d) a `confirmed` leg that happens to still carry its old `batch_id` (a leg terminalizes via
  `markLegConfirmed`, which never clears `batch_id` — confirm this by reading the real
  `markLegConfirmed` SQL first): the call returns `false`, row unchanged — proves an
  already-resolved leg can never be reverted back to `pending`.

  Done when: `npx vitest run src/server/store/runs.test.ts` passes with every pre-existing test
  unmodified plus (a)-(d); `npx tsc --noEmit` passes with zero errors.

## Wave 2

### T2 — `reconcileExpiredBatchLegs` sweep — [x] DONE

`npx vitest run src/server/runs-driver.test.ts`: 90/90 (82 pre-existing + 8 new). Full suite
(`npx vitest run`) 1865/1865, run twice. `tsc --noEmit` clean. `npm run build` clean.
Post-build-but-pre-review fix applied directly (not by the implementer agent): the terminal-run
branch was incrementing `failed` and emitting the
`codex_cronoton_run_leg.pythia_expired_on_terminal_run` audit event unconditionally, even when
`markLegFailed` threw `LegNotSubmittedError` and was swallowed as a lost-race no-op — meaning a
leg that was NOT actually touched could still be counted/audited as if it had been. Fixed to
gate both the counter and the audit on `markLegFailed` actually having succeeded, mirroring the
already-correct `recoverExpiredBatchLeg` branch's own gating (`if (recoverExpiredBatchLeg(...))`).
Re-verified: full suite 1865/1865, `tsc --noEmit` clean, `npm run build` clean, after the fix.

- **Depends on:** T1 (calls `recoverExpiredBatchLeg`).
- **Files:** `src/server/runs-driver.ts`, `src/server/runs-driver.test.ts`
- **What:** Add, near `reconcileStrandedLegs` (same file region, same exported-standalone-sweep
  shape — read that function in full first and mirror its doc-comment style and grouping
  pattern):

  ```ts
  export async function reconcileExpiredBatchLegs(
    ctx: RunsDriverCtx,
  ): Promise<{ recovered: number; failed: number }>
  ```

  Implementation, per design.md's "Approach" section exactly:
  1. `listStrandedSubmittedLegs({ db: ctx.db })`, filtered in-process to `leg.batch_id != null`
     (do NOT add a new store query for this — the design doc is explicit that this reuses the
     existing query).
  2. Group by `batch_id`. For each group, resolve a client via
     `ctx.runtime.createClient(ctx.runtime.getPactUrl(legsForBatch[0].chain_id))` (defensively
     skip — `continue`, no throw — if `chain_id` is somehow null, which should never happen since
     `markLegSubmitted` always sets both together). Skip the whole batch (`continue`) if
     `client.getBatchStatus` is absent. Wrap the `getBatchStatus` call itself in `try`/`catch`
     and `continue` to the next batch on failure — ONE batch's poll failure must never stop the
     sweep from reconciling every OTHER batch in the same call.
  3. For each entry in `status.expiredUndelivered`: skip if `entry.referenceTag` is nullish.
     Otherwise `getRunLegByReferenceTag(entry.referenceTag, { db: ctx.db })`; skip if not found,
     or if `leg.status !== "submitted"`, or if `leg.batch_id !== batchId` (the fencing check —
     this leg may have already resolved via the ordinary poll path, or already been recovered by
     a previous/concurrent sweep call).
  4. Look up the owning run via `getRun(leg.run_id, { db: ctx.db })`. If the run is missing, or
     its `status` is one of `"succeeded" | "failed" | "abandoned"`: call `markLegFailed(leg.id,
     { errorMessage: "Pythia reported this leg expired-undelivered (batch <batchId>) after its
     run already reached a terminal state" }, { db: ctx.db })` inside a `try`/`catch` (it can
     throw `LegNotSubmittedError` if the leg resolved via a totally different race between the
     lookup above and this write — treat that as a safe no-op, matching this file's existing
     posture elsewhere of never letting a lost race become an unhandled throw), increment
     `failed`, and audit `codex_cronoton_run_leg.pythia_expired_on_terminal_run` (result:
     "failure", targetKind: "codex_cronoton_run_leg", targetId: leg.id, detail including runId,
     stepIndex, legIndex, batchId, referenceTag). Otherwise (run still live): call
     `recoverExpiredBatchLeg(leg.id, batchId, { db: ctx.db })`; if it returns `true`, increment
     `recovered` and audit `codex_cronoton_run_leg.pythia_expired_recovered` (same detail shape).
     If it returns `false` (lost a race against something else between the lookup and this
     write), do nothing further — already handled by someone/something else this same instant.
  5. Return `{ recovered, failed }`.

  Tests (read `reconcileStrandedLegs`'s own existing test block first for fixture-setup style —
  a mock `ChainClient`/`ChainRuntime` with `getBatchStatus` as a spy, matching this file's
  existing mock-runtime conventions, not a new parallel style):
  (a) a live (`awaiting`) run with one `submitted` leg carrying `batch_id`/`reference_tag` set,
  whose mocked `getBatchStatus` reports that leg's own `referenceTag` in `expiredUndelivered`:
  after the call, a fresh read shows the leg `pending` with `request_key`/`chain_id`/
  `submitted_at`/`batch_id` all `null` and `reference_tag` UNCHANGED, the return value is
  `{ recovered: 1, failed: 0 }`, and `ctx.onAudit` was called once with action
  `codex_cronoton_run_leg.pythia_expired_recovered`;
  (b) the identical setup but the run's own `status` is `"failed"`: after the call, the leg is
  `failed` with a non-empty `error_message`, return value `{ recovered: 0, failed: 1 }`, audit
  action `codex_cronoton_run_leg.pythia_expired_on_terminal_run`, and the leg was NEVER
  `pending` at any point (assert this isn't just "ended up failed" but genuinely took the
  terminal-run branch, not recovered-then-separately-failed);
  (c) two distinct batches, each with one expired leg: `getBatchStatus` is called exactly twice
  (once per distinct `batchId`, each with the correct `batchId` argument), both legs recovered;
  (d) a batch whose `getBatchStatus` call rejects: the sweep does not throw, returns
  `{ recovered: 0, failed: 0 }` for that batch, and (combined with a SECOND, healthy batch in the
  same call) the healthy batch's leg is still recovered — proving one batch's failure doesn't
  block another;
  (e) a `submitted` leg with `batch_id` set whose `getBatchStatus` response's
  `expiredUndelivered` is empty (still queued/placed, not expired): no mutation, return value
  `{ recovered: 0, failed: 0 }`;
  (f) a client lacking `getBatchStatus` entirely: the sweep returns `{ recovered: 0, failed: 0 }`
  without throwing;
  (g) an `expiredUndelivered` entry whose `referenceTag` does not match any known leg (a
  foreign/stale tag): skipped silently, no throw, no audit;
  (h) a `submitted` leg with NO `batch_id` at all (delivered via `broadcast`, not the batch
  lifecycle, or via plain individual `submit`): never appears in any batch grouping, confirmed by
  asserting `getBatchStatus` is never called when no leg in the fixture set carries a `batch_id`.

  Zero-behavior-change note: this is a NEW exported function, not wired into
  `driveRunOnce`/`advanceInFlightRunsOnce`/`loop.ts` anywhere — confirm via `grep` that neither
  calls it, and that every pre-existing test in this file still passes unmodified.

  Done when: `npx vitest run src/server/runs-driver.test.ts` passes with every pre-existing test
  unmodified plus (a)-(h); `npx tsc --noEmit` passes with zero errors; the full suite
  (`npx vitest run`, no path filter) passes with zero regressions, run TWICE for stability;
  `npm run build` succeeds.
