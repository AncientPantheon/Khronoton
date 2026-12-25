## Wave 1
- [x] T1: In `src/server/schema.ts`'s `installSchema(db)`, add two `ensureColumn` calls for
      `codex_cronoton_run_legs`: `ensureColumn(db, "codex_cronoton_run_legs", "batch_id", "TEXT")`
      and `ensureColumn(db, "codex_cronoton_run_legs", "reference_tag", "TEXT")`, placed right
      after the existing `ensureColumn(db, "codex_cronoton_run_legs", "claimed_at", "TEXT")` call,
      with a doc comment above them (matching the style of the comment above the `claimed_at`
      call and the `yield_as` call) explaining these back `docs/work/pythia-batch-store-model/
      design.md`: `batch_id` identifies which Pythia batch a leg was appended to, `reference_tag`
      is the string tag sent to Pythia for that leg, both nullable and additive via `ensureColumn`
      (never a new `CREATE TABLE` column, so a fresh install and an upgrade of an existing
      database both go through the one code path). Extend `src/server/schema.test.ts` with two
      new `it(...)` cases mirroring the existing style at line 324 ("adds a nullable yield_as TEXT
      column..."): one confirming `codex_cronoton_run_legs` gains a nullable `batch_id` TEXT
      column (via `PRAGMA table_info`, checked after `installSchema` runs twice — fresh install
      then a re-run — to prove idempotency, matching the existing `yield_as` test's own two-call
      pattern), and one doing the same for `reference_tag`. Done when: `npx vitest run
      src/server/schema.test.ts` passes with both new cases present.
  - files: `src/server/schema.ts`, `src/server/schema.test.ts`
## Wave 2 (depends on Wave 1)
- [x] T2: In `src/server/store/runs.ts`, wire `batch_id`/`reference_tag` support into the leg
      store layer as one coherent change: (a) add `batch_id: string | null` and `reference_tag:
      string | null` fields to the `CodexCronotonRunLegRow` interface (next to the existing
      `claimed_at: string | null` field, with a doc comment matching that field's own style,
      referencing `docs/work/pythia-batch-store-model/design.md`); (b) extend `insertRunLeg`'s
      `input` parameter with an optional `referenceTag?: string`, and when present, include a
      `reference_tag` column in the `INSERT INTO codex_cronoton_run_legs (...)` statement (when
      absent, the column is left out of the INSERT entirely so it defaults to `NULL`, exactly
      byte-identical to every existing call site that doesn't pass it); (c) add `export function
      setLegBatchId(legId: string, batchId: string, dep: DbDep): void` — an unconditional `UPDATE
      codex_cronoton_run_legs SET batch_id = ? WHERE id = ?` (no status guard, no fencing token —
      this is a plain descriptive-metadata setter, not a state-machine transition, per the
      design's own explicit rationale); (d) add `export function listRunLegsByBatchId(batchId:
      string, dep: DbDep): CodexCronotonRunLegRow[]` — `SELECT * FROM codex_cronoton_run_legs
      WHERE batch_id = ? ORDER BY step_index ASC, leg_index ASC` (same ordering as the existing
      `listRunLegs`), returning `[]` for an unknown/unused `batchId`, never throwing; (e) add
      `export function getRunLegByReferenceTag(referenceTag: string, dep: DbDep):
      CodexCronotonRunLegRow | null` — `SELECT * FROM codex_cronoton_run_legs WHERE reference_tag
      = ?`, returning `null` (not throwing) when no row matches. Write tests in
      `src/server/store/runs.test.ts` covering: `insertRunLeg` with a `referenceTag` persists it
      (read back via `listRunLegs` or a direct row fetch) and `insertRunLeg` without one leaves
      the column `null`, matching today's behavior exactly (regression guard — construct the
      existing no-`referenceTag` call shape and assert the row's `reference_tag` is `null`);
      `setLegBatchId` sets the column and calling it a second time with a different `batchId` on
      the SAME leg overwrites to the new value (proving it's unconditional, not gated); 
      `listRunLegsByBatchId` returns every leg sharing a `batch_id` (seed two legs with the same
      `batchId` and one with a different one, assert the query returns exactly the two matching
      rows) and returns `[]` for a `batchId` nothing was ever set to; `getRunLegByReferenceTag`
      returns the exact matching row for a tag that exists and returns `null` for one that
      doesn't. Done when: `npx vitest run src/server/store/runs.test.ts` passes with every case
      above present; `npx tsc --noEmit` passes with zero errors (confirming every existing
      `CodexCronotonRunLegRow`-typed call site across the codebase — e.g. `runs-driver.ts`,
      `runs-driver.test.ts` — still typechecks with the two new fields present, since both are
      additive and every real row already has them as `null`/non-null from the DB read, never
      `undefined`); the full suite (`npx vitest run`, no path filter) passes with zero
      regressions, run twice for stability.
  - files: `src/server/store/runs.ts`, `src/server/store/runs.test.ts`
