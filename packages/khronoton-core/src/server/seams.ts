/**
 * The six injection seams the server automaton is built against.
 *
 * Every host-specific capability the Hub executor/store reached for directly
 * (`@stoachain/*` runtime, the codex key resolver, the ambient SQLite handle,
 * the audit log, the fire-mode signal, the tuning constants) is inverted here
 * into a narrow, dependency-free contract the consumer injects. This module
 * declares ONLY interfaces, type aliases, and the module-level default
 * constants — no orchestration logic. It imports nothing from `@stoachain/*`
 * and nothing from `better-sqlite3`; the carrier types
 * (`IKadenaKeypair`, `UniversalKeypair`, `IUnsignedCommand`) are genericized
 * and declared here so the emitted `.d.ts` carries zero external module
 * references.
 */

// ── REQ-01: KeyResolver ──────────────────────────────────────────────────────

/**
 * A resolved signing keypair returned by {@link KeyResolver}.
 *
 * `privateKey` here is the raw signing secret (hex). Note the field-name
 * divergence from {@link UniversalKeypair}, whose equivalent field is
 * `secretKey`; a consumer mapping a resolver result into a signer payload must
 * copy `privateKey -> secretKey`. `seedType` is genericized to `string`
 * (the Hub narrowed it to a `@stoachain` seed-type union). The derived-seed
 * WASM-signing path carries `encryptedSecretKey` + `password` through.
 */
export interface IKadenaKeypair {
  publicKey: string;
  privateKey: string;
  seedType: string;
  encryptedSecretKey?: string;
  password?: string;
}

/**
 * Resolves signer public keys to their keypairs and enumerates the pubkeys the
 * backing key store owns. Mirrors the Hub `CodexKeyResolver`: async lookups
 * and a `Set<string>` membership view.
 */
export interface KeyResolver {
  /** Resolve a signer public key to its keypair; rejects if not owned. */
  getKeyPairByPublicKey(publicKey: string): Promise<IKadenaKeypair>;
  /** Enumerate every public key the backing store can sign for. */
  listCodexPubs(): Promise<Set<string>>;
  /**
   * Optional last-resort resolution for a foreign key not in the store. A
   * headless consumer with no interactive prompt may omit this or reject
   * fast — a signer whose pubkey is unknown then fails at build time.
   */
  requestForeignKey?(publicKey: string): Promise<string>;
}

// ── REQ-02: ChainRuntime ─────────────────────────────────────────────────────

/**
 * A signer keypair as consumed by {@link ChainRuntime.universalSignTransaction}.
 *
 * Note `secretKey` here versus `privateKey` on {@link IKadenaKeypair}: the two
 * carriers describe the same secret under different field names, so a consumer
 * bridging resolver output into a signer must remap the field. `seedType` is
 * genericized to `string`.
 */
export interface UniversalKeypair {
  publicKey: string;
  secretKey: string;
  seedType: string;
  encryptedSecretKey?: string;
  password?: string;
}

/**
 * A genericized unsigned Kadena command (the Hub imported this from
 * `@stoachain/kadena-stoic-legacy/types`). Structural shape only, so a real
 * Kadena unsigned command satisfies it without pulling the chain dependency.
 */
export interface IUnsignedCommand {
  cmd: string;
  hash: string;
  sigs: Array<{ sig?: string } | undefined>;
}

/** The dirty-read (local simulation) result from {@link ChainRuntime}. */
export interface DirtyReadResult {
  result: { status: string; error?: { message?: string }; data?: unknown };
  gas?: number;
}

/** The listen (confirmation) result from {@link ChainRuntime}. */
export interface ListenResult {
  result: { status: string; error?: { message?: string } };
  reqKey?: string;
}

