# Bounded-concurrent leg submission — parallelize a parallel step's fan-out

## Problem

Hub-side handoff. `VaultRewardsEvictor`'s single evict step fans out to ~500-750 legs (one
`AQP-EVCT|C_EvictSingleReward` tx per reward). They submit STRICTLY ONE AT A TIME, ~4.4s apiece
(build→sign→gas-station→send), so ~650 legs take ~1 hour to submit — the chain only ever sees
~6-7 of them per ~30s block, well under the ~20-40 a 2M-gas StoaChain block could hold at
~47k-109k gas/leg (<20% full). The limiter is `runs-driver.ts`'s own serial submission
CADENCE, not block capacity and not confirmation (the poller is unaffected).

**Root cause, confirmed directly against current source:** `driveRunOnce`'s action-execution
loop —

```ts
for (const action of actions) {
  // for...of with await, not Promise.all: a parallel step's multiple
  // submit-leg actions must submit one at a time, never concurrently.
  const mutated = await executeAction(action, run, step, stepLegs, allRunLegs, now, ctx);
  if (mutated) progressed = true;
}
```

`advanceRun` (`pure/run-advance.ts` step 7) returns one `submit-leg` action per pending leg of
a parallel step; this loop awaits each serially. The comment names the bottleneck as a
deliberate design choice — it no longer needs to be.

## Approach

**A generic bounded-concurrency worker pool**, `pure/bounded-concurrency.ts`'s
`runWithBoundedConcurrency(items, concurrency, task)` — cursor-based work-stealing (shared
synchronous cursor, safe without a lock since JS never preempts between statements), returns
results in original item order, clamps `concurrency` up to `1` and down to `items.length`.
Pure in this codebase's own established sense (mirrors `split-plan.ts`'s classification): no
DB/chain/I-O of its own, only orchestrates a caller-injected async `task`.

**Failure semantics are the one real design decision here, not mechanical.** A bare
`Promise.all` over `concurrency` persistent "worker" loops would abort as soon as ANY task
rejects, abandoning siblings still in flight — for a real on-chain `submit` call, once fired,
there is no "abandon" (the network request is already sent; abandoning only means this
function stops WAITING for its result, risking a leg that's genuinely claimed with no DB write
ever recording what happened to it — reopening the exact stale-claim shape
`docs/work/khronoton-stale-claim-recovery/design.md` just closed). Each worker therefore
catches its OWN task's rejection internally and simply stops looking for MORE work, without
ever propagating out of its own async function — `Promise.all` over the workers themselves
always resolves once every worker has naturally finished (success or an internally-caught
failure). Only once every worker has truly finished does `runWithBoundedConcurrency` re-throw
the first error encountered, preserving the exact same audit-visible-failure contract
`driveRunOnce` already had (an uncaught action throw surfaces to `advanceInFlightRunsOnce`'s
per-run isolation, same as before this change).

**Wiring in `driveRunOnce`:** `advanceRun` only ever returns a HOMOGENEOUS `actions` array in
practice — confirmed directly against `pure/run-advance.ts`: every return is either all
`submit-leg` (step 7's `pending.map(...)` for a parallel step) or a single other-kind action.
Rather than relying on that invariant, the loop generally collapses a MAXIMAL CONTIGUOUS run of
`submit-leg` actions into one bounded-concurrency batch via `runWithBoundedConcurrency`, and
executes every OTHER action kind (`poll`/`advance-step`/`replan-step`/`fail-run`/`wait`) one at
a time, in order, exactly as before — a following non-submit action never starts until its
preceding submit batch has fully flushed, so overall action ordering is preserved even if a
future `advanceRun` change ever mixes kinds in one array. `progressed` is OR-reduced across the
batch's own per-item results, same semantics as the old per-action OR-reduce.

**New config knob:** `Config.submitConcurrency?: number` (`seams.ts`), default
`DEFAULT_SUBMIT_CONCURRENCY = 20` — bounded, not unbounded (never `Promise.all`s an entire
generation): large enough to capture essentially all the available speedup (~650 legs drain in
~15 blocks / ~8 min instead of ~1h), small enough to avoid a thundering herd on the gas station
(`DALOS.GAS_PAYER` sponsors every gasless leg) and the node's own `/send` endpoint. Effective
value is `Math.max(1, ctx.config?.submitConcurrency ?? DEFAULT_SUBMIT_CONCURRENCY)` —
clamping is redundant with `runWithBoundedConcurrency`'s own internal clamp (defense in depth;
the pure helper enforces its own contract regardless of what a caller passes).

