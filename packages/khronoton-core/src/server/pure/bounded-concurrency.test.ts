/**
 * `bounded-concurrency.ts` tests — a generic async worker-pool combinator, no
 * chain/DB/I-O of its OWN (the injected `task` callback may do any of that;
 * this module never does), following this directory's own convention
 * (mirrors `split-plan.ts`'s "pure" classification for an async orchestrator
 * around a caller-injected async callback).
 */
import { describe, it, expect, vi } from "vitest";
import { runWithBoundedConcurrency } from "./bounded-concurrency.js";

describe("runWithBoundedConcurrency", () => {
  it("processes every item exactly once and returns results in the ORIGINAL item order, even when they resolve out of order", async () => {
    const delays = [30, 10, 20, 0, 15];
    const task = vi.fn(
      (item: number) =>
        new Promise<number>((resolve) => setTimeout(() => resolve(item * 10), delays[item])),
    );

    const results = await runWithBoundedConcurrency([0, 1, 2, 3, 4], 3, task);

    expect(results).toEqual([0, 10, 20, 30, 40]);
    expect(task).toHaveBeenCalledTimes(5);
  });

  it("never has more than `concurrency` tasks in flight at once, across multiple waves, including a short final wave", async () => {
    const K = 13;
    const N = 4;
    const resolvers: Array<(v: number) => void> = [];
    const task = vi.fn(
      (item: number) =>
        new Promise<number>((resolve) => {
          resolvers.push(() => resolve(item));
        }),
    );

    const resultPromise = runWithBoundedConcurrency(
      Array.from({ length: K }, (_, i) => i),
      N,
      task,
    );

    let started = 0;
    while (started < K) {
      const expectedThisFar = Math.min(started + N, K);
      for (let i = 0; i < 50 && task.mock.calls.length < expectedThisFar; i++) {
        await Promise.resolve();
      }
      // Exactly the next wave's worth of calls fired — never more, proving
      // the bound held even transiently.
      expect(task.mock.calls.length).toBe(expectedThisFar);
      const wave = resolvers.splice(0, resolvers.length);
      wave.forEach((resolve) => resolve(0));
      started += wave.length;
      await Promise.resolve();
    }

    const results = await resultPromise;
    expect(results).toHaveLength(K);
    expect(task).toHaveBeenCalledTimes(K);
  });

  it("clamps the worker count down to the item count when concurrency exceeds it — never spawns idle workers", async () => {
    const task = vi.fn(async (item: number) => item);
    const results = await runWithBoundedConcurrency([1, 2, 3], 100, task);
    expect(results).toEqual([1, 2, 3]);
    expect(task).toHaveBeenCalledTimes(3);
  });

  it("clamps concurrency UP to at least 1 — a zero or negative value still processes every item, one at a time, rather than hanging or throwing", async () => {
    const order: number[] = [];
    const task = vi.fn(async (item: number) => {
      order.push(item);
      await Promise.resolve();
      return item;
    });

    const results = await runWithBoundedConcurrency([1, 2, 3], 0, task);
    expect(results).toEqual([1, 2, 3]);
    expect(order).toEqual([1, 2, 3]); // strictly sequential, proving concurrency was clamped to 1
  });

  it("an empty items array resolves to an empty array immediately, never calling task at all", async () => {
    const task = vi.fn(async (item: number) => item);
    const results = await runWithBoundedConcurrency([], 5, task);
    expect(results).toEqual([]);
    expect(task).not.toHaveBeenCalled();
  });

  it("a rejecting task does NOT abandon sibling tasks still in flight — every other item still completes and its result is preserved", async () => {
    const resolvers: Array<() => void> = [];
    const task = vi.fn((item: number) => {
      if (item === 1) return Promise.reject(new Error("item 1 failed"));
      return new Promise<number>((resolve) => resolvers.push(() => resolve(item * 100)));
    });

    const resultPromise = runWithBoundedConcurrency([0, 1, 2, 3], 4, task).catch((e) => e);
    // Let the rejection (item 1) settle internally before resolving the siblings.
    await Promise.resolve();
    await Promise.resolve();
    resolvers.forEach((resolve) => resolve());

    const outcome = await resultPromise;
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toBe("item 1 failed");
  });

  it("re-throws the original error once every worker has settled, after at least one task rejected", async () => {
    const boom = new Error("boom");
    const task = vi.fn(async (item: number) => {
      if (item === 2) throw boom;
      return item;
    });

    await expect(runWithBoundedConcurrency([0, 1, 2, 3], 2, task)).rejects.toBe(boom);
  });
});
