# 0.28.1's gas-exceeded regex never matched the real on-chain message — Design

Handoff: 0.28.1 was published to fix the over-ceiling AUTO-gas fan-out signal, but
a fresh `VaultRewardsEvictor.json` dry run showed it made ZERO difference live —
steps 1/2/13 still failed with the bare "Gas limit exceeded" error, byte-for-byte
identical to 0.28.0. 10/13 steps still green, 3 still red.

## Root cause

`parseGasExceededAmount`'s regex was `/Gas limit "\d+" exceeded:\s*(\d+)/` — it
requires a LITERAL SPACE between the closing quote and the word "exceeded". The
REAL StoaChain/Pact message has NO such space, verified against actual chain
responses stored in the hub's own `codex_cronoton_fires` table:

    error.message = `Gas limit "16"exceeded: 105`
    error.message = `Gas limit "1955"exceeded: 2035`

Format: `Gas limit "<declared>"exceeded: <needed>` — no space before "exceeded".
0.28.1's own regression tests used the WRONG (with-space) fixture for this exact
reason, so the test suite stayed green while the real fix never engaged: the
regex returned no match → `parseGasExceededAmount` returned `undefined` →
`runSimulate`'s failure branch surfaced `gasUsed: undefined` →
`evictPlanner`'s `typeof fullResult.gasUsed !== "number"` was `true` → it kept
throwing instead of falling through to the per-leg fan-out. Same codepath,
same consequence, for `unstallPlanner`/`injectPlanner`.

This is the second time in this fix's short life a test fixture quietly encoded
the wrong shape as "expected" (the first being 0.27.2's kebab-case/`{int:n}`
plan-entry shape) — the same class of failure mode this package's own test
culture explicitly worries about: a synthetic fixture that happens to match the
code under test, rather than the real thing the code will actually see live.

## Fix

The literal space before `exceeded` replaced with `\s*` (zero-or-more), so the
regex matches BOTH the real no-space shape and a hypothetical with-space variant
defensively, in case Pact's own formatting ever changes in the other direction:

    /Gas limit "\d+"\s*exceeded:\s*(\d+)/

Verified directly (not just by reading the diff) against: the real no-space
message, a with-space variant, tab/multi-space variants, the `dirtyReadPlan`
docblock's own illustrative example, and every other "exceeded"-containing string
anywhere in this package (`run-advance.ts`'s unrelated "barrier deadline exceeded"
family) — no false positives, no false negatives.

## Test coverage

`executor.test.ts`'s existing regression test (the one that was silently green
while production stayed broken) is now re-pinned to the REAL no-space message. A
NEW, separate test asserts the WITH-space variant also still parses — explicitly
labeled in its own name as "not the real on-chain shape," kept only as a defensive
regression guard against a future Pact formatting change in either direction.
`evict.test.ts`'s true end-to-end regression test is likewise re-pinned to the
real no-space shape. Confirmed red against the pre-fix regex first (re-ran with
the original space-requiring pattern against the no-space fixture, watched both
the isolated executor test and the end-to-end planner test fail exactly as
measured live), then green after the fix.

## Review

Nectar correctness review (proportionate to a narrow, mechanically-verifiable
regex fix, but treated with extra scrutiny given the embarrassing nature of the
incident — a test passing while production stayed broken): the reviewer
independently re-executed the regex against ten cases (not just read the diff),
confirmed both the no-space and with-space tests are genuinely non-vacuous
(different fixtures, both exercised through the real `executeCodexTransaction`
call path), confirmed no other file in the package pattern-matches the old wrong
shape, and independently re-ran the full suite (1665 tests) rather than trusting
the prior claim. No functional findings. One cosmetic prose fix applied alongside
(an unrelated older test's description string and `dirtyReadPlan`'s own docblock
example both illustratively quoted the message WITH a space; corrected for
accuracy — neither was ever parsed by code).
