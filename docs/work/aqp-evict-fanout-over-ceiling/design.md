# `aqp-evict` fan-out unreachable for an over-ceiling combined evict — Design

Handoff: a live `VaultRewardsEvictor.json` dry run (0.28.0, signed `/local` true mode)
proved the 0.28.0 ownership fix correct (0 ownership errors, 10/13 steps green) and
surfaced a THIRD, separate defect: 3 steps fail on the gas ceiling, not ownership:

    Step 1  OuroLpFarm-x_P-KU2bWWt9         Gas limit "2000000" exceeded: 2020914
    Step 2  SubsidiaryTreasury-x_P-KU2bWWt9 Gas limit "2000000" exceeded: 2015710
    Step 13 CustodiansVault-ps_bB-76OYCJ    Gas limit "2000000" exceeded: 2011781

Each is the COMBINED `CC_FullEvictRewards`, ~0.5-1% over the 2,000,000 block ceiling.

## Root cause

`evictPlanner` tries one combined `CC_FullEvictRewards` transaction first; if that
simulate fails but the result's `gasUsed` is a number, it fans out to one
`CC_EvictSingleReward` leg per plan entry; any OTHER failure (no numeric `gasUsed`)
rethrows as a genuine error. `unstallPlanner`/`injectPlanner` share the identical
"numeric `gasUsed` on an `{ok:false}` simulate result = needs splitting" contract.

`runSimulate` (`executor.ts`), for an AUTO-gas transaction, builds the tx with its
`gasLimit` declared AT the resolved block ceiling (`buildTransaction(..., autoGasLimit
? ceiling : undefined)`). So a transaction whose REAL cost exceeds the ceiling
exhausts its OWN declared gasLimit INSIDE the preflight/dirtyRead call itself —
Pact reports this as `result.status === "failure"` with a message like
`Gas limit "2000000" exceeded: 2020914`, which the failure branch returned as
`{ok:false, error, rawResult, terminalIntent:null}` — **no `gasUsed` field at all**.
The SEPARATE `gasUsed > ceiling` branch a few lines below — the one that DOES carry
a numeric `gasUsed` — requires the transaction to have been successfully METERED
past the ceiling, which a gasLimit-capped execution can never allow to happen.

Net effect: the fan-out trigger was UNREACHABLE for any vault whose combined evict
exceeds the block ceiling. It threw instead of splitting, for every one of the 3
vaults above.

## Fix

New `parseGasExceededAmount(message)` in `executor.ts`, right after the existing
`dirtyReadError` helper — parses the metered gas figure straight out of Pact's own
fixed error-message shape (`/Gas limit "\d+" exceeded:\s*(\d+)/`), returning
`undefined` for any other message (a genuine chain-level/Pact-execution error must
keep rethrowing as a real error, never get silently reinterpreted as "needs
splitting"). `runSimulate`'s `result.status === "failure"` branch now computes the
error string once and returns `gasUsed: parseGasExceededAmount(error)` alongside it.

This is Option B from the reporting handoff ("executor-side... the planner logic
stays as-is") — deliberately chosen over a planner-side parse (Option A) because the
"numeric `gasUsed` = needs splitting" contract is SHARED by three planners
(`evictPlanner`, `unstallPlanner`, `injectPlanner`); fixing it once in the executor
restores the signal for all three uniformly, with zero planner-side changes needed.

**Scope, deliberately limited:** only `runSimulate` — not `submitTransaction`, which
has a structurally identical-looking failure branch. Every planner's fan-out
DECISION is made exclusively via `"simulate"` mode; `SubmitResult` has no `gasUsed`
field today and no caller inspects a submit-mode error for this pattern. Extending
`submitTransaction` too would be a type change with no current consumer — deferred.

**Also deliberately out of scope (Option C, per the handoff):** a leg that is
ITSELF over the ceiling (not just the combined transaction) needs real slicing via
`AQP-EVCT::URHC_BuildEvictSlicePlan`/`CCp_EvictMultiRewards` — not needed for the 3
vaults this fix targets (each ~2.01-2.02M combined, a small number of small legs
once split), but will be needed for a future large vault (e.g. `OuroLpFarm`'s own
22-leg/~5M-gas plan READ, already flagged separately in the 0.27.2/0.28.0 notes).

## Test coverage

- `executor.test.ts`: a direct regression test mocks `preflightRead` with the exact
  live failure shape and asserts `res.gasUsed === 2020914`; the pre-existing
  "dirty-read failure" test gained an assertion that a genuine (non-gas) failure
  message still leaves `gasUsed` `undefined` — no false-positive risk.
- `evict.test.ts`: a TRUE end-to-end regression test — plan-read succeeds, then the
  full-evict probe's `preflightRead` fails with the exact gas-exhaustion message
  under an `autoGasLimit: true` step config — asserts `evictPlanner` now returns a
  fanned-out `CC_EvictSingleReward` leg instead of throwing. Confirmed red against
  the pre-fix logic (temporarily reverted the new `gasUsed` line, re-ran, watched it
  throw `Gas limit "2000000" exceeded: 2015710` exactly as measured live), then
  green again.

## Review

Nectar correctness review (proportionate — a shared executor-level change affecting
the fan-out signal consumed by three planners): no functional findings. Confirmed
the regex can't be tricked by any other message in the codebase containing the word
"exceeded" (`run-advance.ts`'s unrelated "barrier deadline exceeded" text, and
`builder-state.ts`'s "Gas limit must be greater than zero." — neither matches the
specific `Gas limit "N" exceeded: M` shape), confirmed the already-working
`gasUsed > ceiling` branch is untouched, confirmed `unstall.ts`/`inject.ts`'s own
`typeof gasUsed === "number"` consumption is structurally unaffected, confirmed no
caller anywhere inspects a `"submit"`-mode result for this pattern (so leaving
`submitTransaction` unfixed causes no visible inconsistency), and independently
re-traced (not just trusted) that the new end-to-end test would genuinely throw
without the fix. One doc nit caught: this very design doc didn't exist yet at the
path the new code comment cited — created here to close that gap.
