/**
 * step-deadline — sizes a `mode:'planner'` step's own barrier DEADLINE to the
 * fan-out's own estimated total SUBMISSION duration, not a fixed per-step
 * default. No DB, no chain client, no I/O — pure arithmetic, mirroring this
 * directory's own `fanout-ttl.ts` convention exactly (same shape: a per-unit
 * cost times count, a safety factor, floored at the step's own base value),
 * but scaling by a DIFFERENT bottleneck.
 *
 * See docs/work/aqp-evict-duplicate-legs/design.md for the full incident
 * (as it stood at the time: submission was strictly SEQUENTIAL then —
 * `runs-driver.ts`'s `advanceRun` returns one `submit-leg` action per
 * pending leg, and the driver's own loop awaited each `submit` call in
 * turn, never `Promise.all`; docs/work/bounded-concurrent-leg-submission/
 * design.md later moved this to BOUNDED concurrency, which only shrinks
 * real submission time further — this deadline's own scaling, sized to the
 * OLD fully-serial ~4.6s/leg figure below, stays a conservative, never-too-
 * short upper bound under the newer, faster drain). `fanout-ttl.ts`'s own
 * module doc assumed this submission phase is "fast relative to mining,"
 * but a real incident measured 144 legs taking ~11 minutes (~4.6s/leg) to
 * submit alone, well past the step's fixed 600s (10-minute) barrier
 * deadline. Once the
 * deadline passes mid-submission, `pure/run-advance.ts`'s step 4 fires a
 * re-plan regardless of whether the still-open legs are merely slow (honestly
 * in flight) or genuinely stuck — and a planner that re-derives its plan from
 * live chain state (`ouronet.aqp-evict`) then "honestly" re-claims work that
 * hasn't actually landed yet, producing a duplicate leg once the original
 * lands too. `handleReplanStepInner`'s own new upfront guard (see
 * `runs-driver.ts`) is the actual safety net that makes a duplicate
 * impossible regardless of timing; this function is the complementary
 * THROUGHPUT fix — reducing how OFTEN a large fan needs that guard to defer
 * at all, by giving its OWN generation a deadline sized to its own legCount
 * from the moment it's inserted.
 */

/**
 * The real incident's own measured per-leg submission cost (~4.6s/leg,
 * 144 legs over ~11 minutes), rounded UP for safety margin. Submission cost
 * is dominated by network round-trips (sign + `/send`), not gas/mining — a
 * fundamentally different bottleneck than `fanout-ttl.ts`'s own
 * `EVICT_HEAVY_LEG_GAS`, so this is its own constant, not a reuse.
 */
export const DEFAULT_PER_LEG_SUBMIT_MS = 5_000;

export interface EstimateStepDeadlineOptions {
  /** How many legs this generation's fan-out actually produced. */
  legCount: number;
  /** Per-leg submission time estimate, in ms; defaults to
   *  {@link DEFAULT_PER_LEG_SUBMIT_MS}. */
  perLegSubmitMs?: number;
  /** Multiplier applied to the raw estimated submission duration; defaults
   *  to 2 (matching `fanout-ttl.ts`'s own default margin — there is no cost
   *  to erring high, since a step deadline has no external protocol
   *  ceiling to respect, unlike a transaction's own `ttl`). */
  safetyFactor?: number;
  /** The step's own configured deadline (ms) — the floor this never shrinks
   *  below, so a small/non-fanning step is byte-identical to before this
   *  function existed. */
  baseDeadlineMs: number;
}

/**
 * `deadlineMs >= legCount * perLegSubmitMs * safetyFactor`, floored at
 * `baseDeadlineMs` (never shrinks a step's own configured deadline).
 * Deliberately uncapped — unlike {@link
 * import("./fanout-ttl.js").estimateFanoutTtlSeconds}, which clamps below
 * Chainweb's own protocol-level `ttl` ceiling, a step's barrier deadline is
 * a purely internal engine concept with no external ceiling to respect;
 * `maxReplanAttempts` and the existing TTL circuit breaker
 * (`isLegUnrecoverable`, `runs-driver.ts`) already bound how long a
 * genuinely-stuck run can occupy a step, so this never needs its own cap.
 */
export function estimateStepDeadlineMs(options: EstimateStepDeadlineOptions): number {
  const {
    legCount,
    perLegSubmitMs = DEFAULT_PER_LEG_SUBMIT_MS,
    safetyFactor = 2,
    baseDeadlineMs,
  } = options;
  if (legCount <= 0) return baseDeadlineMs;

  const estimatedSubmitMs = legCount * perLegSubmitMs;
  const withMargin = Math.ceil(estimatedSubmitMs * safetyFactor);
  return Math.max(baseDeadlineMs, withMargin);
}
