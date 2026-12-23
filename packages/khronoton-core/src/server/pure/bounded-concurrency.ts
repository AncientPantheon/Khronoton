/**
 * bounded-concurrency — a generic async worker-pool combinator: given N
 * items and a way to process one, runs at most `concurrency` of them in
 * flight at a time, returning their results in the ORIGINAL item order. No
 * DB, no chain client, no I/O of its own — pure orchestration around a
 * caller-injected async `task`, mirroring `split-plan.ts`'s own "pure"
 * classification for an async combinator around an injected probe callback.
 *
 * See docs/work/bounded-concurrent-leg-submission/design.md: built to let
 * `runs-driver.ts`'s `driveRunOnce` submit a parallel step's many pending
 * legs with bounded concurrency instead of one at a time, without becoming
 * a leg-submission-specific module itself — this file knows nothing about
 * legs, claims, or Pact.
 *
 * CURSOR-based work-stealing, not a fixed item-to-worker assignment: all
 * `workerCount` workers share one `cursor` variable (plain synchronous
 * increment — safe without any lock, since JS never preempts between
 * statements), so a worker that finishes early immediately picks up the
 * next unclaimed item rather than idling while a slower sibling still has
 * work queued.
 *
 * FAILURE SEMANTICS (deliberate, not the same as a bare `Promise.all` over
 * `workerCount` workers): a rejecting `task` call does NOT abort its
 * siblings already in flight. Each worker catches its OWN task's rejection
 * internally and simply stops looking for more work — it never propagates
 * out of that worker's own async function, so `Promise.all` over the
 * workers always resolves once every worker has naturally finished
 * (success or an internally-caught failure), never short-circuiting away
 * from an UNRESOLVED sibling the way a bare `Promise.all([task1, task2,
 * ...])` would. Only once every worker has truly finished does this
 * function re-throw the first error encountered (if any). This matters for
 * `driveRunOnce`'s own use: a real on-chain `submit` call, once fired,
 * cannot be un-sent — abandoning an in-flight sibling just because ANOTHER
 * leg's claim lost a rare fencing race (see docs/work/
 * khronoton-stale-claim-recovery/design.md) would risk a leg being claimed
 * with no DB write ever recording its outcome, reopening exactly the
 * stale-claim class of bug that design closed. The error still surfaces
 * (preserving the SAME audit-visible-failure contract `driveRunOnce`
 * already had before this module existed — see that design's own "not
 * catching it means an operator sees this happen" reasoning) — just after
 * every real network call this pass already committed to has been allowed
 * to land.
 */

/**
 * `concurrency` is clamped up to at least 1 (never hangs or throws on
 * `0`/a negative value — degrades to fully serial instead) and down to at
 * most `items.length` (never spawns a worker with nothing to do).
 */
export async function runWithBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];

  const results: R[] = new Array(items.length);
  let cursor = 0;
  let hasError = false;
  let firstError: unknown;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  async function worker(): Promise<void> {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      try {
        results[i] = await task(items[i], i);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        return; // this worker stops; siblings already dispatched are unaffected
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (hasError) throw firstError;
  return results;
}
