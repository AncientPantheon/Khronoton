## Wave 1

- [x] T1: Add the `simulateBatch` seam surface — the `ChainClient` interface member and the
      `Config.pythiaSimulateBatchGas` kill-switch field — to `seams.ts`. No implementation of the
      method itself in this task (that's T2); this task is purely the type/interface/config surface
      everything else builds on. (Concurrency tuning for `simulateBatch`'s own internal chunk
      dispatch lives in `PythiaConfig`, added in T2, NOT here — see design.md's "Gate" section for
      why the on/off kill switch and the concurrency knob live in two different places.)
  - files: `src/server/seams.ts`, `src/server/seams.test.ts`
  - What: read `seams.ts`'s existing `ChainClient` interface in full (especially `broadcast?`/
    `appendToBatch?`'s doc comments, immediately above `submit`/`listen` at the bottom of the
    interface) and the `Config` interface (around `pythiaBroadcastMaxLegs?`/`pythiaMaxBatchItems?`)
    before writing anything, so the new additions match their exact doc-comment style (cross-
    reference `docs/work/pythia-simulate-batch-gas/design.md`, name the handoff, explain the
    no-silent-degradation contract where relevant).
    1. Add `simulateBatch?(chainId: string, cmds: Array<{ cmd: string; hash: string; sigs?: unknown[] }>): Promise<Array<{ index: number; response?: DirtyReadResult; error?: string }>>;`
       to the `ChainClient` interface, placed directly after `getBatchStatus?` and before `submit`.
       Doc comment must state: this is `POST /stoachain/simulate-batch` (Pythia v3.5.1), batches up
       to 250 `/local` gas simulations server-side; a present `.response` on a given index is
       structurally the same shape as this file's own `DirtyReadResult`; an `.error` (or an absent
       `.response`) on a given index means that ONE command's simulation dial failed and carries no
       usable gas figure — the caller must never adopt a gas reading from an index lacking a
       `.response` whose `.result.status === "success"`. Same no-silent-degradation rule as
       `broadcast`/`appendToBatch`: the METHOD throws on a non-2xx/network failure at the Pythia-
       request level itself; a per-command dial failure inside an otherwise-200 response is a normal
       result entry, not a thrown error.
    2. Add one new optional `Config` field, placed directly after `pythiaMaxBatchItems?: number;`:
       `pythiaSimulateBatchGas?: boolean;` (doc comment: see design doc's "Gate" section — an
       explicit, independent kill switch for the batched-gas-sizing path described there; default
       falsy/off; deliberately separate from capability detection, so a host can disable JUST this
       path via a config flip without touching its `withPythiaBatching` wiring or its version pin).
  - Tests: `seams.test.ts` — read its existing tests first to confirm whether sibling fields like
    `pythiaBroadcastMaxLegs`/`pythiaMaxBatchItems` have any dedicated shape test on the `Config`
    interface itself (per the chunking-sizing-v2 topic's own prior finding, a bare interface field
    with no associated exported constant typically has none). If no such precedent exists for a
    plain optional `Config` field, no new test is required here — this is a pure type addition with
    no runtime logic of its own, and T3/T4 exercise the field's actual use.
  - done when: `npx vitest run src/server/seams.test.ts` passes with every pre-existing test
    unmodified; `npx tsc --noEmit` passes with zero errors (confirms the new `ChainClient`/`Config`
    members are well-formed TypeScript even with nothing yet implementing or consuming them).

## Wave 2 (depends on Wave 1)

