# Zero-new-legs re-plan strands a planner step's in-flight legs

**Status:** shipped. **Trigger:** hub-side handoff reporting a production incident
(`VaultRewardsEvictor` run `b1575bed` and others). **Scope:** `packages/khronoton-core`'s
chained-run driver (`src/server/runs-driver.ts`).

## 1. Incident

A succeeded run had legs stuck at `submitted` forever (OuronetUI showed them "Running"
forever even though the run itself reported `succeeded`).

Concrete: `VaultRewardsEvictor` run `b1575bed`, step 1 = 164 legs, 0..154 `confirmed`,
155..163 (the last 9) stuck `submitted`. All 9 had request keys and had genuinely MINED
`success` on-chain (verified via `/poll`) — the DB confirmation was simply never recorded.
Also seen on `IgnisDistributor` run `0326f5d9`, and older evictor runs `2fabc3d7`,
`516d3465`. Globally: 19 `submitted` + 7 `pending` legs stranded under terminal runs.

## 2. Root cause #1 — the zero-new-legs branch treated "planner has no more work" as
   "barrier cleared"

`handleReplanStepInner`'s `mode: 'planner'` branch, when the registered planner returned
zero NEW legs this pass, unconditionally called `handleAdvanceStep` — moving the run to
the next step (or succeeding it, if this was the last step) with NO check of whether the
step's OWN previously-created legs had all reached a terminal status.

Trigger sequence:
1. A parallel planner step submits a batch of legs.
2. The step's deadline (`RUN_STEP_DEADLINE_MS`) passes while the tail of that batch is
   still `submitted` — already mined on-chain, just not yet poll-confirmed.
3. `advanceRun`'s own deadline-exceeded branch (`pure/run-advance.ts` step 4) fires
   `replan-step` via `replanOrFail` (barrier not met, by its own CURRENT-attempt-only
   view of the legs — see root cause #2 below for why that scoping matters again later).
4. The planner re-runs, reads live chain state, sees the in-flight work already landed,
   and correctly returns zero NEW legs (there is nothing more FOR IT to plan).
5. The old zero-legs branch advanced/succeeded the run anyway — permanently stranding
   the still-`submitted` tail.

### Fix

`handleReplanStepInner`'s zero-new-legs branch now requires BOTH "planner has no more
work" AND "every leg this step has EVER produced (across every attempt generation) has
reached a terminal status" before advancing — see `isStepBarrierCleared` below. When the
barrier is not cleared, `settleNonTerminalStepLegs` gives any current-generation
`pending` leg its own submit attempt, polls every `submitted` leg (any generation), and
only reports progress that genuinely happened (never an unconditional `true` — see §4).

## 3. Root cause #2 (found DURING this fix's own test-coverage cleanup, not in the
   original handoff) — `advanceRun`'s pure step-3 barrier bypasses `handleReplanStepInner`
   entirely

While closing a review-flagged test gap ("cross-generation orphans" — a `pending` leg
orphaned by an earlier genuine re-plan), a regression test empirically caught a DEEPER
variant of the exact same bug, reached through a completely different door.

`advanceRun` (`pure/run-advance.ts`) has its own barrier check at step 3:
`legs.every(l => l.status === "confirmed")`. Critically, the `legs` it's given are
ATTEMPT-FILTERED — `driveRunOnce` only ever feeds it the CURRENT attempt generation's
legs (`stepLegs = allRunLegs.filter(l => l.step_index === run.step_index && l.attempt
=== run.attempt)`). When step 3 fires, it returns `{ kind: "advance-step" }`, and
`executeAction`'s `"advance-step"` case used to call `handleAdvanceStep` UNCONDITIONALLY
— completely bypassing the barrier-widening fix from §2, because this path never goes
through `handleReplanStepInner` at all.

Concretely: a planner-mode step's generation 0 has two legs; one FAILS, the other is
still `pending` (never got a chance to submit) when the step's deadline passes and
`replanOrFail` fires a genuine re-plan (bumping `attempt` to 1) — the deadline-exceeded
branch (step 4) can fire regardless of the per-leg status mix, it doesn't require every
leg to have failed. Generation 1's own (single) leg then confirms. On the NEXT
`driveRunOnce` call, `advanceRun`'s step 3 sees ONLY generation 1 (attempt-filtered) —
"every leg confirmed" — and fires `"advance-step"` directly. The run silently succeeds
while generation 0's orphaned `pending` leg is stranded forever, EXACTLY the bug from §1,
just never touching the branch §2 fixed.

