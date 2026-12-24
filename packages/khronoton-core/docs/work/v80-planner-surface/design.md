# Bring the planner surface onto Ouronet V80

## Problem

Hub-side handoff (full dossier not checked out here — this design works from the handoff's
own quoted content, dated 2026-12-24, verified by the Hub agent directly against
`Z:/OuroborosNetwork/_onchain/Ouronet/Deploy/LIVE-MODULES.json` and the deployed `.pact`
sources, which this package cannot access and did not re-verify independently). Ouronet V80
collapsed a large part of the AQP client surface: 19 members dropped a prefix letter, several
were deleted outright. A planner naming a moved member does not degrade — it fails outright
with `no such member` or an arity mismatch on every firing.

**The handoff's own rule, honored here:** do not trust any rename table (including its own) as
source of truth — the chain is. This design treats the handoff's per-planner verdicts as
already-chain-verified ground truth (the Hub explicitly re-checked both NAME and ARITY against
the live deploy, catching a prior registry-only mistake that would have broken production), and
scopes this package's own work to exactly what's INSIDE it.

## Per-planner verdicts (as handed off, independently cross-checked against this package's own
current source before touching anything)

- **`unstall.ts` — DEAD, retirement PENDING, deferred.** `AQP-FVT|Cp_FvtFixSlice` is gone with
  no replacement (staleness is now structurally impossible — both movable inputs propagate
  eagerly in the transaction that moves them). Not currently on fire: the gate read
  (`URH_FvtStalePresentUsers`) is still live and now always returns empty, so the planner
  short-circuits to zero legs and the step passes. It WOULD fail ungracefully if that read ever
  returned non-empty again (`no such member` has no numeric `gasUsed`, so `splitPlan`'s probe
  can't degrade it to `{ok:false, floor}` — it throws and fails the run). Retiring the planner
  is BREAKING for any consumer holding `ouronet.aqp-unstall` steps (the Hub holds 16) — per the
  Hub's own explicit sequencing request, this release does NOT retire it; a documentation-only
  note is added to `unstall.ts` explaining why, so the pending work isn't silently forgotten.
  Coordinate step removal with the Hub FIRST, then retire in a dedicated future release.

- **`inject.ts` — RENAMED + the second entrypoint DELETED, fixed in this release.**
  `AQP-FVT|CC_Inject` → `AQP-FVT|C_Inject` (identical argument list); `AQP-FVT|CC_InjectFinalize`
  deleted outright, with no replacement — V80 collapsed FIVE inject-family entrypoints
  (`CC_Inject`, `C_InjectCurrent`, `CCp_InjectFixChunk`, `CC_InjectFinalize`, `CCp_UnstaleAll`,
  `MTX-AQP|2|CC_Inject`) into the one `C_Inject`. The planner's old two-candidate
  finalize-then-full shape existed specifically to decide, each pass, between a cheap path
  (valid only once a preceding `ouronet.aqp-unstall` had repaired staleness) and a heavier
  fallback — moot now: one entrypoint, nothing left to page over. Currently DORMANT in
  production (no Hub cronoton uses `ouronet.aqp-inject`), so this is a correctness fix with zero
  live blast radius, not an urgent patch.

- **`evict.ts` — CLEAN, confirmed, zero changes to the planner itself.** Independently verified
  both pactCode strings in the CURRENT source against the handoff's own live-chain-checked
  arity: `AQP-EVCT|CC_FullEvictRewards (patron executor fvt-id)` — 3 args, matches exactly
  (`evict.ts:273`); `AQP-EVCT|C_EvictSingleReward (patron executor fvt-id beneficiary
  score-entity-type score-entity-id reward-dptf-id)` — 7 args, matches exactly (`evict.ts:311`).
  A separate post-V80 sweep elsewhere recommended switching to `Cp_EvictMultiRewards`, sourced
  from `OURONET-REGISTRY.json` (which indexes CLIENT entrypoints only and reads every gasless
  admin door as "deleted" by scope, not by fact) — acting on that would have billed IGNIS to a
  patron on hundreds of gasless admin legs per night. This design does not touch `evict.ts`'s
  entrypoints at all, only its OWN TTL-sizing constant (below).

- **`stoa-wrap.ts`/`stoa-unwrap.ts` — CLEAN, confirmed, zero changes.** Independently verified:
  `LQD|C_WrapStoa` (`stoa-wrap.ts:249`), `LQD|C_UnwrapStoa` (`stoa-unwrap.ts:215`),
  `DALOS.UR_AccountStoa` (`stoa-unwrap.ts:155`) are all exactly what the current source already
  uses — `UR_AccountKadena` appears only in explanatory comments about an EARLIER rename, never
  in an actual Pact call. No action.

- **The three generic built-ins (`khronoton.dirty-read`/`fan`/`fits`) — CLEAN by
  construction.** Name no Ouronet member; unaffected by V80 and by any future Ouronet rename.

## Gas re-tune (evict's own TTL-sizing constant)

`C_EvictSingleReward`'s own baseline measured cost dropped ~45.6% (87,685 → 47,679 gas — a
~40,000-gas `select` left its pay path). The ONLY hardcoded gas figure in this package tied to
evict's per-leg cost is `pure/fanout-ttl.ts`'s `EVICT_HEAVY_LEG_GAS` (used by
`estimateFanoutTtlSeconds` to size a fanned-out batch's transaction `ttl`, never a batch-size/
gas-ceiling decision — `evictPlanner` itself decides "fits in one tx or fan out" by SIMULATING
the real call and reading the real `gasUsed`, with no hardcoded assumption to go stale).
`EVICT_HEAVY_LEG_GAS` was deliberately set well above the typical measured cost (150,000 vs. the
old 87,685 baseline — "the heaviest measured... a triplet/coil-lane evict, not an average") as
a never-underestimate margin for TTL sizing; since TTL erring high is explicitly declared
harmless by this constant's own doc comment (a too-long ttl costs nothing), leaving it stale
would not have been a safety bug — but it WOULD make the constant's own stated rationale
("the heaviest measured... per the live measurement this constant is named for") factually
false. Re-derived: no fresher heaviest-lane measurement was available, so this applies the
SAME measured ~45.6% reduction factor to the previous value (150,000 × (47,679/87,685) ≈
81,563), rounded UP to a clean 85,000 — still comfortably on the conservative/heavy side,
still re-derived rather than left stale. A dedicated regression test pins this exact value and
would fail if a future change silently reverted it to the stale pre-V80 figure.