- [x] T2: Implement `simulateBatch` on `withPythiaBatching`, built on the existing `pythiaRequest`
      helper, with its own chunking (≤250 cmds, matching Pythia's real hard cap) and a
      value-returning sibling to `appendChunkWithRetry`'s 413-halving/5xx-retry semantics.
  - files: `src/blockchain/pythia.ts`, `src/blockchain/pythia.test.ts`
  - What: read `pythiaRequest`, `chunkPairs`, `appendChunkWithRetry`, and the `appendToBatch`/
    `broadcast` implementations inside `withPythiaBatching` in full before writing anything — every
    piece below composes with what already exists.
    1. Add two new fields to `PythiaConfig`, directly below the existing `maxChunkBytes?: number;`:
       `simulateChunkSize?: number;` (doc comment matching `chunkSize`'s own style exactly: default
       `250` — Pythia's real hard per-request cap for `/stoachain/simulate-batch` specifically
       (confirmed against Pythia's own route source, `MAX_SIMULATE_CMDS` in
       `constructors/Pythia/apps/pythia/src/routes/simulateBatch.ts`), distinct from `chunkSize`'s
       own default of 1000 (that one bounds `/stoachain/batch/<id>/append`, a different route with a
       different cap) — `maxChunkBytes` itself is SHARED with `appendToBatch`'s own config field,
       since Pythia's body ceiling for `simulate-batch` is the same 4 MiB; do not add a second
       byte-budget field) and `simulateConcurrency?: number;` (doc comment: how many
       `simulate-batch` chunk requests this method dispatches at once via `runWithBoundedConcurrency`
       — default `4`, kept modest because each request can itself be up to 4 MiB and Pythia already
       fans each one out to up to 16 concurrent node dials server-side; this is a client-adapter
       tuning knob, not a server-side `Config` field, because the concurrent dispatch it bounds is
       entirely internal to this one method).
    2. Add a new, NOT-exported helper `async function simulateChunkWithRetry(cmds: unknown[], send: (cmds: unknown[]) => Promise<unknown>): Promise<unknown>`
       — or, if cleaner given the different return shape, generalize `appendChunkWithRetry` itself
       into a shared helper both call. Either approach must preserve `appendChunkWithRetry`'s EXACT
       existing semantics unchanged for `appendToBatch`'s own call site (same halve-on-413 recursion,
       same `APPEND_CHUNK_MAX_ATTEMPTS`/`APPEND_CHUNK_RETRY_DELAY_MS` bounded 5xx/network retry, same
       "a chunk of 1 cmd that still 413s rethrows the original `PythiaHttpError` unchanged" terminal
       case) — if generalizing, re-run ALL of `appendChunkWithRetry`'s existing tests unmodified to
       prove this. The new chunk-retry path differs from `appendChunkWithRetry` only in that `send`
       returns a value (the chunk's slice of simulate results) that must be returned, not discarded.
    3. Implement `simulateBatch: async (chainId, cmds) => { ... }` inside `withPythiaBatching`'s
       `createClient` override, placed directly after `getBatchStatus` and before the closing
       `};`/`}` of the returned client object. Must: NOT call `validateReferenceTags`/`validateLegTtl`
       (those validate a SIGNED delivery envelope's `referenceTags`/`meta.ttl` — `simulate-batch`'s
       `cmds` are pre-signature gas probes with no `referenceTags` concept and a `meta.ttl` that may
       still be a sentinel/unsized value at this stage; calling either here would be validating the
       wrong thing against the wrong contract). Chunk `cmds` via `chunkPairs(cmds, undefined, { chunkSize: config.simulateChunkSize ?? 250, maxChunkBytes: config.maxChunkBytes ?? 4 * 1024 * 1024, measureBytes: (cmd) => new TextEncoder().encode(JSON.stringify(cmd)).length })`
       (passing `undefined` for `referenceTags` — `chunkPairs` already supports this per its existing
       signature). For each chunk, `send` posts `{ chainId, cmds: chunk.cmds }` to
       `` `${config.baseUrl}/stoachain/simulate-batch` `` via
       `pythiaRequest("POST", ..., "simulateBatch", config, keyHolder)`, and the response's
       `.results` array (cast to `Array<{ index: number; response?: DirtyReadResult; error?: string }>`)
       is that chunk's return value from the retry helper. Dispatch the chunks (not sequentially like
       `appendToBatch` — there is no append-order/server-side-state dependency for a stateless
       simulate call) via `runWithBoundedConcurrency(chunks, Math.max(1, config.simulateConcurrency ?? 4), (chunk) => simulateChunkWithRetry(...))`,
       importing `runWithBoundedConcurrency` from `../server/pure/bounded-concurrency.js` (an
       already-established precedent — this file already imports `CHAINWEB_MAX_TTL_SECONDS` from
       `../server/pure/fanout-ttl.js`, so a `blockchain/` adapter importing a `server/pure/` helper is
       not a new pattern). After all chunks resolve, re-index each chunk's LOCAL `index` fields
       (0-based within that chunk) back to GLOBAL indices into the original `cmds` array before
       returning — mirroring `appendToBatch`'s existing `chunkStart`-offset bookkeeping for
       `referenceTags` slicing, applied here to result indices instead.
  - Tests (new `describe("simulateBatch", ...)` block in `pythia.test.ts`, placed after the existing
    `describe("getBatchStatus", ...)` block, reusing this file's existing `fetchMock`/realistic-
    envelope conventions):
    (a) a single chunk of 3 cmds, all three succeed with a `"success"` status and distinct `.gas`
    values — asserts the returned array has exactly 3 entries, each `.response.gas` matching the
    mocked value, in the SAME order as the input `cmds`;
    (b) one cmd among the three reports `response.result.status === "failure"` — asserts that entry's
    `.response` is still returned as-is (this function does NOT filter/interpret success — that's
    T3's job) with the raw failure status intact, and the other two entries are unaffected;
    (c) one cmd among the three comes back as `{ index, error: "..." }` with no `.response` at all
    (a per-command dial failure) — asserts that entry has `.error` set and no `.response` key,
    others unaffected;
    (d) more than `simulateChunkSize` cmds (e.g. 3 cmds with `simulateChunkSize: 2` override) split
    into two requests — asserts `fetchMock` was called exactly twice, with the right cmds in each
    body, and the merged/re-indexed result array has the right GLOBAL index on every entry (not each
    chunk's own local 0-based index repeating);
    (e) both chunks dispatch CONCURRENTLY, not sequentially — assert via a mock that resolves chunk 2
    before chunk 1 finishes (e.g. chunk 1's fetch mock is a never-resolving promise until a flag
    flips, chunk 2's resolves immediately) that chunk 2's request was still sent without waiting on
    chunk 1;
    (f) a chunk whose request 413s once then succeeds on the halved retry — same `appendChunkWithRetry`-
    style proof already established for `appendToBatch`'s own tests, applied to `simulateBatch`: exact
    call count, no cmd lost/duplicated across the halves;
    (g) `simulateBatch` is gated by `x-pythia-key` and self-heals on the documented 401 body exactly
    like `broadcast`/`appendToBatch` — reuse this file's existing 401-self-heal test style, retargeted
    at `simulateBatch`;
    (h) `simulateBatch` does NOT call `validateReferenceTags`/`validateLegTtl` — a cmd whose `meta.ttl`
    would fail `validateLegTtl` (e.g. a string `"3600"`) is sent through unmodified rather than
    throwing, proving the two validators genuinely are not invoked on this path.
  - done when: `npx vitest run src/blockchain/pythia.test.ts` passes with every pre-existing test
    either unmodified or updated only where a shared helper's generalization mechanically forces it
    (document any such update in the diff), plus all new cases (a)-(h); `npx tsc --noEmit` passes
    with zero errors.

- [x] T3: Add `hasPythiaSimulateCapability` and `buildAndSignBatchForDelivery` to `executor.ts` — the
      batched AUTO-gas build/sign path that adopts gas only from a `"success"` simulate result,
      fails any other outcome for that one leg alone, then rebuilds+resigns exactly like today's
      single-leg AUTO-gas path. Manual-gas legs in the same input array go through the existing,
      UNCHANGED per-leg path.
  - files: `src/server/executor.ts`, `src/server/executor.test.ts`
  - What: read `buildAndSignTransaction`, `buildAndSignForDelivery`, `hasPythiaBatchCapability`,
    `resolveCeiling`, `calibrateAutoGas`, `buildTransaction`, and `signTransaction` in full before
    writing anything — this task recombines these exact existing pieces, it does not reinvent any of
    them. (This task does NOT use `runWithBoundedConcurrency` itself — T2's `simulateBatch` already
    owns its own internal chunking/concurrency; this task calls `client.simulateBatch!(...)` once per
    chainId group and lets T2 handle the rest.)
    1. `export async function hasPythiaSimulateCapability(ctx: ExecutorCtx, chainId: string): Promise<boolean>`
       — placed directly after `hasPythiaBatchCapability`, identical shape/doc-comment style:
       `typeof client.simulateBatch === "function"`. Never throws, no network call, mirrors
       `hasPythiaBatchCapability` exactly otherwise.
    2. `export async function buildAndSignBatchForDelivery(definitions: CodexTxDefinition[], ctx: ExecutorCtx): Promise<Array<BuildAndSignResult | BuildAndSignFailure>>`
       — placed directly after `buildAndSignForDelivery`. Returns exactly one result per input
       `definitions` entry, IN THE SAME ORDER, in the exact same `BuildAndSignResult |
       BuildAndSignFailure` union `buildAndSignForDelivery` already returns (so T4's caller can treat
       this function's output as a drop-in replacement for calling `buildAndSignForDelivery` once per
       definition). Steps:
       - Partition `definitions` by `definition.config.autoGasLimit`: manual-gas entries are handled
         by calling the EXISTING `buildAndSignForDelivery(definition, ctx)` one at a time, completely
         unchanged — this task must not alter that function or its behavior in any way.
       - Group the AUTO-gas entries by `definition.config.chainId` (in practice always one group,
         since this function's only caller — T4's `submitBatchViaPythia` wiring — only ever calls it
         with a single chain's survivors already confirmed Pythia-batch-capable; implemented
         per-group anyway rather than assuming a single chain, so the function's own contract doesn't
         silently depend on its one caller's invariant).
       - For each chainId group: resolve `signers = effectiveSigners(definition, runtime.namespace)`
         per definition (same zero-signers-is-a-failure check `buildAndSignTransaction` already makes
         — a definition with zero signers in this group becomes a `BuildAndSignFailure` for that ONE
         definition, same error message `buildAndSignForDelivery` already uses, and is excluded from
         the group's simulate batch rather than aborting the whole group); create ONE
         `client = runtime.createClient(runtime.getPactUrl(chainId))` and ONE
         `ceiling = await resolveCeiling(ctx.config?.autoGasCeiling, client, chainId)` for the whole
         group (not per-definition — this is the whole point of batching); if `!client.simulateBatch`,
         every definition in this group becomes a `BuildAndSignFailure` with a clear message ("Pythia
         simulateBatch capability missing from the resolved client") — this should be unreachable in
         practice given T4 only calls this function after confirming capability, but must degrade to
         a clear per-leg failure rather than throwing, matching this file's F-002 "never throws"
         posture everywhere else.
       - Build each surviving definition's UNSIGNED `tx = buildTransaction(runtime, definition, signers, ceiling)`
         (ceiling-limited, exactly like `buildAndSignTransaction`'s own AUTO-gas branch) — collect
         `{ definition, signers, tx }` per surviving entry, preserving original input order/index.
       - Build this group's cmds as `{ cmd: tx.cmd, hash: tx.hash, sigs: [] }` envelopes (one per
         surviving entry, in order) and call `client.simulateBatch!(chainId, cmds)` ONCE for the
         whole group — T2's `simulateBatch` already owns its own internal 250-cap chunking and
         bounded-concurrent dispatch (`PythiaConfig.simulateChunkSize`/`simulateConcurrency`), so this
         function does not re-chunk or re-bound anything itself; a single call per chainId group is
         both the simplest and the only-necessary shape here, since `runWithBoundedConcurrency` does
         not need to appear in this function at all — it's T2's responsibility, not this one's. (This
         function does NOT import or use `runWithBoundedConcurrency` — that name belongs to T2's own
         implementation only.)
       - For each surviving entry, read its result by GLOBAL index from `simulateBatch`'s returned
         array. Adopt `gasUsed = result.response!.gas || 0` ONLY when `result.response !== undefined
         AND result.response.result.status === "success"`. Every other case (`result.error` present,
         `result.response` absent, or `result.response.result.status !== "success"`) is a
         `BuildAndSignFailure` for that ONE definition alone — error message must distinguish the
         three cases for a clear audit trail (e.g. "Pythia simulate-batch dial failed: <error>" /
         "Pythia simulate-batch returned no result for this leg" / the existing
         `dirtyReadError(result.response!.result)`-derived message for a genuine `"failure"` status,
         reusing the EXISTING `dirtyReadError` helper for that last case so the error text matches
         what a live `preflightRead` failure would have produced).
       - For each entry whose gas WAS adopted: apply the EXISTING unmineable-gas refusal
         (`gasUsed > ceiling` → `BuildAndSignFailure` with the exact same message
         `buildAndSignTransaction` already uses) — then, if not refused,
         `calibratedGasLimit = calibrateAutoGas(runtime, tx, gasUsed, signers, ceiling)`, rebuild
         `tx = buildTransaction(runtime, definition, signers, calibratedGasLimit)`, sign
         `signed = await signTransaction(runtime, ctx.resolver, signers, tx)` — this is the EXACT
         existing calibration sequence from `buildAndSignTransaction`'s AUTO-gas branch, reused
         verbatim (extract it into a small shared helper if that avoids copy-pasting the block, but do
         not alter its logic).
       - Derive `requestKey`/`networkId` from `signed` using the SAME logic
         `buildAndSignTransaction` already uses (`signedAny.hash`, parsing `signedAny.cmd` for
         `networkId`) — do not reimplement this differently.
       - Any unexpected throw anywhere in this function's per-definition work (e.g. `signTransaction`
         rejecting) is caught per-definition and converted to a `BuildAndSignFailure` with
         `describeThrown(e, "submit")`, exactly like `buildAndSignForDelivery`'s own outer try/catch
         — one definition's unexpected failure must never abort its siblings' already-computed
         results.
  - Tests (new `describe("buildAndSignBatchForDelivery", ...)` and
    `describe("hasPythiaSimulateCapability", ...)` blocks in `executor.test.ts`, following this
    file's existing mock-`ChainClient`/`ChainRuntime` conventions for `buildAndSignForDelivery`'s own
    tests):
    (a) a batch of 3 AUTO-gas definitions, `simulateBatch` mock returns `"success"` + distinct `.gas`
    for all three — asserts 3 `BuildAndSignResult`s, each `.signed` built at ITS OWN calibrated gas
    (not all sharing one value), and `client.simulateBatch` was called exactly ONCE (or however many
    times this task's chosen chunking strategy implies for 3 cmds — assert the EXACT count, not
    "at least once");
    (b) one of three reports `response.result.status === "failure"` — asserts exactly 2
    `BuildAndSignResult`s succeed and the third is a `BuildAndSignFailure` whose message matches what
    `dirtyReadError` would have produced for that same raw result, with the two successes' own
    `.signed` values unaffected by the third's failure;
    (c) one of three comes back as `{ index, error }` with no `.response` — asserts that one becomes
    a `BuildAndSignFailure` naming the dial error, the other two succeed;
    (d) a MIXED batch of 2 AUTO-gas + 1 manual-gas definition — asserts the manual-gas definition's
    result is IDENTICAL (same `.signed`/`.requestKey`) to calling `buildAndSignForDelivery` on it
    directly with the same mocked `client.dirtyRead`, and that `client.simulateBatch` was called with
    ONLY the 2 AUTO-gas cmds, never the manual-gas one;
    (e) an AUTO-gas definition whose adopted gas exceeds the resolved ceiling — asserts a
    `BuildAndSignFailure` with the exact existing "needs X gas, over the block limit of Y" message,
    never a signed result;
    (f) a definition with zero signers inside an otherwise-successful batch — asserts that one
    definition fails with the existing "at least one signer is required" message, the others in the
    same batch still succeed;
    (g) `hasPythiaSimulateCapability` returns `true` for a mock client exposing `simulateBatch` and
    `false` for one that doesn't, mirroring `hasPythiaBatchCapability`'s own existing test pair
    exactly;
    (h) `client.simulateBatch` absent entirely (capability check would have said `false`, but this
    function is called anyway, e.g. by a future caller that skipped the check) — asserts every
    AUTO-gas definition in the group becomes a `BuildAndSignFailure` naming the missing capability,
    never a throw out of the function itself.
  - done when: `npx vitest run src/server/executor.test.ts` passes with every pre-existing test
    unmodified plus all new cases (a)-(h); `npx tsc --noEmit` passes with zero errors.

## Wave 3 (depends on Wave 2)

- [x] T4: Wire `buildAndSignBatchForDelivery` into `submitBatchViaPythia` — used only when
      `Config.pythiaSimulateBatchGas` is true AND the resolved client is simulate-capable AND the
      claimed batch contains at least one AUTO-gas leg; otherwise `submitBatchViaPythia` must behave
      BYTE-IDENTICALLY to today (same per-leg `buildAndSignForDelivery` loop).
  - files: `src/server/runs-driver.ts`, `src/server/runs-driver.test.ts`
  - What: read `submitBatchViaPythia` in full (the claim loop, the `survivors` bookkeeping, and both
    delivery phases below it) before changing anything — this task only touches HOW each claimed
    leg's `built`/`survivor`-or-`failure` outcome is produced; everything from `if (survivors.length
    === 0) return false;` onward must be reachable completely unchanged, reading from whichever
    source produced those outcomes.
    1. Restructure the existing claim loop (today: for each action in `batch`, claim the leg then
       immediately call `buildAndSignForDelivery` on it inline) into two passes: PASS 1 claims every
       leg and parses its stored definition exactly as today (same `claimLegForSubmit`/
       `parseLegDefinition` calls, same "lost the race"/parse-failure handling — a parse failure still
       releases that leg's claim and audits immediately, unchanged), collecting an array of
       `{ leg, definition }` for every successfully-claimed-and-parsed leg. A leg that fails to claim
       or fails to parse is handled exactly as it is today (released, audited, excluded) — this task
       must not change those two failure paths at all.
    2. Introduce a new local `const executorCtx: ExecutorCtx = { runtime: ctx.runtime, resolver: ctx.resolver, config: ctx.config };`
       right before PASS 1 — today's code constructs this object INLINE at the
       `buildAndSignForDelivery(definition, { runtime: ctx.runtime, resolver: ctx.resolver, config:
       ctx.config })` call site rather than naming it; naming it here is required because both the
       capability check below and both PASS 2 branches now need the same object, where before only
       one inline call site did. Then resolve whether to use the batched path:
       `const useBatchedSim = (ctx.config?.pythiaSimulateBatchGas ?? false) && claimed.some(c => c.definition.config.autoGasLimit) && await hasPythiaSimulateCapability(executorCtx, claimed[0]!.definition.config.chainId);`
       (guard the `.some`/capability check against an empty `claimed` array — if nothing survived
       claiming, skip straight to the existing `if (survivors.length === 0) return false;` with an
       empty survivors array, same as today's behavior when every leg loses its claim race).
    3. PASS 2: if `useBatchedSim`, call
       `const built = await buildAndSignBatchForDelivery(claimed.map(c => c.definition), executorCtx);`
       ONCE, producing one result per `claimed` entry in the same order; else, call
       `buildAndSignForDelivery(definition, executorCtx)` per claimed leg in a loop, EXACTLY as today
       (this branch's behavior must be the literal pre-existing code, not a reimplementation of it —
       copy it forward unchanged into the `else` branch of this new structure). For EITHER branch,
       the resulting per-leg outcome then feeds into the EXISTING unchanged logic that currently
       follows the inline `buildAndSignForDelivery` call: a failed/no-request-key result releases the
       claim and audits `submitFailed` (same message format), a successful one pushes onto
       `survivors` with the same fields (`legId`, `legIndex`, `cmd: built.signed`, `requestKey`,
       `chainId`, `client`, `referenceTag`) — this logic must not be duplicated between the two
       branches; factor it into one per-leg step applied after either branch produces its outcome
       array.
    4. Everything from `if (survivors.length === 0) return false;` through the end of the function
       (the `PYTHIA_MAX_BATCH_ITEMS` refusal, PHASE 1 delivery, PHASE 2 bookkeeping) is untouched by
       this task — confirm this by diff inspection before finishing (no lines in that region should
       appear in the diff).
  - Tests (extend the existing "driveRunOnce — Pythia-capable batch routing" describe block in
    `runs-driver.test.ts`, reading cases (a)-(l) first to match fixture/mock style exactly — in
    particular how `client.preflightRead`/`client.dirtyRead`/`client.broadcast`/`openBatch` are
    mocked today for an AUTO-gas vs manual-gas leg):
    (m) `pythiaSimulateBatchGas: true`, client exposes `simulateBatch`, a batch of 3 AUTO-gas legs —
    asserts `client.preflightRead` is NEVER called (proving the old per-leg path was genuinely
    bypassed, not just that the new path also ran), `client.simulateBatch` IS called, and all 3 legs
    end up `submitted` with distinct signed gas limits reflected in their stored `definition_json`/
    whatever field already lets existing tests in this file assert the delivered gas value (reuse
    whatever assertion style prior AUTO-gas tests in this describe block already use for this);
    (n) `pythiaSimulateBatchGas: true` but the batch has ONLY manual-gas legs — asserts
    `client.simulateBatch` is NEVER called and `client.dirtyRead` IS called per leg, proving the
    batched path is correctly skipped when there's nothing AUTO-gas in the batch even with the flag
    on;
    (o) `pythiaSimulateBatchGas: false` (or unset) with a batch of AUTO-gas legs and a client that
    DOES expose `simulateBatch` — asserts `client.simulateBatch` is NEVER called and
    `client.preflightRead` IS called per leg, exactly as before this topic — THIS is the test that
    would fail if the flag-off path were accidentally bypassed or the branch condition inverted, not
    merely a test that the flag-on path "also" works;
    (p) `pythiaSimulateBatchGas: true` but `client.simulateBatch` is absent (capability missing) —
    asserts identical behavior to (o) (falls back to the existing per-leg `preflightRead` path), since
    the capability check must gate this independently of the config flag;
    (q) one leg in an otherwise-AUTO-gas batch fails its simulate result (`status: "failure"`) —
    asserts that ONE leg's claim is released and audited (same `submit_failed` action name/shape this
    file's other failure-path tests already assert on) while its siblings still end up `submitted`,
    proving the batched path's per-leg failure isolation survives the wiring into this function, not
    just inside `buildAndSignBatchForDelivery`'s own unit tests.
  - done when: `npx vitest run src/server/runs-driver.test.ts` passes with every pre-existing test
    (a)-(l) UNMODIFIED, plus new cases (m)-(q); `npx tsc --noEmit` passes with zero errors.

## Final verification (after all waves land)

Full suite (`npx vitest run`, no path filter) green, run TWICE for stability; `npm run build`
succeeds; `git diff --stat` confirms only the files named across T1-T4 (plus this topic's own
`docs/work/pythia-simulate-batch-gas/` doc files) changed.