Confirmed empirically (not just by inspection): a test built this exact state, called
`driveRunOnce` a second, completely unmocked time, and watched the run reach `succeeded`
with the orphan still `pending`, before this part of the fix landed.

### Fix

Extracted two helpers shared by BOTH call sites:

- `isStepBarrierCleared(existingStepLegs)` — `existingStepLegs.every(l => l.status ===
  "confirmed" || l.status === "failed")`. Note this is deliberately NOT
  `every(status === "confirmed")`: a `failed` leg is terminal, EXPECTED debris — it is
  literally what triggers a genuine re-plan in the first place (`advanceRun`'s steps
  5/6). An earlier draft of this predicate required ALL confirmed and broke three
  pre-existing, legitimate "leg fails, genuine re-plan, run eventually succeeds" tests
  the moment it was wired into the `"advance-step"` case — an old generation's `failed`
  leg can never become `confirmed`, so the barrier would never clear again. The corrected
  predicate matches the original incident handoff's own framing
  (`inflight = status is 'submitted' or 'pending'`); only a still-OPEN leg blocks the
  barrier.
- `settleNonTerminalStepLegs(run, step, existingStepLegs, now, ctx)` — the "barrier not
  cleared" remediation: submit any `pending` leg of ONLY the current attempt generation
  (never an older one — see §5), poll every `submitted` leg of any generation, and fail
  the run via `handleFailRun` if everything still open afterward is TTL-unrecoverable
  (§6). Returns whether it made real, verifiable progress (§4).

Both `handleReplanStepInner`'s zero-new-legs branch and `executeAction`'s
`"advance-step"` case now call `isStepBarrierCleared` first and fall back to
`settleNonTerminalStepLegs` when it's `false`. For any step that has only ever had one
attempt generation (the overwhelming common case — every `mode: 'single'` step, and
every `mode: 'planner'` step that has never needed a re-plan), `existingStepLegs` and the
attempt-filtered `stepLegs` `advanceRun` already saw are the SAME set, so this is a
byte-identical no-op there; the new check only ever changes behavior for a step that has
multiple generations AND an unresolved leg left behind in an older one.

## 4. Why "progressed" must reflect REAL mutation, never an unconditional `true`

