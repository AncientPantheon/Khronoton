/**
 * `step-deadline.ts` tests — pure arithmetic, no chain/DB/I-O, following
 * this directory's own convention (mirrors `fanout-ttl.test.ts`).
 */
import { describe, it, expect } from "vitest";
import { estimateStepDeadlineMs, DEFAULT_PER_LEG_SUBMIT_MS } from "./step-deadline.js";

describe("estimateStepDeadlineMs", () => {
  it("never shrinks below the step's own configured baseDeadlineMs for a small leg count", () => {
    // 3 legs at the default per-leg submit estimate take a few seconds —
    // nowhere near a 600_000ms (10-minute) base deadline, so the base wins.
    const deadlineMs = estimateStepDeadlineMs({ legCount: 3, baseDeadlineMs: 600_000 });
    expect(deadlineMs).toBe(600_000);
  });

  it("inflates well above the base deadline for a large leg count whose total submission time exceeds it — the exact premature-replan trap this function exists to close", () => {
    // The real incident: 144 legs took ~11 minutes (~4.6s/leg) to submit
    // sequentially, blowing a 600_000ms (10-minute) base deadline.
    const deadlineMs = estimateStepDeadlineMs({ legCount: 144, baseDeadlineMs: 600_000 });
    expect(deadlineMs).toBeGreaterThan(600_000);
    // 144 legs * 5000ms default * 2x safety factor = 1,440,000ms (24 min) —
    // comfortably covers the measured ~11-minute submission window.
    expect(deadlineMs).toBe(144 * DEFAULT_PER_LEG_SUBMIT_MS * 2);
  });

  it("scales exactly linearly with leg count (a pure product, no clamping ceiling)", () => {
    const deadline1000 = estimateStepDeadlineMs({ legCount: 1000, baseDeadlineMs: 1 });
    const deadline10000 = estimateStepDeadlineMs({ legCount: 10_000, baseDeadlineMs: 1 });
    expect(deadline10000).toBe(deadline1000 * 10);
  });

  it("legCount of 0 or negative returns exactly baseDeadlineMs, unchanged — never divides by zero or inflates for a step with no legs to submit", () => {
    expect(estimateStepDeadlineMs({ legCount: 0, baseDeadlineMs: 600_000 })).toBe(600_000);
    expect(estimateStepDeadlineMs({ legCount: -5, baseDeadlineMs: 600_000 })).toBe(600_000);
  });

  it("a custom perLegSubmitMs/safetyFactor override is honored exactly", () => {
    const deadlineMs = estimateStepDeadlineMs({
      legCount: 10,
      baseDeadlineMs: 1,
      perLegSubmitMs: 1000,
      safetyFactor: 3,
    });
    expect(deadlineMs).toBe(10 * 1000 * 3);
  });

  it("has no upper clamp — an absurdly large leg count scales without ceiling, unlike estimateFanoutTtlSeconds's own Chainweb-protocol-bounded cap (a step deadline is purely internal, with no external protocol ceiling to respect)", () => {
    const deadlineMs = estimateStepDeadlineMs({ legCount: 10_000_000, baseDeadlineMs: 600_000 });
    expect(deadlineMs).toBe(10_000_000 * DEFAULT_PER_LEG_SUBMIT_MS * 2);
  });
});
