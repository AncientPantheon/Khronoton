# `ouronet.aqp-evict` scale-awareness — Design

Handoff: "aqp-evict must be SCALE-AWARE — sliced read + per-leg fan-out + TTL sized
to batch mining time." Supersedes prior aqp-evict handoffs (0.28.0/0.28.1/0.28.2).

## Critical finding: Part 1's cursor-loop premise is not achievable from this package

The handoff's PART 1 asked for a cursor loop over `AQP-EVCT::URHC_BuildEvictSlicePlan`,
assuming it is a resumable/paginated reader whose per-call compute cost is bounded by
`sliceSize` (cheap, `/local`-only calls accumulated in JS memory). **This is not what
the contract does.** Fetched the real module source live (`describe-module
"ouronet-ns.AQP-EVCT"` via Pythia's `/stoachain/read`) and read it directly:

```pact
(defun URHC_BuildEvictSlicePlan:object (fvt-id:string slice-count:integer)
    @doc "HEAVY. The inventory already PARTITIONED into <slice-count> disjoint slices..."
    (let
        (
            (legs:[object] (URHC_BuildEvictPlans fvt-id))   ;; <- the FULL heavy scan, every call
        )
        (let ((per:integer (UC_CeilDiv (length legs) ...)))
            {"leg-count" : (length legs)
            ,"per-slice" : per
            ,"slices"    : (map (lambda (s:integer) ...) (enumerate 0 (- slice-count 1)))}
        )
    )
)
```

`URHC_BuildEvictSlicePlan` computes `URHC_BuildEvictPlans` (the exact same full
user/score-surface scan) IN FULL on every single call, then partitions the
already-computed in-memory result into `slice-count` chunks — all within one Pact
call, returned together. It is a WRITE-side batching convenience (shaping output
into the four parallel arrays `CCp_EvictMultiRewards` consumes), never a read-side
pagination primitive. Calling it `N` times in a loop would not bound per-call
compute — every call pays the identical full-scan cost — and would make TOTAL node
compute strictly worse (N× the already-heavy scan), not better.

Confirmed the underlying heavy readers `URHC_BuildEvictPlans` composes have no
cursor/offset either: `RPS.URH_FvtPresentUsers(fvt-id:string)` and
`RPS.URHC_BuildInjectScorePlans(fvt-id:string)` — both take only `fvt-id`, no
pagination parameter at all (confirmed by reading `ouronet-ns.RPS`'s own source,
also fetched live).

**Conclusion: there is no on-chain primitive today that bounds a single plan-read's
compute cost for an arbitrarily large vault.** A true fix requires an on-chain
contract change (adding real pagination to `URH_FvtPresentUsers`/
`URHC_BuildInjectScorePlans`), which is out of scope for this client package —
flagging as a contract-side follow-up, not attempting a loop that would not work.

## What was actually implemented

### Part 1 (interim, achievable): decouple the plan-read ceiling from the write ceiling

Validated live against the node: a `/local` read accepts a `gasLimit` up to at
least 1,000,000,000 with no rejection, and returns in ~200ms regardless of the
declared ceiling (gas is a CAP on a `/local` call, not an actual cost — a
`dirtyRead` buys no gas and is never mined). `dirtyReadPlan`'s own gasLimit used to
resolve via `resolveCeiling` — the SAME live-`getBlockGasLimit`/`AUTO_GAS_CEILING`
(2,000,000) resolution `simulate`/`fire`/`submit` use for a MINED write's real
budget. That was always a borrowed convenience, and it broke live: Ouronet's own
heavy, user-count-scaling plan reads measured 5,000,000-15,000,000+ gas on real
vaults, well past 2,000,000, so a correctly-shaped plan read failed with "Gas limit
exceeded" despite costing nothing and never touching a block.

Fixed: new `PLAN_READ_GAS_CEILING = 100_000_000` constant (`seams.ts`, re-exported
from `/server` alongside `AUTO_GAS_CEILING`) — ~7× the heaviest measured real read,
generous headroom. `dirtyReadPlan` now resolves `ceilingOverride ?? PLAN_READ_GAS_CEILING`
directly — no live fetch, no cache, fully decoupled from the block/mined ceiling.
All 5 planner call sites (`evict`/`unstall`/`stoa-wrap`/`stoa-unwrap`×2) stopped
passing `ctx.config?.autoGasCeiling` as the override, since that is a WRITE-side
knob an operator might configure independently of what a read needs.

**This is NOT a scaling fix for an unboundedly large vault** — a read whose REAL
compute cost approaches 100M gas would hit the node's `/local` TIME limit long
before the gas figure matters (per the handoff's own correct framing: compute TIME,
not gas, is the real ceiling on a single whole-plan read). It is the correct,
validated fix for EVERY vault size measured so far (heaviest real read: ~15M gas,
`OuroLpFarm`), closing both of the two vaults the live test matrix showed failing.

### Part 2 (write phase): already correct, no change needed

The per-leg fan-out (`legs.map(...)` → one `CC_EvictSingleReward` per plan entry)
already handles any N once the plan read succeeds — confirmed no artificial cap
exists anywhere in the fan-out construction. The 0.28.2 fix already made this
reachable; it just never got exercised live because the read died first.
`CCp_EvictMultiRewards` batching (the handoff's "optional" cut-tx-count path) is
explicitly not implemented — not needed per the handoff's own framing (wall-clock
is gas-bound either way; batching only helps if tx-count itself becomes an
operational problem, which it hasn't been flagged as).

### Part 3 (TTL sizing): implemented

New pure, testable `pure/fanout-ttl.ts`: `estimateFanoutTtlSeconds({legCount,
perLegGas, gasPerSecond, safetyFactor, baseTtlSeconds})` computes
`ttl >= (legCount * perLegGas) / gasPerSecond * safetyFactor`, floored at the
step's own configured `baseTtlSeconds` (never shrinks it) and capped at
`CHAINWEB_MAX_TTL_SECONDS - 1h` (never emits an invalid ttl). Defaults: 150,000 gas
(the heaviest measured per-leg cost — a triplet/coil evict lane), chain 0's own
measured throughput (2,000,000 gas / 30s block), and a 2× safety margin.

Why this was a real gap, verified by reading the actual engine (not assumed): a
`mode:'planner'` step's `stepMode: 'parallel'` means `run-advance.ts`'s `advanceRun`
returns ONE `submit-leg` action per pending leg — ALL of them at once, for N pending
legs. `runs-driver.ts`'s own loop awaits each `executeCodexTransaction(..., "submit",
...)` call in a `for...of` (never `Promise.all`, to avoid concurrent double-submit),
but does NOT wait for mining/confirmation between legs — only for the submit
network round-trip. So all N legs' `creationTime` (stamped fresh per leg at this
call, confirmed in `buildTransaction`'s own doc) land within the same short window
regardless of N — submission is fast; MINING is the slow part, and `ttl` is
measured from `creationTime`, not from actual inclusion. A fixed step `ttl`
(default 600s, sized for ONE transaction) was never audited against an N-leg
fan-out's TOTAL mining time — exactly the handoff's "TTL trap."

Applied only to the fanned-out `CC_EvictSingleReward` legs (`fanoutConfig =
{...config, ttl: estimateFanoutTtlSeconds(...)}`), computed AFTER the single
combined `CC_FullEvictRewards` leg's own early-return path — the common/no-fanout
case pays nothing extra. `fullLeg` itself keeps the step's own configured `ttl`
unchanged (it is always exactly one transaction, never a multi-leg concern).

## Flagged, not fixed: the barrier-deadline re-plan risk (Part 3's second half)

Investigated by reading `pure/run-advance.ts` and `runs-driver.ts`'s
`handleReplanStepInner` directly, not assumed. Finding: `RUN_STEP_DEADLINE_MS`
(default 600,000ms = 10 minutes, the whole-step barrier timeout — separate from a
single transaction's `ttl`) is checked on every `advanceRun` pass; if it passes
while the barrier (`legs.every(confirmed)`) is NOT met, `replanOrFail` fires
`{kind: "replan-step", ...}` for any `mode:'planner'` step with replan budget left
— **unconditionally**, with no check for whether the step's legs are merely
`submitted` (honestly in-flight, awaiting mining) rather than genuinely `failed`
or stuck. `handleReplanStepInner` then calls the planner fresh and inserts a NEW
leg generation. For `evictPlanner` specifically, a re-plan triggered while many
prior-generation legs are still `submitted` (not yet mined, so on-chain claimable
hasn't dropped to zero for them yet) would re-include those same outstanding
beneficiaries in the new generation — genuine duplicate submission, exactly the
risk the handoff's acceptance criteria warn against.

**Immediate mitigation available today, no code change:** `runStepDeadlineMs` is
already a configurable `Config` field (`ctx.config?.runStepDeadlineMs ??
RUN_STEP_DEADLINE_MS`) — any consumer driving an evict-heavy cronoton should raise
it well above the estimated full-batch mining time (the same order-of-magnitude
reasoning as `estimateFanoutTtlSeconds`), independent of any code change here.

**Deeper fix, deliberately NOT attempted in this pass:** making the deadline-exceeded
replan trigger distinguish "genuinely stuck" from "legitimately still draining a
large in-flight batch" would mean modifying `run-advance.ts`'s core pure decision
function — a small, heavily-reviewed state machine whose blast radius is every
cronoton run in the system, not just evict's. This deserves its own dedicated
shape→plan→build→review cycle, not a late addition bundled into an already-large
response. Flagged here as a follow-up task, not silently left undiscovered.

## Review

Nectar correctness review (two passes, given the business-logic weight): the
ceiling-decoupling + TTL-sizing changes came back with no findings — confirmed
`resolveCeiling`'s 3 write-side callers are untouched, confirmed no other file
derives a plan-read ceiling from the write-side config, hand-verified
`estimateFanoutTtlSeconds`'s arithmetic independently of its own tests, confirmed
the shallow-copy `fanoutConfig` never mutates the shared `config` object and is
computed only on the fan-out path (never on the common single-leg path), confirmed
`ttl`'s unit (seconds) is consistent end-to-end, and confirmed no stale doc
describes the old shared-ceiling behavior as current.
