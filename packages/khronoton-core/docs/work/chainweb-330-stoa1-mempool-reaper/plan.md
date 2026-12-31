## Wave 1

- [x] T1: Add `ChainClient.mempoolMember?` and its `blockchain/stoachain.ts` raw-fetch
      implementation, and a new generalized `reviveStrandedLeg` store function.
  - files: `src/server/seams.ts`, `src/blockchain/stoachain.ts`, `src/blockchain/stoachain.test.ts`,
    `src/server/store/runs.ts`, `src/server/store/runs.test.ts`
  - What: read `ChainClient.getBatchStatus`/`getBlockGasLimit`'s doc comments (seams.ts) and
    `getBlockGasLimit`'s real raw-`fetch` implementation (stoachain.ts) — this is the exact
    precedent to mirror, since the installed SDK has no primitive for this route either (confirmed
    via grep — zero "mempool" references anywhere in `node_modules/@stoachain/*/dist/`). Also read
    `recoverExpiredBatchLeg` (store/runs.ts) in full before writing the new generalized function.
    1. Add to the `ChainClient` interface in `seams.ts`, directly after `getBatchStatus?` (same
       region as `simulateBatch?`):
       ```ts
       mempoolMember?(requestKeys: string[], chainId: string): Promise<Record<string, "pending" | "badlisted" | "unknown">>;
       ```
       Doc comment: `POST .../pact/api/v1/mempool/member` (Chainweb 3.3.0-stoa1) — confirmed wire
       shape against the real node source
       (`Chainweb.Pact.RestAPI.Mempool.MempoolMemberRequest`/`MempoolMemberResponse`): request body
       `{requestKeys}`, response an object keyed by request key, each value one of the three
       states. `"unknown"` means the mempool never received the transaction, OR it already landed
       (check `/poll` FIRST — this method is never a substitute for `pollRequestKeys`, only a
       second-tier check for a key `/poll` did NOT report), OR its TTL ran out, OR the mempool had
       no room. `"badlisted"` means this node rejected it during block-building and remembers that
       for a bounded time; both `"badlisted"` and `"unknown"` are the two "this specific tx will
       never be mined, by this node" verdicts a caller should treat identically — see
       `docs/work/chainweb-330-stoa1-mempool-reaper/design.md` for why a REVIVED leg (a fresh
       rebuild+resign, different hash) is unaffected by either.
    2. Implement it in `blockchain/stoachain.ts`'s `createClient` override, directly after
       `getBlockGasLimit`'s own implementation, following its EXACT style (raw `fetch`, no SDK
       primitive): `POST` to `` `${origin}/chainweb/0.0/${network}/chain/${chainId}/pact/api/v1/mempool/member` ``
       (derive `origin`/`network` the same way `getBlockGasLimit` already does from `url`), body
       `JSON.stringify({ requestKeys })`, parse and return the JSON response directly (it is already
       shaped exactly as the interface promises — no reshaping needed). On any non-2xx response or
       network failure: THROW (do not silently degrade to an empty object) — unlike
       `getBlockGasLimit`'s own best-effort posture, a caller of this method needs to know the read
       itself failed, since the whole point is to distinguish real states, and a silently-empty
       result could be misread as "every key unknown" by a naive caller. State this explicitly in
       the doc comment so a future caller doesn't assume best-effort degradation the way
       `getBlockGasLimit`'s own doc comment explicitly promises for ITS method.
    3. Add `export function reviveStrandedLeg(legId: string, dep: DbDep): boolean` directly after
       `recoverExpiredBatchLeg`, same `SET status = 'pending', request_key = NULL, chain_id = NULL,
       submitted_at = NULL, batch_id = NULL, claimed_at = NULL` reset, but fenced ONLY on
       `WHERE id = ? AND status = 'submitted'` (no `batch_id` fence — this leg may or may not have
       gone through Pythia's batch lifecycle; clearing `batch_id` unconditionally on revival is
       harmless either way, matching `recoverExpiredBatchLeg`'s own existing choice to always clear
       it). Doc comment: the GENERAL-PURPOSE sibling to `recoverExpiredBatchLeg` — that one is
       specific to a Pythia-batch-expiry verdict; this one is for ANY stranded `submitted` leg a
       reconciliation sweep has independently confirmed is mempool-dead (not landed per `/poll`,
       not held per `mempoolMember`). Returns `true` iff this call's own `WHERE` actually matched a
       row (the same "lost a race" semantics `recoverExpiredBatchLeg` already documents).
  - Tests:
    - `stoachain.test.ts`: `mempoolMember` posts to the right URL with the right body, returns the
      parsed response verbatim on 200, throws on a non-2xx response and on a network failure
      (`fetch` rejecting) — mirror this file's existing `getBlockGasLimit`/other raw-fetch method
      test style.
    - `store/runs.test.ts`, new `describe("reviveStrandedLeg", ...)` block placed after
      `recoverExpiredBatchLeg`'s own tests: (a) a `submitted` leg with a `batch_id` set — revival
      clears status to `pending`, request_key/chain_id/submitted_at/batch_id/claimed_at all `null`;
      (b) a `submitted` leg with NO `batch_id` (never went through Pythia's batch lifecycle) —
      revival succeeds identically (proving this function is NOT batch-specific, unlike
      `recoverExpiredBatchLeg`); (c) a `pending` leg (never submitted) — revival returns `false`,
      no-op (the `WHERE status='submitted'` fence correctly refuses); (d) calling it twice on the
      same already-revived leg — second call returns `false` (the leg is `pending` now, fence no
      longer matches), proving it's not idempotently "succeeding" twice.
  - done when: `npx vitest run src/blockchain/stoachain.test.ts src/server/store/runs.test.ts`
    passes with every pre-existing test unmodified plus the new cases; `npx tsc --noEmit` passes
    with zero errors.

## Wave 2 (depends on Wave 1)

- [x] T2: Extend `reconcileStrandedLegs` with the mempool-membership second tier, and add a
      regression test proving a `TxExpired`-shaped `/poll` response already flows through the
      EXISTING confirm/fail branch with no code change.
  - files: `src/server/runs-driver.ts`, `src/server/runs-driver.test.ts`
  - What: read `reconcileStrandedLegs` and `reconcileExpiredBatchLegs` in full first — this task
    extends the former, reusing the EXACT dual-outcome (live-run-revive vs. terminal-run-fail)
    pattern the latter already established, including its lost-race (`LegNotSubmittedError`
    swallow, don't count as revived) handling.
    1. Import `reviveStrandedLeg` from `./store/runs.js` alongside the existing imports.
    2. Inside `reconcileStrandedLegs`'s existing per-chain loop, after the `pollRequestKeys` call:
       today, `if (!landed) continue;` for every leg whose key wasn't in the poll response. Change
       this: collect every such "still absent" leg (per chain) into its own array instead of
       `continue`-ing immediately. AFTER the existing per-leg landed/confirmed/failed loop for that
       chain finishes, if `client.mempoolMember` exists AND the still-absent array for this chain is
       non-empty, call `await client.mempoolMember(stillAbsent.map(l => l.request_key), chainId)`
       ONCE for the whole chain's still-absent set. For every leg whose membership comes back
       `"unknown"` or `"badlisted"`:
       - Look up its run (`getRun(leg.run_id, {db: ctx.db})`), determine terminality the SAME way
         `reconcileExpiredBatchLegs` already does (`!run || run.status === "succeeded" ||
         run.status === "failed" || run.status === "abandoned"`).
       - Terminal: `markLegFailed(leg.id, { errorMessage: "mempool reports this leg's transaction
         as <membership> (chainId <id>) and its run already reached a terminal state" }, { db:
         ctx.db })`, wrapped in the SAME try/catch-`LegNotSubmittedError`-swallow lost-race pattern
         `reconcileExpiredBatchLegs` uses (a lost race must NOT increment any counter or fire an
         audit — mirror this exactly, including WHY, per that function's own doc comment).
         Increment `failed` (reuse the EXISTING `failed` counter this function already returns — do
         not add a separate one for this branch) and audit
         `codex_cronoton_run_leg.mempool_dead_on_terminal_run` (result: "failure", detail:
         `{ runId, stepIndex, legIndex, chainId, membership }`) ONLY when the write genuinely
         succeeded (same gating the `reconcileExpiredBatchLegs` review fix established — do not
         repeat the bug that topic found and fixed).
       - Not terminal: `if (reviveStrandedLeg(leg.id, { db: ctx.db })) { revived += 1; await
         ctx.onAudit({ action: "codex_cronoton_run_leg.mempool_revived", result: "success", ...,
         detail: { runId, stepIndex, legIndex, chainId, membership } }); }` — only count/audit on a
         genuine revival (the function's own `true`/`false` return already tells you whether a race
         was lost).
       - A `"pending"` membership leg: left untouched, no action, matching `continue`'s original
         intent for a still-genuinely-in-flight leg.
    3. Add `revived: number` to the function's return type and its final `return { confirmed,
       failed, revived };` — initialize `let revived = 0;` alongside the existing `confirmed`/
       `failed` locals.
    4. Confirm via `git diff` that the EXISTING landed/confirmed/failed per-leg loop (the part that
       already runs today) is untouched — this task only adds the new post-loop mempool-membership
       tier, never modifies the existing poll-response handling.
  - Tests (extend `runs-driver.test.ts`'s existing `reconcileStrandedLegs` describe block — read its
    current cases first to match fixture style):
    - A stranded leg whose `pollRequestKeys` mock returns nothing for it (still absent) AND whose
      `mempoolMember` mock returns `"unknown"` for its key, run still live — asserts
      `reviveStrandedLeg`'s effect (read the leg row back: `pending`, `request_key`/`chain_id`/
      `submitted_at`/`claimed_at` all `null`), `revived === 1` in the returned result, and an
      `onAudit` call naming `mempool_revived`.
    - Same but `"badlisted"` instead of `"unknown"` — identical outcome (both membership states get
      the same treatment).
    - Same but the leg's run has already reached a terminal state (`succeeded`/`failed`/
      `abandoned`) — asserts `markLegFailed` fired instead (`failed` count includes it, `status`
      becomes `failed` with the expected error message), `revived === 0`, an `onAudit` call naming
      `mempool_dead_on_terminal_run`.
    - A stranded leg whose membership comes back `"pending"` — asserts NO change to that leg's row
      and it's excluded from both `failed`/`revived` counts.
    - `client.mempoolMember` absent from the resolved client — asserts `reconcileStrandedLegs`
      behaves BYTE-IDENTICALLY to before this task (every still-absent leg simply stays untouched,
      `revived === 0` always, `mempoolMember` never referenced since it's not a function) — THIS is
      the regression test proving zero behavior change for a host whose client doesn't implement the
      new capability yet.
    - A stranded leg whose `pollRequestKeys` mock DOES return an entry for it, shaped as a Pact
      `TxExpired` failure (`{ result: { status: "failure", error: { message: "Transaction time-to-live
      has elapsed; it can no longer be mined." } } }`, matching the real node's own `hasExpired`
      message text) — asserts `markLegFailed` fires via the EXISTING landed-but-failed branch (no new
      code path), `confirmed` unaffected, proving this part of the ask needed no new logic at all.
  - done when: `npx vitest run src/server/runs-driver.test.ts` passes with every pre-existing test
    unmodified plus the new cases; `npx tsc --noEmit` passes with zero errors.

## Final verification (after both waves land)

Full suite (`npx vitest run`, no path filter) green, run TWICE for stability; `npm run build`
succeeds; `git diff --stat` confirms only the files named across T1-T2 (plus this topic's own
`docs/work/chainweb-330-stoa1-mempool-reaper/` doc files) changed.
