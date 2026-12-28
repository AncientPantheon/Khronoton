/**
 * `fanout-ttl.ts` tests — pure arithmetic, no chain/DB/I-O, following this
 * directory's own convention.
 */
import { describe, it, expect } from "vitest";
import {
  estimateFanoutTtlSeconds,
  pythiaFeasibilityFloorSeconds,
  CHAIN_GAS_PER_SECOND,
  EVICT_HEAVY_LEG_GAS,
  CHAINWEB_MAX_TTL_SECONDS,
  PYTHIA_DRAIN_LEGS_PER_SECOND,
  PYTHIA_FEASIBILITY_SAFETY_FACTOR,
} from "./fanout-ttl.js";

describe("pythiaFeasibilityFloorSeconds", () => {
  // Pythia's own published "REQUIRED MINIMUMS" table (v3.5.0 handoff, §2(d)),
  // "verified end to end against the shipped store" on their side — these
  // six values must reproduce EXACTLY from the stated closed form
  // (`ceil((legs / 0.49) * 2.5)`) at the defaults, byte-for-byte, since this
  // is the one place this package's own ttl floor is directly checkable
  // against the server that actually enforces it.
  it.each([
    [100, 511],
    [1000, 5103],
    [5000, 25511],
    [10000, 51021],
    [20000, 102041],
    [25000, 127552],
  ])("reproduces Pythia's own published required minimum for %i legs exactly: %i seconds", (legs, expected) => {
    expect(pythiaFeasibilityFloorSeconds(legs)).toBe(expected);
  });

  it("the largest single batch any legal ttl can satisfy is exactly 33,868 legs (172,796s) — one leg more needs 172,802s, past the chainweb ceiling, per Pythia's own worked example", () => {
    expect(pythiaFeasibilityFloorSeconds(33_868)).toBe(172_796);
    expect(pythiaFeasibilityFloorSeconds(33_868)).toBeLessThanOrEqual(CHAINWEB_MAX_TTL_SECONDS);
    expect(pythiaFeasibilityFloorSeconds(33_869)).toBe(172_802);
    expect(pythiaFeasibilityFloorSeconds(33_869)).toBeGreaterThan(CHAINWEB_MAX_TTL_SECONDS);
  });

  it("legCount <= 0 is a no-op, returning 0 — never divides by/multiplies into something nonsensical", () => {
    expect(pythiaFeasibilityFloorSeconds(0)).toBe(0);
    expect(pythiaFeasibilityFloorSeconds(-5)).toBe(0);
  });

  it("is deliberately UNCLAMPED — the raw formula's output can exceed CHAINWEB_MAX_TTL_SECONDS; only estimateFanoutTtlSeconds applies the overall ceiling clamp", () => {
    expect(pythiaFeasibilityFloorSeconds(1_000_000)).toBeGreaterThan(CHAINWEB_MAX_TTL_SECONDS);
  });

  it("honours an explicit drainLegsPerSecond/safetyFactor override over Pythia's own published defaults", () => {
    // Double the drain rate (half the time to drain) and halve the safety
    // factor -> a quarter of the default-rate result.
    const withDefaults = pythiaFeasibilityFloorSeconds(1000);
    const withOverride = pythiaFeasibilityFloorSeconds(1000, PYTHIA_DRAIN_LEGS_PER_SECOND * 2, PYTHIA_FEASIBILITY_SAFETY_FACTOR / 2);
    expect(withOverride).toBeCloseTo(withDefaults / 4, -1);
  });
});

