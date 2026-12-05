# Streaming progress for the whole-chain dry run — Design

Handoff: `simulateChainBody`/the packaged `ChainedBuilder` "Dry run" panel runs
server-side and returns one JSON blob at the end — for a big cronoton the
operator stares at a frozen screen. Real case: `VaultRewardsEvictor` step 2
alone fans out to 172 legs, each a SIGNED `/local` round trip; the whole dry
run is hundreds of node calls. Per-STEP progress is not enough — a SINGLE step
(172 legs) is the main freeze; per-LEG progress within a step is the real win.

## Package changes (khronoton-core)

### 1. `src/server/chain-simulate.ts` — observation hooks

New exported `SimulateChainHooks` interface, fired DURING the existing walk:

```ts
export interface SimulateChainHooks {
  onStart?(info: { stepTotal: number; hasSingleTx: boolean }): void;
  onSingleTx?(singleTx: ChainSingleTxSimOutcome): void;
  onLeg?(p: { stepIndex: number; legDone: number; legTotal: number }): void;
  onStepStart?(p: { stepIndex: number; stepTotal: number; mode: "single" | "planner" }): void;
  onStep?(step: ChainStepSimOutcome, p: { stepIndex: number; stepTotal: number }): void;
}
export async function simulateChainBody(input, ctx, hooks?: SimulateChainHooks)
```

`onLeg` fires inside `simulatePlannerStep`'s existing `for (const leg of
normalized.legs)` loop, right after each leg's `executeCodexTransaction`
resolves — THE hook that unfreezes a 172-leg step. `onStepStart` fires before
each step; `onStep` fires right after that step's outcome is pushed; `onStart`
fires once up front; `onSingleTx` fires once, right after the singleTxFirst
probe resolves (success or thrown), only when a variant was supplied.

Every hook is wrapped in a new `safeHook(hook, ...args)` helper (try/catch,
swallow) — a hook observes the walk, it must never be able to break it. The
walk's own return value is byte-identical whether `hooks` is passed or
omitted; the hook calls are pure side effects with zero influence on
`outcome`/`steps`/`singleTx`.

### 2. Wire-shaped mirror + adapter method

`src/handlers/chain.ts` gained `ChainSimulateHooks` — a hand-maintained mirror
of `SimulateChainHooks` (same reason `ChainSimulateView` already mirrors
`ChainSimulationResult`: the server layer never imports UP from `handlers`),
confirmed field-for-field identical by direct comparison. Re-exported from
`src/handlers/index.ts`.

`src/provider/adapter.ts`'s `KhronotonAdapter` gained an OPTIONAL
`simulateChainStream?(body, hooks, opts?): Promise<ChainSimulateView>` —
same final result type as the pre-existing `simulateChain?`, not in
`REQUIRED_METHODS`, no reference adapter implements it (same posture as
`commitChain?`/`updateChain?`/`simulateChain?`). The TRANSPORT (chunked
NDJSON, SSE, a WebSocket, …) is entirely the adapter implementor's concern —
the package only guarantees the hook shape and walk order, and that the
resolved value is the real final `ChainSimulateView`, never a second,
possibly-divergent source of truth from the streamed events.

### 3. `ChainedBuilder` UI — incremental rendering

`handleSimulate` prefers `adapter.simulateChainStream` when present, building
a locally-accumulated `partial: ChainSimulateView` that grows via the hooks
(`onStep` pushes a step, `onSingleTx` sets the variant outcome) and calling
`setSim({...partial, steps: [...partial.steps]})` each time — a fresh object
per update so React re-renders, reusing the EXISTING `SimPanel` component for
step-card rendering exactly as asked, no new rendering path. A new
`simProgress` state (`{stepIndex, stepTotal, legDone?, legTotal?}`) drives a
live "Simulating step i/total · leg d/t" line — `legDone`/`legTotal` appear
only while a planner step is mid-fan-out (every `onStepStart` resets them,
so a later `single` step never inherits a stale leg counter). Falls back to
the pre-existing one-shot `adapter.simulateChain` unchanged when
`simulateChainStream` is absent — no regression.

`ensurePaneVisible("result")` was moved from after a successful resolve to
immediately on click — a long streaming run needs its progress line visible
for the WHOLE run, not only revealed once there's nothing left to show
progress on.

## Review finding, fixed before shipping

Nectar review caught a real gap: making the Result pane visible up front
(rather than only on success) meant a streaming run that populated `partial`
via a few hooks and then ultimately REJECTED (a transport drop mid-stream,
etc.) left the pane showing that partial data styled identically to a genuine
complete result — e.g. "Dry run: chain OK — 3/3 steps ok" for a real 10-step
chain that only got 3 steps in before dying, worse than the old behavior
(`sim` was always still `null` on a failure, since nothing had been set yet).
Fixed: the `catch` branch now always resets `sim` to `null` — a no-op on the
non-streaming path (already null there) — before alerting. New regression
test proves a mid-stream rejection never leaves a misleading partial summary
on screen.

Also addressed: a one-line comment explaining why `onLeg`'s
`prev?.stepTotal ?? p.stepIndex + 1` fallback exists (unreachable on this
package's own direct call order, but a real guard against a non-conforming
host transport delivering `onLeg` before `onStepStart`), and doc updates in
both `chain-simulate.ts`'s and `ChainedBuilder.tsx`'s own module docblocks,
which didn't yet mention the new streaming capability where a reader would
expect it.

## Review

Nectar correctness review (proportionate — a new feature spanning server
hooks, a wire-type mirror, and UI wiring): confirmed `safeHook` genuinely
swallows every hook call site with no direct-call bypass, confirmed the
`singleTx!` non-null assertion is safe on every reachable path, confirmed
`simulatePlannerStep`'s hook call is a pure side effect with zero influence
on its existing outcome computation, confirmed `ChainSimulateHooks`/
`SimulateChainHooks`'s wire-vs-server type mirrors are field-for-field
identical (no drift risk for a real NDJSON round trip), confirmed
`partial.ok`'s optimistic recomputation is purely cosmetic and read nowhere
but `SimPanel`'s own rendering. One real finding (the mid-stream-failure
partial-data leak above) fixed, with a dedicated regression test confirmed
red against the pre-fix code first, then green.
