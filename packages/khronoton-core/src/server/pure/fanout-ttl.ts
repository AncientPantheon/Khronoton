/**
 * fanout-ttl — sizes a fanned-out batch of legs' transaction `ttl` to the
 * batch's own estimated TOTAL mining duration, not a fixed per-step default.
 * No DB, no chain client, no I/O — pure arithmetic, following this
 * directory's own convention (`split-plan.ts`/`run-advance.ts`).
 *
 * See docs/work/aqp-evict-scale-aware/design.md ("PART 3") for the full
 * rationale. Summary: `evictPlanner` (and any future planner that fans out
 * N independent legs) submits every leg of a `mode:'planner'` step's
 * current generation within one `driveRunOnce` pass (`runs-driver.ts`'s
 * `advanceRun` returns one `submit-leg` action per pending leg; the driver
 * now submits these with BOUNDED concurrency — docs/work/
 * bounded-concurrent-leg-submission/design.md's `runWithBoundedConcurrency`
 * — not strictly one at a time as this comment used to claim, though still
 * never an unbounded `Promise.all` over the whole generation) — each leg's
 * own `creationTime` is stamped FRESH at that call (see `buildTransaction`'s
 * own doc), and the now-FASTER submission only clusters all N legs'
 * `creationTime` values more tightly, never more loosely, than the fully-
 * serial case this module was originally sized for. `ttl` is
 * measured from EACH leg's own `creationTime`, not from when it actually
 * gets mined — so if the chain's own throughput means the FULL batch takes
 * longer to mine than one leg's configured `ttl`, legs mined after that
 * window expire in the mempool before inclusion, silently dropping the
 * batch's tail. A fixed step `ttl` (the pre-existing default, 600s) was
 * sized for ONE transaction, never audited against an N-leg fan-out's
 * total mining time.
 */

/**
 * Chain 0's own measured throughput: a 2,000,000 gas block ceiling, ~30s
 * per block (see docs/work/aqp-evict-scale-aware/design.md's own worked
 * examples). Every leg lands on chain 0 — evict fan-out legs are never
 * parallelizable across the braid — so this is the real bottleneck.
 */
export const CHAIN_GAS_PER_SECOND = 2_000_000 / 30;

/**
 * The heaviest measured per-leg cost for a `C_EvictSingleReward` leg — a
 * triplet/coil-lane evict, per the live measurement this constant is named
 * for. Deliberately the HEAVY end (not an average): sizing ttl is a
 * never-underestimate problem — a too-short ttl silently drops legs, a
 * too-long one costs nothing (Chainweb's own max ttl is ~2 days, far above
 * any realistic batch).
 *
 * RE-DERIVED for Ouronet V80 (docs/work/v80-planner-surface/design.md): a
 * ~40,000-gas `select` left `C_EvictSingleReward`'s own pay path, dropping
 * its measured baseline cost from ~87,685 to ~47,679 gas (a ~45.6%
 * reduction, confirmed directly against the hub-side handoff's own
 * post-V80 measurement). No fresh "heaviest observed" multi-lane figure was
 * available at the time of this re-derivation, so this constant applies
 * that SAME measured reduction factor to the previous 150,000 value
 * (150,000 * (47,679/87,685) ≈ 81,563) and rounds UP to a clean number —
 * the never-underestimate direction this constant has always erred in. If
 * a fresher heaviest-lane measurement becomes available, re-derive again
 * from that instead of this approximation.
 */
export const EVICT_HEAVY_LEG_GAS = 85_000;

/**
 * Pythia's own published worst-case chain-0 drain rate, at the Ouronet Hub's
 * step-12 gas profile (docs/work/pythia-ttl-feasibility-floor/design.md,
 * per Pythia's 2026-12-28 v3.5.0 handoff, §1). REPLACES the earlier
 * `PYTHIA_DELIVERY_FLOOR_SECONDS_PER_LEG` (15 "seconds per leg", i.e. an
 * assumed ~0.067 legs/sec) — that constant was sized purely to avoid the
 * mempool-expiry trap and used a much slower, more conservative throughput
 * than Pythia's now-published real number, which left this file's own hard
 * ttl cap (see {@link CHAINWEB_MAX_TTL_SECONDS} below) undershooting
 * Pythia's OWN v3.5.0 feasibility-check minimum once a fan-out got large
 * enough — the bug this constant and {@link PYTHIA_FEASIBILITY_SAFETY_FACTOR}
 * exist to close. In "legs per second" (not "seconds per leg") units
 * deliberately, matching Pythia's own handoff exactly so this constant is
 * directly diffable against theirs, not an inverted/rescaled restatement.
 * A deployment on a different chain or gas profile has a different real
 * rate, which is why {@link EstimateFanoutTtlOptions.pythiaDrainLegsPerSecond}
 * makes this injectable per call rather than hardcoding it.
 */
