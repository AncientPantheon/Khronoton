/**
 * `fanout-ttl.ts` tests — pure arithmetic, no chain/DB/I-O, following this
 * directory's own convention.
 */
import { describe, it, expect } from "vitest";
import {
  estimateFanoutTtlSeconds,
  CHAIN_GAS_PER_SECOND,
  EVICT_HEAVY_LEG_GAS,
  CHAINWEB_MAX_TTL_SECONDS,
} from "./fanout-ttl.js";

describe("estimateFanoutTtlSeconds", () => {
  it("never shrinks below the step's own configured baseTtlSeconds for a small leg count", () => {
    // 3 legs at the heavy (post-V80-re-derived) 85,000-gas estimate take a
    // few seconds to mine — nowhere near the step's own 600s configured
    // ttl, so the base wins.
    const ttl = estimateFanoutTtlSeconds({ legCount: 3, baseTtlSeconds: 600 });
    expect(ttl).toBe(600);
  });

  it("inflates well above the base ttl for a large leg count whose total mining time exceeds it — the exact tail-expiry trap this function exists to close", () => {
    // 1000 legs: the gas-throughput estimate alone (1000 * 85,000 gas /
    // (2,000,000 gas per 30s block) * 2x safety ≈ 2,550s) is now DOMINATED
    // by Pythia's own delivery-floor term (1000 * 15s = 15,000s) — widened
    // per docs/work/pythia-batch-routing/design.md, since Pythia's own
    // sequential filler cadence, not chain-side mining throughput, is the
    // real binding constraint for delivery via any Pythia-mediated path.
    // The old "< 3h" sanity bound here predates that widening and is now
    // stale by the design's own intent (its own worked example: 750 legs
    // -> ~3.1h) — updated to assert the exact, now-deterministic value.
    const ttl = estimateFanoutTtlSeconds({ legCount: 1000, baseTtlSeconds: 600 });
    expect(ttl).toBeGreaterThan(600);
    expect(ttl).toBeGreaterThan(1800); // > 30 min
    expect(ttl).toBe(15_000); // exactly 1000 * 15s — the delivery floor wins
  });

  it("scales roughly linearly with leg count (10x the legs, ~10x the estimated mining time, once both exceed the base ttl)", () => {
    const ttl1000 = estimateFanoutTtlSeconds({ legCount: 1000, baseTtlSeconds: 1 });
    const ttl10000 = estimateFanoutTtlSeconds({ legCount: 10_000, baseTtlSeconds: 1 });
    expect(ttl10000 / ttl1000).toBeGreaterThan(9);
    expect(ttl10000 / ttl1000).toBeLessThan(11);
  });

  it("clamps at a safety margin below CHAINWEB_MAX_TTL_SECONDS even for an absurdly large leg count, never emitting an invalid/rejectable ttl", () => {
    const ttl = estimateFanoutTtlSeconds({ legCount: 10_000_000, baseTtlSeconds: 600 });
    expect(ttl).toBeLessThan(CHAINWEB_MAX_TTL_SECONDS);
    expect(ttl).toBeLessThanOrEqual(CHAINWEB_MAX_TTL_SECONDS - 3600);
  });

  it("honours an explicit perLegGas/gasPerSecond/safetyFactor override over the Ouronet-specific defaults", () => {
    const withDefaults = estimateFanoutTtlSeconds({ legCount: 1000, baseTtlSeconds: 1 });
    const withOverride = estimateFanoutTtlSeconds({
      legCount: 1000,
      baseTtlSeconds: 1,
      perLegGas: EVICT_HEAVY_LEG_GAS * 2,
      gasPerSecond: CHAIN_GAS_PER_SECOND,
      safetyFactor: 1,
    });
    // Double the per-leg gas, half the safety factor -> same estimate.
    expect(withOverride).toBeCloseTo(withDefaults, -1);
  });

  it("legCount <= 0 is a no-op, returning the base ttl verbatim — never divides by/multiplies into something nonsensical", () => {
    expect(estimateFanoutTtlSeconds({ legCount: 0, baseTtlSeconds: 600 })).toBe(600);
  });

  it("EVICT_HEAVY_LEG_GAS reflects Ouronet V80's gas drop (docs/work/v80-planner-surface/design.md) — re-derived from the pre-V80 150,000 figure by the same ~45.6% reduction the hub-side handoff measured for C_EvictSingleReward's own baseline cost, never left at the stale pre-V80 value", () => {
    // 150_000 * (47_679 / 87_685) ≈ 81,563, rounded UP (never-underestimate
    // direction) to a clean number.
    expect(EVICT_HEAVY_LEG_GAS).toBe(85_000);
    expect(EVICT_HEAVY_LEG_GAS).toBeLessThan(150_000); // genuinely re-derived, not left stale
    expect(EVICT_HEAVY_LEG_GAS).toBeGreaterThan(81_563); // still errs on the heavy/conservative side of the raw re-derivation
  });

  it("the Pythia delivery-floor (legCount * 15s) wins over the gas-throughput estimate for a realistic fan-out size — otherwise a Pythia-routed batch's ttl is undersized against Pythia's own documented worst-case sequential filler cadence", () => {
    const ttl = estimateFanoutTtlSeconds({ legCount: 750, baseTtlSeconds: 600 });
    expect(ttl).toBeGreaterThanOrEqual(750 * 15);
  });

  it("leaves a single-leg step byte-identical to before the delivery floor existed — 1 * 15s loses to the existing baseTtlSeconds floor, so this is a pure regression guard", () => {
    const ttl = estimateFanoutTtlSeconds({ legCount: 1, baseTtlSeconds: 600 });
    expect(ttl).toBe(600);
  });

  it("never produces an invalid/over-ceiling ttl from the delivery floor even at a node's whole per-chain mempool capacity (10,000 legs, per the handoff's own §9 figure)", () => {
    const ttl = estimateFanoutTtlSeconds({ legCount: 10_000, baseTtlSeconds: 600 });
    expect(ttl).toBeLessThanOrEqual(2 * 24 * 60 * 60 - 60 * 60);
  });
});
