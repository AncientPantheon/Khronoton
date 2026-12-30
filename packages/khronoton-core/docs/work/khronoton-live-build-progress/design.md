# `khronoton-live-build-progress` — Design

## Problem

The Ouronet Hub (a khronoton-core consumer) wants to show, live, the pace at which a firing
cronoton constructs its transactions — legs/sec, a climbing "Signing X/N" fraction — for a real
FIRE, not just the authoring UI's dry-run (`SimulateChainHooks.onLeg` already gives this for
`chain-simulate.ts`'s simulate path). On a live run, `submitted_at`/`confirmed_at` already tick
per-leg (delivery/confirmation are observable), but the BUILD phase has no per-leg signal at all —
`claimed_at` is the only thing written before build, and it's written (functionally, if not
literally in one SQL statement) all at once for a step's whole fan-out, immediately before the
slow part even starts. Pre-0.37.4 this build phase was genuinely the dominant cost (~19 min for a
251-leg step); 0.37.4's `simulateBatch` gas sizing collapsed it to seconds, but it remains a real,
currently-unobservable phase — exactly the one OuronetUI wants to visualize.

Full handoff: `/home/ancientbox/ClaudeWS/StoaChain/_hub/AncientHoldings/docs/work/
construction-progress-stream/HANDOFF-khronoton-live-build-progress.md`.

## Approach

**Shape (B): a dedicated per-leg `built_at` column**, per the handoff's own explicit preference —
fits the Hub's existing leg-row model with no new streaming protocol, and is durable across a
worker reload (unlike an in-memory-only hook).

