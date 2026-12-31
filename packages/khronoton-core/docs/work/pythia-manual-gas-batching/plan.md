## Wave 1

- [x] T1: Restructure `buildAndSignBatchForDelivery`/`buildAndSignAutoGasGroup` in `executor.ts` so
      a chainId group's batched `simulateBatch` call covers BOTH manual-gas (correctness-check
      only) and AUTO-gas (gas-adoption + calibrate) legs in ONE combined request, add a per-call
      keypair cache, and fix the `simIncludesSize` bug.
  - files: `src/server/executor.ts`, `src/server/executor.test.ts`
  - What: read the CURRENT `buildAndSignBatchForDelivery`/`buildAndSignAutoGasGroup` implementation
    in full first (they are the direct product of the `pythia-simulate-batch-gas` topic, 0.37.4, plus
    the `onLegBuilt`/`requestKey`-gate additions from `khronoton-live-build-progress`, 0.37.5 — this
    task builds on top of both, it does not revert either). Also re-read `buildAndSignTransaction`'s
    manual-gas branch (the ORIGINAL single-leg function this topic's manual-gas batching mirrors)
    and `declareGasLimit`'s `simIncludesSize` doc comment (`pure/gas-declaration.ts`) before changing
    the calibration call.

    1. **Keypair cache.** Add a small, NOT-exported helper near `signTransaction`:
       ```ts
       function cachingResolver(resolver: KeyResolver): KeyResolver {
         const cache = new Map<string, Promise<UniversalKeypair>>();
         return {
           ...resolver,
           getKeyPairByPublicKey: (publicKey: string) => {
             let pending = cache.get(publicKey);
             if (!pending) {
               pending = resolver.getKeyPairByPublicKey(publicKey);
               cache.set(publicKey, pending);
             }
             return pending;
           },
         };
       }
       ```
       Doc comment: scoped to ONE `buildAndSignBatchForDelivery` call (never module-level/cross-call
       — a resolver that ever supports key rotation mid-process must never serve a stale keypair
       across unrelated runs); the first resolution for a given key starts the real call, every
       later request for the SAME key within this one batch awaits the SAME in-flight promise
       rather than issuing a second resolver call. `signTransaction` itself is NOT changed — this
       wraps `ctx.resolver` once, at the top of `buildAndSignBatchForDelivery`, and the wrapped
       object is threaded down to every `signTransaction` call this function (and the group helper
       below) makes, for BOTH gas modes.

    2. **Restructure `buildAndSignBatchForDelivery`'s own top-level loop.** Today it branches
       `definition.config.autoGasLimit ? (group by chain) : (call buildAndSignForDelivery directly)`.
       Change this to group EVERY definition by `chainId` regardless of gas mode — build one
       `indicesByChain: Map<string, number[]>` covering both AUTO and manual legs, with NO special
       case for manual gas at this level anymore (the per-definition `buildAndSignForDelivery` call
       for manual-gas definitions is REMOVED from this function entirely — manual-gas legs now go
       through the same per-chain group helper as AUTO-gas legs, renamed below). Construct
       `const cachedResolver = cachingResolver(ctx.resolver);` once, and build a `groupCtx: ExecutorCtx`
       with `resolver: cachedResolver` (spread `ctx`, override `resolver`) to pass into the group
       helper instead of raw `ctx` — this is the ONLY thing that changes about what the group helper
       receives.

    3. **Rename/restructure `buildAndSignAutoGasGroup` → `buildAndSignGroup`** (it now handles both
       gas modes for one chain). New internal structure:
       - Resolve `signers = effectiveSigners(definition, runtime.namespace)` per definition in the
         group — a zero-signers definition fails alone with the existing exact message, excluded
         from everything below, REGARDLESS of its gas mode (this check is currently AUTO-gas-only;
         it must now run for manual-gas definitions too, since the per-definition
         `buildAndSignForDelivery` call that used to do this for manual-gas legs no longer runs).
       - For each surviving definition, branch ONLY on how to build+prepare its cmd, not on whether
         it participates in the simulate call at all (both do now):
         - AUTO-gas: `tx = buildTransaction(runtime, definition, signers, ceiling)` (ceiling-limited,
           UNSIGNED, exactly as today) — collect as `{ kind: "auto", index, definition, signers, tx }`.
         - Manual-gas: `tx = buildTransaction(runtime, definition, signers, undefined)` (the
           definition's OWN declared gas, no override — mirrors `buildAndSignTransaction`'s manual-gas
           branch exactly, which never passes a ceiling override either), THEN sign it for real
           immediately: `signed = await signTransaction(runtime, cachedResolver, signers, tx)` —
           collect as `{ kind: "manual", index, definition, signers, tx, signed }`. (Manual gas has
           nothing to recalibrate, so it signs once, up front — unlike AUTO-gas, which signs AFTER
           calibration below.)
       - Build ONE combined `cmds` array, one entry per surviving leg (both kinds, in the SAME order
         used to build the array — this order is also the LOCAL index space `simulateBatch`'s own
         result indices map onto, exactly as today's `byGlobalIndex`/position-in-`built` convention
         already works): AUTO-gas entries → `{ cmd: tx.cmd, hash: tx.hash, sigs: [] }` (unchanged from
         today — a sentinel, pre-signature gas probe); manual-gas entries → `{ cmd: tx.cmd, hash:
         tx.hash, sigs: (signed as { sigs?: unknown[] }).sigs ?? [] }` (the REAL signature array from
         the already-signed artifact — safe to send, since the node call underneath is
         `signatureVerification: false` regardless, per design.md's own verification against the real
         SDK; this is NOT a new verification-bypass, it's the same mode `dirtyRead` already used for
         this exact leg before this topic).
       - Call `client.simulateBatch(chainId, cmds)` ONCE for the combined array — same
         `!client.simulateBatch` degrade-to-per-leg-failure guard and same "the whole call threw"
         degrade-to-per-leg-failure guard as today, now applied to the COMBINED set (both kinds).
       - Process each surviving leg by its position in `cmds` (same `Map(simResults.map(r =>
         [r.index, r]))` lookup-by-local-index convention as today):
         - Shared across both kinds: the three non-success branches (`!result`, `result.response ===
           undefined`, `result.response.result.status !== "success"`) produce a `BuildAndSignFailure`
           with the EXACT SAME three messages already used today (reuse verbatim — do not reword).
         - AUTO-gas success: EXACTLY today's existing logic — read `gasUsed = result.response.gas ||
           0`, the `gasUsed > ceiling` refusal (same message), then calibrate via
           `calibrateAutoGas(runtime, tx, gasUsed, signers, ceiling)` — **except this task changes
           `calibrateAutoGas`'s own internal `declareGasLimit` call from `simIncludesSize: true` to
           `simIncludesSize: false`** (see step 4 below — this is a one-line change inside
           `calibrateAutoGas` itself, affecting BOTH callers; see why that's correct, not a mistake).
           Rebuild at the calibrated limit, sign via `signTransaction(runtime, cachedResolver,
           signers, tx)` (now using the cached resolver, not raw `ctx.resolver`/the group's own
           `resolver` — this is the ONLY behavior-relevant use of the cache for AUTO-gas legs, since
           AUTO-gas only ever signs once, after calibration).
         - Manual-gas success (`result.response.result.status === "success"`): no gas read, no
           calibration, no rebuild, no re-sign — the leg's ALREADY-SIGNED `signed` value from the
           prepare step above IS the final result. Derive `requestKey`/`networkId` from it using the
           EXACT SAME extraction logic the AUTO-gas branch (and `buildAndSignTransaction`) already
           use (`signedAny.hash`, parsing `signedAny.cmd` for `networkId`) — do not reimplement this
           differently; factor it into one small shared step both branches call, if that avoids
           duplicating the extraction logic a third time in this file.
         - Both kinds: `results[leg.index] = { ok: true, chainId, signed, requestKey, networkId,
           client }`; `if (requestKey) safeHook(onLegBuilt, leg.index);` — the EXACT SAME
           requestKey-truthy gate already applied to AUTO-gas legs (0.37.5's own review-found fix),
           now applied uniformly to manual-gas legs too.
         - Any unexpected throw for one leg (either kind) is caught and converted to a
           `BuildAndSignFailure` via `describeThrown(e, "submit")`, exactly as today — never aborts
           sibling legs' already-written results.

    4. **Fix `calibrateAutoGas`.** Change its one `declareGasLimit({ ..., simIncludesSize: true, ...
       })` call to `simIncludesSize: false`. Read `calibrateAutoGas`'s doc comment and EVERY call
       site first: it is currently called from TWO places — `buildAndSignTransaction`'s own
       single-leg AUTO-gas branch (where `gasUsed` comes from a GENUINE `client.preflightRead` call,
       `preflight: true`) and (after this task) `buildAndSignGroup` (where `gasUsed` now always comes
       from `simulateBatch`, which the real SDK/Pythia's own route both confirm runs at
       `preflight: false`). **This means `calibrateAutoGas` can no longer have ONE correct hardcoded
       value for both callers** — split it: keep `calibrateAutoGas`'s existing single-leg behavior
       UNCHANGED (still `simIncludesSize: true`, since `buildAndSignTransaction` still genuinely uses
       `preflightRead`), and give the NEW batched call site in `buildAndSignGroup` its OWN direct
       `declareGasLimit(...)` call (not routed through `calibrateAutoGas` at all) with
       `simIncludesSize: false` — i.e., `buildAndSignGroup` does NOT call `calibrateAutoGas` for its
       AUTO-gas legs; it calls `declareGasLimit` itself, inline, with the one flag flipped, reusing
       every other field (`cmdBytes`, `ed25519Signers`, `ceiling`, and the SAME `legacyLadder`
       callback `calibrateAutoGas` itself passes) — read `calibrateAutoGas`'s current body to copy
       its exact `declareGasLimit` call shape, just with the one flag changed and the result read as
       `.gasLimit`. Name this new direct call something like `calibrateBatchedAutoGas` (NOT-exported,
       same file) so its doc comment can explain the `simIncludesSize: false` reasoning without
       overloading `calibrateAutoGas`'s own doc comment with a caller-specific caveat.
       (Do NOT touch `buildAndSignTransaction`'s own call to `calibrateAutoGas` — it is correct as-is
       and must remain exactly as it is today.)

  - Tests (`executor.test.ts` — this will require updating several EXISTING tests in the
    `describe("buildAndSignBatchForDelivery", ...)` block, not just adding new ones, since the
    function's own behavior for manual-gas inputs is intentionally changing; read every existing
    test in this block first and update only the ones whose assertions describe the OLD
    per-definition-`buildAndSignForDelivery` manual-gas mechanism):
    - Update test (d) ("a MIXED batch of 2 AUTO-gas + 1 manual-gas definition..."): its current
      assertion that the manual-gas leg's result is IDENTICAL to calling `buildAndSignForDelivery`
      directly no longer holds as a MECHANISM claim (the manual leg now goes through
      `simulateBatch`, not `dirtyRead`) — rewrite its assertions to instead prove: (i) the manual-gas
      leg's `.signed` value is identical to what directly building+signing the same definition with
      the same mocked `universalSignTransaction` would produce (the SIGNING itself is unchanged, only
      how its correctness is checked changed); (ii) `client.simulateBatch` was called with ALL
      THREE cmds (2 auto + 1 manual) in ONE combined call, not two separate calls — this is the key
      new behavior this task introduces, and the test must assert `simulateBatch` was called exactly
      once with a `cmds` array of length 3, not twice; (iii) `client.dirtyRead` was NEVER called
      (proving the manual leg's old per-leg correctness-check mechanism was genuinely bypassed, not
      just that the new one "also" ran).
    - New case: a manual-gas-ONLY batch (no AUTO-gas legs at all) — asserts `client.simulateBatch`
      IS called (proving the manual-gas path alone now enters the batched flow, not just a mixed
      batch), `client.dirtyRead` is NEVER called, and a successful leg's `.signed` is the real signed
      artifact with its request key derived correctly.
    - New case: a manual-gas leg whose batched correctness check returns
      `response.result.status === "failure"` — asserts a `BuildAndSignFailure` with the SAME message
      `dirtyReadError` would produce for that raw result (construct the expected message the same way
      an existing AUTO-gas failure test already does, reusing `dirtyReadError` if it's exported/
      accessible to the test, or by matching the known message format).
    - New case: `resolver.getKeyPairByPublicKey` (the mocked `KeyResolver`'s method) is called at
      most ONCE for a shared public key across a batch of 3+ legs (mix of AUTO and manual gas) that
      all use the SAME signer — assert the mock's call count directly, not just the end result.
    - New case: the `simIncludesSize` fix — construct an AUTO-gas leg, mock `simulateBatch` to return
      a known `gas` figure, and assert the REBUILT/calibrated `gasLimit` used in the final signed
      transaction's `meta.gasLimit` (via this file's existing `builderCalls`/`setMeta` inspection
      convention, same as test (a)'s own `rebuildGasLimits` assertion) matches
      `declareGasLimit({ simulatedGas: gas, simIncludesSize: false, cmdBytes, ed25519Signers, ceiling
      }).gasLimit` computed directly in the test — NOT the `simIncludesSize: true` value (assert it
      does NOT equal that value too, so the test would fail if the flag flip were reverted).
  - done when: `npx vitest run src/server/executor.test.ts` passes, with every pre-existing test
    EITHER unmodified OR updated per the "Update test (d)" bullet above (and only that one requires
    a rewrite, not a mechanical signature change — document in the diff exactly why), plus all new
    cases; `npx tsc --noEmit` passes with zero errors.

## Wave 2 (depends on Wave 1)

- [x] T2: Update `submitBatchViaPythia`'s gating in `runs-driver.ts` — drop the "at least one
      AUTO-gas leg" requirement, since the batched path (after T1) now benefits an all-manual-gas
      or mixed claimed batch too.
  - files: `src/server/runs-driver.ts`, `src/server/runs-driver.test.ts`
  - What: read the CURRENT `useBatchedSim` computation in `submitBatchViaPythia` in full. Change:
    ```ts
    const useBatchedSim =
      claimed.length > 0 &&
      (ctx.config?.pythiaSimulateBatchGas ?? false) &&
      (await hasPythiaSimulateCapability(executorCtx, claimed[0]!.definition.config.chainId));
    ```
    — i.e., remove the `claimed.some((c) => c.definition.config.autoGasLimit)` conjunct entirely.
    Nothing else in this function changes — the branch that calls `buildAndSignBatchForDelivery`
    once vs. the per-leg `buildAndSignForDelivery` loop is otherwise untouched; T1 already made
    `buildAndSignBatchForDelivery` itself correct for an all-manual-gas input.
  - Tests (`runs-driver.test.ts`, extend the "Pythia-capable batch routing" describe block — read
    cases (a)-(u) first, in particular (m)-(q) and (r)-(u) from the two most recent topics):
    - New case: `pythiaSimulateBatchGas: true`, capability present, a batch of 3 MANUAL-gas legs
      (no AUTO-gas legs at all) — asserts `client.simulateBatch` IS called and `client.dirtyRead` is
      NEVER called, all 3 legs end up `submitted`. THIS is the test that proves the fix actually
      closes the gap the whole handoff was about — a pre-fix run of this exact test (gating still
      requiring an AUTO-gas leg) would show `client.dirtyRead` called 3 times and `simulateBatch`
      never called; confirm this via a revert-and-reproduce check before finalizing (temporarily
      restore the old `.some(autoGasLimit)` conjunct, confirm this NEW test fails for the right
      reason, then restore the fix).
    - Confirm existing case (o) (`pythiaSimulateBatchGas: false`/unset, AUTO-gas legs, capability
      present — asserts the per-leg `preflightRead` path, batched path never entered) still passes
      UNMODIFIED — the flag-off path is untouched by this change, only the flag-ON gating condition
      changed.
    - Confirm existing case (n) (`pythiaSimulateBatchGas: true`, ONLY manual-gas legs — the
      PRE-EXISTING test from the `pythia-simulate-batch-gas` topic, which asserted the batched path
      was correctly SKIPPED for an all-manual-gas batch) now describes behavior that is INTENTIONALLY
      CHANGING — this task must UPDATE that test's assertions (not delete it) to match the new,
      correct behavior: `client.simulateBatch` is NOW called (not skipped), `client.dirtyRead` is NOT
      called. Document in the diff that this is a deliberate, expected behavior change from this
      topic, not a regression — cross-reference `docs/work/pythia-manual-gas-batching/design.md`.
  - done when: `npx vitest run src/server/runs-driver.test.ts` passes with every pre-existing test
    either unmodified or updated per the "case (n)" bullet above (document which), plus the new
    manual-gas-only case; `npx tsc --noEmit` passes with zero errors.

## Final verification (after both waves land)

Full suite (`npx vitest run`, no path filter) green, run TWICE for stability; `npm run build`
succeeds; `git diff --stat` confirms only the files named across T1-T2 (plus this topic's own
`docs/work/pythia-manual-gas-batching/` doc files) changed.
