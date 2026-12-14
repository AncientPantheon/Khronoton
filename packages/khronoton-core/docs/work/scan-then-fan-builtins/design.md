# Scan-then-fan engine built-ins — Design

## Problem

A Pact heavy scan costs gas against the 2,000,000 *transaction* block-gas ceiling, but
the identical scan at `/local` costs against 100,000,000 — effectively free. Today,
every planner that needs "scan off-chain, act on-chain" (`evict.ts`, `unstall.ts`,
`inject.ts`) hand-rolls its own version of the same three-part shape: read via
`dirtyReadPlan`, decide whether/how to split the resulting work, and (for `inject.ts`)
fall back to an alternative call when the primary one doesn't fit. A real vault
crossed the transaction gas ceiling purely by gaining ~45 users — a fate every
on-chain O(n) walk in the system shares. A hub-side handoff asks for this shape to be
a first-class, reusable engine primitive rather than something each new planner
rebuilds by hand.

## Approach

Ship three new, fully generic `StepPlanner`s under a new `khronoton.*` namespace,
composed via the chained-run engine's EXISTING multi-step + yield-carry machinery
(`yield_as` / `{"$yield":"<name>"}`) — no schema change, no `run-advance.ts` change, no
change to any existing planner. The worked example becomes a plain 3-step chain:

```
step 0: khronoton.dirty-read  (reads RPS.URH_FvtStalePresentUsers, yields "stale")
step 1: khronoton.fan         (fans {"$yield":"stale"} into slices of 12,
                                each slice -> AQP-FVT|CCp_FvtFixSlice)
step 2: ouronet.aqp-inject    (the existing, unchanged light inject)
```

