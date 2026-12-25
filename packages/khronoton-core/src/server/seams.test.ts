import { describe, expect, it } from "vitest";
import type { PythiaBatchStatus } from "./seams.js";

describe("PythiaBatchStatus", () => {
  it("accepts every documented field, including an expiredUndelivered entry with and without referenceTag", () => {
    const status: PythiaBatchStatus = {
      batchId: "batch-1",
      chainId: "0",
      total: 2500,
      finalized: true,
      queued: 10,
      placed: 2480,
      mined: 2470,
      expiredUndelivered: [
        { index: 42, referenceTag: "leg-42" },
        { index: 99 },
      ],
    };

    expect(status.total).toBe(2500);
    expect(status.expiredUndelivered).toHaveLength(2);
    expect(status.expiredUndelivered[0]?.referenceTag).toBe("leg-42");
    expect(status.expiredUndelivered[1]?.referenceTag).toBeUndefined();
  });
});
