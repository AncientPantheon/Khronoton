# A genuine re-plan must never consult the planner while a prior generation is still in flight

## Problem

Hub-side handoff (full dossier: `docs/work/aqp-evict-duplicate-legs/HANDOFF-khronoton.md`
in the AncientHoldings hub repo, not checked out here — this design works from the
handoff's own quoted content) reports confirmed duplicate-leg submission on
`VaultRewardsEvictor`, root-caused in the Hub DB and in the Pact contract (both proven
correct independently by the Pact agent).

**Root cause, confirmed via run `1d3e9a10`, step 12, FVT `CustodiansVault-ps_bB-76OYCJ`:**
a parallel planner step (`ouronet.aqp-evict`) fans out 144 legs. Submission is
sequential and NOT fast at scale — 144 legs took ~11 minutes (~4.6s/leg) to submit,
while the step's barrier deadline (`RUN_STEP_DEADLINE_MS`, 600s/10min) is fixed
regardless of fan-out size. The deadline expires while the tail of generation 0 is
still `submitted` (honestly in flight, not stuck) — `advanceRun`'s step 4
(`pure/run-advance.ts`) fires `replanOrFail` purely because the barrier isn't met by
the deadline, with NO regard for whether the open legs are merely slow vs. genuinely
abandoned. `handleReplanStepInner` (`runs-driver.ts`) then calls the registered
planner UNCONDITIONALLY, before checking whether anything from generation 0 is still
open. `evictPlanner` re-reads LIVE on-chain state (`URHC_BuildEvictPlans`) and
"honestly" returns the still-unmined beneficiaries as claimable — because the
ORIGINAL legs for them have not actually landed and cleared their claim yet. The
engine inserts those as generation 1 at a bumped `attempt`. Both generations are now
in flight for the SAME real-world claims: the originals mine and confirm; the
duplicates mine afterward and abort against the contract's own idempotency guard
("Nothing to evict").

**Severity:** LOW — confirmed no double-eviction, no fund loss (the contract's own
guard is the actual backstop); only wasted gas (~0.0032 STOA/duplicate leg) and noisy
red "Failure" transactions. The Pact agent is separately making
`CC_EvictSingleReward` no-op SUCCEED on nothing-to-evict, which removes the red
transactions regardless of any fix here — but does not stop the wasted gas or the
underlying premature-replan behavior, which generalizes beyond evict to any planner
that re-derives its plan from live chain state (the handoff names `inject`/`unstall`
explicitly).

## Approach

**Primary fix — defer instead of dedup.** The handoff's own suggested primary fix
("subtract any planned leg whose identity key is already `submitted`/unresolved from
the prior generation") needs a domain-specific identity key per planner (evict's own
`(beneficiary, score-entity-id, reward-dptf-id)`) to generalize "beyond evict" as the
handoff itself asks. A STRICTLY MORE GENERAL fix needs no identity key at all: never
let `handleReplanStepInner` call the planner for a genuine re-plan while the step
already has legs AND they are not all terminal yet (i.e. `isStepBarrierCleared` —
already shipped in 0.31.0's stranding fix — is `false`). Instead of calling the
planner, fall back to the EXACT same remediation `isStepBarrierCleared`'s companion,
`settleNonTerminalStepLegs` (also already shipped), already performs for this exact
situation in the zero-new-legs branch: submit any current-generation `pending` leg,
poll every `submitted` leg of any generation, and TTL-fail the run outright if
something is genuinely lost. This defers the actual re-plan to a LATER pass, once
generation 0 has fully settled — by which point a fresh planner read can never
"honestly" re-claim anything still outstanding, because nothing is outstanding
anymore. Zero new domain knowledge, works identically for `evict`/`unstall`/`inject`/
any future planner, and reuses machinery already shipped and reviewed once.

This makes the EXISTING zero-new-legs branch's own barrier check provably always-true
by the time it's reached (the planner is never even called unless the barrier was
already clear, or the step has no legs yet) — kept in place anyway, unchanged, as a
defensive invariant assertion rather than removed, so a future change to the new
upfront guard can't silently reopen the original 0.31.0 stranding bug without ALSO
tripping this still-live second check.

**Secondary fix — scale the step's barrier deadline by the fan-out's own size,
exactly like leg `ttl` is already scaled.** The primary fix alone is a complete
safety net (no duplicate ever ships), but without this, a large fan still spends
extra `driveRunOnce` passes deferring/polling before its own deadline eventually
gets far enough past for the planner to safely run again — slower, not wrong. A new
pure helper, `pure/step-deadline.ts`'s `estimateStepDeadlineMs`, mirrors
`pure/fanout-ttl.ts`'s `estimateFanoutTtlSeconds` exactly (same shape: a per-unit cost
times count, a safety factor, floored at the step's own base deadline) but scales by
the measured ~4.6s/leg SUBMISSION cost (not mining gas) — the actual bottleneck this
incident measured. `computeStepDeadline` gains an optional `legCount` parameter,
threaded through at the two call sites that set a deadline for a planner step's NEWLY
inserted generation, now that `legs.length` is known (the genuine re-plan branch, and
the first-entry branch) — never at the two call sites that can't know the next
step's/attempt's legCount yet (`handleAdvanceStep`'s call when moving to a brand new
step, and `mode:'single'`'s own always-exactly-1-leg deadline).

## Acceptance criteria

- [ ] `handleReplanStepInner` never calls a `mode:'planner'` step's registered
      planner while that step already has legs and at least one is still `pending`
      or `submitted` (not yet confirmed or failed) — it defers via
      `settleNonTerminalStepLegs` instead, making no planner call at all.
- [ ] A step whose prior generation has a leg that's merely slow (still `submitted`,
      never appears in `/poll` YET, but would resolve given more time) never gets a
      second generation inserted while the first is still unresolved — confirmed by
      a regression test reproducing the exact incident shape (144 legs, deadline
      exceeded mid-submission, re-plan deferred rather than duplicating).
- [ ] Once every leg of a prior generation genuinely reaches a terminal status
      (confirmed or failed), a genuine re-plan proceeds exactly as before this fix —
      zero behavior change for the already-tested "leg fails, re-plan, run succeeds"
      scenarios.
- [ ] The step's own barrier deadline for a newly-inserted generation scales with how
      many legs that generation actually has, using the same measured ~4.6s/leg
      submission cost this incident's own proof established, floored at the step's
      configured base deadline (a small/non-fanning step is byte-identical to
      before).
- [ ] `isStepBarrierCleared`/`settleNonTerminalStepLegs` (0.31.0) are reused
      unchanged — no new duplicate-prevention logic is introduced beyond the new
      upfront call-ordering guard and the deadline-scaling helper.
- [ ] Full test suite (run twice for stability) + `tsc --noEmit` + build pass; nectar
      review completed, given this function's own documented history of three prior
      review-caught regressions.

## Out of scope

- The handoff's own literal "subtract by identity key" primary suggestion — superseded
  by the more general defer-based fix above, which needs no per-planner identity key.
- The Pact-side `CC_EvictSingleReward` no-op-success contract change — tracked and
  owned by the Pact agent, not this engine.
- Any change to `isStepBarrierCleared`'s or `settleNonTerminalStepLegs`'s own logic —
  both are reused exactly as shipped in 0.31.0.
- An upper bound/cap on the scaled step deadline — unlike leg `ttl` (capped by
  Chainweb's own protocol ceiling), a step deadline has no external ceiling to respect;
  `maxReplanAttempts` and the existing TTL circuit breaker already bound how long a
  truly-stuck run can occupy its step.