`driveRunOnce`'s own outer loop (`for (;;) { ...; if (!progressed) return; }`) re-fetches
fresh state every iteration and keeps calling `advanceRun` as long as the previous action
"progressed." `now` is a single fixed parameter for the whole call, so once the deadline
has passed it stays passed for every iteration within that call. If
`settleNonTerminalStepLegs` reported `true` unconditionally, and nothing on disk actually
changed (a submit attempt fails to claim, a poll finds nothing new), the SAME zero-legs
branch (or the SAME `"advance-step"` re-check) would re-fire on the next iteration with
identical inputs, re-invoking the planner synchronously forever within one call. A
regression test pins this directly: a real (unmocked) deadline-exceeded run with a
planner that always returns zero legs, and a leg that never appears in `/poll`, asserts
the planner is called EXACTLY once per `driveRunOnce` call (a 20-call runaway counter
fails the test loudly if this regresses, rather than relying on vitest's own timeout).

## 5. Why a `pending` leg only gets a fresh submit attempt from its OWN generation

`existingStepLegs` (used for the barrier check and for polling) spans every attempt
generation on purpose — an orphaned `pending`/`submitted` leg from an OLDER generation
must still block the barrier forever (never silently advance past it), and polling it is
always safe (a pure on-chain read, never creates duplicate work). But
`settleNonTerminalStepLegs`'s SUBMIT loop is deliberately gated to
`leg.attempt === run.attempt` — resubmitting an older generation's orphan risks firing a
brand-new, REDUNDANT on-chain transaction for work a planner that re-derives its plan
from live chain state (e.g. `ouronet.aqp-evict`) may have already independently covered
in the CURRENT generation. The accepted remediation for such an orphan is to hold the run
open forever (a human-operator-backstop case, matching `handleSubmitLeg`'s own
pre-existing "no retry cap" design) rather than either silently stranding it (the
original bug) or risking a duplicate transaction for it.

## 6. Why a `pending` leg never participates in the TTL circuit breaker

A "genuinely lost tx" — `submitted`, has a request key, never mines, never appears in
`/poll` — would defer `settleNonTerminalStepLegs` forever under §4's real-progress rule
alone, since neither a submit nor a poll ever mutates it. `isLegUnrecoverable(leg, now)`
bounds this: a `submitted` leg is "unrecoverable" once `now - leg.submitted_at` exceeds
the leg's OWN declared `config.ttl` (seconds) — Chainweb/Pact itself rejects an expired
command at mine time, so a leg past its own TTL can mathematically never land. When every
leg still open is unrecoverable, `handleFailRun` is called explicitly rather than
deferring forever. A `pending` leg (never even submitted) is NEVER considered
unrecoverable this way — `handleSubmitLeg`'s own no-retry-cap philosophy already accepts
that a perpetually-failing submission loops forever with a human operator as the
backstop, and this check must not silently change that just because the step happens to
also be driven through this branch.

## 7. Companion: `reconcileStrandedLegs` + `listStrandedSubmittedLegs`

§2/§3 prevent this stranding going forward; they do nothing for a leg a run already left
stuck BEFORE this fix shipped (or for any other cause of the same stuck-`submitted`-
forever shape this package hasn't anticipated). `listStrandedSubmittedLegs`
(`store/runs.ts`) is a new, status-agnostic, cross-run query — every `submitted` leg with
a request key, including under an already-terminal run (the ONLY way to heal one, since
`advanceInFlightRunsOnce`'s `listInFlightRuns` never revisits a terminal run again).
`reconcileStrandedLegs` (`runs-driver.ts`) groups the results by chain, polls each chain
at most once, and confirms/fails each leg from the real on-chain result. Deliberately does
NOT write yields the way `handlePoll` does for a live run — a leg stranded long enough to
need this sweep is, in practice, almost always under an already-terminal run with no live
yield pool left to usefully join. Host-driven cadence, same posture as
`codexCronotonTickOnce`/`advanceInFlightRunsOnce` — this package does not wire its own
schedule for it.

## 8. Testing

- `src/server/runs-driver.test.ts`, describe block "driveRunOnce — a zero-new-legs
  re-plan must NOT strand the step's own still-open legs": 8 tests — the original 5
  (defer-then-confirm-via-poll; make-no-progress-while-genuinely-pending-on-chain;
  give-a-pending-leg-its-own-submit-chance; TTL-expiry-fails-the-run;
  unchanged-zero-legs-ever behavior) plus 3 added while closing review-flagged gaps (a
  real-deadline anti-infinite-loop regression guard with a bounded planner-call counter;
  a mixed-TTL case — one expired leg, one fresh one — asserting the run is NOT
  prematurely failed; a cross-generation orphan case asserting no fresh submit for an
  older generation's `pending` leg, including a SECOND, fully unmocked `driveRunOnce`
  call proving the run still doesn't silently succeed on a later pass).
- `src/server/runs-driver.test.ts`, NEW describe block "executeAction's
  `"advance-step"` case": 2 tests — the §3 bug reached via the REAL, unmocked
  `advanceRun` (no forced mock at all), and a single-generation control case pinning
  unchanged behavior for the overwhelmingly common case.
- `src/server/runs-driver.test.ts`, describe block "reconcileStrandedLegs": 4 tests —
  confirm-a-stranded-leg-under-a-terminal-run (the exact hand-healing the handoff
  describes); mark-failed-and-leave-genuinely-pending-untouched; group-by-chain and
  ignore-pending-legs; pure no-op when nothing is stranded.
- `src/server/store/runs.test.ts`, describe block "listStrandedSubmittedLegs": 2 tests —
  cross-run/status-agnostic retrieval; empty-array no-op.

All new and existing tests pass (1715/1715 across 108 files, run twice for stability);
`tsc --noEmit` clean; build clean.

## 9. Out of scope

Per the handoff: RPS counter overcount and phantom lanes are contract defects (pact
agent / RPS derive-door), not this engine — explicitly not addressed here.
