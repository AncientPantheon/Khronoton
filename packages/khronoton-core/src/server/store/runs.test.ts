/**
 * runs — the `codex_cronoton_runs` + `codex_cronoton_run_legs` CRUD layer,
 * exercised against a REAL in-memory better-sqlite3 DB (never a SQL-string
 * mock), mirroring `claim.test.ts`'s own stated rationale: a mock that always
 * reports `changes: 1` cannot prove the double-fire window — here, the
 * self-block window — is actually closed.
 *
 * NOTE on what the "exactly one row" test below does NOT prove: unlike
 * `claim.test.ts`'s own two-racing-claimers proof (which passes the SAME
 * pre-fetched, now-stale row to two calls to prove the conditional UPDATE
 * re-validates against live DB state rather than a caller's stale view),
 * `createRun` takes no prior-state snapshot at all — there is no "stale view
 * vs. live state" dimension to exercise, and better-sqlite3's synchronous,
 * single-threaded execution means two sequential calls never actually
 * interleave. The test below pins "exactly one row ends up in the table"
 * for two back-to-back calls; it does NOT demonstrate concurrent-execution
 * safety the way `claim.test.ts`'s pattern does, because `createRun`'s
 * shape (a single INSERT relying on the DB's own constraint) has no
 * check-then-write gap for interleaving to even land in.
 */
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  advanceRunStep,
  bumpRunAttempt,
  claimLegForSubmit,
  createRun,
  getRun,
  getRunLegByReferenceTag,
  insertRunLeg,
  listInFlightRuns,
  listRunLegs,
  listRunLegsByBatchId,
  listRunsForCronoton,
  listStrandedSubmittedLegs,
  markLegBuilt,
  markLegConfirmed,
  markLegFailed,
  markLegSubmitted,
  markRunTerminal,
  recoverExpiredBatchLeg,
  releaseExpiredLegClaims,
  releaseLegClaim,
  reviveStrandedLeg,
  setLegBatchId,
  touchRunDeadline,
} from "./runs.js";
import {
  LegAlreadySubmittedError,
  LegNotSubmittedError,
  RunAlreadyInFlightError,
  RunAlreadyTerminalError,
  RunLegAlreadyExistsError,
  RunStepMismatchError,
} from "./errors.js";
import { installSchema } from "../schema.js";

let db: Database.Database;