/** A network client bound to a single Pact endpoint URL. */
export interface ChainClient {
  dirtyRead(tx: unknown): Promise<DirtyReadResult>;
  /**
   * `local` with `{ preflight: true, signatureVerification: false }` — measures
   * the TRUE gas a transaction will consume, including the transaction-size
   * charge that a plain `dirtyRead` (execution gas only) omits. Optional so the
   * package stays non-breaking for any custom `ChainClient`; the executor HARD
   * THROWS when it's absent on an AUTO-gas fire — a silent fallback to the
   * inaccurate `dirtyRead` measurement would ship the exact over-reservation bug
   * this capability exists to fix (mirrors `ChainRuntime.gasMeta`'s precedent).
   * A MANUAL-gas fire never needs this and is unaffected by its absence.
   */
  preflightRead?(tx: unknown): Promise<DirtyReadResult>;
  /**
   * The live block gas limit, read from the node. Optional and BEST-EFFORT —
   * unlike `preflightRead`, a stale/failed read here only degrades the
   * simulate-at-ceiling sizing and the refuse-unmineable threshold, since the
   * real chainweb node is still the authoritative validator of what actually
   * fits; the executor falls back to `Config.autoGasCeiling`/`AUTO_GAS_CEILING`
   * on any failure or absence, matching OuronetUI's own documented choice here.
   */
  getBlockGasLimit?(): Promise<number>;
  /**
   * Poll many request keys on ONE chain in a single call. Returns a map keyed
   * by requestKey; a key ABSENT from the map means "still pending" (Kadena's
   * /poll endpoint only returns landed transactions), a key PRESENT means a
   * definite {@link ListenResult}. Declared optional for Phase 0's own
   * single-fire executor, which never calls it. What matters there is that a
   * multi-leg step costs one request per chain per tick, not one request per
   * leg — see `blockchain/stoachain.ts` for the implementation, which always
   * provides it.
   *
   * CAVEAT (Phase 3): `runs-driver.ts`'s `handlePoll` is this method's only
   * consumer, and it does NOT fall back to polling one key at a time via
   * `listen` when this is absent — a `ChainClient` that omits it will never
   * observe a chained run's submitted legs land, stalling every step until
   * its deadline fails the run outright (even one that actually succeeded
   * on-chain). In practice this is a theoretical gap, not a live bug: the
   * only shipped adapter (`blockchain/stoachain.ts`) always implements this
   * method. Treat it as effectively REQUIRED for a `ChainClient` meant to
   * back chained runs, not merely a performance optimization, despite the
   * `?` in its signature.
   */
  pollRequestKeys?(keys: string[], chainId: string): Promise<Record<string, ListenResult>>;
  /**
   * Submit many commands to Pythia in one call — `POST /stoachain/broadcast`.
   * Optional: a `ChainClient` that omits this has no fan-out fast path and a
   * caller falls back to one `submit` per command. UNLIKE `getBlockGasLimit`/
   * `pollRequestKeys` above (which DO degrade silently to a fallback value —
   * `preflightRead` above does NOT silently degrade either, its absence is a
   * hard throw at the executor, so it is not a counterexample here), this
   * does NOT degrade silently on failure — broadcast/batch ARE the delivery
   * mechanism, not an optimization over a correct fallback, so a real
   * implementation (e.g. a future Pythia adapter) MUST throw on any non-2xx
   * response or network failure rather than swallow it.
   *
   * Returns {@link PythiaBroadcastResult} — the call itself can succeed (200)
   * while individual cmds were NOT delivered: `requestKeys[i] === null` means
   * that cmd's shard failed on every target that got it, and an index in
   * `excludedByGas` means it was never offered to ANY target at all (its
   * declared gas limit exceeded every reachable target's). A caller MUST
   * treat both as "not delivered, needs retry/rebuild" — never as "pending" —
   * rather than assuming every cmd in a 200 response landed.
   */
  broadcast?(
    cmds: unknown[],
    referenceTags?: Array<string | null | undefined>,
  ): Promise<PythiaBroadcastResult>;
  /**
   * Open a new Pythia batch — `POST /stoachain/batch`. Returns the
   * server-assigned `batchId` (and the `chainId` it was opened against) that
   * every subsequent `appendToBatch`/`finalizeBatch`/`getBatchStatus` call for
   * this batch must reuse. Same no-silent-degradation rule as `broadcast`:
   * throws on any non-2xx response or network failure.
   */
  openBatch?(chainId?: string): Promise<{ batchId: string; chainId: string }>;
  /**
   * Append more commands to an already-open batch — `POST
   * /stoachain/batch/<id>/append`. A real implementation owns any chunking
   * required to stay under Pythia's per-request size limit; the caller just
   * supplies the full `cmds`/`referenceTags` pair for this append. Same
   * no-silent-degradation rule as `broadcast`: throws on any non-2xx response
   * or network failure, including a failure partway through an internally
   * chunked append.
   */
  appendToBatch?(
    batchId: string,
    cmds: unknown[],
    referenceTags?: Array<string | null | undefined>,
  ): Promise<void>;
  /**
   * Close a batch to further appends and tell Pythia how many commands to
   * expect in total — `POST /stoachain/batch/<id>/finalize`. Returns the
   * finalized `total`. Same no-silent-degradation rule as `broadcast`: throws
   * on any non-2xx response or network failure.
   */
  finalizeBatch?(batchId: string, totalExpected: number): Promise<{ total: number }>;
  /**
   * Read a batch's current delivery status — `GET /stoachain/batch/<id>`.
   * Returns the full {@link PythiaBatchStatus} Pythia reports, including which
   * commands it could not deliver before expiring. Same no-silent-degradation
   * rule as `broadcast`: throws on any non-2xx response or network failure —
   * a caller polling batch status needs to know a poll itself failed, not see
   * a stale/zeroed status that looks like "still in progress".
   */
  getBatchStatus?(batchId: string): Promise<PythiaBatchStatus>;
  /**
   * Read mempool membership for many request keys on ONE chain in a single
   * call — `POST .../pact/api/v1/mempool/member` (Chainweb 3.3.0-stoa1).
   * Confirmed wire shape against the real node source
   * (`Chainweb.Pact.RestAPI.Mempool.MempoolMemberRequest`/
   * `MempoolMemberResponse`): request body `{requestKeys}`, response an
   * object keyed by request key, each value one of three states.
   *
   * `"pending"` means the mempool currently holds the transaction, awaiting
   * block inclusion. `"unknown"` means the mempool never received the
   * transaction, OR it already landed (check `/poll` FIRST — this method is
   * never a substitute for {@link pollRequestKeys}, only a second-tier check
   * for a key `/poll` did NOT report), OR its TTL ran out, OR the mempool
   * had no room. `"badlisted"` means this node rejected it during
   * block-building and remembers that for a bounded time; both
   * `"badlisted"` and `"unknown"` are the two "this specific tx will never
   * be mined, by this node" verdicts a caller should treat identically —
   * see `docs/work/chainweb-330-stoa1-mempool-reaper/design.md` for why a
   * REVIVED leg (a fresh rebuild+resign, different hash) is unaffected by
   * either.
   *
   * UNLIKE `getBlockGasLimit`'s own best-effort degrade-on-failure posture,
   * a real implementation of THIS method must THROW on any non-2xx response
   * or network failure (not silently degrade to an empty object) — the
   * whole point of this call is to distinguish real states, and a
   * silently-empty result could be misread as "every key unknown" by a
   * naive caller. This is a deliberate choice, not an oversight.
   */
  mempoolMember?(
    requestKeys: string[],
    chainId: string,
  ): Promise<Record<string, "pending" | "badlisted" | "unknown">>;
  /**
   * Batch up to 250 `/local` gas simulations server-side in one call —
   * `POST /stoachain/simulate-batch` (Pythia v3.5.1). A present `.response`
   * at a given index is structurally the SAME shape as this file's own
   * {@link DirtyReadResult} (byte-for-byte the raw node `/local` JSON) — no
   * new result type needed, cast directly. An `.error` (or an absent
   * `.response`) at a given index means that ONE command's simulation dial
   * failed and carries no usable gas figure: the caller must never adopt a
   * gas reading from an index lacking a `.response` whose
   * `.result.status === "success"`. Same no-silent-degradation rule as
   * `broadcast`/`appendToBatch`: the METHOD itself throws on a non-2xx
   * response or network failure at the Pythia-request level; a per-command
   * dial failure inside an otherwise-200 response is a normal, expected
   * result entry, not a thrown error.
   */
  simulateBatch?(
    chainId: string,
    cmds: Array<{ cmd: string; hash: string; sigs?: unknown[] }>,
  ): Promise<Array<{ index: number; response?: DirtyReadResult; error?: string }>>;
  submit(tx: unknown): Promise<{ requestKey: string }>;
  listen(desc: unknown): Promise<ListenResult>;
}