export const PYTHIA_DRAIN_LEGS_PER_SECOND = 0.49;

/**
 * The exact safety margin Pythia's v3.5.0 feasibility check enforces over
 * raw drain time, per the handoff: a lost leg is not convicted as lost
 * until 1.5x the projected drain time, and then needs ANOTHER 1.0x drain
 * to be re-placed and mined — 1.5 + 1.0 = 2.5. Not an independently-chosen
 * safety factor; it is Pythia's own admission rule, restated here so this
 * package's required minimum stays derived from (and reproducible against)
 * the server that actually enforces it, rather than drifting from it.
 */
export const PYTHIA_FEASIBILITY_SAFETY_FACTOR = 2.5;

/** Chainweb's own protocol-level ttl ceiling (2 days), in seconds. */
export const CHAINWEB_MAX_TTL_SECONDS = 2 * 24 * 60 * 60;

/**
 * Pythia's own required-minimum ttl floor for a same-chain batch of
 * `legCount` independent legs, in isolation (i.e. assuming this batch is
 * the ENTIRE undelivered same-chain backlog — Pythia's real v3.5.0
 * feasibility check runs against the whole backlog, which can be larger;
 * see design.md's own note on why the handoff's "1,400 legs" prose
 * doesn't reproduce from batch size alone). `ttl >= ceil((legCount /
 * drainLegsPerSecond) * safetyFactor)` — reproduces every one of Pythia's
 * six published worked-table values exactly at the defaults (100 -> 511,
 * 1,000 -> 5,103, 5,000 -> 25,511, 10,000 -> 51,021, 20,000 -> 102,041,
 * 25,000 -> 127,552), and the largest single batch any legal ttl can
 * satisfy (33,868 legs -> 172,796s; one leg more needs 172,802s, past
 * {@link CHAINWEB_MAX_TTL_SECONDS}). Deliberately UNCLAMPED — the caller
 * ({@link estimateFanoutTtlSeconds}) applies the one overall ceiling clamp;
 * exported standalone so it is both independently unit-testable against
 * Pythia's own published numbers and reusable by a future wave-
 * orchestration helper that needs to size each wave's own ttl with the
 * identical formula.
 */
export function pythiaFeasibilityFloorSeconds(
  legCount: number,
  drainLegsPerSecond: number = PYTHIA_DRAIN_LEGS_PER_SECOND,
  safetyFactor: number = PYTHIA_FEASIBILITY_SAFETY_FACTOR,
): number {
  if (legCount <= 0) return 0;
  return Math.ceil((legCount / drainLegsPerSecond) * safetyFactor);
}

export interface EstimateFanoutTtlOptions {
  /** How many independent legs this fan-out submits. */
  legCount: number;
  /** Per-leg gas estimate; defaults to {@link EVICT_HEAVY_LEG_GAS} (the
   *  never-underestimate heavy case). */
  perLegGas?: number;
  /** Chain throughput in gas/second; defaults to {@link CHAIN_GAS_PER_SECOND}. */
  gasPerSecond?: number;
  /** Multiplier applied to the raw estimated mining duration; defaults to
   *  2 (a generous margin — Chainweb's own max ttl gives ample headroom,
   *  so there is no cost to erring high). */
  safetyFactor?: number;
  /** The step's own configured ttl (seconds) — the floor this never
   *  shrinks below, so a small fan-out (or a single-leg step) is
   *  byte-identical to before this function existed. */
  baseTtlSeconds: number;
  /** Pythia's real worst-case chain drain rate (legs/second); defaults to
   *  {@link PYTHIA_DRAIN_LEGS_PER_SECOND}. See that constant's own doc for
   *  why this is injectable rather than hardcoded. */
  pythiaDrainLegsPerSecond?: number;
  /** Pythia's own feasibility-check safety multiplier over raw drain time;
   *  defaults to {@link PYTHIA_FEASIBILITY_SAFETY_FACTOR}. */
  pythiaFeasibilitySafetyFactor?: number;
}