`pure/step-deadline.ts`'s `DEFAULT_PER_LEG_SUBMIT_MS` was checked and is NOT applicable here —
it sizes a step's barrier DEADLINE to SUBMISSION time (network round-trip for build/sign/send),
completely orthogonal to on-chain GAS cost; V80's gas drop has no bearing on it.

## Out of scope for this release (explicit, not overlooked)

- **`unstall.ts`'s actual retirement.** Deferred per the Hub's own explicit sequencing request
  (§A above) — documented, not implemented, in this release.
- **§3's `AQP-STAKE` repoint.** The Hub names a new, live `TS02-C3.AQP-STAKE|C_*` family
  (eleven short-lane twins of `AQP-POOL|CC_Stake*`, ~53,164 gas against ~133,224) that "any
  planner that stakes, unstakes or reassigns in bulk should repoint at." This package currently
  has NO staking/unstaking/pool-reassignment planner at all (confirmed: `src/server/planners/`
  contains `evict`/`inject`/`unstall`/`stoa-wrap`/`stoa-unwrap` plus the three generic
  built-ins — nothing stakes). There is nothing to repoint. Noted here so a future planner that
  DOES stake starts from `AQP-STAKE|C_*`, not the old `AQP-POOL|CC_Stake*` family.
- **§4's cross-module audit script** ("script the check over every planner's built `pactCode`,
  assert each member against live `shapes.functions` AND arity, emit DEAD/OK/UNKNOWN"). This
  package has no access to `Z:/OuroborosNetwork/_onchain/Ouronet/Deploy/LIVE-MODULES.json` or
  the deployed `.pact` sources — both live on the Hub's own filesystem, outside this repo and
  outside any path this package's own tooling can reach. Building a GENERIC script here that
  takes such a file as an explicit input (rather than assuming a fixed path) is a reasonable
  future contribution, but is a separate, standalone piece of tooling work, not a drive-by
  addition alongside this release's actual planner fixes — tracked here as a recommendation,
  not attempted.

## Acceptance criteria

- [x] `injectPlanner` builds and simulates exactly ONE `C_Inject` leg, unconditionally — no
      more finalize/full two-candidate decision, no more `InjectRequiresUnstallError` throw
      path (dead code, still exported for backward compatibility, marked `@deprecated`).
