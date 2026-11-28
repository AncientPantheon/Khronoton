# AQP planners: route through Talos + stop paying gas for pure reads — Design

Handoff (hub, measured on a live 13-step dry run, `OuroMinterStageTwoV2`, signed `/local` true
mode): all five `ouronet.aqp-unstall` steps failed with `"Failed to buy gas: Payable Modules /
form count not satisfied"`, while every hand-written `ouronet-ns.DSP`/`ouronet-ns.TS*` step in the
SAME run passed. Two independent, stacked bugs, both confirmed by reading the actual code (not
assumed from the handoff alone):

## Gate 1 — not a payable module

`ouronet-ns.DALOS.GAS_PAYER` whitelists a single-form exec by prefix: `"(coin.C_"`,
`"(ouronet-ns.TS"`, `"(ouronet-ns.DSP"`, `"(ouronet-ns.STOAICO."`. `unstall.ts`/`inject.ts`'s
`${ns}.AQP-FVT.*` and `evict.ts`'s `${ns}.AQP-EVCT.*` write legs match none of these — Talos
(`TS02-C3`) is the only client-reachable path into the core `AQP-FVT`/`AQP-EVCT` entrypoints;
OuronetUI's own `fvtOwnerSpecs.tsx:328` already routes through
`"TS02-C3.AQP-FVT|CCp_FvtFixSlice"`. `stoa-wrap.ts`/`stoa-unwrap.ts` are unaffected for their own
WRITE legs — both already route through `TS01-C2`, confirmed by reading them — so Gate 1 only
blocks the three planners that call `AQP-FVT`/`AQP-EVCT` directly: `unstall.ts`, `inject.ts`,
`evict.ts`.

**Fix 1: route every write leg in these three planners through `TS02-C3`, keeping the exact same
argument order.** The member name's `|` is part of the literal function name, not a namespace
separator — `AQP-FVT|CCp_FvtFixSlice` is one identifier on the `TS02-C3` module, not
`AQP-FVT.CCp_FvtFixSlice` qualified access:

| File | Old call | New call |
|---|---|---|
| `unstall.ts` | `(${ns}.AQP-FVT.CCp_FvtFixSlice patron fvt-id reward-dptf-id users)` | `(${ns}.TS02-C3.AQP-FVT\|CCp_FvtFixSlice patron fvt-id reward-dptf-id users)` |
| `inject.ts` | `(${ns}.AQP-FVT.CC_Inject ...)` / `CC_InjectFinalize` | `(${ns}.TS02-C3.AQP-FVT\|CC_Inject ...)` / `AQP-FVT\|CC_InjectFinalize` |
| `evict.ts` | `(${ns}.AQP-EVCT.CC_FullEvictRewards ...)` / `CC_EvictSingleReward` | `(${ns}.TS02-C3.AQP-EVCT\|CC_FullEvictRewards ...)` / `AQP-EVCT\|CC_EvictSingleReward` |

The PLAN READS (`URH_FvtStalePresentUsers`, `URHC_BuildEvictPlans`) stay on `AQP-FVT`/`AQP-EVCT`
directly — Talos exposes client WRITE entrypoints only, by design; there is no reader to route a
read through, and the handoff explicitly asks not to invent one.

## Gate 2 — inter-module call gate

Core `CCp_FvtFixSlice`/`CC_Inject`/`CC_InjectFinalize`/the `AQP-EVCT` entrypoints open with
`(P|UEV_IMC)` — a contract-level check requiring a CALLING MODULE, which a direct `exec` has none
of. This is enforced by the CONTRACT itself, independent of gas — fixed by the exact same Fix 1
above (routing through `TS02-C3`, a real calling module), nothing additional needed.

## The read-only bug (separate, and the one that actually blocks today)