**Why not reuse `claimed_at`** (the handoff's other named option under (B)): `claimed_at` is
already a live fencing token — `claimLegForSubmit`'s own `WHERE status='pending' AND claimed_at IS
NULL` guard, and every later `markLegSubmitted`/`releaseLegClaim` call fences on `claimed_at = <the
original claim's token>`. Writing a NEW timestamp into it after build would invalidate every later
fencing check that still expects the original claim token, reopening exactly the concurrency gap
`claimed_at` was introduced to close (`docs/work/khronoton-stale-claim-recovery/design.md`). A
dedicated, purely-observational column sidesteps this entirely — it never participates in any
fencing/correctness check, matching the handoff's own "purely additive observability" constraint.

**New column.** `codex_cronoton_run_legs.built_at TEXT`, nullable, added via the existing
`ensureColumn` idempotent-migration helper (`schema.ts`) — the same mechanism `claimed_at`/
`batch_id`/`reference_tag` already went through, covering both a fresh install and an
already-provisioned database via one code path. Stamped ONLY on a successful build (never on a
build failure — mirrors `submitted_at`/`confirmed_at`'s own "only stamped on genuine completion"
convention), monotonically before `submitted_at` is ever written for that leg.

**New store function.** `markLegBuilt(legId: string, builtAt: string, dep: DbDep): void` — an
UNCONDITIONAL `UPDATE codex_cronoton_run_legs SET built_at = ? WHERE id = ?`, no status-transition
guard, never throws. Deliberately NOT fenced like `markLegSubmitted`/`claimLegForSubmit` — this
column never gates or races against anything, so the simplest possible write is also the correct
one. Called once per leg, from `runs-driver.ts` (which owns `ctx.db`; `executor.ts` stays DB-free
by design, per its own existing layering).

**The real engineering question: genuine per-leg granularity, not a renamed bulk stamp.** There are
two call sites in `runs-driver.ts` where a leg's command gets built+signed on a live run:

1. **`handleSubmitLeg`** (the one-leg-at-a-time path, used for non-Pythia hosts and for any batch
   that doesn't route through `submitBatchViaPythia`). This calls the monolithic
   `executeCodexTransaction(definition, "submit", ctx)`, which does build+sign+submit in one call
   with no exposed build-complete hook. Restructuring it to separate build from submit would touch
   `submitTransaction`'s own 504-recovery resilience logic — out of scope for a purely additive
   observability change. Pragmatic choice: stamp `built_at` immediately before `markLegSubmitted`,
   using the same moment. Since `handleSubmitLeg` itself already runs per-leg (via
   `runWithBoundedConcurrency`), this still ticks one leg at a time, in real wall-clock order — it
   just means `built_at` and `submitted_at` coincide for this path, which is honest (this path
   genuinely builds-then-immediately-submits one leg as a single unit) rather than a regression.

2. **`submitBatchViaPythia`** (the actual bottleneck case — a large Pythia-routed fan-out, e.g. the
   Hub's own 251-leg evict step). Two branches:
   - The non-batched `else` branch already loops over `claimed` one leg at a time, calling
     `buildAndSignForDelivery` per leg — `runs-driver.ts` can stamp `built_at` directly after each
     call in that existing loop, no `executor.ts` change needed.
   - The batched branch calls `buildAndSignBatchForDelivery` ONCE for the whole claimed set, which
     internally signs each AUTO-gas leg in its own loop (`buildAndSignAutoGasGroup`) inside
     `executor.ts`. Without a hook INTO that loop, `runs-driver.ts` only learns about every leg's
     completion at the same moment (when the whole call returns) — which would just be a
     differently-named bulk stamp, not the genuine granularity the handoff asks for. So
     `buildAndSignBatchForDelivery` gains a new OPTIONAL trailing parameter,
     `onLegBuilt?: (index: number) => void`, invoked synchronously (never awaited, never allowed to
     throw past the call site — mirrors `chain-simulate.ts`'s own `safeHook` convention exactly)
     immediately after each definition's result is written as a success, for BOTH the manual-gas
     split and the AUTO-gas group's own per-leg loop. `index` is the position into the `definitions`
     array the caller passed in — `runs-driver.ts` already holds the matching `claimed` array in the
     same order, so it maps `index` straight back to the real `leg.id`.

   This keeps `executor.ts` completely DB-free (the parameter is a plain synchronous callback, no
   `Database`/`DbDep` type ever enters that file) while still letting `runs-driver.ts` write a
   genuinely per-leg `built_at` the instant each leg's own signing work finishes, even inside one
   batched call.

**Not adding a public `onBuildLeg` host hook (the handoff's shape (A)).** The new
`onLegBuilt` parameter on `buildAndSignBatchForDelivery` is internal plumbing consumed by
`runs-driver.ts` itself, not re-exposed on `RunsDriverCtx`/`Config` as a host-facing capability —
the handoff explicitly prefers (B), and exposing a redundant second observability surface (A) that
nobody asked to consume would be unneeded scope. If a future consumer genuinely needs (A) instead,
the parameter already threading through `buildAndSignBatchForDelivery` makes that a small, isolated
follow-up, not a rewrite.

### Alternatives considered

1. **Reuse `claimed_at`** — rejected (correctness risk to the existing fencing discipline — see
   above).
2. **A public `onBuildLeg` host hook (shape A) instead of a DB column** — rejected: the handoff
   explicitly prefers (B) for durability across a worker reload and because it needs no new
   streaming protocol on the Hub's side; building (A) instead would ship the less-preferred, less
   durable option for no added value since nobody asked to consume it.
3. **Stamp `built_at` in bulk, right after `buildAndSignBatchForDelivery` returns, for every leg at
   once** — rejected: technically satisfies "a column exists," but is indistinguishable from
   today's `claimed_at` bulk-jump for the exact scenario (a large Pythia-batched fan-out) the
   handoff cares about most — would not actually close the gap being asked to close.

## Acceptance criteria

- [x] `codex_cronoton_run_legs` gains a nullable `built_at TEXT` column, added via `ensureColumn`
      (covers both a fresh install and an upgrade of an existing database through one code path).
- [x] `CodexCronotonRunLegRow.built_at: string | null` reflects the new column; `listRunLegs`/
      `listRunLegsByBatchId`/every other existing `SELECT *`-based reader sees it with no changes
      needed to those functions themselves.
- [x] New `markLegBuilt(legId, builtAt, dep)` store function, unconditional, never throws, never
      fences on status/claim — purely observational.
- [x] `built_at` is stamped on EVERY successful leg build on a live run, via BOTH
      `handleSubmitLeg` (coincident with `submitted_at` for that path, documented as intentional)
      and `submitBatchViaPythia`'s two branches (non-batched: per-leg in the existing loop; batched:
      via the new `onLegBuilt` callback threaded into `buildAndSignBatchForDelivery`/
      `buildAndSignAutoGasGroup`, firing once per leg as that leg's own build genuinely completes —
      not once for the whole group).
- [x] `built_at` is NEVER stamped for a leg whose build failed.
- [x] `built_at ≤ submitted_at ≤ confirmed_at` holds for every leg that reaches `confirmed`, for
      every existing test fixture exercising the full lifecycle.
- [x] Zero change to delivery or confirmation behaviour — a test proves `markLegSubmitted`/
      `markLegConfirmed`'s own existing guards/fencing are unaffected.
- [x] Full suite green, `tsc --noEmit` clean, `npm run build` clean.

## Review round

**Reviewed via nectar** — tried to break the index-mapping correctness of the batched `onLegBuilt`
callback across `buildAndSignAutoGasGroup`'s chainId-grouping, whether `markLegBuilt` could ever
fire on a failed build at any of the three wiring points, concurrency safety of the deliberately
unfenced write, `safeHook`'s swallow-the-throw behavior at both call sites, completeness of the
`ChainedBuilder.test.tsx` fixture fix (grepped the whole tree for any other hand-built
`CodexCronotonRunLegRow`-shaped literal — none found), and test vacuity.

Found one real inconsistency (LOW/borderline-MEDIUM): `BuildAndSignResult.requestKey` is typed
`string | null` — a successful build (`ok: true`) can still derive a `null` requestKey when the
signed artifact's `hash` isn't a string. `submitBatchViaPythia`'s own finalize loop already treats
`ok:true` + `requestKey:null` identically to a failure (releases the claim, audits
`submit_failed`), but both Pythia-routed `onLegBuilt`/`markLegBuilt` call sites were gating only on
`.ok`, not `.requestKey` — `handleSubmitLeg`'s own gate already checked both. **Fixed**: both
`buildAndSignBatchForDelivery`'s internal success sites (manual-gas branch and the AUTO-gas group's
per-leg loop) now gate the hook on `requestKey` truthy too, matching `handleSubmitLeg`'s existing
discipline. Proved non-vacuous via revert-and-reproduce. Fixing this also surfaced a real
test-quality gap in two of the hook's own unit tests ((j)/(k)/(n) in `executor.test.ts`), which
never set their own `universalSignTransaction` mock and were inheriting a non-string `hash` from
whatever sibling test last configured the shared mock — meaning they were only ever exercising the
`ok:true`-with-null-`requestKey` path, not a genuine success. Fixed by giving each test its own
explicit, self-contained mock returning a valid string hash, matching this file's own existing
convention in tests (a)/(d)/(l).

## Out of scope

- A public `onBuildLeg` host hook (shape A) — see "Alternatives considered."
- Any change to the simulate-path `SimulateChainHooks.onLeg` surface — stays exactly as-is.
- Exposing `built_at` on any public HTTP endpoint — that's the Hub's own job, consuming the leg rows
  it already reads today (no khronoton-core API surface needs to change for this).
- Any change to `claimed_at`'s own semantics, lifecycle, or the stale-claim-lease sweep.
