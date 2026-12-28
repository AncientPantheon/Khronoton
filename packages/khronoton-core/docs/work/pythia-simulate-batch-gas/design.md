# `pythia-simulate-batch-gas` — Design

## Problem

The Hub (`AncientHoldings`, a khronoton-core consumer) measured ~4.4-4.6 s/leg building and
signing a Pythia-routed fan-out, almost entirely spent on one sequential, per-leg
`client.preflightRead(tx)` call used to AUTO-size gas before signing (`buildAndSignTransaction`,
`src/server/executor.ts`). A 251-leg evict step spends ~19 minutes building before the single
`broadcast`/`appendToBatch`+`finalizeBatch` delivery call ever fires — the run looks dead (`0/251`)
for that whole window even though it's working.

Pythia shipped `POST /stoachain/simulate-batch` (v3.5.1) specifically to collapse this: up to 250
`/local` gas sims in one request, fanned out up to 16-concurrent against the node fleet
server-side. Verified directly against Pythia's own route source
(`constructors/Pythia/apps/pythia/src/routes/simulateBatch.ts`) rather than the handoff's paraphrase
alone — confirmed independently that khronoton-core 0.37.3 has zero integration with it: no
`simulateBatch`/`simulate-batch` anywhere in `src/`, `withPythiaBatching` exposes exactly five
methods (no sixth), and `buildAndSignForDelivery`/`buildAndSignTransaction` still call
`client.preflightRead!(tx)` once per leg.

Full handoff: `/home/ancientbox/ClaudeWS/StoaChain/_hub/AncientHoldings/docs/work/pythia-simulate-batch/
HANDOFF-khronoton-wire-simulate-batch.md` (+ sibling `HANDOFF-pythia-reply.md` /
`HANDOFF-khronoton-readiness.md` for cross-context).

## Approach

**Scope: AUTO-gas legs only.** The handoff's own evidence (§2) cites the AUTO-gas branch
specifically. A manual-gas leg's per-leg `dirtyRead` call today is a correctness check (F-001), not
a gas-sizing measurement — it's untouched by this topic. Considered also routing manual-gas legs'
correctness check through the same batched call (bigger latency win, eliminates ALL per-leg network
calls) — rejected for v1: it would widen a correctness-critical change's blast radius to a second,
functionally different use of the same response data, for a win the handoff didn't ask for.

**Wire contract** (verified against Pythia's real route source, not the handoff's paraphrase):

```
POST {baseUrl}/stoachain/simulate-batch
{ "chainId": <string, coerced server-side>, "cmds": [{ "cmd": string, "hash": string, "sigs"?: unknown[] }] }
→ 200 { "results": [ { index, servedSlotId, status, response } | { index, servedSlotId?, status?, error } ], "servedBy": {...} }
```

