## Wave 1

**Plan-drift note (found during build, fixed inline, not a separate task):** adding a required
`built_at` field to `CodexCronotonRunLegRow` broke `tsc --noEmit` via a hand-built fixture helper
(`leg()` in `src/ui/chained/ChainedBuilder.test.tsx`, lines ~1431-1456) that constructs object
literals structurally matching that interface — outside T1/T2/T3's declared file scope. Fixed by
adding `built_at: null,` to that fixture, grouped with `submitted_at`/`confirmed_at` per the same
placement convention T1 uses in the real interface. No behavior change; `tsc --noEmit` confirmed
clean afterward, and `ChainedBuilder.test.tsx`'s own suite (223 combined tests across the three
affected files) passes unmodified otherwise.

- [x] T1: Add the `built_at` column, its store type/function, and the schema migration.
  - files: `src/server/schema.ts`, `src/server/store/runs.ts`, `src/server/store/runs.test.ts`
  - What: read `schema.ts`'s existing `ensureColumn(db, "codex_cronoton_run_legs", "claimed_at",
    "TEXT")` call (and its own doc comment) and `store/runs.ts`'s `CodexCronotonRunLegRow` interface
    and `markLegSubmitted`/`markLegConfirmed` in full before writing anything.
    1. In `schema.ts`'s `installSchema`, add
       `ensureColumn(db, "codex_cronoton_run_legs", "built_at", "TEXT");` directly after the
       existing `claimed_at` ensureColumn call, with a doc comment cross-referencing
       `docs/work/khronoton-live-build-progress/design.md`: nullable, additive, stamped once a
       leg's build+sign genuinely completes on a LIVE run (distinct from the simulate path's
       `SimulateChainHooks.onLeg`, which is unrelated and unchanged), never participates in any
       fencing/correctness check (unlike `claimed_at`).
    2. In `store/runs.ts`'s `CodexCronotonRunLegRow` interface, add
       `built_at: string | null;` directly after `confirmed_at: string | null;` (grouping it with
       the other lifecycle timestamps, not down near `claimed_at`/`batch_id`/`reference_tag`'s own
       cluster — `built_at` is a LIFECYCLE timestamp like `submitted_at`/`confirmed_at`, not a
       fencing/routing field like those three), with a doc comment: set once by `markLegBuilt` when
       this leg's command has been built and signed on a live run; `null` until then; never cleared
       once set.
    3. Add `export function markLegBuilt(legId: string, builtAt: string, dep: DbDep): void` directly
       after `markLegSubmitted` (read that function's doc comment style first to match it,  but note
       this function is DELIBERATELY simpler): body is exactly
       `dep.db.prepare("UPDATE codex_cronoton_run_legs SET built_at = ? WHERE id = ?").run(builtAt, legId);`
       — no status check, no fencing, no return value, never throws (there is no failure mode to
       report: an unconditional update on a nonexistent id is a harmless no-op, matching this
       column's purely-observational, non-correctness-critical role). Doc comment must explicitly
       contrast this with `markLegSubmitted`'s own fenced/guarded `WHERE` clause and explain why the
       difference is deliberate (see design doc's "New store function" section).
  - Tests (add to `runs.test.ts`, a new `describe("markLegBuilt", ...)` block placed after the
    existing `markLegSubmitted`/`markLegConfirmed` describe blocks, reusing this file's existing
    `createRun`→`insertRunLeg` fixture style):
    (a) a `pending` leg: `markLegBuilt(legId, "2026-01-01T00:00:00.000Z", {db})` then read back via
    `listRunLegs` — asserts `built_at` equals that exact string, `status` is still `'pending'`
    (unchanged), `claimed_at`/`submitted_at`/`confirmed_at` all still `null`;
    (b) calling `markLegBuilt` on a leg that has ALREADY been through `markLegSubmitted` — asserts
    it succeeds without throwing and `built_at` is set, `submitted_at`/`status` remain whatever they
    already were (proves this write never collides with or disturbs the submit/confirm lifecycle);
    (c) calling `markLegBuilt` with a nonexistent `legId` — asserts no throw (harmless no-op).
  - done when: `npx vitest run src/server/store/runs.test.ts` passes with every pre-existing test
    unmodified plus (a)-(c); `npx tsc --noEmit` passes with zero errors.

- [x] T2: Thread an optional `onLegBuilt` callback through `buildAndSignBatchForDelivery` so a leg's
      build-completion is observable the instant it happens, even inside the batched AUTO-gas group
      loop — not only once the whole call returns. (Runs in the same wave as T1 but is independent
      of it — this task is pure callback plumbing with no DB/schema access of any kind; it does not
      import or use `markLegBuilt`/the `built_at` column at all. Disjoint files from T1, no output
      dependency either direction.)
  - files: `src/server/executor.ts`, `src/server/executor.test.ts`
  - What: read `buildAndSignBatchForDelivery` and `buildAndSignAutoGasGroup` (both already in this
    file, from the `pythia-simulate-batch-gas` topic) in full, plus `chain-simulate.ts`'s
    `safeHook`/`SimulateChainHooks.onLeg` for the exact style to mirror (a hook that is invoked,
    never awaited, and whose own throw is swallowed — never allowed to break the real build/sign
    work it's merely observing).
    1. Add a small private helper to `executor.ts`, mirroring `chain-simulate.ts`'s `safeHook`
       exactly (same body: call the hook in a `try`, swallow any throw in the `catch`, do nothing if
       the hook is `undefined`) — do not import it from `chain-simulate.ts` (keep the two files
       independent, matching how `chain-simulate.ts` itself doesn't export it either).
    2. Change `buildAndSignBatchForDelivery`'s signature to
       `export async function buildAndSignBatchForDelivery(definitions: CodexTxDefinition[], ctx: ExecutorCtx, onLegBuilt?: (index: number) => void): Promise<Array<BuildAndSignResult | BuildAndSignFailure>>`.
       Doc comment addition: `onLegBuilt`, if provided, is called once per definition, synchronously,
       the instant THAT definition's result is written as `{ ok: true, ... }` — for both the
       manual-gas split and the AUTO-gas group's own per-leg loop — with `index` being that
       definition's position in the INPUT `definitions` array (the same index `results[index]` uses).
       Never called for a failed build. Swallows its own throw (never lets an observability hook
       break real build/sign work).
    3. In the manual-gas branch of `buildAndSignBatchForDelivery` (`results[index] =
       await buildAndSignForDelivery(definition, ctx);`), add immediately after:
       `if (results[index]!.ok) safeHook(onLegBuilt, index);`.
    4. Thread `onLegBuilt` down into `buildAndSignAutoGasGroup`'s own parameter list (it currently
       takes `(chainId, indices, definitions, ctx, results)` — add `onLegBuilt?: (index: number) =>
       void` as a 6th parameter) and call the SAME `buildAndSignBatchForDelivery` call site above to
       pass it through for the AUTO-gas groups too (`await buildAndSignAutoGasGroup(chainId, indices,
       definitions, ctx, results, onLegBuilt);`). Inside `buildAndSignAutoGasGroup`'s own per-leg
       loop, immediately after `results[leg.index] = { ok: true, ... };` is set (the one success path
       at the end of that loop's `try` block), add `safeHook(onLegBuilt, leg.index);` — every OTHER
       assignment to `results[leg.index]` in that function is a FAILURE case and must NOT fire the
       hook.
  - Tests (extend the existing `describe("buildAndSignBatchForDelivery", ...)` block in
    `executor.test.ts`):
    (j) a batch of 3 AUTO-gas definitions, all succeed — pass a `vi.fn()` as `onLegBuilt`, assert it
    was called exactly 3 times, with arguments `[0]`, `[1]`, `[2]` IN THAT ORDER (proves it fires
    per-leg inside the group loop, not once at the end with some aggregate);
    (k) same as (j) but one of three fails (`response.result.status === "failure"`, reusing case
    (b)'s fixture) — asserts `onLegBuilt` was called exactly 2 times, with the two SUCCEEDING
    indices only, never for the failed one;
    (l) a MIXED batch of 2 AUTO-gas + 1 manual-gas definition, all three succeed — asserts
    `onLegBuilt` was called exactly 3 times total, covering all three indices (proves the manual-gas
    split branch fires it too, not only the AUTO-gas group path);
    (m) `onLegBuilt` is omitted (`undefined`) — asserts the function still completes normally with no
    throw (proves the hook is genuinely optional);
    (n) `onLegBuilt` itself throws when called — asserts `buildAndSignBatchForDelivery` still
    completes normally and still returns the correct successful results (proves `safeHook`'s
    swallow-the-throw behavior is actually wired in here, not just present in `chain-simulate.ts`).
  - done when: `npx vitest run src/server/executor.test.ts` passes with every pre-existing test
    unmodified plus (j)-(n); `npx tsc --noEmit` passes with zero errors.

## Wave 2 (depends on Wave 1)

- [x] T3: Wire `markLegBuilt` into both live-run build call sites in `runs-driver.ts` —
      `handleSubmitLeg` (coincident with `submitted_at`) and `submitBatchViaPythia` (per-leg in the
      non-batched loop; via the new `onLegBuilt` callback in the batched branch).
  - files: `src/server/runs-driver.ts`, `src/server/runs-driver.test.ts`
  - What: read `handleSubmitLeg` and `submitBatchViaPythia` in full (both already read extensively
    in this package's own prior topics) before changing anything. This task must not change any
    EXISTING behavior — only add new `markLegBuilt` calls at points where a leg's build already
    succeeds today.
    1. Import `markLegBuilt` from `./store/runs.js` alongside the existing `markLegSubmitted`/
       `claimLegForSubmit`/etc. imports.
    2. In `handleSubmitLeg`, immediately before the existing
       `markLegSubmitted(leg.id, { requestKey: result.requestKey, chainId: result.chainId, claimedAt }, { db: ctx.db });`
       call (inside the `if (result.ok && result.requestKey && result.chainId)` branch), add
       `markLegBuilt(leg.id, claimedAt, { db: ctx.db });` — reusing the SAME `claimedAt` timestamp
       already computed at the top of this function (not a fresh `new Date().toISOString()` call),
       since for this monolithic build+submit path the two moments are the same real instant and
       reusing the existing variable avoids a meaningless second clock read. Do not touch anything
       else in this function — the failure branch below (`releaseLegClaim`+audit) is untouched; a
       leg whose build/submit failed never gets `built_at`, exactly per the design.
    3. In `submitBatchViaPythia`'s PASS 2:
       - Non-batched `else` branch (the loop that currently does
         `built.push(await buildAndSignForDelivery(definition, executorCtx));`): change the loop
         variable to destructure `leg` too (`for (const { leg, definition } of claimed)`), and
         immediately after a push whose `.ok` is `true`, call
         `markLegBuilt(leg.id, claimedAt, { db: ctx.db });` (same `claimedAt` already in scope at the
         top of `submitBatchViaPythia` — reuse it, do not mint a new timestamp). The existing
         try/catch around this call is untouched; a caught exception still produces the existing
         `{ ok: false, ... }` push with no `markLegBuilt` call.
       - Batched branch (`built = await buildAndSignBatchForDelivery(claimed.map((c) =>
         c.definition), executorCtx);`): pass a third argument,
         `(index: number) => markLegBuilt(claimed[index]!.leg.id, claimedAt, { db: ctx.db })` — this
         is the `onLegBuilt` callback from T2, invoked synchronously from inside
         `buildAndSignBatchForDelivery`/`buildAndSignAutoGasGroup` the instant each leg's own build
         succeeds, mapping the callback's `index` back to the real `leg.id` via the SAME `claimed`
         array already in scope, in the same order it was passed in.
    4. Confirm via `git diff` that the existing per-leg bookkeeping loop AFTER PASS 2 (the one that
       turns `built[i]` into a released-claim-failure or a pushed `survivor`) is completely
       untouched — `markLegBuilt` is additive only, inserted at the two points above, nothing else
       in this function changes.
  - Tests (extend `runs-driver.test.ts`'s existing fixtures/describe blocks):
    (r) a single-leg, non-Pythia step driven through `handleSubmitLeg` (reuse whatever existing test
    in this file already exercises that path end-to-end) — asserts, after a successful submit, that
    `built_at` is non-null on the leg row and `built_at <= submitted_at` (string comparison is valid
    here since both are ISO 8601 UTC timestamps);
    (s) `submitBatchViaPythia`'s non-batched path (flag off or no AUTO-gas legs — reuse an existing
    fixture from this describe block), 3 legs, all succeed — asserts all 3 legs' `built_at` is
    non-null after the call, each `<= ` its own `submitted_at`;
    (t) `submitBatchViaPythia`'s BATCHED path (flag on, AUTO-gas legs, reuse the existing
    `pythiaSimulateBatchGas: true` fixture style from cases (m)-(q)), 3 legs, all succeed — asserts
    all 3 legs' `built_at` is non-null, each `<= ` its own `submitted_at`, AND that the three
    `built_at` values are NOT all identical to each other at millisecond-plus precision IF the test
    can force a measurable delay between the mocked `simulateBatch`/sign calls (if the test
    environment's clock resolution makes this impractical to assert meaningfully, instead assert the
    weaker-but-still-real property: `onLegBuilt`'s underlying effect — i.e. `markLegBuilt` — was
    genuinely invoked once per leg rather than the whole group being stamped from one shared
    post-return timestamp, by spying on the store function call count/arguments rather than on wall
    clock deltas);
    (u) a leg whose build FAILS (reuse an existing failure fixture, e.g. case (q)'s partial-failure
    scenario or a parse-failure case) — asserts that failed leg's `built_at` stays `null`, while its
    succeeding siblings' `built_at` is set — proving the "never stamped on failure" rule holds at
    the wiring level, not just inside `buildAndSignBatchForDelivery`'s own unit tests.
  - done when: `npx vitest run src/server/runs-driver.test.ts` passes with every pre-existing test
    unmodified plus (r)-(u); `npx tsc --noEmit` passes with zero errors.

## Final verification (after all waves land)

Full suite (`npx vitest run`, no path filter) green, run TWICE for stability; `npm run build`
succeeds; `git diff --stat` confirms only the files named across T1-T3 (plus this topic's own
`docs/work/khronoton-live-build-progress/` doc files) changed.