/**
 * The delivery status of a Pythia batch, as reported by `GET
 * /stoachain/batch/<id>` — mirrors the handoff's own documented shape
 * exactly. `expiredUndelivered` lists, by original index into the batch,
 * every command Pythia gave up delivering before it expired; `referenceTag`
 * is present only for an entry that was tagged on `broadcast`/`appendToBatch`.
 */
export interface PythiaBatchStatus {
  batchId: string;
  chainId: string;
  total: number;
  finalized: boolean;
  queued: number;
  placed: number;
  mined: number;
  expiredUndelivered: Array<{ index: number; referenceTag?: string }>;
}

/**
 * The result of one `POST /stoachain/broadcast` call — mirrors Pythia's own
 * documented response shape exactly (per `docs/work/pythia-batch-routing/
 * design.md`'s verification-spec addendum). Unlike the batch lifecycle
 * (which never returns per-cmd keys at all), broadcast is SYNCHRONOUS and
 * tells the caller immediately which of the cmds it sent actually reached a
 * target — but a 200 response does NOT mean every cmd was delivered.
 */
export interface PythiaBroadcastResult {
  chainId: number;
  /**
   * Index-aligned to the `cmds` array the caller sent. `null` at an index
   * means that cmd's shard failed on every target it reached — NOT
   * delivered, never "pending". A non-null entry is the real on-chain
   * request key (verified by Pythia against the node's own response, per
   * its own "never trust an unverified accept count" contract).
   */
  requestKeys: Array<string | null>;
  /**
   * Indexes into the `cmds` array that were never offered to ANY target at
   * all, because their declared `meta.gasLimit` exceeded every reachable
   * target's own gas limit. Disjoint from a `null` in `requestKeys` at the
   * same index (an excluded cmd's `requestKeys` entry is also `null`, for
   * the same underlying reason: it never reached a node).
   */
  excludedByGas: number[];
  /** Per-target shard accounting; present only for diagnostics/audit — no
   *  caller needs to parse this to decide what to retry (use `requestKeys`/
   *  `excludedByGas` instead). */
  perSource: Array<{
    sourceId: string;
    url: string;
    pool: string;
    shardSize: number;
    accepted: number;
    failure?: string;
  }>;
}

