## Wave 1
- [x] T1: In `src/server/pure/fanout-ttl.ts`, add `export const
      PYTHIA_DELIVERY_FLOOR_SECONDS_PER_LEG = 15;` (doc comment: Pythia's own documented
      worst-case filler cadence — one HTTP request per transaction, sequentially, on a 15-second
      cycle, per `docs/work/pythia-batch-routing/design.md` — a property of Pythia's delivery
      mechanism, not something appending in fewer/larger HTTP calls fixes). Add a new optional
      `secondsPerLegDeliveryFloor?: number` field to `EstimateFanoutTtlOptions` (default
      `PYTHIA_DELIVERY_FLOOR_SECONDS_PER_LEG`). In `estimateFanoutTtlSeconds`, change
      `const withMargin = Math.ceil(estimatedMiningSeconds * safetyFactor);` to instead compute
      `const deliveryFloorSeconds = legCount * (options.secondsPerLegDeliveryFloor ??
      PYTHIA_DELIVERY_FLOOR_SECONDS_PER_LEG);` and take `const withMargin =
      Math.max(Math.ceil(estimatedMiningSeconds * safetyFactor), deliveryFloorSeconds);` —
      everything after that line (the `baseTtlSeconds` floor and the `CHAINWEB_MAX_TTL_SECONDS -
      TTL_SAFETY_MARGIN_SECONDS` cap) stays unchanged. Extend
      `src/server/pure/fanout-ttl.test.ts` with: (a) a test calling
      `estimateFanoutTtlSeconds({ legCount: 750, baseTtlSeconds: 600 })` (defaults for everything
      else) asserts the result is `>= 750 * 15` (11250), proving the new delivery floor actually
      wins over the existing gas-throughput estimate for a realistic fan-out size; (b) a test
      with `legCount: 1, baseTtlSeconds: 600` asserts the result is unaffected (still exactly
      600, since `1 * 15 = 15` loses to the existing `baseTtlSeconds` floor) — a regression guard
      proving small/single-leg steps are byte-identical to before; (c) a test with `legCount:
      10_000` (the handoff's own cited node-mempool-capacity figure) asserts the result is
      `<= (2 * 24 * 60 * 60) - (60 * 60)` (169200, the existing cap), proving the new floor never
      produces an invalid/over-ceiling ttl even at that extreme. Done when: `npx vitest run
      src/server/pure/fanout-ttl.test.ts` passes with all three new cases present.
  - files: `src/server/pure/fanout-ttl.ts`, `src/server/pure/fanout-ttl.test.ts`
- [x] T2: In `src/server/executor.ts`, extract a build-and-sign step from `submitTransaction`
      (defined around line 544) and export two new functions for `runs-driver.ts`'s later use.
      Read the ENTIRE current `submitTransaction` function first (lines ~544-670) before
      changing anything — this task must reproduce its exact logic, just split at one point.

      (a) Create a new module-private `type BuildAndSignOutcome = { ok: true; chainId: string;
      signed: unknown; derivedRequestKey: string | null; networkId?: string } | { ok: false;
      chainId: string; error: string; rawResult?: unknown; gasUsed?: number }` (the failure
      variant has the exact same shape as `SubmitOutcome`'s existing `{ ok: false, ... }` variant
      — reuse that structure, don't invent a new one). Create `async function
      buildAndSignTransaction(ctx: ExecutorCtx, definition: CodexTxDefinition, signers:
      CodexTxDefinition["signers"], client: ChainClient, ceiling: number):
      Promise<BuildAndSignOutcome>` containing EXACTLY the current `submitTransaction` body from
      its first line (`const { runtime, resolver } = ctx;`) through the line that computes
      `derivedNetworkId` (the `try { const parsed = JSON.parse(...) } catch { ... }` block) —
      i.e. everything currently in `submitTransaction` BEFORE its `let submitResult:
      { requestKey: string };` declaration and the `client.submit(signed)` call. Every early
      `return { ok: false, ... }` in that span (the preflight-failure return and the
      over-ceiling-gas return) stays byte-identical. The function's final successful return
      becomes `return { ok: true, chainId, signed, derivedRequestKey, networkId: derivedNetworkId
      };` (using the exact same local variable names `signed`/`derivedRequestKey`/
      `derivedNetworkId`/`chainId` the current code already computes — do not rename them).

      (b) Rewrite `submitTransaction` itself to: call `const built = await
      buildAndSignTransaction(ctx, definition, signers, client, ceiling); if (!built.ok) return
      built;`, then destructure `const { signed, derivedRequestKey, chainId, networkId } =
      built;` and run EXACTLY the existing post-build code unchanged (the `let submitResult:
      { requestKey: string };` try/catch around `client.submit(signed)`, the 504-recovery branch
      using `derivedRequestKey`, and the final `return { ok: true, chainId, requestKey:
      submitResult.requestKey, networkId };`).

      (c) Add `export interface BuildAndSignResult { ok: true; chainId: string; signed: unknown;
      requestKey: string | null; networkId?: string; client: ChainClient }` and `export type
      BuildAndSignFailure = { ok: false; chainId: string; error: string; rawResult?: unknown;
      gasUsed?: number }`. Add `export async function buildAndSignForDelivery(definition:
      CodexTxDefinition, ctx: ExecutorCtx): Promise<BuildAndSignResult | BuildAndSignFailure>` —
      mirrors `runSubmit`'s own setup exactly (derive `const { runtime } = ctx;`, `const {
      chainId } = definition.config;`, `const client = runtime.createClient(runtime.getPactUrl(
      chainId));`, `const ceiling = await resolveCeiling(ctx.config?.autoGasCeiling, client,
      chainId);`, and signer derivation via `effectiveSigners(definition, runtime.namespace)` —
      if that array is empty, return `{ ok: false, chainId, error: "At least one signer is
      required to build a codex transaction." }` rather than throwing, matching `submit` mode's
      existing never-throws contract, NOT `simulate` mode's throw-on-this-condition contract).
      Wrap the whole body in a try/catch exactly like `executeCodexTransaction`'s own `"submit"`
      branch does (catch via `describeThrown(e, "submit")` into the SAME `{ ok: false, chainId:
      definition.config.chainId, error }` shape used there). On the happy path, call
      `buildAndSignTransaction(ctx, definition, signers, client, ceiling)`; if it fails, return
      that failure as-is (same shape); if it succeeds, return `{ ok: true, chainId,
      signed: result.signed, requestKey: result.derivedRequestKey, networkId:
      result.networkId, client }`.

      (d) Add `export async function hasPythiaBatchCapability(ctx: ExecutorCtx, chainId: string):
      Promise<boolean>` — `const { runtime } = ctx; const client =
      runtime.createClient(runtime.getPactUrl(chainId)); return typeof client.openBatch ===
      "function" && typeof client.broadcast === "function";` (both must exist — a client missing
      either is not treated as Pythia-capable for routing purposes). Never throws (client
      creation itself can't throw per the existing `createClient` contract elsewhere in this
      codebase; no network call is made here).

      Zero-behavior-change verification (do this BEFORE adding any new test, to prove the
      refactor itself changed nothing): run `npx vitest run src/server/executor.test.ts` BEFORE
      starting this task's edits and record the exact pass count; after completing (a) and (b)
      ONLY (not yet (c)/(d)), run it again and confirm the IDENTICAL pass count with ZERO edits
      to `executor.test.ts` itself — this is the regression-equivalence proof, not merely "tests
      still pass" (a weaker claim that could hide a test having been loosened). Then add new
      tests to `src/server/executor.test.ts` for (c) and (d): `buildAndSignForDelivery` on a
      valid AUTO-gas definition returns `{ ok: true, signed, requestKey (a string, not null),
      client }` and `client.submit` is never called (spy/assert not called) — construct this
      using the same mock `ChainRuntime`/`ChainClient` fixtures this test file already uses for
      `runSubmit`/`executeCodexTransaction("submit", ...)` coverage, read those existing tests
      first to match the fixture shape exactly; same for a MANUAL-gas definition; a definition
      whose `preflightRead` mock returns a failure result makes `buildAndSignForDelivery` return
      `{ ok: false, error: ... }` without throwing; a definition with zero resolvable signers
      returns `{ ok: false, error: "At least one signer is required..." }` without throwing;
      `hasPythiaBatchCapability` returns `true` for a mock client exposing both `openBatch` and
      `broadcast`, and `false` for a mock client exposing neither (and `false` for one exposing
      only one of the two).

      Done when: `npx vitest run src/server/executor.test.ts` passes with the SAME pass count
      for every pre-existing test (zero edits to any of them) plus every new case above; `npx tsc
      --noEmit` passes with zero errors; the full suite (`npx vitest run`, no path filter) passes
      with zero regressions, run TWICE for stability.
  - files: `src/server/executor.ts`, `src/server/executor.test.ts`
## Wave 2 (depends on Wave 1)
- [x] T3: In `src/server/runs-driver.ts`, generate a `referenceTag` for every leg inserted by the
      planner-fanout `insertRunLeg` call site ONLY (the one inside the `legs.forEach((leg, i) =>
      { insertRunLeg(...) })` block that also computes `startLegIndex` — read the surrounding
      ~30 lines first to confirm this is the fan-out path, not the `mode:'single'` path's own
      separate `insertRunLeg` call a bit further down in the same file, which must NOT be
      touched). Add `referenceTag: \`cronoton-${run.codex_cronoton_id}-run-${run.id}-tx-
      ${startLegIndex + i}\`` to that call's `input` object (alongside the existing `runId`,
      `stepIndex`, `legIndex`, `definitionJson`, `attempt` fields) — `insertRunLeg`'s
      `referenceTag?: string` param already exists from topic 2's `pythia-batch-store-model`
      work (`src/server/store/runs.ts`). Extend `src/server/runs-driver.test.ts` with a test
      that runs a `mode:'planner'` step producing multiple legs (reuse an existing planner-fanout
      test fixture/scenario already in this file, read it first to match setup conventions) and
      asserts every resulting leg's `reference_tag` (read back via `listRunLegs`) equals
      `cronoton-<that cronoton's id>-run-<that run's id>-tx-<that leg's own leg_index>` for each
      leg — and a SEPARATE test confirming a `mode:'single'` step's one leg still has
      `reference_tag === null` (regression guard — the single-leg path must stay untouched).
      Done when: `npx vitest run src/server/runs-driver.test.ts` passes with both new cases
      present; `npx tsc --noEmit` passes with zero errors.
  - files: `src/server/runs-driver.ts`, `src/server/runs-driver.test.ts`
## Wave 3 (depends on Wave 2)
- [x] T4: In `src/server/runs-driver.ts`, wire Pythia-capable routing into the existing
      bounded-concurrency batch point (the `while (actionIndex < actions.length)` loop around
      line 991-1006 that already collapses a maximal contiguous run of `submit-leg` actions
      before calling `runWithBoundedConcurrency`). Read that whole loop and `handleSubmitLeg`
      (lines ~186-267) in full first — this task's new logic must preserve every existing
      concurrency-safety invariant `handleSubmitLeg` documents (claim-before-build, fencing
      token, release-on-failure) rather than re-deriving them from scratch.

      Before calling `runWithBoundedConcurrency` on a collapsed `batch` of `submit-leg` actions:
      resolve each action's leg via `stepLegs`/`existingStepLegs` (whichever this call site
      already has in scope) to find the batch's `chainId` — read the FIRST leg's parsed
      `definition.config.chainId` (per design.md's documented assumption that every leg in one
      step shares a chain) — and call `const pythiaCapable = batch.length > 1 && await
      hasPythiaBatchCapability({ runtime: ctx.runtime, resolver: ctx.resolver, config: ctx.config
      }, chainId);` (imported from `./executor.js`, alongside the already-imported
      `executeCodexTransaction`). When `!pythiaCapable`, fall through to the EXISTING unchanged
      `runWithBoundedConcurrency(batch, submitConcurrency, ...)` call — this is the only
      behavior-preserving fallback path, and must remain reachable and unchanged for every
      existing test in this file that doesn't configure Pythia.

      When `pythiaCapable` is true, implement `async function
      submitBatchViaPythia(batch, run, stepLegs, ctx): Promise<boolean>` (new module-private
      function, called instead of `runWithBoundedConcurrency` for this collapsed batch) that:
      (1) for each action in `batch`, resolves its leg, calls `claimLegForSubmit(leg.id,
      claimedAt, { db: ctx.db })` (same `claimedAt = now.toISOString()` pattern
      `handleSubmitLeg` already uses — compute ONE `claimedAt` for the whole batch, reused per
      leg, matching how a single `now` is already threaded through one `driveRunOnce` pass); (2)
      for each successfully-claimed leg, SEQUENTIALLY (not concurrently) calls
      `buildAndSignForDelivery(definition, { runtime: ctx.runtime, resolver: ctx.resolver,
      config: ctx.config })` (parsed definition via the same `parseLegDefinition` helper
      `handleSubmitLeg` already uses); a leg whose build/sign fails calls `releaseLegClaim(leg.id,
      claimedAt, { db: ctx.db })` and is excluded from the delivery call entirely (never blocks
      the rest of the batch) — emit the SAME `codex_cronoton_run_leg.submit_failed` audit event
      `handleSubmitLeg` already emits on a build/submit failure, for parity; (3) collects every
      successfully-built leg's `{ legId, cmd: signed, requestKey: derivedRequestKey, chainId,
      client, referenceTag: leg.reference_tag ?? undefined }` — all collected `client` values
      must be the SAME object identity (they will be, since they all share one `chainId` and
      `createClient` is called fresh per `buildAndSignForDelivery` call — DO NOT assume or assert
      identity; just use the LAST successfully-resolved `client`, which is equally valid since
      every one of them was created from the same `chainId`/`runtime` and is capability-
      equivalent); (4) if zero legs survived step (2), return `false` (no progress, nothing to
      deliver — every claim was already released in step 2); (5) if `batch.length <= 50`, call
      `await client.broadcast(cmds, referenceTags)` ONCE with every surviving leg's cmd/tag (in
      the SAME order collected); if `batch.length > 50`, call `const { batchId } = await
      client.openBatch(chainId); await client.appendToBatch(batchId, cmds, referenceTags); await
      client.finalizeBatch(batchId, cmds.length);` in that order; (6) on success of (5), for
      EVERY surviving leg call `markLegSubmitted(legId, { requestKey, chainId, claimedAt }, { db:
      ctx.db })` (import from `./store/runs.js` alongside the already-imported
      `claimLegForSubmit`/`releaseLegClaim`), and for the `batch.length > 50` path additionally
      call `setLegBatchId(legId, batchId, { db: ctx.db })` for every surviving leg; return `true`;
      (7) if the call(s) in (5) throw, call `releaseLegClaim(legId, claimedAt, { db: ctx.db })`
      for EVERY surviving leg (none of them get marked submitted), emit one
      `codex_cronoton_run_leg.submit_failed`-shaped audit event summarizing the batch failure,
      and return `false` — never let the throw propagate out of this function (matching
      `handleSubmitLeg`'s own never-throws posture for a submit failure).

      Import `buildAndSignForDelivery`/`hasPythiaBatchCapability` from `./executor.js` and
      `setLegBatchId` from `./store/runs.js`. The existing `progressed = results.some(Boolean)`
      OR-reduce logic around this call site must treat `submitBatchViaPythia`'s single boolean
      return the same way a `runWithBoundedConcurrency` result array would (e.g. wrap it as
      `[result]` if the surrounding code expects an array, or adjust the surrounding `progressed`
      computation to accept either shape — whichever is the smaller, more local change; read the
      exact surrounding code before deciding).

      Extend `src/server/runs-driver.test.ts` with tests using a mock `ChainRuntime`/`ChainClient`
      exposing `openBatch`/`broadcast`/`appendToBatch`/`finalizeBatch` as spies (read this file's
      existing mock-runtime fixtures first and extend them, don't invent a parallel fixture
      style): (a) a step with 1 pending leg never calls `broadcast`/`openBatch` even when the
      mock client exposes them (capability check requires `batch.length > 1`); (b) a step with 5
      pending legs and a Pythia-capable client calls `broadcast` exactly once with all 5 signed
      cmds/tags, never calls `client.submit`, and all 5 legs end up `status: 'submitted'` with
      distinct request keys; (c) a step with 60 pending legs and a Pythia-capable client calls
      `openBatch` once, `appendToBatch` once (chunking is the adapter's own internal concern —
      this test's mock `appendToBatch` doesn't need to chunk, just needs to be called), and
      `finalizeBatch` once with `totalExpected` equal to 60, and all 60 legs end up `submitted`
      with `batch_id` equal to the mocked `openBatch`'s returned id; (d) a step with 5 pending
      legs where ONE leg's stored `definition_json` is malformed (fails to parse / fails
      build-and-sign) still delivers the other 4 via one `broadcast` call, and the broken leg
      stays `pending`; (e) a step with 5 pending legs whose mock `broadcast` rejects: all 5 legs
      stay `pending` with `claimed_at` cleared (confirmed via a direct row read), `broadcast` was
      called exactly once, and NONE of them are `submitted`; (f) a step with 5 pending legs and a
      client that does NOT expose `openBatch`/`broadcast` behaves exactly as today — asserted via
      the existing (pre-this-task) bounded-concurrency test(s) in this file still passing
      unmodified, PLUS one new explicit test asserting zero calls to any Pythia method on such a
      client.

      Zero-behavior-change verification: run `npx vitest run src/server/runs-driver.test.ts`
      BEFORE this task's edits and record the exact pass count for every PRE-EXISTING test name;
      after this task's edits, confirm every one of those pre-existing tests still passes
      UNMODIFIED (same assertions, same name) in addition to the new cases (a)-(f) — this is the
      regression-equivalence proof for the fallback path specifically.

      Done when: `npx vitest run src/server/runs-driver.test.ts` passes with every pre-existing
      test unmodified plus all of (a)-(f); `npx tsc --noEmit` passes with zero errors; the full
      suite (`npx vitest run`, no path filter) passes with zero regressions, run TWICE for
      stability; `npm run build` succeeds.
  - files: `src/server/runs-driver.ts`, `src/server/runs-driver.test.ts`