## Why this is safe (traced directly, not assumed)

- **Per-leg safety is untouched.** Every `submit-leg` action in one batch targets a DISTINCT
  `legIndex` — a parallel step's pending legs are independent by construction (`advanceRun`'s
  own `pending.map(...)`), so no two concurrently-dispatched actions ever race the SAME leg's
  `claimLegForSubmit` guard. The claim-before-submit discipline (fenced by `claimedAt`, per
  `docs/work/khronoton-stale-claim-recovery/design.md`) remains the actual correctness
  boundary; concurrency never changes which leg a given `handleSubmitLeg` call operates on.
- **No intra-process DB race.** better-sqlite3 is synchronous/single-threaded within one
  process; concurrent `handleSubmitLeg` calls only actually interleave at their own
  `await executeCodexTransaction(...)` network call, never mid-DB-write (every DB statement
  inside one call runs to completion before any `await` yields control back to the event loop).
  Run-firing leadership (a single-leaseholder) means one process drives a given run at a time,
  so no cross-process SQLITE_BUSY risk is introduced either.
- **TTL headroom:** `estimateFanoutTtlSeconds` (`pure/fanout-ttl.ts`) still inflates a leg's
  `ttl` by `legCount`, sized for the OLD slow-submission assumption — faster submission
  clusters `creationTime`s closer together, but the already-inflated ttl comfortably covers
  the now-SHORTER real drain time. Harmless headroom, no change needed.
- **Only `submit-leg` is parallelized.** `poll`/`advance-step`/`replan-step`/`fail-run`/`wait`
  stay exactly as before — serial, in the order `advanceRun` returned them.

## Acceptance criteria

- [ ] A parallel step with K pending legs issues submits with at most `submitConcurrency`
      concurrent in flight — confirmed with a deterministic (deferred-promise, not
      timer-based) test proving the bound holds transiently across multiple waves, including a
      short final wave, not just in the final tally.
- [ ] All K legs eventually submit and confirm within the SAME `driveRunOnce` call.
- [ ] Non-submit actions still execute serially and in order; every existing
      `runs-driver.test.ts` case (poll batching, advance-step barrier, replan/duplicate-
      prevention, stranded-leg settle, stale-claim recovery) passes unchanged.
- [ ] `submitConcurrency` is honored when configured, clamped up to at least 1 when
      zero/negative, and defaults to `DEFAULT_SUBMIT_CONCURRENCY` (20) when omitted.
- [ ] A rejecting submit (e.g. the stale-claim fencing race) never abandons sibling submits
      already dispatched in the SAME batch — every sibling still gets to land before the
      error surfaces.
- [ ] Full suite + `tsc --noEmit` + build green; `DEFAULT_SUBMIT_CONCURRENCY` resolvable via
      the `/server` barrel (matching `CLAIM_LEASE_MS`'s own precedent); the pool helper itself
      stays internal (matching `step-deadline.ts`/`split-plan.ts`'s own precedent — neither is
      barrel-exported).

## Out of scope

- Any change to `pure/run-advance.ts`'s own decision logic — `advanceRun` is unaware this
  change exists; it still returns the same `RunAction[]` shape it always has.
- Any change to `estimateFanoutTtlSeconds`/`estimateStepDeadlineMs` — both remain correct,
  conservative headroom for the now-faster drain, per the handoff's own explicit note.
- Changing `AQP-EVCT|C_EvictSingleReward` or any other Pact entrypoint — purely a
  submission-cadence change.
- The AncientHoldings hub's own re-pin to `^0.35.0` and redeploy — hub-side follow-up, not
  this package's responsibility. The hub may set `submitConcurrency` in its own driver ctx
  config if a non-default value is wanted.