/**
 * `ttl >= max((legCount * perLegGas) / gasPerSecond * safetyFactor,
 * pythiaFeasibilityFloorSeconds(legCount, ...))`, floored at `baseTtlSeconds`
 * (never shrinks a step's own configured ttl) and capped at exactly
 * {@link CHAINWEB_MAX_TTL_SECONDS} — never emits an invalid/rejectable ttl,
 * however large `legCount` grows. The gas-based term models chain-side
 * mining throughput (relevant even for a leg that never goes through
 * Pythia at all, e.g. an individual `submit`); the Pythia term models
 * Pythia's own v3.5.0 feasibility-check minimum for a batch/broadcast-
 * routed leg. This takes whichever is larger, since both must be satisfied
 * regardless of which delivery path a leg actually ends up on (that
 * decision happens later, at submit time, not here at plan time) — but
 * REVIEW-CONFIRMED NOTE: under the SHIPPED defaults (`EVICT_HEAVY_LEG_GAS`/
 * `CHAIN_GAS_PER_SECOND`/gas `safetyFactor: 2` vs. Pythia's own
 * `PYTHIA_DRAIN_LEGS_PER_SECOND`/`PYTHIA_FEASIBILITY_SAFETY_FACTOR`), the
 * gas term's coefficient (≈2.55 s/leg) is permanently ~49% of the Pythia
 * term's (≈5.10 s/leg) for every `legCount > 0` — so in TODAY's production
 * config the Pythia term always wins; the gas term only becomes the live
 * lever if a deployment overrides `pythiaDrainLegsPerSecond`/
 * `pythiaFeasibilitySafetyFactor` (or `perLegGas`/`gasPerSecond`) away from
 * Pythia's own published profile. Kept as a real `max(...)`, not simplified
 * to "always the Pythia term," specifically so an overridden deployment
 * still gets the correct answer rather than a value that quietly ignores
 * its own gas-based override.
 *
 * The overall cap is exactly `CHAINWEB_MAX_TTL_SECONDS` (172,800), not a
 * value below it — Pythia's own v3.5.0 handoff is explicit ("clamp hard at
 * 172,800 regardless") and its own worked largest-batch example treats
 * 172,800 itself as legal, matching chainweb's documented expiry predicate
 * (strictly-greater-than, so a ttl exactly at the ceiling is not itself
 * invalid). An earlier version of this function clamped one hour below the
 * ceiling as an undocumented defensive guess, predating that confirmation —
 * removed rather than kept as a second, unexplained safety factor stacked
 * on top of Pythia's own already-derived {@link PYTHIA_FEASIBILITY_SAFETY_FACTOR}.
 */
export function estimateFanoutTtlSeconds(options: EstimateFanoutTtlOptions): number {
  const {
    legCount,
    perLegGas = EVICT_HEAVY_LEG_GAS,
    gasPerSecond = CHAIN_GAS_PER_SECOND,
    safetyFactor = 2,
    baseTtlSeconds,
    pythiaDrainLegsPerSecond = PYTHIA_DRAIN_LEGS_PER_SECOND,
    pythiaFeasibilitySafetyFactor = PYTHIA_FEASIBILITY_SAFETY_FACTOR,
  } = options;
  if (legCount <= 0) return baseTtlSeconds;

  const estimatedMiningSeconds = (legCount * perLegGas) / gasPerSecond;
  const pythiaFloorSeconds = pythiaFeasibilityFloorSeconds(
    legCount,
    pythiaDrainLegsPerSecond,
    pythiaFeasibilitySafetyFactor,
  );
  const withFloors = Math.max(Math.ceil(estimatedMiningSeconds * safetyFactor), pythiaFloorSeconds);
  const floored = Math.max(baseTtlSeconds, withFloors);
  return Math.min(floored, CHAINWEB_MAX_TTL_SECONDS);
}
