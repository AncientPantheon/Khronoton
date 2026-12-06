# Single-tx-first headroom guard + ceiling-resolution-never-throws — Design

Handoff: `IgnisDistributor` (`try_single_tx_first=1`, no `server_resolver`,
`autoGasLimit=true`, chain 0) fired as a SINGLE tx and reverted —
`"Gas limit \"2000000\"exceeded: 2000115"` — instead of fanning into its
12-step chain. `OuroMinterStageTwo` (same flags) fans correctly.

## Fix 1 — the headroom guard (commit `612c1ad`, validated and kept)

`attemptSingleTxFirst`'s only fan trigger was a STRICT over-ceiling breach on
the `/local` probe. `OuroMinterStageTwo`'s full-flow needs WAY more than the
ceiling on fan days (strict refusal catches it) and is comfortably under on
light days — never on the boundary. `IgnisDistributor`'s full-flow sits
EXACTLY on the ceiling: the probe metered just under (fits → fire single),
the mine metered just over (2,000,115) and reverted. Zero safety margin.

Fixed: after a successful simulate, fan when `gasUsed` exceeds the more
conservative of `maxSimulatedGasFor(ceiling)` (the drift-RESERVING variant —
ceiling minus size, overhead, and the FULL ~0.5% size-drift reserve, since
there's no real measurement yet to narrow it further — deliberately NOT the
tighter `maxSimulatedGasAtLimit` the server-resolver guard uses, which trusts
a measured probe as exact) and `ceiling * 0.975` (an extra ~2.5% cushion for
STATE drift the size model alone doesn't capture). Effective guard at today's
2,000,000 ceiling: `min(1,989,402, 1,950,000) = 1,950,000`. A
`config.singleTxGasGuard` override wins first, same precedent as
`config.autoGasCeiling`.

This session independently re-verified the arithmetic from
`pure/gas-declaration.ts`'s actual current constants (not trusted from the
originating commit, which was authored on a box that couldn't run the test
suite at all — a Windows/SMB share couldn't load native bindings) and ran
the tests for the first time: 13 pass, `tsc --noEmit` clean.

## Fix 2 — the guard's own ceiling resolution could throw out of two
"never throws" paths

Investigating `612c1ad` surfaced a second, more serious finding:
`attemptSingleTxFirst`'s headroom guard resolves the ceiling via
`resolveCeiling` (shared with `resolvers.ts`'s PRE-EXISTING single-tx
server-resolver guard, `resolveSingleTxGasGuard`) — which can make a LIVE
chain read (`client.getBlockGasLimit()`). Neither call site wrapped this in
a `try`/`catch`. A real adapter's live read failing (node down, RPC error,
timeout) propagates straight out of both `attemptSingleTxFirst` and
`fireWithServerResolver`/`fireByServerResolver` — both of which are
documented to NEVER throw (`fireByServerResolver`'s own module doc: "the
fire dispatcher NEVER throws — the tick reads `result.ok`").

**Why this is worse for a one-time row than it looks:** `tick.ts`'s
`codexCronotonTickOnce` calls `claimDueCodexCronoton` BEFORE
`attemptSingleTxFirst` — already advancing/clearing `next_fire_at` for the
row. An escaped throw lands in the outer per-row `catch`
("Orchestration error... The claim already advanced/cleared next_fire_at, so
this row will NOT re-arm") — for a ONE-TIME single-tx-first row, that
PERMANENTLY ORPHANS it: no fire record, no terminal intent, the schedule
never re-arms, the row never gets another chance.

**Root-cause fix, not just per-call-site patches:** traced the actual
contract violation to `resolveCeiling` itself (`executor.ts`). Its own doc
comment claimed "Never throws — `getBlockGasLimit` failures are absorbed by
the adapter itself," and `ChainClient.getBlockGasLimit`'s own seam-level doc
comment (`seams.ts`) explicitly promises "the executor falls back to
`Config.autoGasCeiling`/`AUTO_GAS_CEILING` on ANY FAILURE OR ABSENCE" — but
the actual code only handled "resolved to an insane value" (NaN/0/negative),
never "the call itself rejected." Fixed `resolveCeiling` at the source:
wrapped `await client.getBlockGasLimit?.()` in its own `try`/`catch`, falling
back to `AUTO_GAS_CEILING` on a reject exactly like it already did for an
absent method or an out-of-range value. This is UNIVERSAL — it benefits
every caller of `resolveCeiling` (every `simulate`/`fire`/`submit` call
across the whole engine, not just single-tx-first), so a transient hiccup
now degrades all the way through to a NORMAL, SUCCESSFUL fire using the
known-good static default — strictly better than either throwing or
needlessly fanning a tx that would have fit fine under the real ceiling.

A sibling, ALREADY-UNCOMMITTED fix found mid-flight in the working tree
(same contributor, a `try`/`catch` around `resolvers.ts`'s own
`resolveSingleTxGasGuard` call) targeted this same bug from the call-site
side. Once the root-cause `resolveCeiling` fix landed, its own two new
tests broke — they assumed a rejecting `getBlockGasLimit` would still reach
`resolvers.ts`'s own `try`/`catch`, but it's now absorbed one layer down, so
the fire proceeds and SUCCEEDS instead of postponing. Rewrote them: one now
proves exactly that (the hiccup degrades to a successful fire, not a
postpone); a second instead makes `runtime.createClient` throw
SYNCHRONOUSLY — a genuinely different failure mode the root fix does NOT
cover (that call happens *before* `resolveCeiling` is ever reached) — to
keep real coverage of `resolvers.ts`'s own `try`/`catch` for the failure it
actually still guards against.

## Review finding: the identical gap existed in `single-tx.ts` too

A full-bundle nectar review (proportionate to real on-chain financial
behavior) caught a HIGH: `single-tx.ts`'s own new headroom-guard code calls
`ctx.runtime.createClient(ctx.runtime.getPactUrl(chainId))` BEFORE
`resolveCeiling` is ever reached — the identical synchronous-throw gap
`resolvers.ts`'s sibling fix was written specifically to close, one call
site over, with no `try`/`catch` and no test coverage. The real production
adapter (`src/blockchain/stoachain.ts`) is a thin synchronous wrapper with no
internal try/catch of its own, so this was not theoretical. Fixed: wrapped
the `createClient`/`getPactUrl`/`resolveCeiling`/guard-computation sequence
in its own `try`/`catch`, degrading to the same `{fired:false}` fan-through
outcome as the strict-ceiling-refusal branch on any throw — the conservative
choice (when the guard can't be verified, never risk firing something that
might revert). New regression test: a throwing `createClient`, isolated from
the initial simulate's OWN (unrelated) `createClient` call by having the
mock succeed on its first invocation and throw only on the second.

Also closed in the same pass: a LOW doc-accuracy fix (`resolveCeiling`'s own
doc comment had incorrectly credited `dirtyReadPlan` as a beneficiary of
this fix; it deliberately never calls `resolveCeiling` at all — its read
ceiling is a fixed constant, by design, per its own doc comment) and a
one-line tweak to `single-tx.ts`'s module-level decision-shape bullet (which
previously overclaimed "fits under the gas ceiling → fire," omitting the new
necessary headroom-guard condition in between).

## Review

Two nectar passes. First (the original `612c1ad` validation): independently
re-verified the gas-declaration arithmetic, confirmed `maxSimulatedGasFor` is
an already-established, already-tested primitive (also used in
`pure/split-plan.ts`), confirmed the 3 original tests are non-vacuous, traced
`tick.ts`'s actual claim-before-fire ordering directly rather than trusting
the report, and raised the open question (resolved by this fix) about
whether the computed guard could be practically dead code behind
`config.singleTxGasGuard` in the real tick path. Second (full-bundle,
post-root-cause-fix): re-derived all arithmetic independently a second time,
confirmed `resolveCeiling`'s new `try`/`catch` is correctly scoped (catches
only the `getBlockGasLimit` call, nothing else in the function), confirmed
`runSimulate` calls `resolveCeiling` unconditionally for both AUTO and
MANUAL gas, confirmed the rewritten `resolvers.test.ts` tests are genuinely
non-vacuous (verified real JS async-throw-to-rejection semantics by hand,
not assumed), confirmed `maxSimulatedGasFor`/`maxSimulatedGasAtLimit` are
pure arithmetic that cannot throw, and confirmed `dirtyReadPlan` is
genuinely unaffected (it never calls `resolveCeiling`) — then caught the
HIGH finding above, fixed before shipping.

Full suite 1699/1699, stable across repeat runs. `tsc`/build clean.
