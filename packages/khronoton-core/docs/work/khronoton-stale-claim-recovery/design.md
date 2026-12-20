# Stale leg-claim recovery — free an orphaned claim before it permanently wedges a run

## Problem

Hub-side handoff (`docs/work/khronoton-stale-claim-recovery/HANDOFF-khronoton.md` in the
AncientHoldings Hub repo, not checked out here — this design works from the handoff's own
quoted content). Severity **HIGH — availability, no fund risk**.

`claimLegForSubmit`/`releaseLegClaim` (`store/runs.ts`) implement a true two-phase lease: a
leg is claimed (`claimed_at` stamped) immediately before the real chain `submit` call, then
either `markLegSubmitted` (success) or `releaseLegClaim` (failure) resolves the lease. If the
process restarts/crashes strictly BETWEEN the won claim and either of those two follow-ups,
the leg is left `status='pending'` with `claimed_at` set forever — `claimLegForSubmit`'s own
`WHERE status = 'pending' AND claimed_at IS NULL` guard can never re-claim it, and nothing else
clears `claimed_at` for a leg that never resolved.

**Confirmed in prod:** `VaultRewardsEvictor` froze for 1h21m+ on 2026-12-19 after a worker
reload hit the 20:00 fire window. Only a manual `claimed_at = NULL` + a deadline push forward
recovered it.

**`claimLegForSubmit`'s own existing doc comment is wrong about the consequence**, confirmed
by tracing the actual recovery paths rather than trusting the comment:

- `isLegUnrecoverable` (`runs-driver.ts`) — the TTL circuit breaker that can fail a run outright
  once every open leg has exceeded its own transaction `ttl` — only ever considers a
  `submitted` leg (`leg.status !== "submitted" || !leg.submitted_at` short-circuits to `false`
  immediately). A `pending` leg (orphaned or not) is NEVER eligible, by design (a `pending` leg
  never got a request key, so there's nothing to have "expired" in the TTL sense). So the
  "eventually re-plans or fails the run outright, bounded by `RUN_STEP_DEADLINE_MS`" claim in
  the doc comment is false for this specific orphan shape.
- For a `mode:'planner'` step, once the deadline passes, `handleReplanStepInner`'s own upfront
  guard (`docs/work/aqp-evict-duplicate-legs/design.md`) sees the orphaned leg as still open
  (`pending`) and defers to `settleNonTerminalStepLegs` instead of ever re-consulting the
  planner — correct, no duplicate — but `settleNonTerminalStepLegs` calls `handleSubmitLeg` on
  that same leg every single pass, and `handleSubmitLeg`'s `claimLegForSubmit` call fails every
  time (the stale `claimed_at` is still set), so `progressed` is never `true` for this leg. The
  run is genuinely, permanently wedged — not "slower to recover."
- The self-block partial unique index (`schema.ts`) then blocks any NEW run of the same
  cronoton from ever being created, for as long as the wedge persists — i.e. forever, absent a
  manual fix. The cronoton's own next scheduled fire is silently swallowed by
  `RunAlreadyInFlightError`, with no visible symptom beyond "this cronoton stopped running."

## Approach

**1. A claim lease TTL, `CLAIM_LEASE_MS` (default 60s).** Per the handoff: well above the
worst-case single `submit` round-trip (~15s, matching this package's own measured production
numbers elsewhere — `pure/step-deadline.ts`'s `DEFAULT_PER_LEG_SUBMIT_MS`), well below
`RUN_STEP_DEADLINE_MS` (10 minutes default) — so a lease never fires while a submit is
genuinely still in flight, and always resolves well inside one step's own deadline budget.
Follows this file's own existing `Config`/module-constant convention exactly
(`Config.claimLeaseMs?: number`, defaulting to the new `CLAIM_LEASE_MS` export in `seams.ts`).

**2. A new store function, `releaseExpiredLegClaims`, frees any claim older than the lease.**
One conditional `UPDATE ... WHERE status = 'pending' AND claimed_at IS NOT NULL AND claimed_at
< cutoff [AND run_id = ?]`, mirroring `claimLegForSubmit`'s/`releaseLegClaim`'s own idiom one
level up (bulk instead of single-leg, time-gated instead of unconditional). The existing claim
path (`handleSubmitLeg`'s `claimLegForSubmit`) then re-claims and re-submits the freed leg on
its own, completely unchanged — no replan, no duplicate leg, no new submit machinery.

**3. Call site: the top of `driveRunOnce`, scoped to that one run, once per call — not a
separate sweep in `advanceInFlightRunsOnce`.** Every run `advanceInFlightRunsOnce` drives
already funnels through exactly one `driveRunOnce` call per pass; adding the release there too
would just be a second, redundant pass over the same rows. `driveRunOnce` is also the entry
point the concurrent HTTP-triggered path (`executeNow`) calls directly, bypassing
`advanceInFlightRunsOnce` entirely (`store/runs.ts`'s own doc comment names this exact
scenario for the claim machinery already) — so putting the release only in
`advanceInFlightRunsOnce` would miss that path. One call site, before the inner `for(;;)`
loop (i.e. before any `advanceRun` decision this pass), covers both.

**4. Ordering: a short grace window, not a change to `advanceRun`'s own decision order.** The
handoff's literal ask — "ensure `advanceRun` prefers 'claimable pending leg -> submit' over
'deadline exceeded -> replan'" — would mean reordering `pure/run-advance.ts`'s steps 4 and 7,
a foundational, heavily-reviewed pure function with no awareness of `claimed_at` at all (`LegState`
only carries `status`). Traced what actually happens for each step shape instead of reordering
that function blind:

- **`mode:'planner'` (parallel, multi-leg) steps are ALREADY safe once the claim is freed, with
  zero further change.** Once `releaseExpiredLegClaims` clears the stale claim, if the step's
  deadline has already passed, `advanceRun` picks `replan-step`; `handleReplanStepInner`'s own
  upfront guard (already shipped, see above) sees the leg as open and routes to
  `settleNonTerminalStepLegs`, which submits it — `claimLegForSubmit` now succeeds, since the
  stale claim is gone. No duplicate generation, no planner call, recovery within the SAME
  `driveRunOnce` pass. This is the handoff's own literal test scenario ("the LAST pending leg
  of a multi-leg barrier") and needs nothing beyond fix #2/#3 above.
- **`mode:'single'` steps have no such fallback** — `policy.canReplan` is `false` for a
  single-tx step, so `replanOrFail` returns `fail-run` immediately once the deadline has
  passed, with no `settleNonTerminalStepLegs`-style detour to give the now-reclaimable leg one
  more submit attempt. This is the real gap the "grace window" is for, and it is exactly what
  the incident's own manual recovery did ("the manual fix had to push the deadline FORWARD
  precisely to dodge the replan path") — codified as an automatic, narrowly-scoped rule rather
  than a one-off operator action: if `releaseExpiredLegClaims` actually freed at least one claim
  for this run AND the run's current `deadline_at` has already passed, `touchRunDeadline` pushes
  the deadline forward by `CLAIM_LEASE_MS` (same constant, reused — "a short grace window",
  no cost to erring high on a purely-internal deadline, same posture `step-deadline.ts`
  documents for its own uncapped scaling) before `advanceRun` is ever called this pass. This
  only fires when a stale claim was genuinely just freed — a run that is stuck for any OTHER
  reason (a leg that was never claimed at all, a truly lost transaction) gets no extra grace and
  reaches `fail-run`/TTL-fail exactly as before.

**5. Idempotency — honestly scoped, not oversold.** `buildTransaction` (`executor.ts`)
deliberately re-derives `creationTime`/`gasPrice` fresh on every call (its own doc comment:
reusing a stale value "underpric[es] the very transaction that gets submitted") — so a
resubmission after a reclaim is never byte-identical to whatever the crashed attempt may or may
not have actually sent; it is a genuinely new signed command with its own hash/request key.
Two risk windows, not one:
  - **Before the real network call ever fires** (the overwhelmingly likely window for a
    graceful worker reload/restart — the documented incident's own trigger): completely safe
    by construction. No chain interaction occurred at all, so the reclaim-and-resubmit is a
    perfectly ordinary first attempt.
  - **After the chain has already accepted the transaction but before `markLegSubmitted`
    persists its request key**: genuinely narrower and NOT closed by this fix — the engine has
    no persisted identifier for the crash-window transaction to check against (nothing was ever
    written), and `buildTransaction`'s fresh-`creationTime` contract cannot be relaxed without
    reintroducing the exact underpricing bug its own doc comment warns about. The backstop here
    is the SAME one this package already relies on for the structurally identical risk shape in
    `docs/work/aqp-evict-duplicate-legs/design.md` (two attempts at the same real-world
    operation racing the Pact contract's own business-level idempotency guard, e.g. AQP-EVCT's
    "Nothing to evict") — not a new engine-level guarantee. Documented explicitly rather than
    silently assumed.

**6. Fencing token — a review-caught race `releaseExpiredLegClaims` itself reopens, closed
before shipping.** A nectar review caught, correctly, that `releaseExpiredLegClaims` cannot
distinguish "crashed" from "merely slower than the lease" — nothing on the real `submit` RPC
path (`executor.ts`) bounds how long a genuinely in-flight call can take (unlike `listen`,
which has an explicit timeout). A caller whose submit is simply slow can have its claim freed
and re-claimed by a genuinely different caller while its own network request is still
outstanding; without a fence, that stale caller's own EVENTUAL `markLegSubmitted`/
`releaseLegClaim` call would match the exact same `WHERE` conditions the new claimant's calls
do, risking silently overwriting the new claimant's `request_key` or wiping its still-live
claim out from under it (an application-level corruption bug, not just wasted gas). Closed by
adding a FENCING TOKEN — the exact `claimed_at` value the caller's own `claimLegForSubmit` won
— to both follow-up calls: `releaseLegClaim(legId, claimedAt, dep)` now requires it (only two
call sites total, both updated); `markLegSubmitted(legId, {..., claimedAt?}, dep)` takes it as
OPTIONAL (39 existing call sites, nearly all plain fixture setup with no claim semantics at
all — making it required would break all of them for no correctness gain, since a `claimed_at
IS NULL` leg was never fenced to begin with). `handleSubmitLeg` (`runs-driver.ts`), the only
production caller of either, always supplies it. A stale caller whose claim was stolen now
matches zero rows on either follow-up call — `releaseLegClaim` silently no-ops (never touches
the new claimant's live claim), `markLegSubmitted` throws the same `LegAlreadySubmittedError`
a stale caller would get in an ordinary sequential race. This does NOT prevent the stale
caller's own real network call from having already reached the chain (no fence can un-send an
HTTP request already in flight) — it prevents our OWN bookkeeping from ever recording the
wrong result, converting a silent corruption into, at worst, an audible thrown error plus the
same residual double-send risk §5 already accepts for the narrower crash-window case. Verified
by reverting just the fencing clauses and confirming the new regression tests fail for exactly
this reason, then restoring and confirming green again.

**7. `claimLegForSubmit`'s own doc comment is corrected** to stop calling the orphan "harmless
DB clutter, not a stuck run" (traced above to be false) and instead point at
`releaseExpiredLegClaims`/this design as the actual fix, matching the doc's own prior framing
("a reconciliation sweep that frees an expired claim... is a legitimate future improvement...
deserving its own scoped design") — this IS that design.

## Acceptance criteria

- [ ] `releaseExpiredLegClaims` frees any `pending` leg's `claimed_at` once it has been held
      longer than the configured lease, leaves a fresh claim (within the lease) untouched, and
      never touches a non-`pending` leg's `claimed_at` (irrelevant there already, per
      `markLegSubmitted`'s own doc).
- [ ] `driveRunOnce` calls it once per call, scoped to its own `runId`, before the decision
      loop — covering both `advanceInFlightRunsOnce`'s sweep and a direct HTTP-triggered call.
- [ ] A `mode:'planner'` step's reclaimed leg is resubmitted and the barrier clears, with NO
      replan and NO duplicate leg — whether or not the step's deadline has already passed at
      reclaim time (the handoff's own two primary test scenarios).
- [ ] A `mode:'single'` step whose one leg's stale claim is freed exactly as its deadline has
      already passed gets a short grace extension instead of failing outright for an
      operational artifact unrelated to the transaction's own health.
- [ ] A run wedged by a stale claim does not permanently suppress its cronoton's self-block:
      once the reclaimed leg resubmits/confirms and the run reaches a terminal status, a new
      run for the same cronoton can be created again.
- [ ] A caller whose claim is stolen by the lease sweep while its own submit is merely slow
      (not crashed) can never corrupt a different, currently-live claimant's state — neither by
      overwriting its `request_key` nor by wiping its claim out from under it — confirmed by a
      regression test that fails without the fencing token and passes with it.
- [ ] `claimLegForSubmit`'s doc comment no longer claims the orphan is harmless.
- [ ] Full test suite (run twice for stability) + `tsc --noEmit` + build pass; nectar review
      completed, given this touches the same run-driving core `aqp-evict-duplicate-legs` and
      the two zero-legs-stranding fixes already live in.

## Out of scope

- Reordering `pure/run-advance.ts`'s own decision steps — superseded by the grace-window
  approach above, which needs no change to that pure, heavily-reviewed function at all.
- A deterministic/idempotent request key for the real chain submission — would require
  `buildTransaction` to stop re-deriving `creationTime` fresh, which its own doc comment
  already establishes as load-bearing for correct gas pricing; closing the narrow
  post-network-call-pre-write crash window is a Pact-contract-level concern (same posture as
  `aqp-evict-duplicate-legs`'s own "Pact agent" follow-up), not an engine-level one.
- A dedicated reconciliation sweep for claims already stranded before this ships — unlike
  `reconcileStrandedLegs` (which can `/poll` a `submitted` leg's real request key), an orphaned
  `pending` leg has no request key to poll at all; the only fix is freeing the claim, which this
  change does automatically on the very next `driveRunOnce` pass for any run that is still
  in-flight. A run already wedged in production before this ships still needs the same manual
  `claimed_at = NULL` fix once, same as today — after that one-time fix, this change prevents
  recurrence.
- A timeout on the real `submit` RPC call itself (`executor.ts`), mirroring `listen`'s existing
  one. This would shrink (not eliminate — Node doesn't cancel an underlying in-flight HTTP
  request just because the awaiting code gives up on it) how long a genuinely slow-but-alive
  caller can hold a claim before proactively releasing it, converting a passive, external
  lease-expiry race into a bounded, self-reported one sooner. Real, orthogonal robustness value,
  independent of this specific fix (nothing times out `submit` TODAY, regardless of
  `CLAIM_LEASE_MS`) — but it's a larger, separate change to a different seam, not a drive-by
  addition here. The fencing token (point 6 above) is what makes this fix safe to ship WITHOUT
  it: the race the lack of a submit timeout makes possible can no longer corrupt engine state,
  even though it can still — rarely, same residual risk §5 already accepts — cause a real
  double-send at the chain level for a non-idempotent contract.
