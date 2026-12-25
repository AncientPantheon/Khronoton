# Pythia batch store model — Review (Topic 2)

**Scope:** `src/server/schema.ts`, `src/server/schema.test.ts`, `src/server/store/runs.ts`,
`src/server/store/runs.test.ts`, `src/ui/chained/ChainedBuilder.test.tsx` — explicitly named by
the requester. (The working tree's `git diff` also carries Topic 1's already-shipped
`src/blockchain/pythia.ts`/`seams.ts` changes; those are out of scope for this round.)

**Lenses applied:** correctness, conventions, tests, security (data-path touchpoint). Performance
not applicable at this file count.

## Findings

None. Every adversarial check below was carried out by reading the actual code (not inferred from
tests or comments) and came back clean.

### Migration idempotency (`src/server/schema.ts`)
- `ensureColumn` (`schema.ts:202-208`) reads `PRAGMA table_info` and only runs `ALTER TABLE ...
  ADD COLUMN` when the column is absent — genuinely idempotent, identical mechanism to the
  `claimed_at`/`yield_as` precedent it's modeled on.
- `codex_cronoton_run_legs`'s `CREATE TABLE` literal (`schema.ts:154-167`) has no `batch_id` or
  `reference_tag` column — confirmed by reading the literal directly — so there's no name clash
  and, as a side effect, every `installSchema` call (including the "fresh install" one in
  `schema.test.ts`'s `beforeEach`) genuinely exercises `ensureColumn`'s `ALTER TABLE` branch, not
  just its no-op branch. The new `schema.test.ts` cases (added at `schema.test.ts:340-371`) then
  re-run `installSchema` a second time on the now-migrated db and re-assert the column, exercising
  the no-op branch too. Both branches of `ensureColumn` are covered — this is the real "pre-
  existing database upgrade" path, not merely a fresh-install check.

### `insertRunLeg` backward compatibility (`src/server/store/runs.ts:286-337`)
- Read the literal SQL in both branches directly. The `else` branch (`runs.ts:315-329`, taken
  whenever `referenceTag` is `undefined`) has the exact same column list
  (`id, run_id, step_index, leg_index, definition_json, attempt`), the same 6 placeholders, and
  the same 6-argument `.run(...)` call, in the same order, as the pre-change statement — only
  indentation differs. Byte-identical SQL effect confirmed by direct comparison, not by trusting
  the test suite.
- Grepped every non-test call site: `runs-driver.ts:718` and `runs-driver.ts:787` are the only two,
  and neither passes `referenceTag` — both take the unchanged `else` branch. Neither site needed
  to change, confirming the design's own claim.

### `setLegBatchId` (`runs.ts:433-449`)
- `UPDATE codex_cronoton_run_legs SET batch_id = ? WHERE id = ?` with no status/fencing guard and
  no rowcount check on a non-matching `legId` — confirmed intentional, not an oversight: the design
  doc (`design.md:33-38`) and the function's own doc comment both explicitly reason that
  `batch_id` is "purely descriptive metadata for a later poll/recovery read, never a correctness-
  bearing field anything else contends on." The acceptance criteria (`design.md:64-66`) explicitly
  call for "no guard — this is intentionally a plain setter." A silent no-op on an unknown `legId`
  is consistent with this stated design, not an unexamined gap.

### `listRunLegsByBatchId` / `getRunLegByReferenceTag` (`runs.ts:208-243`)
- `WHERE batch_id = ?` (`runs.ts:218`): standard SQL three-valued logic means a row with
  `batch_id IS NULL` never satisfies `= ?` for any non-null parameter, so never-batched legs are
  correctly excluded without needing an explicit `IS NOT NULL` guard. Ordering
  (`ORDER BY step_index ASC, leg_index ASC`) matches `listRunLegs`'s own ordering exactly, as
  claimed in the doc comment.
- `getRunLegByReferenceTag` (`runs.ts:236-243`) uses `.get()` (single row) and normalizes
  `undefined` to `null` via `row ?? null` — matches the "never throws on a miss" acceptance
  criterion.

### `CodexCronotonRunLegRow` becoming non-optional (`runs.ts:92-106`)
- Grepped `claimed_at: null` and `definition_json:` across all of `src/` for hand-built fixtures:
  the only hand-built object literal of this shape is `ChainedBuilder.test.tsx`'s `leg()` helper,
  which already has `batch_id: null, reference_tag: null` added (`ChainedBuilder.test.tsx:1452-
  1453`). The only other `definition_json:`-shaped reference, `handlers/read.ts:203`, is a spread
  (`{ ...leg, definition_json: definitionJson }`) over a real DB-read row, not a hand-built
  fixture, so it carries the new fields through automatically.

### Test quality (`runs.test.ts:826-879`)
- The `setLegBatchId` "overwrite" test (`runs.test.ts:830-840`) sets `"batch-1"`, asserts, then
  sets `"batch-2"` on the *same* `legId` and asserts the value actually changed — proves
  unconditional overwrite, not just "works once."
- The `listRunLegsByBatchId` exclusion test (`runs.test.ts:845-858`) seeds three legs: `legA`/`legB`
  with `"batch-shared"` and a third, `legC`, with a *different* `"batch-other"` (not merely absent)
  — then asserts the query returns exactly `[legA, legB]`. This genuinely proves exclusion of a
  differently-batched row, not just presence of the matching ones.

## Verification run
- `npx vitest run src/server/schema.test.ts src/server/store/runs.test.ts` → `Test Files  2 passed
  (2)` / `Tests  71 passed (71)`.
- `npx tsc --noEmit` → zero output, zero errors.
- `npx vitest run` (full suite) → `Test Files  117 passed (117)` / `Tests  1822 passed (1822)`.

## Verdict

**Safe to ship.** Zero findings surfaced across correctness, conventions, tests, and security
lenses; every item on the requester's adversarial checklist was independently verified by reading
the actual code (SQL text, grep for call sites and fixtures, design doc cross-reference) rather
than taken on trust. Full suite + typecheck are green after the change, with no edits required
this round.

Round 1. Clean pass — no fixes applied, none needed.

Topic 2's own `plan.md` has both T1 and T2 ticked and this review found nothing to reopen. Per the
project's four-topic sequencing (Topic 3 — `runs-driver.ts` wiring — is explicitly out of scope
and not started), the overall `pythia-batch-delivery` project is not yet ready for its own
closing ceremony; that applies once Topic 4 lands.