**`khronoton.dirty-read`** — params `{ pactCode, payload?, chainId? }`. Calls the
existing `dirtyReadPlan` helper (unsigned, zero-signer, already used by 5 planners),
recursively unwraps Pact's `{"int": n}` integer encoding (the one generic,
value-preserving transform safe for ANY result shape — no domain-specific key
renaming, since a generic built-in can't know the callee's own key convention), and
returns `{ legs: [], yield: normalized }`. Zero legs + a yield is already a fully
supported, already-tested shape (`handleReplanStepInner`'s zero-legs branch writes the
yield before checking the barrier — see `0.31.0`'s own fix). A later step's
`planner_params_json`/`payload_json` references the result via `{"$yield":"<name>"}`
exactly as today; "surface list length so a later step can branch" needs no new
engine feature — the consuming planner (e.g. `fan`) just reads `.length`/
`Array.isArray` off the resolved value in its own JS body, the same way every
existing planner already inspects its own inputs.

**`khronoton.fan`** — params `{ from, size, pactCode, sliceParamName?, payload?,
... }`, where `from` is typically a `{"$yield":"<name>"}` reference resolved to an
array before the planner runs (existing `resolvePlannerFor` mechanism, unchanged).
Chunks `from` into disjoint slices of at most `size` items (last slice may be
smaller — plain fixed-size chunking, literally matching the handoff's
`fan(list, size)` spec; NOT the existing gas-adaptive `splitPlan` prober used by
`unstall.ts`, which solves a different problem and would surprise an author who
explicitly chose a size). Builds one `PlannedLeg` per slice, each payload carrying
the slice under `sliceParamName` (default `"slice"`) merged with any fixed `payload`
— the callee's own Pact code reads it via `(read-list "slice")`, so no new
string-templating engine is needed; Pact's own payload-binding is the substitution
mechanism, already fully general. An empty `from` returns zero legs, and the step's
barrier clears vacuously (same already-shipped "nothing owed" behavior) — the chain
proceeds past it cleanly with no special "skip if empty" feature required.

**`khronoton.fits`** — params `{ primary: {pactCode, payload?}, fallback:
{pactCode, payload?}, ... }`. Simulates `primary`; on success, plans it as the one
leg. On the shared gas-refusal signal (`typeof result.gasUsed === "number"` — already
the de facto cross-codebase convention `attemptSingleTxFirst`/`evictPlanner`/
`injectPlanner`/`unstallPlanner`'s own probe all key off), plans `fallback` instead.
Any other simulate failure rethrows as a genuine error. This is `injectPlanner`'s own
existing `CC_InjectFinalize` → `CC_Inject` pattern, generalized to two arbitrary
caller-supplied calls instead of two hardcoded Ouronet entrypoints.

All three register in `STEP_PLANNERS` (`planners/registry.ts`) exactly like the 5
existing planners, and gain `BUILTIN_DESCRIPTORS` entries so the offline JSON-Schema/
Markdown docs generator picks them up — the only other touch point, since the live
ChainedBuilder UI already renders any planner name + a raw JSON params textarea with
no per-planner form code to extend.

**Alternatives considered:**
- *New multi-action-per-step schema* (a step internally sequences read → branch →
  act) — rejected: no existing precedent, would need new schema columns and new
  `run-advance.ts` semantics, far larger blast radius for the same worked example,
  which the existing multi-step + yield-carry mechanism already expresses cleanly.
- *Gas-adaptive fan sizing (reuse `splitPlan`)* — rejected for `fan` specifically: the
  handoff's own signature (`fan(list, size)`) asks for caller-controlled sizing;
  `splitPlan`'s adaptive probing solves "I don't know how big a safe batch is," a
  different, already-served use case (`unstall.ts` keeps using it unchanged).
- *Migrate `evict`/`unstall`/`inject` onto the new built-ins now* — rejected: these
  are production, already-hardened planners; rewriting them is a separate, riskier
  change with no urgency attached to this handoff, and is explicitly left alone.

## Acceptance criteria

- [ ] `khronoton.dirty-read` runs an arbitrary Pact expression at `/local` (no gas, no
      signing, no tx — via the existing `dirtyReadPlan`), unwraps Pact's `{"int":n}`
      integer encoding recursively, and yields the result under the step's
      `yield_as` name while producing zero legs.
- [ ] A later step's `planner_params_json` can consume that value via
      `{"$yield":"<name>"}` using the existing, unmodified resolution mechanism.
- [ ] `khronoton.fan` splits a bound list into disjoint, fixed-size slices (last
      slice may be smaller) and emits one parallel leg per slice, each carrying its
      slice in the payload under a configurable key.
- [ ] `khronoton.fan` given an empty list produces zero legs, and the step's barrier
      clears normally (chain proceeds to the next step) with no special-case code.
- [ ] `khronoton.fits` simulates a primary call and plans it when it fits; on a
      gas-refusal simulate failure it plans a declared fallback call instead; on any
      other simulate failure it rethrows as a genuine error.
- [ ] The worked example (dirty-read stale users → fan into 12-user
      `CCp_FvtFixSlice` slices → the existing light inject) is expressible end-to-end
      as a 3-step chain using only the new built-ins plus the existing, unmodified
      `ouronet.aqp-inject` planner.
- [ ] `evict.ts`, `unstall.ts`, `inject.ts`, the step/run schema, and
      `pure/run-advance.ts` are byte-identical before and after — every existing
      cronoton's behavior is unchanged.
- [ ] All three planners are registered in `STEP_PLANNERS` and have matching
      `BUILTIN_DESCRIPTORS` entries for the offline schema/docs generator.
- [ ] Full test suite (run twice for stability) + `tsc --noEmit` + build pass; nectar
      review completed.

## Out of scope

- Migrating `evict.ts`/`unstall.ts`/`inject.ts` to use the new built-ins.
- Any ChainedBuilder UI form-rendering work (the existing raw-JSON params textarea
  already supports any planner name/params combination unchanged).
- Gas-adaptive/auto-sized fanning for `khronoton.fan` (that remains `splitPlan`'s,
  `unstall.ts`-only, job).
- A generic value-introspection/path-access syntax for `$yield` (e.g.
  `{"$yield":"name.length"}`) — each new planner introspects its own resolved value
  in JS instead.
- Any multi-action-per-step schema or `run-advance.ts` change.
- Domain-specific key renaming (kebab-case → camelCase, etc.) inside
  `khronoton.dirty-read`'s generic normalization — only Pact's generic `{"int":n}`
  encoding is unwrapped; a consumer expecting a specific object shape handles that
  itself, same as every existing planner already does for its own on-chain reads.
