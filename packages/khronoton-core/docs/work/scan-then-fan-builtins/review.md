# Scan-then-fan engine built-ins — Review

Scope: all uncommitted work for this topic — modified `src/builtins/descriptors.ts`,
`src/builtins/descriptors.test.ts`, `src/server/index.ts`; new
`src/server/pure/unwrap-pact-int.ts` (+ test), `src/server/planners/dirty-read.ts`
(+ test), `src/server/planners/fan.ts` (+ test), `src/server/planners/fits.ts`
(+ test), `src/server/planners/khronoton-builtins-integration.test.ts`. Reviewed
against `docs/work/scan-then-fan-builtins/design.md` and `plan.md`.

Lenses applied: correctness, conventions, security (injection surface), tests —
all performed inline by direct code reading (11-file diff, within the skill's
"inline or agents, your call" tier), validated adversarially against the actual
source rather than the task's own description of it.

## Independent ground-truth verification (summary)

- **(a) Zero production-planner diff** — confirmed myself: `git diff main --
  evict.ts unstall.ts inject.ts store/steps.ts store/chain.ts
  pure/run-advance.ts` → 0 lines, both before and after the one fix below.
- **(b) `unwrapPactJson`** — `isIntShape` checks `Object.keys(value).length === 1
  && keys[0] === "int"`, so `{"int":3,"other":"x"}` is correctly NOT treated as
  int-shaped (2 keys) and passes through the generic-object branch unchanged.
  `{"int":1.5}` matches the shape but `unwrapIntValue` returns `undefined`
  (`Number.isInteger(1.5)` is false, and it's not a digit-string), so the
  original object is returned as-is, not thrown. Containers are rebuilt via
  `.map`/`Object.fromEntries`, never mutated in place — confirmed by the
  dedicated non-mutation test comparing a pre-call snapshot.
- **(c) Zero-legs-plus-yield path** — read `runs-driver.ts`'s
  `handleReplanStepInner` directly: the yield write (`upsertYield`) happens
  before the `isStepBarrierCleared(existingStepLegs)` check, and
  `isStepBarrierCleared` is `existingStepLegs.every(...)`, which is vacuously
  `true` for `[]`. Since `dirtyReadPlanner` never calls `insertRunLeg` on any
  pass, `existingStepLegs` for its step index is `[]` on every pass, so it
  reaches the "genuinely cleared" branch every time, not just the first.
- **(d) `fan.ts` chunking** — hand-verified: 25 items/size 12 →
  starts `0,12,24` → slices `[12,12,1]`; 24 items/size 12 → starts `0,12` →
  loop condition `24 < 24` false, stops → `[12,12]`, no trailing empty slice.
  Matches both the design doc's claims and the test file's assertions.
- **(e) `fits.ts` two-tier logic** — primary success returns before the
  fallback leg is even constructed (`if (primaryResult.ok) return [primaryLeg]`
  precedes any reference to `fallback`). The gas-refusal check
  (`typeof primaryResult.gasUsed !== "number"`) matches `executor.ts`'s
  `runSimulate`, where the `gasUsed > ceiling` refusal branch is the only path
  that sets a numeric `gasUsed` on an `{ok:false}` `SimulateResult`.
- **(f) Signer/config sourcing** — `fan.ts`/`fits.ts` both read
  `config_json`/`gas_payer_json`/`signers_json` off the step row, never
  `planner_params_json`, with the "empty signers" guard firing before any
  chain call. `dirty-read.ts` deliberately reads neither `gas_payer_json` nor
  `signers_json` at all — by design, since `dirtyReadPlan` is an unsigned,
  zero-signer `/local` read (confirmed in `executor.ts`'s own doc comment);
  there is no signer guard to check there because there is no signer.
- **(g) Integration test's proof value** — read in full. It drives a real
  `driveRunOnce` over 2 passes against a real in-memory `better-sqlite3` DB,
  asserts the yield pool's exact content, reconstructs the original 25-item
  array by concatenating the 3 fanned legs' `payload.slice`, and carries the
  run through to a `confirmed` `ouronet.aqp-inject` leg whose `pactCode`
  contains `CC_InjectFinalize` and whose `payload` matches the real
  `injectPlanner` fields exactly — `injectPlanner` is imported directly (not
  mocked) to trigger its own `registerStepPlanner` side effect, and a
  self-registration sanity check asserts `getStepPlanner(...)` returns the
  exact imported function references. Not vacuous.
- **(h) Descriptor/schema consistency** — `BUILTIN_DESCRIPTORS` entries' params
  (`pactCode`/`payload`/`chainId`; `from`/`size`/`pactCode`/`sliceParamName`/
  `payload`; `primary`/`fallback`) match each planner's real parsed param
  names exactly, side by side.
- **(i) Injection surface** — `executor.ts`'s `buildTransaction` and
  `dirtyReadPlan` both bind payload values exclusively via `builder.addData(key,
  value)`, never string-concatenation into `pactCode`; all three new planners
  preserve this. `pactCode` itself is now caller-supplied (via
  `planner_params_json`) rather than hardcoded in the planner's own source —
  but this is not a new trust boundary: `store/steps.ts`'s `CodexCronotonStepRow`
  already lets a `mode:'single'` step's author supply arbitrary `pact_code`
  directly; these built-ins extend the identical existing authoring trust
  level to a `mode:'planner'` step, with the same addData-only data-binding
  discipline. No new injection surface.
- **(j) Stale doc comments** — found and fixed one (see below). Checked
  `registry.ts`'s "5 existing built-ins" comment (line 68): that sentence
  describes the yield-carry feature's own historical compatibility invariant
  at the time it shipped (bare-array return staying valid for built-ins that
  predate yields), not a current built-in count — left as-is, not misleading.

## Findings

### [LOW] Stale built-in count in barrel-ordering comment
- **Where:** `src/server/index.ts:186` (pre-fix)
- **Evidence:** `// AFTER the planner exports above so the 5 built-ins are registered by the time` — written when 5 planners existed; this topic adds 3 more (`dirty-read`/`fan`/`fits`) immediately above this comment, making the true count 8.
- **Why it matters:** A future reader checking "how many built-ins does this barrel register" gets a stale, now-wrong number right next to the exact export lines that just changed it.
- **Suggested fix:** Update `5` to `8`.
- **Verdict:** CONFIRMED — validated by reading the current export list (5 original + 3 new = 8) and the comment's unchanged wording.
- **Resolution:** Fixed — changed to `// AFTER the planner exports above so the 8 built-ins are registered by the time`. `tsc --noEmit` and the full suite re-ran clean after this edit (see below).

No other CONFIRMED findings across correctness, conventions, security, or tests.

## Clean pass confirmation

Run after the one applied fix (index.ts comment only):

```
$ npx tsc --noEmit
(no output — clean)

$ npx vitest run
 Test Files  113 passed (113)
      Tests  1754 passed (1754)

$ git diff main -- .../evict.ts .../unstall.ts .../inject.ts .../store/steps.ts .../store/chain.ts .../pure/run-advance.ts | wc -l
0
```

Behavioral verification: the integration test itself IS the end-to-end
behavioral check against design.md's worked example (dirty-read 25 stale users
→ fan into 3 slices of ≤12 → unmodified `ouronet.aqp-inject`), run above as
part of the full suite and separately in isolation (6 files / 73 tests, all
passed).

Round count: 1 (one LOW finding, fixed, re-verified clean).

## Recommendation

**Ship as-is.** The feature is purely additive, the zero-diff constraint on
`evict.ts`/`unstall.ts`/`inject.ts`/`store/steps.ts`/`store/chain.ts`/
`pure/run-advance.ts` is independently confirmed (not just trusted), the three
new planners correctly reuse the existing `dirtyReadPlan`, gas-refusal signal,
and yield-carry/zero-legs machinery with no engine changes, the integration
test provides genuine (non-vacuous) end-to-end proof, and the only finding was
a one-line stale doc comment, now fixed. Full suite green (113 files / 1754
tests), `tsc --noEmit` clean.