- Hard server cap: 250 cmds/request, 4 MiB body (`MAX_SIMULATE_CMDS`/`MAX_SIMULATE_BODY_BYTES` in
  Pythia's own source) — not raisable; 413 either way.
- A present `results[i].response` (successful dial) is byte-for-byte the raw node `/local` JSON —
  structurally identical to this package's own `DirtyReadResult` (`{ result: { status, error, data },
  gas }`). No new result type needed; cast directly.
- A per-command dial failure returns `{ index, error }` with **no** `response` field at all — treated
  identically to a present-but-non-`"success"` response: don't adopt gas, fail that leg.
- Gated identically to `broadcast`/`appendToBatch` (`connectorGateMiddleware`, same
  `"invalid or expired connector key"` 401 body) — confirmed character-identical against
  khronoton-core's own `INVALID_KEY_ERROR` constant, so routing through the existing `pythiaRequest`
  helper inherits `x-pythia-key` + the 401 self-heal for free, exactly as the Hub claimed.

**New seam method.** `ChainClient.simulateBatch?(chainId: string, cmds: Array<{cmd:string;hash:string;
sigs?:unknown[]}>): Promise<Array<{index:number; response?: DirtyReadResult; error?: string}>>`
(optional, same non-degrading-on-failure posture as `broadcast`/`appendToBatch` — throws on any
non-2xx/network failure at the Pythia-request level itself; a per-COMMAND dial failure inside a 200
response is a normal, expected result entry, not a thrown error). Built on `withPythiaBatching` via
`pythiaRequest`, same pattern as the other five methods.

**Chunking + dispatch.** Reuse the existing `chunkPairs` helper with `chunkSize: 250` (a new
`PYTHIA_SIMULATE_MAX_CMDS` constant, mirroring `PYTHIA_MAX_BATCH_ITEMS`'s placement/style) and the
same `maxChunkBytes` default/override. Unlike `appendToBatch`'s deliberately SEQUENTIAL chunk
dispatch (ordering/state-dependent — a growing server-side batch), `simulate-batch` is a stateless
read with no ordering dependency, so chunks dispatch CONCURRENTLY via the existing
`runWithBoundedConcurrency` pool (from the 0.35.0 bounded-concurrent-submission topic), under a new
`PythiaConfig.simulateConcurrency?: number` (small default — each request can be up to 4 MiB and
already fans out to 16 server-side dials; no need to also maximize client-side concurrency). This is
a client-adapter tuning knob, placed alongside `chunkSize`/`maxChunkBytes` in `PythiaConfig` — not a
server-side `Config` field — since the concurrent dispatch it bounds happens entirely inside
`simulateBatch` itself, not in the orchestration layer above it. Each
chunk dispatch reuses `appendChunkWithRetry`'s exact halve-on-413 + bounded-5xx/network-retry
semantics (generalized to carry a return value, since a simulate chunk's result must flow back to the
caller, unlike `appendToBatch`'s fire-and-forget `void`).

**Gas adoption — the one correctness-critical branch.** Per Pythia's own `gasFromLocalResponse`
precedent (a FAILED Pact `/local` historically reported its entire declared gas ceiling as
"consumed," once causing a real ~33,000-token over-mint when trusted blindly): adopt
`results[i].response.gas` **only** when `results[i].response.result.status === "success"`. Any other
outcome for index `i` — `error` present, `response` absent, or `response.result.status !== "success"`
— fails that ONE leg immediately: release its claim, audit a clear failure, let a later pass retry it
(matches `submitBatchViaPythia`'s existing everywhere-else philosophy: one leg's failure never blocks
its siblings, and nothing here is unrecoverable). Considered falling back to a live per-leg
`preflightRead` for just the failing index instead — rejected for v1: it reintroduces a serial network
call this topic exists to eliminate, and roughly doubles the design/test surface for marginal
resilience gain on what should be a rare path; a later pass already covers it.

**Rebuild + resign.** For each AUTO-gas leg whose index adopted real gas: the EXACT existing
calibration sequence already in `buildAndSignTransaction`'s AUTO-gas branch —
`calibrateAutoGas(runtime, tx, gasUsed, signers, ceiling)` → `buildTransaction(...)` at the calibrated
limit → `signTransaction(...)`. No new hashing logic: `buildTransaction`'s rebuilt `tx` naturally gets
a fresh hash as a side effect of being rebuilt, which is already how today's single-leg path works.
The unmineable-gas refusal (`gasUsed > ceiling`) is preserved identically, just sourced from the
batched result instead of a live call.

**New function, zero change to existing call sites when the flag is off.**
`buildAndSignBatchForDelivery(definitions, ctx): Promise<Array<BuildAndSignResult |
BuildAndSignFailure>>` in `executor.ts`. Internally splits the input: manual-gas definitions go
through the existing unchanged per-leg `buildAndSignTransaction` path one at a time; AUTO-gas
definitions go through the new batched-simulate flow above. Returns one result per input definition,
in the SAME order, in the SAME `BuildAndSignResult | BuildAndSignFailure` shape
`buildAndSignForDelivery` already returns — so `submitBatchViaPythia`'s existing per-leg
survivor/claim-release bookkeeping loop needs no changes at all; only the "how do I build+sign this
claimed batch" step switches between today's per-leg loop (flag off, or capability absent) and one
call to this new function (flag on AND `client.simulateBatch` present AND the claimed batch contains
at least one AUTO-gas leg).

**Gate.** New `Config.pythiaSimulateBatchGas?: boolean` (default falsy = off) — this package's first
boolean `Config` field (every existing `pythia*` field is a numeric override of a hard default).
Deliberately independent from capability detection (`typeof client.simulateBatch === "function"`,
mirroring `hasPythiaBatchCapability`'s own existing pattern): capability detection says "is this
possible," the flag says "is this wanted right now." This is a direct, explicit response to the Hub's
own ask — they want to disable JUST this new gas-sizing path, instantly, via a config flip, while
keeping delivery batching (`broadcast`/batch lifecycle) fully active, without ever needing a version
revert.

### Alternatives considered

1. **Batch across the whole run/step unconditionally whenever the client is Pythia-capable** (no
   separate flag, capability alone decides) — rejected: contradicts the Hub's explicit ask for an
   independent, instant kill switch separate from the version/capability wiring.
2. **Fall back to per-leg `preflightRead` on a non-success simulate result** — rejected per "Gas
   adoption" above: more resilient in theory, meaningfully more complexity for a correctness-critical
   path, deferred rather than built speculatively.
3. **Also batch the manual-gas correctness preflight** — rejected per "Scope" above: wider blast
   radius for an un-asked-for win.

## Acceptance criteria

- [x] A new `ChainClient.simulateBatch?(chainId, cmds)` method exists, built via `withPythiaBatching`
      on top of `pythiaRequest` (inherits `x-pythia-key` + 401 self-heal automatically, same as
      `broadcast`/`appendToBatch`).
- [x] `simulateBatch` chunks at `PYTHIA_SIMULATE_MAX_CMDS` (250) cmds / `maxChunkBytes` bytes,
      dispatches chunks CONCURRENTLY (bounded via `PythiaConfig.simulateConcurrency`), and each chunk
      retries on 413 (halve-and-retry) / 5xx / network failure exactly like `appendChunkWithRetry`.
- [x] `submitBatchViaPythia`'s AUTO-gas legs, when `Config.pythiaSimulateBatchGas` is true AND
      `client.simulateBatch` exists, build via one (possibly-chunked) `simulateBatch` call instead of
      N sequential `preflightRead` calls; manual-gas legs in the same batch are unaffected.
- [x] Gas is adopted ONLY when `results[i].response.result.status === "success"`; every other outcome
      for that index fails that leg alone (claim released, audited, batch continues) — never adopts a
      ceiling-sized "consumed" gas figure from a failed simulation.
- [x] A leg whose gas was adopted via `simulateBatch` is rebuilt at the calibrated limit and re-signed
      exactly like today's single-leg AUTO-gas path (same `calibrateAutoGas`/`buildTransaction`/
      `signTransaction` sequence) before being handed to `broadcast`/the batch lifecycle.
- [x] `Config.pythiaSimulateBatchGas` defaults to off/undefined — a host that never sets it, or whose
      client lacks `simulateBatch`, sees `submitBatchViaPythia` behave byte-identically to 0.37.3
      (zero behavior change).
- [x] Full suite green, `tsc --noEmit` clean, `npm run build` clean.

## Out of scope

- The handoff's §6 secondary asks — a live per-leg build-progress signal on the live driver, and a
  build-aware `estimateFanoutTtlSeconds` (currently drain-only) — explicitly lower priority per the
  handoff's own framing ("lower priority, can ship later"). Tracked as a separate future topic.
- Falling back to per-leg `preflightRead` on a `simulateBatch` miss (see "Alternatives considered").
- Batching the manual-gas correctness preflight (see "Scope").
- Any change to `broadcast`/`openBatch`/`appendToBatch`/`finalizeBatch`/`getBatchStatus`'s own
  existing behavior.
