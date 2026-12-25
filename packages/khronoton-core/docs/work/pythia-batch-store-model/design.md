# Pythia batch store model — Design

Topic 2 of 4 in `docs/work/pythia-batch-delivery/design.md`. Given the user's standing
direction to continue through all four topics, this proceeds straight to planning after this
doc (no separate approval pause) — the project design already fixed this topic's scope
("`batch_id`/`reference_tag` columns ... plus the store read/write functions a driver needs to
persist and query them").

## Problem

Topic 3 (routing) needs somewhere durable to put two pieces of per-leg metadata that don't exist
in the schema today: which Pythia batch a leg was appended to (so a later pass can poll that
batch's status), and the string `referenceTag` sent to Pythia for that leg (so an
`expiredUndelivered` entry in a batch-status response can be mapped back to the exact leg that
needs rebuilding — topic 4's job). Neither fits any existing column on `codex_cronoton_run_legs`.

## Approach

Two nullable columns on `codex_cronoton_run_legs`, added via the existing `ensureColumn`
migration precedent (`schema.ts`) exactly like `claimed_at` and `yield_as` before them:
`batch_id TEXT` and `reference_tag TEXT`. Both default to absent (`NULL`) for every leg that
never goes through the batch path — zero change for the common case.

`reference_tag` is written once, at **leg-creation time** (`insertRunLeg`), not at submit time:
the tag's own construction formula (`cronoton id + run + leg index`) only needs data that's
already known the moment the leg row is first planned, and writing it early means topic 3's
routing logic never has to thread the tag through multiple store calls — it's just there on the
row from the start, like `step_index`/`leg_index` already are. This also makes the tag available
for the non-batch (single-submit/broadcast) paths too, with no extra cost, in case topic 3 wants
it there later for consistency or logging — this topic doesn't mandate that it be *used* outside
the batch path, only that it's harmless to have.

`batch_id` is written once a leg has actually been appended to an open Pythia batch — a separate,
later moment than leg creation, and not gated by any status transition the way `markLegSubmitted`
gates on `status = 'pending'`. It's purely descriptive metadata for a later poll/recovery read,
never a correctness-bearing field anything else contends on, so a plain unconditional setter
(`setLegBatchId`) is enough — no fencing token, no status guard, matching how `chain_id` itself
needs no independent guard beyond `markLegSubmitted`'s existing one.

Two new read functions give topic 4's recovery path what it needs without inventing a new join
key: `listRunLegsByBatchId` (every leg sharing one `batch_id`, mirroring `listRunLegs`'s own
simple one-argument shape) and `getRunLegByReferenceTag` (the direct lookup a recovered
`expiredUndelivered` entry needs — matching by the tag string itself rather than by a batch-local
array index, which would require tracking each leg's position within a specific append call's
`cmds` array, bookkeeping this design avoids entirely by using the tag as the join key).

No new `UNIQUE` index on `reference_tag`: its own construction formula (`cronoton id + run + leg
index`) is already naturally unique per leg, because `(run_id, step_index, leg_index)` is already
enforced unique by the schema's existing `idx_codex_cronoton_run_legs_slot` index. Adding a
second, redundant constraint on a *derived* value would duplicate an invariant the schema already
holds elsewhere, for no extra safety.

## Acceptance criteria

- [ ] `codex_cronoton_run_legs` gains `batch_id`/`reference_tag` (both nullable `TEXT`) via
      `ensureColumn`; `installSchema` run twice (fresh install, then again) is still a no-op on
      an already-migrated database, matching every existing `ensureColumn` call's own guarantee.
- [ ] `CodexCronotonRunLegRow` gains `batch_id: string | null` and `reference_tag: string | null`;
      every existing call site constructing/reading this type continues to typecheck with zero
      edits (both fields always present on a real row, `NULL` for any leg that predates this
      migration or never used the batch path).
- [ ] `insertRunLeg` accepts an optional `referenceTag?: string` in its input and persists it;
      omitting it leaves the column `NULL`, byte-identical to today for every existing call site.
- [ ] `setLegBatchId(legId, batchId, dep)` sets a leg's `batch_id` unconditionally by id; calling
      it twice with different values on the same leg overwrites to the second value (no guard —
      this is intentionally a plain setter, not a state-machine transition).
- [ ] `listRunLegsByBatchId(batchId, dep)` returns every leg row sharing that `batch_id`, and an
      unused/unknown `batchId` returns an empty array, never throws.
- [ ] `getRunLegByReferenceTag(referenceTag, dep)` returns the one leg row carrying that tag, or
      `null` when no leg has it — never throws on a miss.

## Out of scope

- Any `runs-driver.ts` wiring that actually calls these new functions during a real fire — that's
  topic 3. This topic only makes the storage primitives exist and be independently correct.
- Interpreting `expiredUndelivered` or deciding what "rebuild" means — topic 4.