/**
 * The transaction gas meta produced by {@link ChainRuntime.gasMeta} — a
 * `creationTime` (unix seconds) and the `gasPrice` (in the chain's own
 * transaction units, NOT ANU) derived from that exact `creationTime`.
 *
 * Both fields come from ONE call, and both must be spread into the same
 * `setMeta`. They are a matched pair: a chain whose minimum gas price rises
 * over time validates a signed transaction's price against the transaction's
 * OWN `creationTime`, so a price derived from a different clock read than the
 * `creationTime` that ships with it can silently fall under the floor when the
 * two reads straddle a tick boundary.
 */
export interface StoaGasMeta {
  /** Unix seconds stamped into the transaction. */
  creationTime: number;
  /** Price for that creationTime, in chain transaction units (e.g. STOA). */
  gasPrice: number;
}

/**
 * The chain runtime seam — every `@stoachain/*` runtime value the executor
 * reaches for, inverted into one injectable object. Ported from the Hub's
 * private `StoachainRuntime` interface, with the ambient constants renamed to
 * seam-neutral names: `KADENA_NETWORK -> networkId`,
 * `STOA_AUTONOMIC_OURONETGASSTATION -> gasStationAccount`,
 * `KADENA_NAMESPACE -> namespace`. Deliberately excludes `pollRequestKeys`
 * (the executor confirms via `listen`, never polls).
 *
 * `gasMeta` is OPTIONAL so this package stays chain-POLYGLOT and
 * `@stoachain/*` stays an optional peer dependency — a runtime for a chain with
 * no rising gas floor simply omits it. It is NOT optional in effect for a
 * StoaChain fire: the executor HARD THROWS when it is absent rather than
 * falling back to the per-cronoton stored price. That fallback is precisely the
 * bug this capability exists to kill — a stored price is captured once at
 * cronoton-creation time and never re-derived, so it drifts below the live
 * floor as the cronoton ages, and nobody is watching a 3am tick fire to notice
 * the rejection. Failing loudly on an un-upgraded runtime adapter is the point.
 *
 * `floorAnu` is the caller's stored price in ANU, treated as a floor an
 * operator may raise ABOVE the live minimum, never a cap that can hold a
 * transaction below it. Implementations return
 * `max(floorAnu, liveFloor(creationTime))`, converted to chain units.
 * See `blockchain/stoachain.ts` for the StoaChain implementation.
 *
 * `bufferAnu` (default 0) is added to `floorAnu` **in ANU**, before the
 * implementation's one `anuToStoaNumber` conversion — summing two
 * independently-converted STOA numbers instead produces a different
 * serialized value in roughly 1 in 5 floor/buffer pairs (verified:
 * `anuToStoaNumber(11569) + anuToStoaNumber(500)` !== `anuToStoaNumber(12069)`
 * as JSON strings), which is exactly the class of bug `anuToStoaNumber`
 * exists to prevent.
 */
