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
    // 1000 legs * 85,000 gas / (2,000,000 gas per 30s block) * 2x safety
    // margin is tens of minutes — far past a 600s (10-minute) base ttl.
    const ttl = estimateFanoutTtlSeconds({ legCount: 1000, baseTtlSeconds: 600 });
    expect(ttl).toBeGreaterThan(600);
    // Sanity bound: this should land in the "tens of minutes" range, not
    // hours, for 1000 legs at the heavy per-leg estimate.
    expect(ttl).toBeGreaterThan(1800); // > 30 min
    expect(ttl).toBeLessThan(10_800); // < 3 h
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
});