Gates 1/2 explain why the WRITE leg fails. But the handoff's measured proof — three of the five
failing vaults have ZERO stale users, and a zero-stale vault returns `[]` BEFORE ever building a
write leg, yet still failed — proves the PLAN READ itself fails first, before Fix 1 is even
reached. Confirmed by reading `executor.ts`'s `runSimulate` (the one path EVERY planner's
`executeCodexTransaction(leg, "simulate", ctx)` call goes through): under `autoGasLimit: true`
(the step's own AUTO-gas config, inherited verbatim by every plan-read call today), it calls
`client.preflightRead(tx)`, never `client.dirtyRead`. Kadena's `/local` preflight mode runs the
FULL submission pipeline, including the coin contract's `buy-gas`/`redeem-gas` — which is exactly
where `GAS_PAYER`'s whitelist (Gate 1) is enforced — even though nothing is actually being
submitted. A plain `dirtyRead` never runs `buy-gas`/`redeem-gas` at all (confirmed: `tx-size.ts`'s
`estimateTxSize` already builds and uses a transaction with zero signers for an unrelated purpose,
proving the SDK's builder supports a bare unsigned command with no gas-payer baggage at all), so a
read built and executed that way can never hit Gate 1, regardless of AUTO/MANUAL gas.

This is NOT limited to the three Talos-routing planners — reading the actual code found it affects
**every plan read across all four built-in planners that have one**:
`unstall.ts`'s `URH_FvtStalePresentUsers`, `evict.ts`'s `URHC_BuildEvictPlans`,
`stoa-wrap.ts`'s `coin.get-balance` balance probe (its own module doc comment already SAYS "a
`dirtyRead` simulate, never a signed tx" — the code just never actually did that), and
`stoa-unwrap.ts`'s `UR_AccountKadena` + `coin.get-balance` existence probe. `inject.ts` has no plan
read at all (it simulates its two candidate WRITE legs directly to decide which one to submit —
those correctly stay on `executeCodexTransaction`/preflight, since they ARE real future
transactions that genuinely need gas-sponsorship measurement, not pure reads).

**Fix 2: every plan read goes through a new `dirtyReadPlan` helper (`executor.ts`) — a direct,
unsigned, zero-signer `ChainRuntime.dirtyRead` call, never `executeCodexTransaction`.** It builds
the bare minimum transaction (`Pact.builder.execution(code).setMeta({chainId}).setNetworkId(...)`
+ an `addData` loop over the payload — no signer, no gas meta, no gas payer) and reads it via
`runtime.createClient(runtime.getPactUrl(chainId)).dirtyRead(tx)` directly. A read needs no
sponsorship and should never consult the gas station, exactly as the handoff states — switching a
step to MANUAL gas does NOT fix this (a MANUAL-gas step's read already happened to land on
`dirtyRead` today, by accident of `runSimulate`'s own AUTO/MANUAL branch, which is exactly why this
bug was invisible under this package's own MANUAL-gas-fixtured unit tests), but does nothing for
the Gate 1/2 write-leg failure either.

## Explicitly not solved here

- Talos reader for the plan-read entrypoints — the handoff explicitly asks not to invent one.
- The separate `$read` planner-param request (`docs/work/inject-fanout/HANDOFF.md`) — unrelated
  and unchanged.

## Follow-on fix (0.27.0): `dirtyReadPlan` omitted `gasLimit` entirely + a stale member rename

0.26.0 shipped the Talos routing + `dirtyReadPlan` fixes above and genuinely closed the gas-buy
failure — confirmed by the hub's own follow-up measurement. That same measurement then exposed two
NEW, narrower defects, both inside the code 0.26.0 just added:

**Bug A — `dirtyReadPlan` never set `gasLimit` at all.** Its `setMeta` call was
`{ chainId }` only. `@kadena/client`'s own builder defaults an omitted `gasLimit` to **2500** —
and Pact's LOCAL EXECUTION still enforces whatever limit a command declares even though a
`dirtyRead` buys no gas (the limit bounds execution, not payment). Measured failure:
`"Gas limit \"2500\" exceeded: 40001"` on every `ouronet.aqp-unstall` step. Ouronet's own `URH_`/
`URHC_`-prefixed entrypoints are HEAVY READS by convention — the hub measured all five real vault
scans against mainnet (`gasLimit: 2000000`, `preflight: false`) at 85,025-266,061 gas, nowhere
near 2500, and no fixed default could ever safely cover an inherently-growing scan. The step's own
`config.gasLimit` was never the right value to reach for either (reachable, per the handoff, since
`dirtyReadPlan`'s own signature only took `(runtime, chainId, pactCode, payload)`) — that figure is
sized for the SUBMITTED write leg, a different, unrelated budget.

**Why `stoa-wrap.ts`/`stoa-unwrap.ts` never exposed this:** `(try false (coin.get-balance ...))`
costs ~4 gas — comfortably under 2500 by luck, not by design. The planner-level unit tests across
all four `dirtyReadPlan`-using planners never caught it either, confirmed by reading them: none
asserted anything about the built transaction's `gasLimit` — only on `dirtyRead`'s call count and
the resolved `.data`/`.error`.

**Fix:** `dirtyReadPlan` now resolves its `gasLimit` via the EXISTING `resolveCeiling` helper —
the exact same one `runSimulate`/`runFire`/`runSubmit` already use to size the ceiling for a real
simulate/fire/submit (explicit override → cached recent value → live
`client.getBlockGasLimit()` → `AUTO_GAS_CEILING` static fallback) — since a dirtyRead buys no gas,
there is no cost to sizing it at the full block ceiling rather than any measured/guessed figure.
`resolveCeiling`'s own signature changed from `(ctx: ExecutorCtx, client, chainId)` to
`(ceilingOverride: number | undefined, client, chainId)`, decoupling it from a whole `ExecutorCtx`
object `dirtyReadPlan` doesn't have (no resolver, no step `config`) — its 4 existing callers (3 in
`executor.ts`, 1 in `resolvers.ts`'s `resolveSingleTxGasGuard`, which used to construct a
throwaway `ExecutorCtx` object solely to satisfy the old signature) now pass
`ctx.config?.autoGasCeiling`/`opts.config?.autoGasCeiling` directly. `dirtyReadPlan` itself gained
an optional 5th `ceilingOverride?: number` parameter; every one of its 5 call sites across the 4
planner files now passes `ctx.config?.autoGasCeiling` through, same as every other
ceiling-aware call in those same files (e.g. `unstall.ts`'s own `splitPlan` ceiling).

**Bug B — `stoa-unwrap.ts` called a renamed, non-existent member.**
`(ouronet-ns.DALOS.UR_AccountKadena (read-string "patron"))` — renamed to `UR_AccountStoa` in
Ouronet's own Kadena->Stoa sweep; verified live that `UR_AccountStoa` resolves and
`UR_AccountKadena` does not (`"Module ouronet-ns.DALOS has no such member: UR_AccountKadena"`).
OuronetUI's own `staleNames.ts:110` carries a redirect entry for exactly this rename; this planner
never did. This is a RESOLUTION error (the member genuinely doesn't exist), not a Pact runtime
error — `try` cannot catch it, so `ouronet.stoa-unwrap` has never worked against a live chain
until this rename. Fixed: every occurrence (the pactCode string, two doc comments, three test
descriptions) renamed to `UR_AccountStoa`.

### Acceptance criteria (follow-on fix)

1. ✅ `dirtyReadPlan` sets a `gasLimit` resolved via the same `resolveCeiling` path
   `simulate`/`fire`/`submit` use — never the SDK's own bare 2500 default, regardless of whether a
   caller passes its own `ceilingOverride`.
2. ✅ A dedicated regression test proves the resolved `gasLimit` is well above 2500; further tests
   prove the live-`getBlockGasLimit`-preferred-over-fallback and explicit-override-wins-outright
   branches of the SAME resolution path `dirtyReadPlan` now shares with the write path.
3. ✅ `stoa-unwrap.ts` calls `UR_AccountStoa`, not `UR_AccountKadena`, everywhere.
4. ✅ Full suite green (1654/1654, stable across repeat runs), `tsc`/build clean.

Reviewed via nectar (single focused correctness pass — this follow-on is a narrow, well-contained
fix building directly on an already-fully-reviewed 0.26.0 change, not new business logic): no
findings. Explicitly re-verified: all 4 `resolveCeiling` call sites pass a genuine
`number | undefined`, never a stale `ExecutorCtx`; `dirtyReadPlan` resolves `gasLimit` BEFORE
`setMeta` and reuses the SAME constructed `client` for both the ceiling resolution and the final
`dirtyRead` call (never two divergent client instances); `resolvers.ts`'s simplified call site
still type-checks with no leftover unused `ExecutorCtx`/`ChainRuntime`/`KeyResolver` imports; every
one of the 5 planner call sites passes `ctx.config?.autoGasCeiling` specifically (never a
copy-pasted wrong field, never omitted); `UR_AccountKadena` is genuinely gone from every file in
the planners directory; and the new gasLimit tests' fixtures genuinely differ in `getBlockGasLimit`
presence/absence across cases, with `__clearCeilingCacheForTests()` already called in this file's
`beforeEach` preventing cross-test cache leakage.

## Acceptance criteria

1. ✅ `unstall.ts`/`inject.ts`/`evict.ts`'s write legs route through `TS02-C3` with the
   `<module>|<entrypoint>` literal function name, identical argument order to before.
2. ✅ `unstall.ts`/`evict.ts`/`stoa-wrap.ts`/`stoa-unwrap.ts`'s plan reads execute via the new
   `dirtyReadPlan` helper — unsigned, zero-signer, no gas meta, never `preflightRead`-eligible —
   regardless of the step's own `autoGasLimit` setting. Each has a dedicated regression test
   proving `preflightRead` is never called even with `autoGasLimit: true`.
3. ✅ `inject.ts` is unchanged for FIX 2 (it has no plan read); its two write-leg probes are
   rerouted per FIX 1.
4. ✅ Every existing planner test passes with its own assertions intact (call counts, returned leg
   shapes) — only each file's own hardcoded expected `pactCode` strings (and one real-planner
   end-to-end sign-count, which genuinely dropped by one since the plan read no longer signs at
   all) changed, since that's the literal thing being fixed.
5. ✅ Full suite green (1650/1650, stable across repeat runs), `tsc`/build clean.

## Findings from the nectar review

Full correctness + conventions lens dispatch (proportionate to real business-logic changes across
5 planner files plus a new executor primitive, unlike the smaller UI-only changes earlier this
session). Correctness: no findings — directly verified every write-leg pactCode string's module
prefix/member-name/argument order, confirmed the plan reads in `unstall.ts`/`evict.ts` genuinely
stayed on the core module (never accidentally moved to `TS02-C3`), confirmed `dirtyReadPlan` builds
a genuinely zero-signer unsigned transaction at all 5 call sites, confirmed `inject.ts` has no
`dirtyReadPlan` usage at all, confirmed no dead `executorCtx`/unused imports were left behind in
`stoa-wrap.ts`/`stoa-unwrap.ts`, and confirmed every "never calls preflightRead" regression test
genuinely exercises `autoGasLimit: true` (not a vacuous MANUAL-gas copy).

Conventions: 2 MEDIUM — `evict.test.ts` and `inject.test.ts` each had a leftover comment directly
above their updated `pactCode` assertion that still described the OLD, pre-fix call target ("The
FULL namespaced pact code — `ouronet-ns.AQP-EVCT`/`AQP-FVT`... never a bare/hardcoded reference"),
even though the asserted string two lines below had already been updated to the new Talos-routed
form. Both predated the Talos-routing fix and were never touched when the call target changed —
exactly the "stale comment actively misleads the next reader" failure mode this codebase's own
documentation culture treats as worse than no comment at all. Fixed: both rewritten to describe
the actual Talos-routed form being asserted.