export interface ChainRuntime {
  Pact: { builder: { execution(code: string): unknown } };
  createClient(url: string): ChainClient;
  isSignedTransaction(tx: unknown): boolean;
  universalSignTransaction(
    tx: IUnsignedCommand,
    keypairs: UniversalKeypair[],
  ): Promise<unknown>;
  calculateAutoGasLimit(gas: number): number;
  anuToStoa(anu: number): number;
  gasMeta?(floorAnu: number, bufferAnu?: number): StoaGasMeta;
  getPactUrl(chainId: string): string;
  networkId: string;
  namespace: string;
  gasStationAccount: string;
}

// ── REQ-03: Database / DbDep ─────────────────────────────────────────────────

/**
 * A prepared statement — the subset of the better-sqlite3 `Statement` surface
 * the store actually calls. Declared structurally (owned here, NOT re-exported
 * from `better-sqlite3`) so the emitted `.d.ts` references no external DB
 * module; a real better-sqlite3 `Statement` satisfies it.
 */
export interface Statement {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

/**
 * The minimal synchronous SQL handle the store and `installSchema` require —
 * `exec` for DDL, `prepare(...)` for parameterized reads/writes. A real
 * better-sqlite3 `Database` instance structurally satisfies this, so no
 * `better-sqlite3` import (or `@types/better-sqlite3` dependency) leaks into
 * the public `/server` surface. `pragma`/`transaction` are intentionally
 * omitted — no store function needs them.
 */
export interface Database {
  exec(sql: string): unknown;
  prepare(sql: string): Statement;
}

/**
 * Carries the injected DB handle into store calls.
 *
 * Divergence from the Hub's `resolveDb(dep) = dep?.db ?? getDb()`: this package
 * has no ambient `getDb()` fallback, so the handle is REQUIRED — the consumer
 * always injects a handle at the call boundary.
 */
export interface DbDep {
  db: Database;
}

// ── REQ-04: OnAudit ──────────────────────────────────────────────────────────

/** The structured event passed to an {@link OnAudit} sink. */
export interface AuditEvent {
  action: string;
  result: string;
  targetKind: string;
  targetId: string;
  detail: unknown;
}

/**
 * Audit sink invoked on each mutating action. May be sync or async. The
 * default is a no-op: `() => {}` — a consumer wanting an audit trail injects
 * its own writer.
 */
export type OnAudit = (event: AuditEvent) => void | Promise<void>;

/** The documented no-op default for {@link OnAudit}. */
export const defaultOnAudit: OnAudit = () => {};

// ── REQ-05: ResolveFireMode ──────────────────────────────────────────────────

/**
 * Resolves a cronoton id to its effective fire mode. Strictly SYNCHRONOUS (no
 * `Promise` in the union): better-sqlite3 is a synchronous driver and the store
 * binds the result directly into the fire-record INSERT. A consumer needing
 * async fire-mode resolution pre-resolves before invoking the tick.
 *
 * The default resolves to `'live'`. A consumer may honor a per-row
 * `fire_mode_override = 'live'` first, then fall back to a global signal.
 */
export type ResolveFireMode = (cronotonId: string) => 'test' | 'live';

/** The documented default for {@link ResolveFireMode}: always `'live'`. */
export const defaultResolveFireMode: ResolveFireMode = () => 'live';

// ── REQ-06: Config ───────────────────────────────────────────────────────────

/**
 * Tuning knobs for the automaton. Every field maps to a module-level default
 * constant below; a consumer passes a `Partial<Config>` and each consumer site
 * reads `config?.<field> ?? <MODULE_DEFAULT>`, so an injected value takes
 * effect and an omitted one falls back.
 *
 * `gasPriceFloor` and `ttl` are intentionally absent: the Hub never clamped
 * gasPrice/ttl (the executor uses the per-cronoton `definition.config` values
 * directly), so exposing them as injectable would misrepresent the behavior.
 */
export interface Config {
  tickIntervalMs: number;
  listenTimeoutMs: number;
  autoGasCeiling: number;
  singleTxGasGuard: number;
  tickBatchLimit: number;
  manualBatch: { min: number; max: number; intervalSeconds: number };
  runStepDeadlineMs?: number;
  maxReplanAttempts?: number;
  /** See {@link CLAIM_LEASE_MS}. */
  claimLeaseMs?: number;
  /** See {@link DEFAULT_SUBMIT_CONCURRENCY}. */
  submitConcurrency?: number;
  /** See {@link PYTHIA_BROADCAST_MAX_LEGS}. */
  pythiaBroadcastMaxLegs?: number;
  /** See {@link PYTHIA_MAX_BATCH_ITEMS}. */
  pythiaMaxBatchItems?: number;
  /**
   * An explicit, independent kill switch for the batched-gas-sizing build
   * path (see docs/work/pythia-simulate-batch-gas/design.md's "Gate"
   * section). Default falsy/off. Deliberately separate from capability
   * detection (`typeof client.simulateBatch === "function"`), so a host can
   * disable JUST this path via a config flip without touching its
   * `withPythiaBatching` wiring or its version pin.
   */
  pythiaSimulateBatchGas?: boolean;
}

/** Default tick cadence (30s) — {@link Config.tickIntervalMs}. */
export const TICK_INTERVAL_MS = 30_000;
/** Default listen (confirmation) timeout: 5 minutes — {@link Config.listenTimeoutMs}. */
export const LISTEN_TIMEOUT_MS = 300_000;
/** Default auto-gas simulation ceiling — {@link Config.autoGasCeiling}. */
export const AUTO_GAS_CEILING = 2_000_000;
/**
 * The gasLimit {@link dirtyReadPlan} (in `executor.ts`) declares for a PURE,
 * never-mined `/local` plan read — deliberately a SEPARATE, much larger
 * constant than {@link AUTO_GAS_CEILING}, never derived from it or from any
 * caller's `Config.autoGasCeiling` (see docs/work/aqp-evict-scale-aware/
 * design.md). `AUTO_GAS_CEILING` bounds a MINED transaction's real block
 * budget; a `dirtyRead` is never mined and buys no gas, so tying its limit
 * to the block ceiling (as `dirtyReadPlan` used to, via `resolveCeiling`)
 * was always a borrowed convenience, not a real constraint — and it broke
 * live: Ouronet's own heavy, user-count-scaling plan reads (`URHC_BuildEvictPlans`
 * et al.) measured 5,000,000-15,000,000+ gas on real vaults, well past the
 * 2,000,000 block ceiling, so every such read failed with "Gas limit
 * exceeded" despite costing nothing and never touching a block. Validated
 * live against the node itself: a `/local` read accepts a `gasLimit` up to
 * at least 1,000,000,000 with no rejection, and returns in ~200ms regardless
 * of the declared ceiling (the ceiling is a CAP, not a cost) — 100,000,000
 * is a generous, safe near-term figure, ~7× the heaviest measured real read.
 * This is NOT a scaling fix for an unboundedly large vault (a read whose
 * REAL compute cost approaches this ceiling would hit the node's `/local`
 * TIME limit long before the gas figure matters) — it is the correct fix
 * for every vault size measured so far, with the actual unbounded-scale fix
 * requiring an on-chain contract change this package cannot make (see the
 * design doc for why `AQP-EVCT::URHC_BuildEvictSlicePlan` does not provide
 * one today).
 */
export const PLAN_READ_GAS_CEILING = 100_000_000;
/** Default single-transaction gas guard — {@link Config.singleTxGasGuard}. */
export const SINGLE_TX_GAS_GUARD = 1_600_000;
/** Default max cronotons processed per tick — {@link Config.tickBatchLimit}. */
export const TICK_BATCH_LIMIT = 100;
/** Default manual-batch minimum size — {@link Config.manualBatch}.min. */
export const MANUAL_BATCH_MIN = 2;
/** Default manual-batch maximum size — {@link Config.manualBatch}.max. */
export const MANUAL_BATCH_MAX = 60;
/** Default manual-batch inter-fire interval (seconds) — {@link Config.manualBatch}.intervalSeconds. */
export const MANUAL_BATCH_INTERVAL_SECONDS = 60;
/** Default per-step barrier deadline (10 minutes) — {@link Config.runStepDeadlineMs}. */
export const RUN_STEP_DEADLINE_MS = 600_000;
/** Default max replan attempts — {@link Config.maxReplanAttempts}. */
export const DEFAULT_MAX_REPLAN_ATTEMPTS = 3;
/**
 * Default stale leg-claim lease (60s) — {@link Config.claimLeaseMs}. A
 * `claimLegForSubmit` claim held longer than this is assumed abandoned by a
 * crashed/restarted process (see docs/work/khronoton-stale-claim-recovery/
 * design.md) and is freed by `store/runs.ts`'s `releaseExpiredLegClaims`.
 * Well above a single `submit` round-trip's own worst-case estimate (~15s,
 * the originating handoff's own figure — NOT the same number as
 * `pure/step-deadline.ts`'s measured `DEFAULT_PER_LEG_SUBMIT_MS` (5s), a
 * different, already-corrected stale citation this comment used to repeat),
 * well below {@link RUN_STEP_DEADLINE_MS}.
 *
 * KNOWN, ACCEPTED RESIDUAL RISK (review-caught, not theoretical): nothing on
 * the real `submit` RPC path (`executor.ts`) bounds how long a GENUINELY
 * in-flight (not crashed) call can take — unlike `listen`, which has an
 * explicit timeout, `submit` has none. A call that is merely SLOWER than
 * this lease, not dead, can have its claim freed and re-claimed by a
 * different caller while its own real network request is still outstanding.
 * `store/runs.ts`'s `markLegSubmitted`/`releaseLegClaim` both now require a
 * fencing token (the exact `claimed_at` the caller's own `claimLegForSubmit`
 * won) specifically so that a stale caller finally resolving AFTER losing
 * its claim this way can never corrupt the new claimant's own state — but
 * the fence cannot stop the stale caller's own real submit from having
 * already reached the chain; it only prevents our OWN bookkeeping from
 * recording the wrong one. Closing that fully would mean bounding every
 * `submit` call with its own timeout (mirroring `listen`'s), a separate,
 * larger change this fix deliberately does not make — the backstop for the
 * resulting rare double-send is the SAME Pact-contract-level idempotency
 * guard this package already relies on for the structurally identical risk
 * in docs/work/aqp-evict-duplicate-legs/design.md.
 */
export const CLAIM_LEASE_MS = 60_000;

/**
 * Default max in-flight `submit-leg` calls for one parallel step's pending
 * legs — {@link Config.submitConcurrency}. See docs/work/
 * bounded-concurrent-leg-submission/design.md: a single large fan-out (a
 * real production step fans to ~500-750 legs) used to submit strictly one
 * at a time (~4.4s apiece — build/sign/gas-station/send), taking ~1 hour to
 * drain a step that StoaChain's own block capacity could absorb in
 * minutes — the hub's serial submission CADENCE was the bottleneck, never
 * block capacity or confirmation. 20 is bounded, not unbounded (never
 * `Promise.all`s an entire generation): large enough to capture essentially
 * all the available speedup, small enough to avoid a thundering herd on the
 * gas station (`DALOS.GAS_PAYER` sponsors every gasless leg) and the node's
 * own `/send` endpoint. Effective value is clamped `>= 1` by
 * `runWithBoundedConcurrency` itself (`pure/bounded-concurrency.ts`) — never
 * hangs or throws on an omitted/zero/negative override.
 */
export const DEFAULT_SUBMIT_CONCURRENCY = 20;

/**
 * Default threshold deciding `client.broadcast` vs. the `openBatch`/
 * `appendToBatch`/`finalizeBatch` lifecycle for a Pythia-capable fan-out
 * step — {@link Config.pythiaBroadcastMaxLegs}. Pythia's own verification
 * spec (docs/work/pythia-batch-routing/design.md's addendum, §B) states this
 * as "~50": broadcast pushes every cmd into the fleet SYNCHRONOUSLY in one
 * call, which only works while fleet headroom exists right now, while batch
 * drip-feeds as nodes mine, which is the only shape that works once a
 * submission is too large to push all at once. Applied against the SURVIVOR
 * count (legs that actually built/signed successfully), not the original
 * pre-filter batch size — routing should reflect what's actually being
 * delivered, not a count that may include legs excluded before delivery.
 */
export const PYTHIA_BROADCAST_MAX_LEGS = 50;

/**
 * Pythia's own hard per-batch item cap — {@link Config.pythiaMaxBatchItems}.
 * Per the v3.5.0 handoff §2(e): a single batch (whether delivered via
 * `broadcast` or the `openBatch`/`appendToBatch`/`finalizeBatch` lifecycle)
 * exceeding this many items is refused by Pythia itself at `append`/
 * `finalize` with a 413 — this constant exists so `submitBatchViaPythia`
 * (`runs-driver.ts`) can refuse the SAME oversized delivery locally, before
 * any network call, rather than discovering the refusal only after a real
 * `openBatch`/`appendToBatch` round trip.
 */
export const PYTHIA_MAX_BATCH_ITEMS = 25_000;
