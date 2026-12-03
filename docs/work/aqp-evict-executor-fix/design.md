# `ouronet.aqp-evict` executor derivation — Design

Report: a second, separate defect in `ouronet.aqp-evict` found immediately after
0.27.2's plan-read shape fix shipped — a fresh `VaultRewardsEvictor.json` dry run
showed the SAME failures byte-for-byte on every vault with anything outstanding.

## The bug

`evict.ts` derived its `executor` argument from the step's own signer:

```js
const executor = `k:${signers[0].publicKey}`;
```

and passed it straight through to `CC_FullEvictRewards(patron, evictor, fvt-id)` /
`CC_EvictSingleReward(...)`. But `AQP-FVT::UEV_ExecutorIzFvtOwner` — reached inside
both entrypoints' capability bodies — enforces EXACT STRING EQUALITY, not a
key/guard check:

```pact
(defun UEV_ExecutorIzFvtOwner (executor:string fvt-id:string)
    (enforce (= executor (RPS::UR_FVT|OwnerKonto fvt-id)) ...))
```

Confirmed live against StoaChain: every FVT's owner-konto is a glyph account
(`Ѻ.…`), never a `k:` account. A synthesized `k:<pubkey>` string can structurally
never equal a glyph account — this fails on every FVT, on every chain, the instant
that vault has anything outstanding to evict. Measured on a live dry run
post-0.27.2: every vault step with an outstanding plan failed with
`"Executor k:... is not the owner of FVT <id> (owner is Ѻ....)"`; vaults with
nothing outstanding read "ok 0 legs" — not evidence the planner works, only that
the broken check was never reached.

This is the exact same bug class `ouronet.aqp-inject` was fixed for in 0.16.0:
`InjectPlannerParams.executor` is a required, explicit, glyph-account-validated
param — never derived from the signer. `aqp-evict` never got the equivalent fix
because it never exposed an `executor` param at all; it synthesized one
unconditionally.

## Fix

Mirrors `inject.ts`'s own 0.16.0 fix exactly:

- `EvictPlannerParams` gains a required `executor: string` field (doc comment
  cites the on-chain evidence: `UEV_ExecutorIzFvtOwner`'s exact-string-equality
  against the FVT's glyph owner-konto).
- Param validation requires `executor` as a string alongside `fvtId`/
  `patronAccount`, throwing a message naming all three if any is missing.
- A shape guard rejects an empty or `k:`-prefixed `executor` BEFORE ever
  touching the chain — same posture as `injectPlanner`'s own guard
  (`executor.length === 0 || executor.startsWith("k:")`), with an evict-specific
  error message (citing `UEV_ExecutorIzFvtOwner`/owner-konto, not inject's
  DPTF-balance rationale — the two planners fail for the same SHAPE of reason,
  a different actual on-chain mechanism).
- `const executor = \`k:${signers[0].publicKey}\`;` deleted. `signers` is still
  required and still flows into every built leg (needed to build/sign it, and to
  prove ownership/guard of the executor glyph account at sign time) — it is no
  longer the SOURCE of the executor string itself, mirroring `injectPlanner`'s
  own reworded error message word-for-word.
- `BUILTIN_DESCRIPTORS["ouronet.aqp-evict"].params` gains an `executor` entry
  (`type: "glyph-account"`, matching `"ouronet.aqp-inject"`'s own descriptor),
  so the chained builder UI renders/validates it like any other param — picked
  up automatically, no UI code change needed (the builder renders params
  generically off `BUILTIN_DESCRIPTORS`).

The cronoton author now supplies the FVT's real owner-konto value directly —
obtainable live via `(RPS.UR_FVT|OwnerKonto "<fvt-id>")`, a dirty read.

## Test coverage

Every existing `evictPlanner` fixture (unit tests in `evict.test.ts`, and the 3
other files driving the real planner end-to-end: `runs-driver.test.ts`,
`execute.test.ts`, `steps.test.ts`) updated from the signer-derived `k:` value to
an explicit glyph `executor` param. Three new tests mirror `inject.test.ts`'s own
three equivalent cases: missing `executor` (error names it), empty-string
`executor` (rejected), `k:`-prefixed `executor` (rejected) — all three assert
`dirtyRead` is never called, confirmed by control-flow reading (every validation
throw is synchronous, strictly before the first `await dirtyReadPlan(...)`).

`builtins/descriptors.test.ts`'s param-field-matching test (parses
`EvictPlannerParams`'s field names directly off the interface's raw source text,
stripping comments first) picks up the new `executor` field automatically —
verified the comment-stripping regex handles the field's new multi-line JSDoc
correctly without eating the field declaration itself.

## Review

Nectar correctness review (single focused pass, proportionate — a narrow fix
mirroring an already-shipped, already-reviewed precedent): no functional
findings. One cosmetic nit — the reworded `signers_json` error message wasn't
byte-for-byte identical to `inject.ts`'s own wording as claimed; made it exact.

## Separate, lower-priority finding — not fixed here, flagged for visibility

`OuroLpFarm-x_P-KU2bWWt9`'s plan READ alone costs ~5,016,505 gas for 22 legs —
over StoaChain's ~2,000,000 block ceiling before any payout is even attempted.
This refines 0.27.2's own changelog note (which described "a single leg" needing
~5,000,000 gas) — measured here, it is the whole 22-leg PLAN READ at that cost,
not one leg. `AQP-EVCT::URHC_BuildEvictSlicePlan`/`CCp_EvictMultiRewards` exist in
the contract for exactly this; no planner uses them yet. Not prescribed, not
fixed in this pass — slicing is a separate, larger change.
