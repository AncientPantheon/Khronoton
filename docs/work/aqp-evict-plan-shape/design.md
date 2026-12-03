# `ouronet.aqp-evict` plan-read shape mismatch — Design

Report: a live dry run of `VaultRewardsEvictor.json` on `OuroLpFarm-x_P-KU2bWWt9` et al.
Steps 1-5,7,8 all failed identically with:

    ouronet-aqp-evict: URHC_BuildEvictPlans returned a malformed plan entry
    (expected string beneficiary/scoreEntityId/rewardDptfId and an integer scoreEntityType)

Steps 6,9,10,11,12 read "ok 0 legs" — looking healthy, but only because an empty plan
vacuously passes the same broken check.

## Root cause

`evict.ts`'s `isWellFormedEvictLeg` demanded camelCase keys (`scoreEntityType`,
`scoreEntityId`, `rewardDptfId`) and a bare JS number for the score type.
`URHC_BuildEvictPlans`'s real response uses Pact's own canonical JSON encoding —
kebab-case keys and `{"int": n}` for an integer. Measured live against mainnet
(block 798788):

```json
{"pool-id":"DHOuroLp-mRAo7_KLqsJI",
 "claimable":{"decimal":"1.114356745471294794429032"},
 "score-entity-type":{"int":3},
 "reward-dptf-id":"OURO-8Nh-JO8JO4F5",
 "beneficiary":"...",
 "score-entity-id":"..."}
```

Only `beneficiary` matched by accident. Every other field name AND the integer's
encoding were wrong, so `data.every(isWellFormedEvictLeg)` rejected every non-empty
plan the contract ever returned — `.every()` on an empty array is vacuously `true`,
which is exactly why 5 of 13 steps in the real dry run looked healthy while this
planner had never once accepted a real leg in production.

This is the planner's own bug, not the contract's — kebab-case keys and `{"int":n}`
are Pact's own JSON encoding and the Ouronet convention; `AQP-EVCT` itself is correct.

## Fix

`isWellFormedEvictLeg` (a type GUARD only) is replaced with two functions that
NORMALISE at the boundary, mapping kebab → camel and unwrapping Pact's encoding:

- `unwrapPactInt(value): number | null` — accepts `{int: n}` (number or numeric-string
  inner value, for a future big-int-as-string case), and defensively a bare integer
  number too; `null` for anything else (including a non-integer `{int: 1.5}`).
- `normalizeEvictPlanEntry(value): EvictLeg | null` — reads `beneficiary`,
  `score-entity-type` (via `unwrapPactInt`), `score-entity-id`, `reward-dptf-id`;
  returns `null` (never throws) if any of the four doesn't typecheck. `pool-id`/
  `claimable` are read-but-never-touched — neither is an arg to either entrypoint,
  and `claimable` specifically must never be parsed as a JS number (it carries up
  to 24 decimal digits, well past `Number`'s safe precision).

The call site changed from `if (!data.every(isWellFormedEvictLeg)) throw ...; const
legs = data;` to `const normalized = data.map(normalizeEvictPlanEntry); if
(normalized.some(leg => leg === null)) throw ...; const legs = normalized as
EvictLeg[];` — same fail-closed, all-or-nothing semantics (one malformed entry
rejects the whole plan), just normalizing instead of merely gatekeeping. `EvictLeg`
itself (the internal camelCase shape used to build `CC_FullEvictRewards`/
`CC_EvictSingleReward` legs) is unchanged — those write legs already sent
kebab-case payload keys correctly; only the READ-side validation was wrong.

## Test coverage — fixing the vacuous-pass trap itself

Every fixture across `evict.test.ts`, and the 3 other files that drive the REAL
`evictPlanner` end-to-end (`runs-driver.test.ts`, `execute.test.ts`,
`steps.test.ts`), moved from the WRONG camelCase/bare-number shape to the real
kebab/`{int:n}` shape — these fixtures had been quietly encoding the bug as
"expected" shape all along, which is how this escaped review. A new test uses a
fixture captured verbatim (field names/encoding) from the live mainnet read,
including the two ignored extra fields (`pool-id`/`claimable`), proving
normalization both accepts the real shape and tolerates unconsumed extras. New
rejection tests cover a bare string with no `{int:n}` wrapper, and an
`{int:1.5}` non-integer wrapped value.

`unstall.ts`/`inject.ts` were checked and confirmed to have no analogous bug:
`unstall.ts`'s own chain read (`URH_FvtStalePresentUsers`) returns a flat array of
plain strings (no nested object, no kebab keys, no `{int:n}` possible); `inject.ts`
has no on-chain plan read at all, only `.ok`/`.gasUsed`/`.error`-checked simulate
probes; `stoa-unwrap.ts`'s two chain reads are likewise scalar. Not touched.

## Explicitly out of scope (per the report)

- **Step 13's contract defect** (`RPS::URC_ProjectedIndexAdvance` reaching for a
  nonexistent swpair on a delegation member) — a contract-side bug, ships fixed
  upstream as Ouronet PureV58. Not ours to fix or work around.
- **Gas ceiling / slicing** — a single `CC_FullEvictRewards` transaction can need
  ~5,000,000 gas on a real vault, over StoaChain's ~2,000,000 block ceiling, so it
  cannot fit as one transaction at any limit; `AQP-EVCT::URHC_BuildEvictSlicePlan`/
  `CCp_EvictMultiRewards` exist for exactly this. Flagged by the reporter, not
  prescribed — the shape mismatch blocked testing any of it. Left for a future pass.

## Review

Nectar correctness review (single focused pass): one LOW caught — a comment in
`stoa-unwrap.ts` still named the removed `isWellFormedEvictLeg` by name as a
cross-reference; updated to `normalizeEvictPlanEntry`. All other checks (the
int-unwrap logic's edge cases, fail-closed semantics, no field leakage, fixture
accuracy, extra-field tolerance, and the `unstall.ts`/`inject.ts` sweep) came back
clean.
