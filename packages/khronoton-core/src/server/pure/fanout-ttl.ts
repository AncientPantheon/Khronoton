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
 * Pythia's own documented worst-case filler cadence (per
 * docs/work/pythia-batch-routing/design.md, §1/handoff §9): its filler
 * drains custody at one HTTP request per transaction, SEQUENTIALLY, on a
 * 15-second cycle. This is a property of Pythia's own delivery mechanism —
 * not something appending in fewer/larger HTTP calls (batching our own
 * requests TO Pythia) fixes, since Pythia still drains its custody one
 * transaction at a time regardless of how many calls got them into custody.
 * For legCount large enough (true for essentially any nonzero legCount at
 * the existing gas-throughput model's scale), this is the REAL binding
 * delivery-time constraint, not the chain-side mining-throughput estimate
 * below.
 */
export const PYTHIA_DELIVERY_FLOOR_SECONDS_PER_LEG = 15;

/** Chainweb's own protocol-level ttl ceiling (2 days), in seconds. */
export const CHAINWEB_MAX_TTL_SECONDS = 2 * 24 * 60 * 60;

/** Kept below {@link CHAINWEB_MAX_TTL_SECONDS} by this margin — never emit
 *  a ttl right at (or over) the hard protocol ceiling. */
const TTL_SAFETY_MARGIN_SECONDS = 60 * 60;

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
  /** Per-leg delivery-time floor (seconds); defaults to
   *  {@link PYTHIA_DELIVERY_FLOOR_SECONDS_PER_LEG} — Pythia's own
   *  documented worst-case sequential filler cadence, a property of its
   *  delivery mechanism rather than the chain-side mining throughput the
   *  gas-based estimate above models. */
  secondsPerLegDeliveryFloor?: number;
}

/**
 * `ttl >= (legCount * perLegGas) / gasPerSecond * safetyFactor`, floored at
 * `baseTtlSeconds` (never shrinks a step's own configured ttl) and capped
 * at `CHAINWEB_MAX_TTL_SECONDS - TTL_SAFETY_MARGIN_SECONDS` (never emits an
 * invalid/rejectable ttl, however large `legCount` grows).
 */
export function estimateFanoutTtlSeconds(options: EstimateFanoutTtlOptions): number {
  const {
    legCount,
    perLegGas = EVICT_HEAVY_LEG_GAS,
    gasPerSecond = CHAIN_GAS_PER_SECOND,
    safetyFactor = 2,
    baseTtlSeconds,
    secondsPerLegDeliveryFloor = PYTHIA_DELIVERY_FLOOR_SECONDS_PER_LEG,
  } = options;
  if (legCount <= 0) return baseTtlSeconds;

  const estimatedMiningSeconds = (legCount * perLegGas) / gasPerSecond;
  const deliveryFloorSeconds = legCount * secondsPerLegDeliveryFloor;
  const withMargin = Math.max(
    Math.ceil(estimatedMiningSeconds * safetyFactor),
    deliveryFloorSeconds,
  );
  const floored = Math.max(baseTtlSeconds, withMargin);
  return Math.min(floored, CHAINWEB_MAX_TTL_SECONDS - TTL_SAFETY_MARGIN_SECONDS);
}