- [x] Every test/doc reference to `CC_Inject`/`CC_InjectFinalize` across the package (code,
      comments, `BUILTIN_DESCRIPTORS`, the integration test) updated to the new single-leg
      `C_Inject` shape, or explicitly left as accurate historical narrative where appropriate.
- [x] `EVICT_HEAVY_LEG_GAS` re-derived from the measured V80 gas drop, pinned by a dedicated
      regression test; `evict.ts`'s own entrypoints are untouched (confirmed clean).
- [x] `unstall.ts` left functionally unchanged; a documentation-only note added explaining the
      pending (deferred) retirement and why it isn't an active bug today.
- [x] `stoa-wrap.ts`/`stoa-unwrap.ts` confirmed clean, untouched.
- [x] Full suite + `tsc --noEmit` + build green; the generated schema docs
      (`dist/schema/raw-cronoton.{schema.json,md}`) regenerate automatically from the updated
      `descriptors.ts` source, carrying the new `C_Inject`-only inject description.
- [x] Versioned per the Hub's own explicit request: this release (inject fix + gas re-tune) is
      MINOR, non-breaking — the Hub can bump its pin without touching its 16 unstall steps. The
      unstall retirement ships as its own, later, explicitly-BREAKING release once the Hub
      confirms those steps are cleared.

## Review

Two rounds. A first background review agent (dispatched in an earlier working session) turned out
not to actually still be running when checked via `ListAgents` — the same staleness pattern already
hit once before in this release sequence (0.32.1's aqp-evict-duplicate-legs fix) — so rather than
trust an unconfirmed prior summary, a fresh review agent was re-dispatched against the real, current
diff, briefed on all five scope buckets above plus the incidental `fits.ts` doc-comment fix, and told
to independently re-run the full suite and `tsc` rather than take any prior claim on faith.

It came back clean on every structural point: the new `C_Inject` leg's entrypoint name, argument
order, and accessor calls all verified correct; `evict.ts`/`stoa-wrap.ts`/`stoa-unwrap.ts` confirmed
truly zero-diff; the `EVICT_HEAVY_LEG_GAS` re-derivation confirmed proportionally consistent with the
measured gas reduction and confirmed not used anywhere `evict.ts` makes a batch/ceiling decision;
`unstall.ts`/`fits.ts` diffs confirmed comment-only; this design doc confirmed internally consistent
with the actual diff; 1791/1791 tests and a clean `tsc --noEmit` independently reproduced.

One precision gap was flagged: three integration-test assertions (`khronoton-builtins-integration
.test.ts:302`, `runs-driver.test.ts:839` and `:1503`) asserted `.toContain("C_Inject")`, which is
substring-ambiguous — `"CC_Inject".includes("C_Inject")` and `"CC_InjectFinalize".includes("C_Inject")`
are both `true`, so none of the three would have caught a regression back to the pre-V80 entrypoint
name on their own. A dedicated adversarial validator sub-agent confirmed the technical claim (verified
the exact three line numbers, confirmed the substring math, confirmed the real `injectPlanner` — not
a mock — backs all three tests) but downgraded severity from the reviewer's initial MEDIUM to LOW:
`inject.test.ts:119-122`'s own exact `.toBe()` match on the full generated pact source already closes
the real regression-risk gap, since any revert to `CC_Inject`/`CC_InjectFinalize` in production code
fails that test immediately regardless of what the three flagged assertions do. The three were
confirmed to be secondary cross-step/barrier-clearing sanity checks (confirming the real planner ran),
not the actual entrypoint-name verification boundary.

Fixed anyway, since the fix was trivial and strictly additive: all three now carry a paired
`.not.toContain("CC_Inject")` assertion immediately alongside the existing `.toContain("C_Inject")`,
matching the exact negative-assertion pattern `inject.test.ts` itself already uses elsewhere (e.g. its
own namespace-routing guard at `:271-272`). Re-verified non-vacuous: both modified test files still
pass post-fix (71/71), and the new negative assertions would genuinely have failed against the
pre-V80 entrypoint strings (confirmed via the substring-inclusion math above, not just asserted).

## Out of scope, permanently

- `AQP-FVT|C_InjectStream` (new linear-vesting entrypoint, 1h-365d duration) — a genuinely new
  capability, not a rename of anything this planner already does; no linear-vesting use case
  exists in this package today, so nothing references it.
