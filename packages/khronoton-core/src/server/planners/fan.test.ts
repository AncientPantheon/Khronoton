/**
 * `khronoton.fan` planner tests — unit-tests `fanPlanner` directly (no DB, no
 * `driveRunOnce`, no chain-client mocking at all), since this planner never
 * simulates/probes — it always fans a bound list into fixed-size slices, by
 * design (see docs/work/scan-then-fan-builtins/design.md). The step row/ctx
 * fixture style mirrors `unstall.test.ts`/`inject.test.ts`'s own
 * `makeStepRow`/`makeCtx` conventions, trimmed down since no `ChainRuntime`
 * machinery is exercised here.
 */
import { describe, expect, it } from "vitest";

import type { ChainRuntime, KeyResolver } from "../seams.js";
import type { CodexCronotonStepRow } from "../store/steps.js";
import type { PlannerCtx } from "./registry.js";
import { normalizePlannerResult } from "./registry.js";
import { fanPlanner } from "./fan.js";

const PUB_A = "aa".repeat(32);

function makeCtx(): PlannerCtx {
  // `fanPlanner` never touches `runtime`/`resolver` — it never calls
  // `executeCodexTransaction`/`dirtyReadPlan` — so these are deliberately
  // minimal stand-ins, not the full `evict.test.ts`-style mock machinery.
  return { runtime: {} as ChainRuntime, resolver: {} as KeyResolver };
}

/** A `mode:'planner'` step row targeting `khronoton.fan`. */
function makeStepRow(over: Partial<CodexCronotonStepRow> = {}): CodexCronotonStepRow {
  return {
    id: "step-1",
    codex_cronoton_id: "cc-1",
    step_index: 0,
    mode: "planner",
    pact_code: null,
    config_json: JSON.stringify({ chainId: "0", gasPrice: 0, gasLimit: 1000, autoGasLimit: false, ttl: 600 }),
    payload_json: null,
    gas_payer_json: JSON.stringify({ type: "gas-station", gasStationSignerKey: PUB_A }),
    signers_json: JSON.stringify([{ publicKey: PUB_A, capabilityMode: "pure", capabilities: "" }]),
    planner_name: "khronoton.fan",
    planner_params_json: JSON.stringify({
      from: [],
      size: 12,
      pactCode: '(free.FOO.bar (read-msg "slice"))',
    }),
    yield_as: null,
    idempotent: 0,
    created_at: "t0",
    modified_at: "t0",
    ...over,
  };
}

function withParams(params: Record<string, unknown>, over: Partial<CodexCronotonStepRow> = {}) {
  return makeStepRow({ planner_params_json: JSON.stringify(params), ...over });
}

describe("fanPlanner", () => {
  it("splits a 25-item from with size:12 into exactly 3 legs of lengths [12,12,1], reconstructing the original array in order", async () => {
    const from = Array.from({ length: 25 }, (_, i) => `item-${i}`);
    const step = withParams({ from, size: 12, pactCode: '(free.FOO.bar (read-msg "slice"))' });

    const { legs } = normalizePlannerResult(await fanPlanner(step, makeCtx()));

    expect(legs.map((l) => (l.payload.slice as string[]).length)).toEqual([12, 12, 1]);
    const reconstructed = legs.flatMap((l) => l.payload.slice as string[]);
    expect(reconstructed).toEqual(from);
  });

  it("produces exactly 2 uniform-length legs with no trailing empty slice when from.length is exactly divisible by size", async () => {
    const from = Array.from({ length: 24 }, (_, i) => `item-${i}`);
    const step = withParams({ from, size: 12, pactCode: '(free.FOO.bar (read-msg "slice"))' });

    const { legs } = normalizePlannerResult(await fanPlanner(step, makeCtx()));

    expect(legs).toHaveLength(2);
    expect(legs.map((l) => (l.payload.slice as string[]).length)).toEqual([12, 12]);
  });

  it("returns [] (zero legs) for an empty from array", async () => {
    const step = withParams({ from: [], size: 12, pactCode: '(free.FOO.bar (read-msg "slice"))' });

    const { legs } = normalizePlannerResult(await fanPlanner(step, makeCtx()));

    expect(legs).toEqual([]);
  });

  it("puts each leg's slice under a custom sliceParamName instead of the default 'slice'", async () => {
    const from = ["a", "b", "c"];
    const step = withParams({
      from,
      size: 2,
      pactCode: '(free.FOO.bar (read-msg "users"))',
      sliceParamName: "users",
    });

    const { legs } = normalizePlannerResult(await fanPlanner(step, makeCtx()));

    expect(legs).toHaveLength(2);
    for (const leg of legs) {
      expect(leg.payload.users).toBeDefined();
      expect(leg.payload.slice).toBeUndefined();
    }
    expect(legs.flatMap((l) => l.payload.users as string[])).toEqual(from);
  });

  it("merges a fixed extra payload into every leg's payload alongside its own slice key", async () => {
    const from = ["a", "b", "c"];
    const step = withParams({
      from,
      size: 2,
      pactCode: '(free.FOO.bar (read-msg "slice"))',
      payload: { "fvt-id": "x" },
    });

    const { legs } = normalizePlannerResult(await fanPlanner(step, makeCtx()));

    expect(legs).toHaveLength(2);
    expect(legs[0].payload).toEqual({ "fvt-id": "x", slice: ["a", "b"] });
    expect(legs[1].payload).toEqual({ "fvt-id": "x", slice: ["c"] });
  });

  it("throws a clear Error for size:0, a negative size, and a non-integer size, building no legs", async () => {
    const from = ["a", "b"];
    for (const size of [0, -3, 2.5]) {
      const step = withParams({ from, size, pactCode: '(free.FOO.bar (read-msg "slice"))' });
      await expect(fanPlanner(step, makeCtx())).rejects.toThrow(
        "khronoton.fan: planner_params_json.size must be a positive integer",
      );
    }
  });

  it("throws a clear Error for a non-array from, before building any leg", async () => {
    const step = withParams({ from: { not: "an array" }, size: 12, pactCode: '(free.FOO.bar (read-msg "slice"))' });

    await expect(fanPlanner(step, makeCtx())).rejects.toThrow(
      "khronoton.fan: planner_params_json.from must be an array",
    );
  });

  it("throws a clear Error when step.signers_json is empty, before any leg is built", async () => {
    const step = withParams(
      { from: ["a"], size: 12, pactCode: '(free.FOO.bar (read-msg "slice"))' },
      { signers_json: "[]" },
    );

    await expect(fanPlanner(step, makeCtx())).rejects.toThrow(
      "khronoton.fan: step.signers_json must have at least one signer",
    );
  });

  it("every leg shares the exact same config/gasPayer/signers/pactCode, differing only in payload", async () => {
    const from = Array.from({ length: 5 }, (_, i) => i);
    const step = withParams({ from, size: 2, pactCode: '(free.FOO.bar (read-msg "slice"))' });

    const { legs } = normalizePlannerResult(await fanPlanner(step, makeCtx()));

    expect(legs).toHaveLength(3);
    const expectedConfig = JSON.parse(step.config_json as string);
    const expectedGasPayer = JSON.parse(step.gas_payer_json as string);
    const expectedSigners = JSON.parse(step.signers_json as string);
    for (const leg of legs) {
      expect(leg.pactCode).toBe('(free.FOO.bar (read-msg "slice"))');
      expect(leg.config).toEqual(expectedConfig);
      expect(leg.gasPayer).toEqual(expectedGasPayer);
      expect(leg.signers).toEqual(expectedSigners);
    }
  });
});