describe("estimateFanoutTtlSeconds", () => {
  it("never shrinks below the step's own configured baseTtlSeconds for a small leg count", () => {
    // 3 legs: the Pythia feasibility floor (ceil((3/0.49)*2.5) = 16s) and the
    // gas-throughput estimate are both nowhere near the step's own 600s
    // configured ttl, so the base wins.
    const ttl = estimateFanoutTtlSeconds({ legCount: 3, baseTtlSeconds: 600 });
    expect(ttl).toBe(600);
  });

  it("inflates well above the base ttl for a large leg count whose total mining time exceeds it — the exact tail-expiry trap this function exists to close", () => {
    // 1000 legs: the gas-throughput estimate alone (1000 * 85,000 gas /
    // (2,000,000 gas per 30s block) * 2x safety = 2,550s) is DOMINATED by
    // Pythia's own v3.5.0 feasibility floor (pythiaFeasibilityFloorSeconds(1000)
    // = 5,103s, per Pythia's own published required-minimum table) — this is
    // the REPLACEMENT for the old delivery-floor term (legCount * 15s =
    // 15,000s at 1000 legs), which used a much slower assumed throughput
    // than Pythia's now-published real drain rate and is why this exact
    // value changed from the old formula's own test.
    const ttl = estimateFanoutTtlSeconds({ legCount: 1000, baseTtlSeconds: 600 });
    expect(ttl).toBeGreaterThan(600);
    expect(ttl).toBe(5_103); // exactly Pythia's own published required minimum for 1,000 legs
  });

  it("scales roughly linearly with leg count (10x the legs, ~10x the estimated mining time, once both exceed the base ttl)", () => {
    const ttl1000 = estimateFanoutTtlSeconds({ legCount: 1000, baseTtlSeconds: 1 });
    const ttl10000 = estimateFanoutTtlSeconds({ legCount: 10_000, baseTtlSeconds: 1 });
    expect(ttl10000 / ttl1000).toBeGreaterThan(9);
    expect(ttl10000 / ttl1000).toBeLessThan(11);
  });

  it("clamps at exactly CHAINWEB_MAX_TTL_SECONDS for an absurdly large leg count — never above it, and no longer a margin below it either (Pythia's v3.5.0 handoff: \"clamp hard at 172,800 regardless\", treating the ceiling itself as a legal value)", () => {
    const ttl = estimateFanoutTtlSeconds({ legCount: 10_000_000, baseTtlSeconds: 600 });
    expect(ttl).toBe(CHAINWEB_MAX_TTL_SECONDS);
  });

  it("at exactly the largest single batch any legal ttl can satisfy (33,868 legs), the ttl is NOT clamped — the raw required minimum (172,796s) is itself below the ceiling", () => {
    const ttl = estimateFanoutTtlSeconds({ legCount: 33_868, baseTtlSeconds: 600 });
    expect(ttl).toBe(172_796);
    expect(ttl).toBeLessThan(CHAINWEB_MAX_TTL_SECONDS);
  });

  it("one leg past that point (33,869), the required minimum itself exceeds the ceiling, so the clamp engages", () => {
    const ttl = estimateFanoutTtlSeconds({ legCount: 33_869, baseTtlSeconds: 600 });
    expect(ttl).toBe(CHAINWEB_MAX_TTL_SECONDS);
  });

  it("honours an explicit perLegGas/gasPerSecond/safetyFactor override over the Ouronet-specific defaults, with the Pythia feasibility floor driven low enough (via an absurdly fast drain rate) to not mask the gas-based comparison", () => {
    const pythiaFloorOverride = { pythiaDrainLegsPerSecond: 1_000_000, pythiaFeasibilitySafetyFactor: 1 };
    const withDefaults = estimateFanoutTtlSeconds({ legCount: 1000, baseTtlSeconds: 1, ...pythiaFloorOverride });
    const withOverride = estimateFanoutTtlSeconds({
      legCount: 1000,
      baseTtlSeconds: 1,
      perLegGas: EVICT_HEAVY_LEG_GAS * 2,
      gasPerSecond: CHAIN_GAS_PER_SECOND,
      safetyFactor: 1,
      ...pythiaFloorOverride,
    });
    // Double the per-leg gas, half the safety factor -> same estimate.
    expect(withOverride).toBeCloseTo(withDefaults, -1);
  });

  it("honours an explicit pythiaDrainLegsPerSecond/pythiaFeasibilitySafetyFactor override over Pythia's own published defaults, with the gas-based term driven to ~0 (via perLegGas: 0) so it can never mask the Pythia-floor comparison", () => {
    const ttl = estimateFanoutTtlSeconds({
      legCount: 1000,
      baseTtlSeconds: 1,
      perLegGas: 0,
      pythiaDrainLegsPerSecond: PYTHIA_DRAIN_LEGS_PER_SECOND * 2,
      pythiaFeasibilitySafetyFactor: PYTHIA_FEASIBILITY_SAFETY_FACTOR / 2,
    });
    expect(ttl).toBe(pythiaFeasibilityFloorSeconds(1000, PYTHIA_DRAIN_LEGS_PER_SECOND * 2, PYTHIA_FEASIBILITY_SAFETY_FACTOR / 2));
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

  it("the Pythia feasibility floor wins over the gas-throughput estimate for a realistic fan-out size — otherwise a Pythia-routed batch's ttl is undersized against Pythia's own v3.5.0 feasibility-check minimum", () => {
    const ttl = estimateFanoutTtlSeconds({ legCount: 750, baseTtlSeconds: 600 });
    expect(ttl).toBe(pythiaFeasibilityFloorSeconds(750));
    expect(ttl).toBeGreaterThan(Math.ceil((750 * EVICT_HEAVY_LEG_GAS / CHAIN_GAS_PER_SECOND) * 2));
  });

  it("leaves a single-leg step byte-identical to before the delivery floor existed — 1 leg's feasibility floor loses to the existing baseTtlSeconds floor, so this is a pure regression guard", () => {
    const ttl = estimateFanoutTtlSeconds({ legCount: 1, baseTtlSeconds: 600 });
    expect(ttl).toBe(600);
  });

  it("matches Pythia's own published required minimum exactly at the node per-chain mempool capacity figure (10,000 legs, per the handoff's own §9 figure)", () => {
    const ttl = estimateFanoutTtlSeconds({ legCount: 10_000, baseTtlSeconds: 600 });
    expect(ttl).toBe(51_021);
    expect(ttl).toBeLessThanOrEqual(CHAINWEB_MAX_TTL_SECONDS);
  });
});
