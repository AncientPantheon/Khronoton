# PureV76 AQP entrypoint rename — re-point aqp-evict/aqp-unstall to the renamed members

## Problem

PureV76 landed on StoaChain 2026-12-21 (SEALED), renaming AQP client entrypoints. This
package's only exposure is two hardcoded, fully-qualified member names, each referenced in
exactly one planner's emitted `pactCode`:

```
AQP-EVCT|CC_EvictSingleReward   ->  AQP-EVCT|C_EvictSingleReward   (evict.ts:309)
AQP-FVT|CCp_FvtFixSlice         ->  AQP-FVT|Cp_FvtFixSlice         (unstall.ts:159)
```

Per the hub-side handoff (`OuronetInformational/HANDOFFS/HANDOFF-v76-cronoton-impact.md`,
not checked out here): 19 members were renamed total; the other 17 (the AQP-POOL batch ops,
`AQP-FVT|CC_Collect`, `CC_Inject*`/`Latch*`/`Unstale*`/`Recompute*`, and two "gained-a-letter"
`C_Sync*` anchors) do not appear anywhere in this package's `src/` — confirmed directly
(`grep -rn "AQP-POOL\|CC_Collect\|Latch\|Unstale\|Recompute\|C_Sync" src` matches only unrelated
English prose — "Unstale FVT" labels, "Recompute the size estimate" comments — never a Pact
member name). The doubled prefix on these two specifically dropped a letter because the pay
path no longer reaches the ~40k-gas table scan.

Three member names that genuinely keep their doubled prefix and must NOT change:
`AQP-EVCT|CC_FullEvictRewards` (evict.ts's single-tx probe leg), `AQP-FVT|CC_Inject`,
`AQP-FVT|CC_InjectFinalize` (both inject.ts).

## Approach

Mechanical global token swap across `src/` (code, comments, and test expectations) —
`CC_EvictSingleReward` -> `C_EvictSingleReward` and `CCp_FvtFixSlice` -> `Cp_FvtFixSlice`.
Both old tokens are unique substrings never contained in any keep-name (`CC_FullEvictRewards`/
`CC_Inject`/`CC_InjectFinalize` share no overlapping substring with either), so a single
whole-package find/replace is safe with no risk of a false-positive match.

Touches the two functional pactCode-emission sites (`evict.ts:309`, `unstall.ts:159`), every
test asserting the exact wire string (`evict.test.ts`, `unstall.test.ts`,
`runs-driver.test.ts`, `khronoton-builtins-integration.test.ts`), the `BUILTIN_DESCRIPTORS`
catalog entries + their own test (`descriptors.ts`/`descriptors.test.ts`), a cross-reference
comment in `inject.ts` (not itself a functional site, but names `CCp_FvtFixSlice` describing
`aqp-unstall`'s own primitive), and `pure/fanout-ttl.ts`'s doc comment. The generated schema
docs (`dist/schema/raw-cronoton.{schema.json,md}`) regenerate automatically on `npm run build`
from the now-updated `descriptors.ts` source — not hand-edited.

Historical `CHANGELOG.md`/`README.md` version-history entries that quote the OLD member names
(describing what was true at past release dates) are deliberately left untouched — changelog
history is immutable; only a new 0.34.0 entry is added.

## Acceptance criteria

- [ ] `grep -rn "CC_EvictSingleReward\|CCp_FvtFixSlice" src` → zero matches.
- [ ] `grep -rc "CC_FullEvictRewards\|CC_Inject\|CC_InjectFinalize" src` → identical per-file
      counts to before this change (none of the three keep-names touched).
- [ ] `evict.ts`'s fan-out leg and `unstall.ts`'s fix-slice leg emit the new member names in
      their real `pactCode` strings.
- [ ] Full suite + `tsc --noEmit` + build pass; the rebuilt schema docs
      (`dist/schema/raw-cronoton.{schema.json,md}`) carry the new names.

## Out of scope

- The other 17 renamed members — confirmed absent from this package, no action needed.
- Rewriting historical CHANGELOG/README version-history entries that quote the pre-rename
  names — those describe past releases accurately as of their own publish date.
- The AncientHoldings hub's own patch-package stopgap and pin bump — hub-side follow-up work,
  not this package's responsibility (noted in the handoff's own "Consumer note").