/** Raw-SQL-inserted `codex_cronotons` parent row, mirroring `steps.test.ts`'s own `seedCronoton` helper. */
function seedCronoton(id = "cc-1"): void {
  db.prepare(
    `INSERT INTO codex_cronotons
       (id, name, pact_code, config_json, gas_payer_json, signers_json,
        schedule_mode, schedule_config_json, status, next_fire_at, last_fire_at,
        created_at, modified_at, created_by, runtime_arg_keys)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    "n",
    "(code)",
    "{}",
    "{}",
    "[]",
    "every-n-minutes",
    JSON.stringify({ mode: "every-n-minutes", startDate: "2026-01-01T00:00:00.000Z", intervalMinutes: 60 }),
    "active",
    null,
    null,
    "t0",
    "t0",
    "op",
    null,
  );
}

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  installSchema(db);
  seedCronoton();
});

afterEach(() => {
  db.close();
});

describe("createRun / getRun", () => {
  it("creates a new run for a cronoton with no existing run, reading back planning/0/stepCount", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });

    const row = getRun(runId, { db });

    expect(row).not.toBeNull();
    expect(row!.id).toBe(runId);
    expect(row!.codex_cronoton_id).toBe("cc-1");
    expect(row!.status).toBe("planning");
    expect(row!.step_index).toBe(0);
    expect(row!.step_count).toBe(3);
  });
});

describe("createRun — self-block while a run is non-terminal", () => {
  it("throws RunAlreadyInFlightError (typed, not a raw SqliteError) and leaves the first run's row completely unchanged", () => {
    const firstId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const before = getRun(firstId, { db });

    expect(() => createRun({ codexCronotonId: "cc-1", stepCount: 5 }, { db })).toThrow(
      RunAlreadyInFlightError,
    );

    const after = getRun(firstId, { db });
    expect(after).toEqual(before);
  });

  it.each(["succeeded", "failed", "abandoned"] as const)(
    "allows a new createRun once the first run's status is updated to the terminal value '%s'",
    (terminalStatus) => {
      const firstId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
      db.prepare(`UPDATE codex_cronoton_runs SET status = ? WHERE id = ?`).run(
        terminalStatus,
        firstId,
      );

      const secondId = createRun({ codexCronotonId: "cc-1", stepCount: 2 }, { db });

      expect(secondId).not.toBe(firstId);
      expect(getRun(secondId, { db })!.status).toBe("planning");
    },
  );
});

describe("createRun — exactly one row survives two back-to-back calls (sequential, not a concurrency proof — see module doc above)", () => {
  it("exactly one of two back-to-back createRun calls for the same cronoton succeeds, and exactly one row exists afterward", () => {
    // Two SEQUENTIAL calls with no status update between them. This pins
    // "the partial unique index rejects a second non-terminal run no matter
    // how soon after the first," but does NOT exercise any interleaving —
    // better-sqlite3 is synchronous, so there is no window for these two
    // calls to race inside. See the module doc comment for what this
    // deliberately does not claim to prove.
    let firstResult: { ok: true; id: string } | { ok: false; error: unknown };
    let secondResult: { ok: true; id: string } | { ok: false; error: unknown };

    try {
      firstResult = { ok: true, id: createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db }) };
    } catch (error) {
      firstResult = { ok: false, error };
    }
    try {
      secondResult = { ok: true, id: createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db }) };
    } catch (error) {
      secondResult = { ok: false, error };
    }

    const results = [firstResult, secondResult];
    const succeeded = results.filter((r) => r.ok);
    const failed = results.filter((r) => !r.ok);

    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect((failed[0] as { ok: false; error: unknown }).error).toBeInstanceOf(
      RunAlreadyInFlightError,
    );

    const rows = db
      .prepare(`SELECT id FROM codex_cronoton_runs WHERE codex_cronoton_id = ?`)
      .all("cc-1");
    expect(rows).toHaveLength(1);
  });
});

describe("insertRunLeg", () => {
  it("creates a pending leg with a NULL request_key before any request key is known", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });

    const legId = insertRunLeg(
      { runId, stepIndex: 0, legIndex: 0, definitionJson: '{"pactCode":"(+ 1 1)"}' },
      { db },
    );

    const [leg] = listRunLegs(runId, { db });
    expect(leg.id).toBe(legId);
    expect(leg.status).toBe("pending");
    expect(leg.request_key).toBeNull();
    expect(leg.definition_json).toBe('{"pactCode":"(+ 1 1)"}');
  });

  it("throws the typed RunLegAlreadyExistsError (not a raw SqliteError) on a second insert for the same (runId, stepIndex, legIndex) slot", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });

    expect(() =>
      insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db }),
    ).toThrow(RunLegAlreadyExistsError);

    // The first leg is untouched — exactly one leg exists at this slot.
    expect(listRunLegs(runId, { db })).toHaveLength(1);
  });
});

describe("markLegSubmitted — never re-submit, only poll", () => {
  it("flips a pending leg to submitted, stamping request_key/chain_id/submitted_at", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg(
      { runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" },
      { db },
    );

    markLegSubmitted(legId, { requestKey: "abc", chainId: "0" }, { db });

    const [leg] = listRunLegs(runId, { db });
    expect(leg.status).toBe("submitted");
    expect(leg.request_key).toBe("abc");
    expect(leg.chain_id).toBe("0");
    expect(leg.submitted_at).not.toBeNull();
  });

  it("throws LegAlreadySubmittedError on a second submit attempt, rather than overwriting the existing request_key", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg(
      { runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" },
      { db },
    );
    markLegSubmitted(legId, { requestKey: "abc", chainId: "0" }, { db });

    expect(() =>
      markLegSubmitted(legId, { requestKey: "accidental-resubmit", chainId: "0" }, { db }),
    ).toThrow(LegAlreadySubmittedError);

    const [leg] = listRunLegs(runId, { db });
    expect(leg.request_key).toBe("abc");
  });
});

describe("claimLegForSubmit / releaseLegClaim — the real claim-before-submit step (Phase 5 fix)", () => {
  it("claims a pending, unclaimed leg exactly once — a second concurrent claim attempt on the SAME leg fails", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });

    const firstClaim = claimLegForSubmit(legId, "2026-01-01T00:00:00.000Z", { db });
    const secondClaim = claimLegForSubmit(legId, "2026-01-01T00:00:01.000Z", { db });

    expect(firstClaim).toBe(true);
    expect(secondClaim).toBe(false);
    const [leg] = listRunLegs(runId, { db });
    // The FIRST claimant's timestamp wins; the second claim never touched the row.
    expect(leg.claimed_at).toBe("2026-01-01T00:00:00.000Z");
  });

  it("releaseLegClaim clears claimed_at, letting a LATER pass successfully re-claim the still-pending leg", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    claimLegForSubmit(legId, "2026-01-01T00:00:00.000Z", { db });

    releaseLegClaim(legId, "2026-01-01T00:00:00.000Z", { db });
    const reclaimed = claimLegForSubmit(legId, "2026-01-01T00:00:05.000Z", { db });

    expect(reclaimed).toBe(true);
    const [leg] = listRunLegs(runId, { db });
    expect(leg.claimed_at).toBe("2026-01-01T00:00:05.000Z");
  });

  it("cannot claim a leg that is no longer pending (already submitted), even with no prior claim", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    markLegSubmitted(legId, { requestKey: "abc", chainId: "0" }, { db });

    const claimed = claimLegForSubmit(legId, "2026-01-01T00:00:00.000Z", { db });

    expect(claimed).toBe(false);
  });
});

describe("releaseLegClaim / markLegSubmitted fencing — closes the race releaseExpiredLegClaims reopens (docs/work/khronoton-stale-claim-recovery/design.md)", () => {
  it("releaseLegClaim with a STALE token is a no-op — it must never wipe out a DIFFERENT, currently-live claimant's own claim", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    claimLegForSubmit(legId, "2026-01-01T00:00:00.000Z", { db }); // the original (slow) caller's claim
    // The lease sweep frees it, and a genuinely DIFFERENT caller re-claims:
    releaseExpiredLegClaims({ leaseMs: 0, now: "2026-01-01T00:01:00.000Z" }, { db });
    claimLegForSubmit(legId, "2026-01-01T00:01:00.000Z", { db }); // the new claimant's own token

    // The ORIGINAL (stale) caller's submit now finally resolves as a
    // failure and tries to release ITS OWN (now-stale) token.
    releaseLegClaim(legId, "2026-01-01T00:00:00.000Z", { db });

    // The new claimant's claim must be completely untouched.
    const [leg] = listRunLegs(runId, { db });
    expect(leg.claimed_at).toBe("2026-01-01T00:01:00.000Z");
  });

  it("markLegSubmitted with a STALE claimedAt token throws LegAlreadySubmittedError even while status is STILL 'pending' (the new claimant has only re-claimed, not yet submitted) — the fencing check, not merely the pre-existing status check, is what rejects it", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    claimLegForSubmit(legId, "2026-01-01T00:00:00.000Z", { db }); // the original (slow) caller's claim
    releaseExpiredLegClaims({ leaseMs: 0, now: "2026-01-01T00:01:00.000Z" }, { db });
    claimLegForSubmit(legId, "2026-01-01T00:01:00.000Z", { db }); // the new claimant's own token
    // The new claimant has only RE-CLAIMED so far — its own submit is still
    // in flight too. `status` is STILL 'pending' at this exact instant, so
    // the pre-existing `WHERE status = 'pending'` guard alone would NOT
    // reject what comes next — only the fencing check can.

    // The ORIGINAL (stale) caller's submit now finally resolves (its OWN
    // real on-chain transaction, already fired, out of this engine's
    // control) and tries to record ITS OWN stale token's result, while the
    // row is still genuinely 'pending' under the NEW claimant's token.
    expect(() =>
      markLegSubmitted(legId, { requestKey: "RK-STALE", chainId: "0", claimedAt: "2026-01-01T00:00:00.000Z" }, { db }),
    ).toThrow(LegAlreadySubmittedError);

    // The row is untouched — still pending, still under the new claimant's
    // own claim, free for the new claimant's OWN (not-yet-arrived) submit
    // result to land normally.
    const [leg] = listRunLegs(runId, { db });
    expect(leg.status).toBe("pending");
    expect(leg.claimed_at).toBe("2026-01-01T00:01:00.000Z");
    expect(leg.request_key).toBeNull();

    // And the new claimant's OWN eventual write still succeeds normally.
    markLegSubmitted(legId, { requestKey: "RK-NEW", chainId: "0", claimedAt: "2026-01-01T00:01:00.000Z" }, { db });
    const [leg2] = listRunLegs(runId, { db });
    expect(leg2.status).toBe("submitted");
    expect(leg2.request_key).toBe("RK-NEW");
  });

  it("markLegSubmitted with NO claimedAt given (the pre-fencing call shape) behaves byte-identical to before — every existing fixture-setup call site is unaffected", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    // No claimLegForSubmit call at all — plain fixture setup, as dozens of
    // existing tests already do.
    markLegSubmitted(legId, { requestKey: "abc", chainId: "0" }, { db });

    const [leg] = listRunLegs(runId, { db });
    expect(leg.status).toBe("submitted");
    expect(leg.request_key).toBe("abc");
  });
});

describe("releaseExpiredLegClaims — the stale-claim lease sweep (docs/work/khronoton-stale-claim-recovery/design.md)", () => {
  it("frees a claim older than the lease, making the leg claimable again", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    claimLegForSubmit(legId, "2026-01-01T00:00:00.000Z", { db });

    const releasedCount = releaseExpiredLegClaims(
      { leaseMs: 60_000, now: "2026-01-01T00:01:01.000Z" }, // 61s later, past the 60s lease
      { db },
    );

    expect(releasedCount).toBe(1);
    const [leg] = listRunLegs(runId, { db });
    expect(leg.claimed_at).toBeNull();
    expect(claimLegForSubmit(legId, "2026-01-01T00:01:02.000Z", { db })).toBe(true);
  });

  it("leaves a claim younger than the lease completely untouched — a genuinely in-flight submit is never preempted", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    claimLegForSubmit(legId, "2026-01-01T00:00:00.000Z", { db });

    const releasedCount = releaseExpiredLegClaims(
      { leaseMs: 60_000, now: "2026-01-01T00:00:30.000Z" }, // 30s later, still within the 60s lease
      { db },
    );

    expect(releasedCount).toBe(0);
    const [leg] = listRunLegs(runId, { db });
    expect(leg.claimed_at).toBe("2026-01-01T00:00:00.000Z");
  });

  it("never touches claimed_at on a leg that is no longer pending — irrelevant there already, per markLegSubmitted's own doc", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    claimLegForSubmit(legId, "2026-01-01T00:00:00.000Z", { db });
    markLegSubmitted(legId, { requestKey: "abc", chainId: "0" }, { db });

    const releasedCount = releaseExpiredLegClaims(
      { leaseMs: 60_000, now: "2026-01-01T00:05:00.000Z" },
      { db },
    );

    expect(releasedCount).toBe(0);
    const [leg] = listRunLegs(runId, { db });
    expect(leg.claimed_at).toBe("2026-01-01T00:00:00.000Z");
    expect(leg.status).toBe("submitted");
  });

  it("when scoped to a runId, only frees that run's own expired claims — a DIFFERENT run's expired claim is untouched", () => {
    const runA = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    seedCronoton("cc-2");
    const runB = createRun({ codexCronotonId: "cc-2", stepCount: 3 }, { db });
    const legA = insertRunLeg({ runId: runA, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    const legB = insertRunLeg({ runId: runB, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    claimLegForSubmit(legA, "2026-01-01T00:00:00.000Z", { db });
    claimLegForSubmit(legB, "2026-01-01T00:00:00.000Z", { db });

    const releasedCount = releaseExpiredLegClaims(
      { leaseMs: 60_000, now: "2026-01-01T00:05:00.000Z", runId: runA },
      { db },
    );

    expect(releasedCount).toBe(1);
    expect(listRunLegs(runA, { db })[0].claimed_at).toBeNull();
    expect(listRunLegs(runB, { db })[0].claimed_at).toBe("2026-01-01T00:00:00.000Z");
  });

  it("with no runId given, frees expired claims across EVERY run", () => {
    const runA = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    seedCronoton("cc-2");
    const runB = createRun({ codexCronotonId: "cc-2", stepCount: 3 }, { db });
    const legA = insertRunLeg({ runId: runA, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    const legB = insertRunLeg({ runId: runB, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    claimLegForSubmit(legA, "2026-01-01T00:00:00.000Z", { db });
    claimLegForSubmit(legB, "2026-01-01T00:00:00.000Z", { db });

    const releasedCount = releaseExpiredLegClaims(
      { leaseMs: 60_000, now: "2026-01-01T00:05:00.000Z" },
      { db },
    );

    expect(releasedCount).toBe(2);
    expect(listRunLegs(runA, { db })[0].claimed_at).toBeNull();
    expect(listRunLegs(runB, { db })[0].claimed_at).toBeNull();
  });
});

describe("markLegConfirmed / markLegFailed", () => {
  it("markLegConfirmed flips a submitted leg to confirmed and stamps confirmed_at", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg(
      { runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" },
      { db },
    );
    markLegSubmitted(legId, { requestKey: "abc", chainId: "0" }, { db });

    markLegConfirmed(legId, { db });

    const [leg] = listRunLegs(runId, { db });
    expect(leg.status).toBe("confirmed");
    expect(leg.confirmed_at).not.toBeNull();
  });

  it("markLegFailed flips a submitted leg to failed and stamps error_message", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg(
      { runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" },
      { db },
    );
    markLegSubmitted(legId, { requestKey: "abc", chainId: "0" }, { db });

    markLegFailed(legId, { errorMessage: "chain rejected" }, { db });

    const [leg] = listRunLegs(runId, { db });
    expect(leg.status).toBe("failed");
    expect(leg.error_message).toBe("chain rejected");
  });

  it("markLegConfirmed throws LegNotSubmittedError on a still-pending leg (never submitted to chain)", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg(
      { runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" },
      { db },
    );

    expect(() => markLegConfirmed(legId, { db })).toThrow(LegNotSubmittedError);

    const [leg] = listRunLegs(runId, { db });
    expect(leg.status).toBe("pending");
    expect(leg.confirmed_at).toBeNull();
  });

  it("markLegFailed throws LegNotSubmittedError on an already-confirmed leg (never silently overwrites a terminal success)", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg(
      { runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" },
      { db },
    );
    markLegSubmitted(legId, { requestKey: "abc", chainId: "0" }, { db });
    markLegConfirmed(legId, { db });

    expect(() => markLegFailed(legId, { errorMessage: "late rejection" }, { db })).toThrow(
      LegNotSubmittedError,
    );

    const [leg] = listRunLegs(runId, { db });
    expect(leg.status).toBe("confirmed");
    expect(leg.error_message).toBeNull();
  });

  it("markLegConfirmed throws LegNotSubmittedError on an already-failed leg (never resurrects a terminal failure)", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg(
      { runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" },
      { db },
    );
    markLegSubmitted(legId, { requestKey: "abc", chainId: "0" }, { db });
    markLegFailed(legId, { errorMessage: "chain rejected" }, { db });

    expect(() => markLegConfirmed(legId, { db })).toThrow(LegNotSubmittedError);

    const [leg] = listRunLegs(runId, { db });
    expect(leg.status).toBe("failed");
    expect(leg.confirmed_at).toBeNull();
  });
});

describe("markLegBuilt — the unconditional, unfenced observational setter (docs/work/khronoton-live-build-progress/design.md)", () => {
  it("stamps built_at on a still-pending leg, leaving status and every other lifecycle timestamp untouched", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg(
      { runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" },
      { db },
    );

    markLegBuilt(legId, "2026-01-01T00:00:00.000Z", { db });

    const [leg] = listRunLegs(runId, { db });
    expect(leg.built_at).toBe("2026-01-01T00:00:00.000Z");
    expect(leg.status).toBe("pending");
    expect(leg.claimed_at).toBeNull();
    expect(leg.submitted_at).toBeNull();
    expect(leg.confirmed_at).toBeNull();
  });

  it("does not collide with or disturb a leg that already went through markLegSubmitted", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg(
      { runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" },
      { db },
    );
    markLegSubmitted(legId, { requestKey: "abc", chainId: "0" }, { db });
    const [before] = listRunLegs(runId, { db });

    expect(() => markLegBuilt(legId, "2026-01-01T00:00:00.000Z", { db })).not.toThrow();

    const [after] = listRunLegs(runId, { db });
    expect(after.built_at).toBe("2026-01-01T00:00:00.000Z");
    expect(after.status).toBe(before.status);
    expect(after.submitted_at).toBe(before.submitted_at);
  });

  it("is a harmless no-op for a nonexistent legId — never throws", () => {
    expect(() => markLegBuilt("no-such-leg", "2026-01-01T00:00:00.000Z", { db })).not.toThrow();
  });
});

describe("listRunLegs — ordering", () => {
  it("returns every leg for a run ordered by (step_index, leg_index) ascending regardless of insertion order", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    insertRunLeg({ runId, stepIndex: 1, legIndex: 1, definitionJson: "{}" }, { db });
    insertRunLeg({ runId, stepIndex: 0, legIndex: 1, definitionJson: "{}" }, { db });
    insertRunLeg({ runId, stepIndex: 1, legIndex: 0, definitionJson: "{}" }, { db });
    insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });

    const legs = listRunLegs(runId, { db });

    expect(legs.map((l) => [l.step_index, l.leg_index])).toEqual([
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
    ]);
  });
});

describe("listStrandedSubmittedLegs — the cross-run read backing the reconciliation sweep", () => {
  it("returns every `submitted` leg with a request key, across ALL runs, REGARDLESS of that run's own status (including a terminal one)", () => {
    const succeededRunId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    db.prepare(`UPDATE codex_cronoton_runs SET status = 'succeeded' WHERE id = ?`).run(succeededRunId);
    const strandedLegId = insertRunLeg(
      { runId: succeededRunId, stepIndex: 0, legIndex: 0, definitionJson: "{}" },
      { db },
    );
    markLegSubmitted(strandedLegId, { requestKey: "RK-STRANDED", chainId: "0" }, { db });

    seedCronoton("cc-2");
    const advancingRunId = createRun({ codexCronotonId: "cc-2", stepCount: 1 }, { db });
    const pendingLegId = insertRunLeg(
      { runId: advancingRunId, stepIndex: 0, legIndex: 0, definitionJson: "{}" },
      { db },
    );
    // Still `pending` — no request key yet, must NOT be returned.
    void pendingLegId;
    const confirmedLegId = insertRunLeg(
      { runId: advancingRunId, stepIndex: 0, legIndex: 1, definitionJson: "{}" },
      { db },
    );
    markLegSubmitted(confirmedLegId, { requestKey: "RK-DONE", chainId: "0" }, { db });
    markLegConfirmed(confirmedLegId, { db });

    const rows = listStrandedSubmittedLegs({ db });

    expect(rows.map((r) => r.id)).toEqual([strandedLegId]);
    expect(rows[0].request_key).toBe("RK-STRANDED");
  });

  it("returns an empty array when no submitted-with-a-request-key leg exists anywhere", () => {
    expect(listStrandedSubmittedLegs({ db })).toEqual([]);
  });
});

describe("listInFlightRuns — the non-terminal-status read backing advanceInFlightRunsOnce", () => {
  it("returns planning and advancing runs (each for a different cronoton) but excludes a succeeded one, ordered by modified_at ascending", () => {
    seedCronoton("cc-2");
    seedCronoton("cc-3");

    // Seed out of modified_at order: the run that ends up LAST in
    // modified_at is created FIRST, proving the ORDER BY isn't just
    // insertion order.
    const succeededId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    db.prepare(`UPDATE codex_cronoton_runs SET status = 'succeeded' WHERE id = ?`).run(
      succeededId,
    );

    const advancingId = createRun({ codexCronotonId: "cc-2", stepCount: 2 }, { db });
    db.prepare(
      `UPDATE codex_cronoton_runs SET status = 'advancing', modified_at = ? WHERE id = ?`,
    ).run("2026-01-01T00:00:02.000Z", advancingId);

    const planningId = createRun({ codexCronotonId: "cc-3", stepCount: 2 }, { db });
    db.prepare(`UPDATE codex_cronoton_runs SET modified_at = ? WHERE id = ?`).run(
      "2026-01-01T00:00:01.000Z",
      planningId,
    );

    const rows = listInFlightRuns({ db });

    expect(rows.map((r) => r.id)).toEqual([planningId, advancingId]);
    expect(rows.map((r) => r.status)).toEqual(["planning", "advancing"]);
  });
});

describe("advanceRunStep — the conditional-UPDATE guard one level up from markLegSubmitted", () => {
  it("advancing to fromStepIndex + 1 updates step_index, resets a nonzero attempt to 0, and sets deadline_at", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    // T1 adds no attempt-bumping write — seed a nonzero attempt directly via
    // raw SQL to prove advanceRunStep resets it.
    db.prepare(`UPDATE codex_cronoton_runs SET attempt = 2 WHERE id = ?`).run(runId);

    advanceRunStep(
      runId,
      { fromStepIndex: 0, toStepIndex: 1, deadlineAt: "2026-02-01T00:00:00.000Z" },
      { db },
    );

    const row = getRun(runId, { db });
    expect(row!.step_index).toBe(1);
    expect(row!.attempt).toBe(0);
    expect(row!.deadline_at).toBe("2026-02-01T00:00:00.000Z");
  });

  it("called with toStepIndex === fromStepIndex leaves step_index unchanged but still updates deadline_at/modified_at (stamping a fresh deadline on the current step)", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const before = getRun(runId, { db })!;

    advanceRunStep(
      runId,
      { fromStepIndex: 0, toStepIndex: 0, deadlineAt: "2026-03-01T00:00:00.000Z" },
      { db },
    );

    const after = getRun(runId, { db })!;
    expect(after.step_index).toBe(0);
    expect(after.deadline_at).toBe("2026-03-01T00:00:00.000Z");
    expect(after.deadline_at).not.toBe(before.deadline_at);
    expect(after.modified_at >= before.modified_at).toBe(true);
  });

  it("throws RunStepMismatchError on a stale fromStepIndex and leaves the row untouched", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const before = getRun(runId, { db });

    expect(() =>
      advanceRunStep(
        runId,
        { fromStepIndex: 5, toStepIndex: 6, deadlineAt: "2026-04-01T00:00:00.000Z" },
        { db },
      ),
    ).toThrow(RunStepMismatchError);

    const after = getRun(runId, { db });
    expect(after).toEqual(before);
  });
});

describe("markRunTerminal — the run-level guard mirroring markLegConfirmed/markLegFailed's terminal guard", () => {
  it.each(["planning", "advancing", "awaiting"] as const)(
    "flips a '%s' run to succeeded",
    (status) => {
      const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      db.prepare(`UPDATE codex_cronoton_runs SET status = ? WHERE id = ?`).run(status, runId);

      markRunTerminal(runId, "succeeded", { db });

      expect(getRun(runId, { db })!.status).toBe("succeeded");
    },
  );

  it("throws RunAlreadyTerminalError on a second call against an already-failed run, leaving status unchanged", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    markRunTerminal(runId, "failed", { db });

    expect(() => markRunTerminal(runId, "succeeded", { db })).toThrow(RunAlreadyTerminalError);

    expect(getRun(runId, { db })!.status).toBe("failed");
  });
});

describe("bumpRunAttempt — the T1 primitive a genuine re-plan uses instead of advanceRunStep's own attempt-reset", () => {
  it("increments a run's attempt from 0 to 1, and a second call increments it to 2 (cumulative, not reset)", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    expect(getRun(runId, { db })!.attempt).toBe(0);

    bumpRunAttempt(runId, { db });
    expect(getRun(runId, { db })!.attempt).toBe(1);

    bumpRunAttempt(runId, { db });
    expect(getRun(runId, { db })!.attempt).toBe(2);
  });
});

describe("touchRunDeadline — narrower than advanceRunStep, never resets attempt or step_index", () => {
  it("updates only deadline_at/modified_at, leaving step_index and an already-bumped attempt unchanged", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    bumpRunAttempt(runId, { db });
    const before = getRun(runId, { db })!;
    expect(before.attempt).toBe(1);

    touchRunDeadline(runId, "2026-05-01T00:00:00.000Z", { db });

    const after = getRun(runId, { db })!;
    expect(after.deadline_at).toBe("2026-05-01T00:00:00.000Z");
    expect(after.attempt).toBe(1);
    expect(after.step_index).toBe(before.step_index);
    expect(after.modified_at >= before.modified_at).toBe(true);
  });
});

describe("listRunsForCronoton — paginated run history for one cronoton, newest-first by started_at", () => {
  it("returns runs newest-first by started_at, with total reflecting the full count regardless of the page window", () => {
    const run1 = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    db.prepare(
      `UPDATE codex_cronoton_runs SET status = 'succeeded', started_at = ? WHERE id = ?`,
    ).run("2026-01-01T00:00:01.000Z", run1);

    const run2 = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    db.prepare(
      `UPDATE codex_cronoton_runs SET status = 'succeeded', started_at = ? WHERE id = ?`,
    ).run("2026-01-01T00:00:02.000Z", run2);

    const run3 = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    db.prepare(`UPDATE codex_cronoton_runs SET started_at = ? WHERE id = ?`).run(
      "2026-01-01T00:00:03.000Z",
      run3,
    );

    const { runs, total } = listRunsForCronoton("cc-1", { limit: 2 }, { db });

    expect(runs.map((r) => r.id)).toEqual([run3, run2]);
    expect(total).toBe(3);
  });

  it("returns an empty array (not an error) for a cronoton with zero runs", () => {
    expect(listRunsForCronoton("cc-1", {}, { db })).toEqual({ runs: [], total: 0 });
  });

  it("clamps an out-of-range limit/offset exactly like listFires's own clamp logic ([1,100], offset>=0)", () => {
    const base = new Date("2026-01-01T00:00:00.000Z").getTime();
    const ids: string[] = [];
    for (let i = 0; i < 105; i++) {
      const id = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
      db.prepare(
        `UPDATE codex_cronoton_runs SET status = 'succeeded', started_at = ? WHERE id = ?`,
      ).run(new Date(base + i * 1000).toISOString(), id);
      ids.push(id);
    }

    // limit: 500 clamps down to the [1,100] ceiling.
    expect(listRunsForCronoton("cc-1", { limit: 500 }, { db }).runs).toHaveLength(100);

    // limit: 0 clamps up to the floor of 1 -> only the single newest row.
    expect(listRunsForCronoton("cc-1", { limit: 0 }, { db }).runs.map((r) => r.id)).toEqual([
      ids[104],
    ]);

    // offset: -5 clamps to 0, identical to not passing an offset at all.
    expect(listRunsForCronoton("cc-1", { offset: -5 }, { db }).runs.map((r) => r.id)).toEqual(
      listRunsForCronoton("cc-1", {}, { db }).runs.map((r) => r.id),
    );
  });

  it("never returns a different cronoton's runs", () => {
    seedCronoton("cc-2");
    const runA = createRun({ codexCronotonId: "cc-1", stepCount: 1 }, { db });
    const runB = createRun({ codexCronotonId: "cc-2", stepCount: 1 }, { db });

    const { runs, total } = listRunsForCronoton("cc-1", {}, { db });

    expect(runs.map((r) => r.id)).toEqual([runA]);
    expect(runs.map((r) => r.id)).not.toContain(runB);
    expect(total).toBe(1);
  });
});

describe("insertRunLeg — generation-scoping attempt param (T1)", () => {
  it("called with no attempt field inserts a row with attempt: 0 (unchanged default behavior)", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });

    insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });

    const [leg] = listRunLegs(runId, { db });
    expect(leg.attempt).toBe(0);
  });

  it("called with attempt: 1 inserts a row with attempt: 1, and a second insert for the SAME (runId, stepIndex, legIndex) slot with attempt: 2 still throws RunLegAlreadyExistsError (the unique index has no attempt dimension)", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });

    insertRunLeg(
      { runId, stepIndex: 0, legIndex: 0, definitionJson: "{}", attempt: 1 },
      { db },
    );

    const [leg] = listRunLegs(runId, { db });
    expect(leg.attempt).toBe(1);

    expect(() =>
      insertRunLeg(
        { runId, stepIndex: 0, legIndex: 0, definitionJson: "{}", attempt: 2 },
        { db },
      ),
    ).toThrow(RunLegAlreadyExistsError);

    // The first leg at this slot is untouched — the attempt dimension never
    // disambiguates the slot, matching design's "legIndex must keep
    // incrementing across generations" rationale.
    expect(listRunLegs(runId, { db })).toHaveLength(1);
  });
});

describe("insertRunLeg — referenceTag (docs/work/pythia-batch-store-model/design.md)", () => {
  it("persists a given referenceTag onto the inserted row's reference_tag column", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });

    insertRunLeg(
      { runId, stepIndex: 0, legIndex: 0, definitionJson: "{}", referenceTag: "RT-1" },
      { db },
    );

    const [leg] = listRunLegs(runId, { db });
    expect(leg.reference_tag).toBe("RT-1");
  });

  it("called with no referenceTag (the existing no-referenceTag call shape used everywhere else in this file) leaves reference_tag NULL", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });

    insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });

    const [leg] = listRunLegs(runId, { db });
    expect(leg.reference_tag).toBeNull();
  });
});

describe("setLegBatchId — the unconditional descriptive-metadata setter (docs/work/pythia-batch-store-model/design.md)", () => {
  it("sets batch_id on a leg, and a second call with a DIFFERENT batchId overwrites it (no status guard, no fencing)", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });

    setLegBatchId(legId, "batch-1", { db });
    expect(listRunLegs(runId, { db })[0].batch_id).toBe("batch-1");

    setLegBatchId(legId, "batch-2", { db });
    expect(listRunLegs(runId, { db })[0].batch_id).toBe("batch-2");
  });
});

describe("recoverExpiredBatchLeg — markLegSubmitted's inverse, resetting an expired-undelivered leg back to pending (docs/work/pythia-batch-recovery/design.md)", () => {
  it("resets a submitted leg with a matching batch_id back to pending, clearing request_key/chain_id/submitted_at/batch_id while leaving reference_tag untouched", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg(
      { runId, stepIndex: 0, legIndex: 0, definitionJson: "{}", referenceTag: "RT-KEEP" },
      { db },
    );
    markLegSubmitted(legId, { requestKey: "abc", chainId: "0" }, { db });
    setLegBatchId(legId, "batch-1", { db });

    const result = recoverExpiredBatchLeg(legId, "batch-1", { db });

    expect(result).toBe(true);
    const [leg] = listRunLegs(runId, { db });
    expect(leg.status).toBe("pending");
    expect(leg.request_key).toBeNull();
    expect(leg.chain_id).toBeNull();
    expect(leg.submitted_at).toBeNull();
    expect(leg.batch_id).toBeNull();
    expect(leg.reference_tag).toBe("RT-KEEP");
  });

  it("returns false and leaves the row untouched when the leg's batch_id does not match the given batchId — the fencing proof", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    markLegSubmitted(legId, { requestKey: "abc", chainId: "0" }, { db });
    setLegBatchId(legId, "batch-actual", { db });

    const result = recoverExpiredBatchLeg(legId, "batch-different", { db });

    expect(result).toBe(false);
    const [leg] = listRunLegs(runId, { db });
    expect(leg.status).toBe("submitted");
    expect(leg.request_key).toBe("abc");
    expect(leg.chain_id).toBe("0");
    expect(leg.submitted_at).not.toBeNull();
    expect(leg.batch_id).toBe("batch-actual");
  });

  it("returns false and leaves the row untouched for a still-pending leg (never submitted, no batch_id)", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });

    const result = recoverExpiredBatchLeg(legId, "batch-1", { db });

    expect(result).toBe(false);
    const [leg] = listRunLegs(runId, { db });
    expect(leg.status).toBe("pending");
    expect(leg.batch_id).toBeNull();
  });

  it("returns false and leaves the row untouched for an already-confirmed leg, even though markLegConfirmed never clears batch_id — an already-resolved leg can never be reverted back to pending", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    markLegSubmitted(legId, { requestKey: "abc", chainId: "0" }, { db });
    setLegBatchId(legId, "batch-1", { db });
    markLegConfirmed(legId, { db });

    const result = recoverExpiredBatchLeg(legId, "batch-1", { db });

    expect(result).toBe(false);
    const [leg] = listRunLegs(runId, { db });
    expect(leg.status).toBe("confirmed");
    expect(leg.batch_id).toBe("batch-1");
    expect(leg.request_key).toBe("abc");
  });

  it("clears claimed_at (not just status) so the recovered leg is IMMEDIATELY re-claimable — review-found regression: every real submitted leg carries a non-null claimed_at stamped by claimLegForSubmit before markLegSubmitted ever ran, and markLegSubmitted deliberately never clears it on the theory that 'status left pending' makes it irrelevant forever; recoverExpiredBatchLeg is the one function that moves status BACK to pending, so it must restore the claimLegForSubmit invariant (status='pending' AND claimed_at IS NULL) itself rather than silently depending on the unrelated releaseExpiredLegClaims lease sweep to do it later", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    const claimedAt = new Date().toISOString();
    expect(claimLegForSubmit(legId, claimedAt, { db })).toBe(true);
    markLegSubmitted(legId, { requestKey: "abc", chainId: "0", claimedAt }, { db });
    setLegBatchId(legId, "batch-1", { db });

    const result = recoverExpiredBatchLeg(legId, "batch-1", { db });

    expect(result).toBe(true);
    const [leg] = listRunLegs(runId, { db });
    expect(leg.status).toBe("pending");
    expect(leg.claimed_at).toBeNull();
    // The real proof: claimLegForSubmit's own WHERE clause (status='pending'
    // AND claimed_at IS NULL) must match this row right now, with no
    // intervening releaseExpiredLegClaims call and no wait for any lease to
    // elapse.
    expect(claimLegForSubmit(legId, new Date().toISOString(), { db })).toBe(true);
  });
});

describe("reviveStrandedLeg — the general-purpose sibling of recoverExpiredBatchLeg, fenced on status alone (docs/work/chainweb-330-stoa1-mempool-reaper/design.md)", () => {
  it("resets a submitted leg WITH a batch_id back to pending, clearing request_key/chain_id/submitted_at/batch_id/claimed_at", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    const claimedAt = new Date().toISOString();
    claimLegForSubmit(legId, claimedAt, { db });
    markLegSubmitted(legId, { requestKey: "abc", chainId: "0", claimedAt }, { db });
    setLegBatchId(legId, "batch-1", { db });

    const result = reviveStrandedLeg(legId, { db });

    expect(result).toBe(true);
    const [leg] = listRunLegs(runId, { db });
    expect(leg.status).toBe("pending");
    expect(leg.request_key).toBeNull();
    expect(leg.chain_id).toBeNull();
    expect(leg.submitted_at).toBeNull();
    expect(leg.batch_id).toBeNull();
    expect(leg.claimed_at).toBeNull();
  });

  it("revives a submitted leg with NO batch_id identically — proving this function is NOT batch-specific, unlike recoverExpiredBatchLeg", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    markLegSubmitted(legId, { requestKey: "abc", chainId: "0" }, { db });
    // Never went through Pythia's batch lifecycle at all.
    const [before] = listRunLegs(runId, { db });
    expect(before.batch_id).toBeNull();

    const result = reviveStrandedLeg(legId, { db });

    expect(result).toBe(true);
    const [leg] = listRunLegs(runId, { db });
    expect(leg.status).toBe("pending");
    expect(leg.request_key).toBeNull();
    expect(leg.chain_id).toBeNull();
    expect(leg.submitted_at).toBeNull();
    expect(leg.batch_id).toBeNull();
  });

  it("returns false and leaves the row untouched for a still-pending (never-submitted) leg — the WHERE status='submitted' fence correctly refuses", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });

    const result = reviveStrandedLeg(legId, { db });

    expect(result).toBe(false);
    const [leg] = listRunLegs(runId, { db });
    expect(leg.status).toBe("pending");
  });

  it("returns false on a second call against an already-revived leg — not idempotently 'succeeding' twice", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    markLegSubmitted(legId, { requestKey: "abc", chainId: "0" }, { db });

    const first = reviveStrandedLeg(legId, { db });
    const second = reviveStrandedLeg(legId, { db });

    expect(first).toBe(true);
    expect(second).toBe(false);
  });
});

describe("listRunLegsByBatchId — every leg sharing one batch_id (docs/work/pythia-batch-store-model/design.md)", () => {
  it("returns exactly the legs sharing a batch_id, excluding a leg with a different batch_id", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legA = insertRunLeg({ runId, stepIndex: 0, legIndex: 0, definitionJson: "{}" }, { db });
    const legB = insertRunLeg({ runId, stepIndex: 1, legIndex: 0, definitionJson: "{}" }, { db });
    const legC = insertRunLeg({ runId, stepIndex: 2, legIndex: 0, definitionJson: "{}" }, { db });
    setLegBatchId(legA, "batch-shared", { db });
    setLegBatchId(legB, "batch-shared", { db });
    setLegBatchId(legC, "batch-other", { db });

    const rows = listRunLegsByBatchId("batch-shared", { db });

    expect(rows.map((r) => r.id)).toEqual([legA, legB]);
  });

  it("returns an empty array for a batchId nothing was ever set to", () => {
    expect(listRunLegsByBatchId("batch-unused", { db })).toEqual([]);
  });
});

describe("getRunLegByReferenceTag — the direct tag-to-leg lookup (docs/work/pythia-batch-store-model/design.md)", () => {
  it("returns the exact leg row carrying a given reference_tag", () => {
    const runId = createRun({ codexCronotonId: "cc-1", stepCount: 3 }, { db });
    const legId = insertRunLeg(
      { runId, stepIndex: 0, legIndex: 0, definitionJson: "{}", referenceTag: "RT-FIND-ME" },
      { db },
    );

    const row = getRunLegByReferenceTag("RT-FIND-ME", { db });

    expect(row).not.toBeNull();
    expect(row!.id).toBe(legId);
  });

  it("returns null for a referenceTag that no leg carries", () => {
    expect(getRunLegByReferenceTag("RT-DOES-NOT-EXIST", { db })).toBeNull();
  });
});
