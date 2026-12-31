/**
 * The headless single-transaction codex executor.
 *
 * Lifted from the AncientHoldings hub (`lib/codex-cronoton/executor.ts`,
 * single-tx path) behind the Phase-1 seams: every `@stoachain/*` runtime value
 * arrives through the injected {@link ChainRuntime} and every keypair through
 * the injected {@link KeyResolver}. This module pulls NO `@stoachain/*` symbol,
 * does NO dynamic `import()`, and never constructs a concrete key resolver — the
 * two-line hub bootstrap (`loadRuntime()` + `new CodexKeyResolver()`) is
 * replaced by a caller-supplied {@link ExecutorCtx}.
 *
 * Four load-bearing invariants are preserved verbatim:
 *   - fire NEVER throws (F-002) — every failure returns a structured result;
 *   - the dirty-read pre-flight gate (F-001) — a failing pre-flight never submits;
 *   - AUTO-gas calibrate — build at the ceiling, rebuild + re-sign at the
 *     preflight-derived limit;
 *   - the 504/derived-request-key recovery (REQ-23) — the request key is derived
 *     from the signed command hash UP FRONT so a lost submit response or a listen
 *     timeout never discards a tx that may already be on-chain.
 *
 * Auto self-calibrating gas (khronoton-auto-gas) adds three more:
 *   - AUTO-gas calibration sources its measurement from `ChainClient.preflightRead`
 *     (the TRUE gas, including the transaction-size charge) instead of the plain
 *     `dirtyRead` (execution gas only) — the executor HARD THROWS when
 *     `autoGasLimit` is true and `preflightRead` is absent from the injected
 *     runtime, mirroring the `gasMeta` hard-throw precedent above. A MANUAL-gas
 *     fire never needs this and stays on `dirtyRead`, unaffected by its absence;
 *   - the simulate/fire ceiling is resolved live via `resolveCeiling`: an
 *     explicit `config.autoGasCeiling` override wins outright, else a
 *     best-effort `client.getBlockGasLimit()` read, else the static
 *     `AUTO_GAS_CEILING` fallback;
 *   - refuse-unmineable — a transaction whose measured gas exceeds the resolved
 *     ceiling is refused with a structured `{ ok: false, error }` (never a
 *     throw, matching F-002) BEFORE any calibration/rebuild or submit, for both
 *     AUTO and MANUAL fires.
 */

import type {
  ChainRuntime,
  ChainClient,
  KeyResolver,
  Config,
  UniversalKeypair,
  IKadenaKeypair,
  IUnsignedCommand,
  ListenResult,
  DirtyReadResult,
} from "./seams.js";
import { LISTEN_TIMEOUT_MS, AUTO_GAS_CEILING, PLAN_READ_GAS_CEILING } from "./seams.js";
import { parseCapabilityLine, computeTerminalIntent } from "./pure/capability.js";
import { declareGasLimit } from "./pure/gas-declaration.js";
import { effectiveSigners, deriveSenderAccount } from "./executor-signers.js";
import type {
  CodexTxDefinition,
  ExecutorMode,
  ExecutorResult,
  FireResult,
  SimulateResult,
  SubmitResult,
} from "./types.js";

/** Listen (confirmation) timeout default: 5 minutes. Overridable via `ctx.config.listenTimeoutMs`. */
export { LISTEN_TIMEOUT_MS } from "./seams.js";

/**
 * The injected dependencies the executor runs against. `config` is OPTIONAL —
 * when omitted the module-constant defaults apply. This is a superset-compatible
 * shape: Phase 4's fuller tick ctx (`{ db, resolver, runtime, onAudit,
 * resolveFireMode, config }`) structurally satisfies it, so a tick passes its
 * ctx straight through.
 */
export interface ExecutorCtx {
  runtime: ChainRuntime;
  resolver: KeyResolver;
  config?: Partial<Config>;
}

/** A ceiling value is only trusted if it's a genuine positive number — `NaN`
 * passes `typeof === "number"` but every `gasUsed > ceiling` comparison
 * against it is `false`, which would silently defeat the refuse-unmineable
 * check below rather than falling back as documented. Applied uniformly to
 * BOTH the config override and the live-fetched value: `ChainClient` is an
 * injectable, chain-polyglot seam (per `seams.ts`'s own "BEST-EFFORT" doc on
 * `getBlockGasLimit`), so the executor must not trust an adapter — any
 * adapter, not just the one shipped in `blockchain/stoachain.ts` — to hand
 * back a sane number unchecked. */
function isSaneCeiling(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

/**
 * Live block-gas-limit cache, keyed by chain id — closes a cross-phase-
 * review-found performance gap: `resolveCeiling` used to re-fetch on EVERY
 * simulate/fire/submit call with no caching at all, including every leg of
 * a fanned-out step (`ouronet.aqp-evict`/`ouronet.aqp-unstall` can produce
 * dozens) and every probe of `split-plan.ts`'s own multi-probe sizing pass
 * (up to ~7 per planning pass) — a parallel step's own `submit-leg` calls
 * now run with BOUNDED concurrency (docs/work/
 * bounded-concurrent-leg-submission/design.md's `runWithBoundedConcurrency`,
 * `runs-driver.ts`), which only makes this cache MORE valuable (several
 * concurrent legs on the SAME chain can share one cached read instead of
 * each issuing their own), within ONE tick pass that `loop.ts`'s single
 * `running` boolean gates for EVERY other in-flight run and due cronoton
 * that tick. The block gas limit
 * changes rarely, so a SHORT TTL (not a permanent cache, which could serve
 * a stale value indefinitely in a long-running process) eliminates the
 * redundant network chatter within one pass without that risk.
 */
const CEILING_CACHE_TTL_MS = 30_000;
const ceilingCache = new Map<string, { value: number; expiresAt: number }>();

/**
 * TEST-ONLY: clears the live ceiling cache. A test suite that exercises
 * multiple scenarios against the SAME chain id with DIFFERENT mocked
 * `getBlockGasLimit` return values (e.g. `executor.test.ts`'s own
 * "live block gas limit" cases) would otherwise leak a cached value from
 * an earlier test into a later one, since the cache above is genuine
 * module-level state that persists across test cases within one file run.
 * Not part of the public `/server` surface (not re-exported from
 * `server/index.ts`) — import it directly from `./executor.js` in a test's
 * own `beforeEach`.
 */
export function __clearCeilingCacheForTests(): void {
  ceilingCache.clear();
}

/** Resolves the effective simulate/fire ceiling: an explicit override wins
 * outright (no network call, no cache lookup); else a cached recent value
 * for this chain when still fresh; else a best-effort live fetch off the
 * ALREADY-CONSTRUCTED client for this fire's own chain, cached for
 * {@link CEILING_CACHE_TTL_MS}; else the static fallback. Never throws —
 * genuinely GUARANTEED here, not merely assumed of the injected adapter: a
 * REJECTING `getBlockGasLimit` is caught and treated exactly like an absent
 * method or an out-of-range resolved value, all three falling back to
 * `AUTO_GAS_CEILING` rather than propagating (matching
 * `ChainClient.getBlockGasLimit`'s own doc comment verbatim — "the executor
 * falls back to `Config.autoGasCeiling`/`AUTO_GAS_CEILING` on ANY FAILURE OR
 * ABSENCE" — a real adapter's live call CAN reject (node down, RPC error,
 * timeout), and an earlier version of this function only handled "resolved
 * to something insane," silently violating that seam's own documented
 * promise and letting a transient node hiccup propagate as an uncaught
 * throw out of every `simulate`/`fire`/`submit` call, and — via
 * `single-tx.ts`'s own headroom guard — out of a path that is itself
 * documented to never throw for this exact class of reason. (`dirtyReadPlan`
 * is NOT a beneficiary here — it deliberately never calls this function at
 * all; see its own doc for why its read ceiling is a fixed constant.)
 * A failure is never cached as a sane value either — `AUTO_GAS_CEILING`
 * itself IS cached, so a chain whose adapter keeps failing doesn't
 * re-attempt the live fetch on every single call.
 *
 * Takes the override as a plain `number | undefined`, not a whole
 * `ExecutorCtx` — {@link dirtyReadPlan} has no `ExecutorCtx` of its own (no
 * resolver, no step `config`) and needs this SAME resolution (a dirtyRead
 * buys no gas, so there's no reason its limit shouldn't be the full block
 * ceiling), so this stays decoupled from a shape only `simulate`/`fire`/
 * `submit` happen to have on hand. Those three callers simply pass
 * `ctx.config?.autoGasCeiling` through unchanged. */
export async function resolveCeiling(
  ceilingOverride: number | undefined,
  client: ChainClient,
  chainId: string,
): Promise<number> {
  if (isSaneCeiling(ceilingOverride)) return ceilingOverride;

  const now = Date.now();
  const cached = ceilingCache.get(chainId);
  if (cached && cached.expiresAt > now) return cached.value;

  let live: number | undefined;
  try {
    live = await client.getBlockGasLimit?.();
  } catch {
    // A rejecting live fetch is just another form of "the adapter couldn't
    // give us a sane live value" — degrade exactly like an absent method or
    // an out-of-range resolved value, never propagate.
    live = undefined;
  }
  const resolved = isSaneCeiling(live) ? live : AUTO_GAS_CEILING;
  ceilingCache.set(chainId, { value: resolved, expiresAt: now + CEILING_CACHE_TTL_MS });
  return resolved;
}

/** The mutable Pact builder surface `buildTransaction` drives. */
interface PactBuilder {
  setMeta(meta: unknown): PactBuilder;
  setNetworkId(net: string): PactBuilder;
  addData(key: string, value: unknown): PactBuilder;
  addSigner(
    pub: string,
    capFn?: (
      withCapability: (name: string, ...args: unknown[]) => unknown,
    ) => unknown[],
  ): PactBuilder;
  createTransaction(): IUnsignedCommand;
}

/**
 * Build a Pact transaction from the definition:
 * `Pact.builder.execution().setMeta().setNetworkId()` + an `addData` loop over
 * the payload + pure-vs-scoped `addSigner`. Throws if no signers, and throws if
 * the injected runtime cannot supply gas meta (see {@link ChainRuntime.gasMeta}).
 *
 * Every fire prices at the chain's live network floor plus
 * `config.gasPriceBufferAnu` (default 0, ANU above the floor). `floorAnu` is
 * always passed as `0` — there is no more stored absolute value to raise to a
 * floor; the deprecated `config.gasPrice` is never read here at all. This is
 * what lets a cronoton stored years ago at the genesis default still fire
 * today with no database migration.
 */
function buildTransaction(
  runtime: ChainRuntime,
  definition: CodexTxDefinition,
  signers: CodexTxDefinition["signers"],
  gasLimitOverride?: number,
): IUnsignedCommand {
  if (signers.length === 0) {
    throw new Error(
      "At least one signer is required to build a codex transaction.",
    );
  }

  const senderAccount = deriveSenderAccount(
    definition.gasPayer,
    runtime.gasStationAccount,
  );

  const builder = runtime.Pact.builder.execution(
    definition.pactCode,
  ) as PactBuilder;

  // Gas meta is derived HERE, once per build, and never hoisted out or cached
  // by a caller: the AUTO-gas path calls this function a SECOND time to rebuild
  // and re-sign at the calibrated limit, and that rebuild must re-derive both
  // fields fresh. Reusing the pre-flight build's values would let creationTime
  // and gasPrice drift apart across a tick boundary — underpricing the very
  // transaction that gets submitted.
  if (!runtime.gasMeta) {
    throw new Error(
      "ChainRuntime.gasMeta is required to price a transaction: without it the " +
        "per-cronoton stored gasPrice would be used verbatim, which drifts below " +
        "the chain's rising minimum as a cronoton ages and gets the fire rejected. " +
        "Upgrade the injected runtime adapter (see blockchain/stoachain.ts).",
    );
  }
  const { creationTime, gasPrice } = runtime.gasMeta(
    0,
    definition.config.gasPriceBufferAnu ?? 0,
  );

  builder
    .setMeta({
      senderAccount,
      chainId: definition.config.chainId,
      gasLimit: gasLimitOverride ?? definition.config.gasLimit,
      gasPrice,
      // Stamped EXPLICITLY, from the same call that produced gasPrice. Left
      // unset, the Pact builder auto-stamps its own creationTime at
      // createTransaction() — a second, independent clock read that the price
      // above would then no longer correspond to.
      creationTime,
      ttl: definition.config.ttl,
    })
    .setNetworkId(runtime.networkId);

  for (const [key, value] of Object.entries(definition.payload)) {
    builder.addData(key, value);
  }

  for (const signer of signers) {
    if (signer.capabilityMode === "pure") {
      builder.addSigner(signer.publicKey);
    } else {
      builder.addSigner(signer.publicKey, (withCapability) => {
        const caps: unknown[] = [];
        for (const line of (signer.capabilities || "").split("\n")) {
          const parsed = parseCapabilityLine(line);
          if (parsed) caps.push(withCapability(parsed.name, ...parsed.args));
        }
        return caps;
      });
    }
  }

  return builder.createTransaction();
}

/**
 * Resolve + build the `UniversalKeypair[]` for all signers via the injected
 * resolver, then sign. `IKadenaKeypair.privateKey` maps to
 * `UniversalKeypair.secretKey`; the derived-seed WASM-path fields
 * (`encryptedSecretKey`, `password`) are carried through (F-004). Asserts the
 * result is a fully signed transaction or throws.
 */
async function signTransaction(
  runtime: ChainRuntime,
  resolver: KeyResolver,
  signers: CodexTxDefinition["signers"],
  tx: IUnsignedCommand,
): Promise<unknown> {
  const keypairs: UniversalKeypair[] = [];
  for (const signer of signers) {
    const kp = await resolver.getKeyPairByPublicKey(signer.publicKey);
    keypairs.push({
      publicKey: kp.publicKey,
      secretKey: kp.privateKey,
      seedType: kp.seedType,
      encryptedSecretKey: kp.encryptedSecretKey,
      password: kp.password,
    });
  }

  const signed = await runtime.universalSignTransaction(tx, keypairs);
  if (!runtime.isSignedTransaction(signed)) {
    throw new Error(
      "Signing incomplete: one or more signatures are missing after universalSignTransaction.",
    );
  }
  return signed;
}

/**
 * Wrap a {@link KeyResolver} with a per-call in-flight cache — scoped to
 * EXACTLY ONE {@link buildAndSignBatchForDelivery} call, NEVER module-level
 * or cross-call: a resolver that ever supports key rotation mid-process must
 * never serve a stale keypair across unrelated runs. The FIRST resolution
 * for a given public key starts the real resolver call; every LATER request
 * for the SAME key within this one batch awaits the SAME in-flight promise
 * rather than issuing a second resolver call — closing the "the same
 * signers/gasPayer reference gets resolved once per leg" cost a 502-leg
 * evict step pays today (see docs/work/pythia-manual-gas-batching/
 * design.md). `signTransaction` itself is NOT changed by this — it stays a
 * thin "resolve each signer, call `universalSignTransaction`" function; the
 * caching lives entirely in this wrapper, constructed once at the top of
 * `buildAndSignBatchForDelivery` and threaded down to every
 * `signTransaction` call it makes, for BOTH gas modes.
 *
 * Cache value type is `Promise<IKadenaKeypair>`, matching
 * `KeyResolver.getKeyPairByPublicKey`'s own real return type exactly (NOT
 * `UniversalKeypair`, a differently-shaped type `signTransaction` builds
 * FROM an `IKadenaKeypair` locally — caching the wrong shape here would not
 * type-check against the resolver this wraps).
 */
function cachingResolver(resolver: KeyResolver): KeyResolver {
  const cache = new Map<string, Promise<IKadenaKeypair>>();
  return {
    ...resolver,
    getKeyPairByPublicKey: (publicKey: string) => {
      let pending = cache.get(publicKey);
      if (!pending) {
        pending = resolver.getKeyPairByPublicKey(publicKey);
        cache.set(publicKey, pending);
      }
      return pending;
    },
  };
}

/** Extract a human-readable error from a dirty-read/failure result. */
function dirtyReadError(result: { error?: { message?: string } }): string {
  return result.error?.message || "Transaction simulation failed on-chain.";
}

/**
 * Parse the metered gas figure out of Pact's own gas-exhaustion message —
 * e.g. `Gas limit "2000000"exceeded: 2020914` (NO space before "exceeded" —
 * that is the REAL on-chain shape, verified against actual
 * `codex_cronoton_fires` rows; an earlier version of this regex required a
 * space there, which never occurs in production, so it never matched and
 * this whole fix stayed dead on arrival — see
 * docs/work/aqp-evict-gas-message-no-space/design.md). The pattern below
 * tolerates EITHER spacing (`\s*`, zero or more) so a future Pact
 * formatting change in either direction can't silently re-break this again
 * — returned when a transaction's REAL cost exceeds its own declared
 * `gasLimit` mid-execution.
 *
 * Why this matters: for an AUTO-gas transaction, `buildTransaction` declares
 * `gasLimit` AT the resolved block ceiling (see `runSimulate`'s own `ceiling`
 * usage). A transaction whose real cost exceeds the ceiling therefore
 * exhausts its OWN gasLimit INSIDE the preflight/dirtyRead call itself and
 * comes back via `result.status === "failure"` — never via the separate
 * `gasUsed > ceiling` branch below, which requires the transaction to have
 * been successfully METERED past the ceiling, something a gasLimit-capped
 * execution can never allow to happen. Every planner that fans out on a
 * numeric `gasUsed` on an `{ok:false}` result (`evictPlanner`,
 * `unstallPlanner`, `injectPlanner` — all three read this as their shared
 * "needs splitting" signal) was reading this exact case as a genuine,
 * non-split-triggering failure for exactly this reason: the signal was
 * UNREACHABLE for any over-ceiling combined transaction, so it threw
 * instead of fanning out. Parsing the real figure out of the failure
 * message keeps that existing shared contract true for this case too,
 * rather than teaching each of the three planners its own ad hoc parsing.
 *
 * Returns `undefined` (never throws, never guesses) for any other failure
 * message — a genuine chain-level/Pact-execution error must keep rethrowing
 * as a real error, never get silently reinterpreted as "needs splitting".
 */
function parseGasExceededAmount(message: string | undefined): number | undefined {
  if (!message) return undefined;
  const match = /Gas limit "\d+"\s*exceeded:\s*(\d+)/.exec(message);
  if (!match) return undefined;
  const n = Number(match[1]);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * The AUTO-gas calibration call, shared by `runSimulate`'s preview and
 * `submitTransaction`'s real declaration — a review finding caught these
 * two independently constructing the identical `declareGasLimit` call,
 * which is exactly the kind of drift that let the preview and the real
 * declaration disagree in the first place (the bug this helper's own
 * extraction was prompted by fixing). `tx.cmd`'s byte length is measured
 * against the SAME unsigned `tx` both callers preflight — see each call
 * site's own doc comment for why that must be unsigned, not `signed`.
 */
function calibrateAutoGas(
  runtime: ChainRuntime,
  tx: IUnsignedCommand,
  gasUsed: number,
  signers: CodexTxDefinition["signers"],
  ceiling: number,
): number {
  return declareGasLimit(
    {
      simulatedGas: gasUsed,
      simIncludesSize: true,
      cmdBytes: Buffer.byteLength(tx.cmd, "utf8"),
      ed25519Signers: signers.length,
      ceiling,
    },
    (g) => runtime.calculateAutoGasLimit(g),
  ).gasLimit;
}

/**
 * The AUTO-gas calibration call for `buildAndSignGroup`'s OWN batched call
 * site ONLY — copies `calibrateAutoGas`'s exact `declareGasLimit` call shape
 * (same `cmdBytes`/`ed25519Signers`/`ceiling` fields, same `legacyLadder`
 * callback), with ONE field changed: `simIncludesSize: false`, not `true`.
 *
 * `declareGasLimit`'s own doc comment is explicit about which value belongs
 * where: `true` for a `preflight=true` reading (the whole pipeline ran, so
 * the figure already contains the transaction-size charge — only the
 * post-signature size DELTA still needs adding); `false` for a dirty read
 * (execution gas only, so the FULL size charge needs adding). `gasUsed` here
 * always comes from `client.simulateBatch`, and both the real
 * `@stoachain/kadena-stoic-legacy` client and Pythia's own `simulate-batch`
 * route run the node at `preflight: false` for that call — unlike
 * `calibrateAutoGas`'s OTHER caller, `buildAndSignTransaction`'s single-leg
 * AUTO-gas branch, which genuinely calls `client.preflightRead`
 * (`preflight: true`) and so correctly keeps `simIncludesSize: true`.
 * `calibrateAutoGas` itself is intentionally left untouched (still
 * `simIncludesSize: true`) rather than given a parameter, so that caller's
 * own correctness can't be accidentally perturbed by this one's needs — see
 * docs/work/pythia-manual-gas-batching/design.md's "Found while verifying"
 * section for the full citation chain.
 */
function calibrateBatchedAutoGas(
  runtime: ChainRuntime,
  tx: IUnsignedCommand,
  gasUsed: number,
  signers: CodexTxDefinition["signers"],
  ceiling: number,
): number {
  return declareGasLimit(
    {
      simulatedGas: gasUsed,
      simIncludesSize: false,
      cmdBytes: Buffer.byteLength(tx.cmd, "utf8"),
      ed25519Signers: signers.length,
      ceiling,
    },
    (g) => runtime.calculateAutoGasLimit(g),
  ).gasLimit;
}

/**
 * Describe a caught throw for a structured `{ ok: false, error }` result —
 * shared by the `submit` and `fire` catch branches of
 * {@link executeCodexTransaction} so a future change to how a thrown error is
 * rendered (e.g. handling `AggregateError`) is made once, not twice.
 * `fallbackLabel` names the mode for the truly-no-message case only.
 */
function describeThrown(e: unknown, fallbackLabel: string): string {
  return (
    (e instanceof Error ? e.message : String(e)) ||
    (e instanceof Error ? `${e.name} (no message)` : `unknown ${fallbackLabel} error`)
  );
}

/** Listen with a timeout (`Promise.race`, `clearTimeout` cleanup). */
async function listenWithTimeout(
  listen: (descriptor: unknown) => Promise<ListenResult>,
  descriptor: unknown,
  timeoutMs: number,
): Promise<ListenResult> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      listen(descriptor).finally(() => {
        if (timeoutId) clearTimeout(timeoutId);
      }),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () =>
            reject(
              new Error(
                "Transaction confirmation timed out. Check explorer with the request key.",
              ),
            ),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

async function runSimulate(
  ctx: ExecutorCtx,
  definition: CodexTxDefinition,
  signers: CodexTxDefinition["signers"],
): Promise<SimulateResult> {
  const { runtime, resolver } = ctx;
  const { autoGasLimit } = definition.config;
  const client = runtime.createClient(runtime.getPactUrl(definition.config.chainId));
  const ceiling = await resolveCeiling(ctx.config?.autoGasCeiling, client, definition.config.chainId);

  const tx = buildTransaction(
    runtime,
    definition,
    signers,
    autoGasLimit ? ceiling : undefined,
  );

  if (autoGasLimit && !client.preflightRead) {
    throw new Error(
      "ChainRuntime.preflightRead is required to auto-size gas for an AUTO-gas " +
        "transaction: without it the calibration would use dirtyRead's execution-" +
        "only gas figure, which omits the transaction-size charge and reproduces " +
        "the exact over-reservation bug this capability exists to fix. Upgrade the " +
        "injected runtime adapter (see blockchain/stoachain.ts), or switch this " +
        "cronoton to manual gas.",
    );
  }
  // Preflight the UNSIGNED `tx`, never `signed`, for the AUTO-gas branch —
  // a review finding caught this previously preflighting the already-signed
  // artifact, which makes `declareGasLimit`'s `simIncludesSize`+signature-byte
  // correction genuinely ambiguous (is the real signature-byte cost already
  // counted by a preflight of a fully-signed command, or not? — not
  // something to guess at). Matches `submitTransaction`'s own identical fix
  // for the same reason. A second review finding caught the sign call
  // ALSO still running unconditionally even though the AUTO-gas branch
  // never reads `signed` at all — wasted resolver/sign work on every
  // AUTO-gas simulate, and (since it ran before the `preflightRead`
  // availability check above) capable of masking that check's own clearer
  // error behind an unrelated signing failure. Only the MANUAL-gas branch
  // signs now, exactly mirroring `submitTransaction`'s own `if`/`else`.
  const simulation = autoGasLimit
    ? await client.preflightRead!(tx)
    : await client.dirtyRead(await signTransaction(runtime, resolver, signers, tx));

  if (simulation.result.status === "failure") {
    const error = dirtyReadError(simulation.result);
    return {
      ok: false,
      mode: "simulate",
      error,
      // Present ONLY when this failure is Pact's own gas-exhaustion message
      // (see parseGasExceededAmount's own doc) — restores the "needs
      // splitting" fan-out signal for an over-ceiling AUTO-gas transaction,
      // which this failure branch would otherwise swallow as a genuine,
      // non-split-triggering error.
      gasUsed: parseGasExceededAmount(error),
      rawResult: simulation.result,
      terminalIntent: null,
    };
  }

  const gasUsed = simulation.gas || 0;
  if (gasUsed > ceiling) {
    return {
      ok: false,
      mode: "simulate",
      gasUsed,
      error: `Transaction needs ${gasUsed} gas, over the block limit of ${ceiling} — no gas setting can mine it. Reduce the transaction's size or complexity.`,
      rawResult: simulation.result,
      terminalIntent: null,
    };
  }
  // Routed through the shared `calibrateAutoGas` (not the old
  // `calculateAutoGasLimit` ladder directly) — a review finding caught this
  // preview diverging from what `submitTransaction` actually declares at
  // fire time, once that path was ported; a second finding caught the fix
  // re-duplicating the same call construction in both places instead of
  // sharing it, reopening the exact drift risk the first fix closed.
  const calibratedGasLimit =
    autoGasLimit && gasUsed > 0
      ? calibrateAutoGas(runtime, tx, gasUsed, signers, ceiling)
      : undefined;

  return {
    ok: true,
    mode: "simulate",
    gasUsed,
    calibratedGasLimit,
    rawResult: simulation.result,
    terminalIntent: null,
  };
}

/**
 * The build-through-submit outcome shared by `fire` and `submit`: build
 * (ceiling-limited if `autoGasLimit`), sign, the `preflightRead`-availability
 * throw-check, the preflight/refuse-unmineable checks, the AUTO-gas
 * rebuild+resign, request-key derivation, and the submit-with-504-recovery
 * try/catch (REQ-23). NOT exported — `runFire`/`runSubmit` are the only
 * callers, and each maps this onto its own result shape.
 */
type SubmitOutcome =
  | { ok: true; chainId: string; requestKey: string; networkId?: string }
  | { ok: false; chainId: string; error: string; rawResult?: unknown; gasUsed?: number };

/**
 * The build-through-sign outcome shared by `submitTransaction` and
 * {@link buildAndSignForDelivery}: build (ceiling-limited if `autoGasLimit`),
 * the `preflightRead`-availability throw-check, the preflight/refuse-
 * unmineable checks, the AUTO-gas rebuild+resign, and request-key derivation
 * (REQ-23) — everything `submitTransaction` used to do before it called
 * `client.submit`. The failure variant is the SAME shape as `SubmitOutcome`'s
 * own `{ ok: false, ... }` variant (reused, not re-invented) so
 * `submitTransaction`'s early-return-on-failure stays a straight pass-through.
 */
type BuildAndSignOutcome =
  | { ok: true; chainId: string; signed: unknown; derivedRequestKey: string | null; networkId?: string }
  | { ok: false; chainId: string; error: string; rawResult?: unknown; gasUsed?: number };

/**
 * Build, preflight/AUTO-gas-calibrate, and sign a codex transaction — stops
 * BEFORE any `client.submit` call. Split out of `submitTransaction` (see its
 * own doc comment) so `buildAndSignForDelivery` can reuse every build/sign
 * invariant (F-001 preflight gate, refuse-unmineable, AUTO-gas calibrate,
 * REQ-23 request-key derivation) without inheriting `submitTransaction`'s own
 * `client.submit`+504-recovery step, which Pythia-routed delivery never calls.
 */
async function buildAndSignTransaction(
  ctx: ExecutorCtx,
  definition: CodexTxDefinition,
  signers: CodexTxDefinition["signers"],
  client: ChainClient,
  ceiling: number,
): Promise<BuildAndSignOutcome> {
  const { runtime, resolver } = ctx;
  const { chainId, autoGasLimit } = definition.config;

  // Build at the resolved ceiling — UNSIGNED. An AUTO-gas fire preflights
  // this build directly, before any signing; a MANUAL-gas fire signs it
  // immediately below, unchanged.
  let tx = buildTransaction(
    runtime,
    definition,
    signers,
    autoGasLimit ? ceiling : undefined,
  );

  if (autoGasLimit && !client.preflightRead) {
    throw new Error(
      "ChainRuntime.preflightRead is required to auto-size gas for an AUTO-gas " +
        "transaction: without it the calibration would use dirtyRead's execution-" +
        "only gas figure, which omits the transaction-size charge and reproduces " +
        "the exact over-reservation bug this capability exists to fix. Upgrade the " +
        "injected runtime adapter (see blockchain/stoachain.ts), or switch this " +
        "cronoton to manual gas.",
    );
  }

  // (F-001) Pre-submit pre-flight — never submit a tx a pre-flight would
  // catch (saves a one-time terminal fire + gas). AUTO-gas fires preflight
  // the UNSIGNED build directly off `buildTransaction`: `declareGasLimit`'s
  // size-charge-delta correction below is derived against reading the
  // UNSIGNED command, so preflighting an already-signed artifact instead
  // would make "is the signature byte cost already counted" ambiguous (see
  // docs/work/ouronet-gas-declaration-port/design.md). MANUAL-gas fires sign
  // first, unchanged, and stay on `dirtyRead` of the signed tx.
  let signed: unknown;
  let preflight: DirtyReadResult;
  if (autoGasLimit) {
    preflight = await client.preflightRead!(tx);
  } else {
    signed = await signTransaction(runtime, resolver, signers, tx);
    preflight = await client.dirtyRead(signed);
  }
  if (preflight.result.status === "failure") {
    return {
      ok: false,
      chainId,
      error: dirtyReadError(preflight.result),
      rawResult: preflight.result,
    };
  }

  // Refuse the unmineable case BEFORE any rebuild/resubmit — a transaction
  // whose measured gas exceeds the resolved block ceiling can never mine, for
  // either an AUTO-gas or a manually-set-limit fire.
  const gasUsed = preflight.gas || 0;
  if (gasUsed > ceiling) {
    return {
      ok: false,
      chainId,
      error: `Transaction needs ${gasUsed} gas, over the block limit of ${ceiling} — no gas setting can mine it. Reduce the transaction's size or complexity.`,
      rawResult: preflight.result,
      gasUsed,
    };
  }

  // Auto-gas: calibrate from the unsigned preflight read via the closed-form
  // declaration model (below EVIDENCE_FLOOR this defers unchanged to the
  // legacy ladder), rebuild at the calibrated limit if calibration ran, then
  // sign — the ONLY sign call this branch makes, win or lose on calibration.
  if (autoGasLimit) {
    if (gasUsed > 0) {
      // Shared with `runSimulate`'s identical preview calibration — see
      // `calibrateAutoGas`'s own doc comment for why this must not be
      // re-duplicated here by hand.
      const calibrated = calibrateAutoGas(runtime, tx, gasUsed, signers, ceiling);
      tx = buildTransaction(runtime, definition, signers, calibrated);
    }
    signed = await signTransaction(runtime, resolver, signers, tx);
  }

  // The request key is the DETERMINISTIC hash of the signed command, so derive
  // it (and the networkId) from `signed` UP FRONT. A lost or timed-out submit
  // RESPONSE — e.g. an nginx 504 returned while the node had ALREADY accepted
  // the tx into its mempool — must never discard a key we can compute ourselves.
  const signedAny = signed as { hash?: unknown; cmd?: unknown };
  const derivedRequestKey =
    typeof signedAny.hash === "string" ? signedAny.hash : null;
  let derivedNetworkId: string | undefined;
  try {
    const parsed = JSON.parse(
      typeof signedAny.cmd === "string" ? signedAny.cmd : "{}",
    ) as { networkId?: string };
    if (typeof parsed.networkId === "string") derivedNetworkId = parsed.networkId;
  } catch {
    /* cmd not JSON-parseable — leave networkId undefined */
  }

  return { ok: true, chainId, signed, derivedRequestKey, networkId: derivedNetworkId };
}

async function submitTransaction(
  ctx: ExecutorCtx,
  definition: CodexTxDefinition,
  signers: CodexTxDefinition["signers"],
  client: ChainClient,
  ceiling: number,
): Promise<SubmitOutcome> {
  const built = await buildAndSignTransaction(ctx, definition, signers, client, ceiling);
  if (!built.ok) return built;
  const { signed, derivedRequestKey, chainId, networkId } = built;
  const derivedNetworkId = networkId;

  let submitResult: { requestKey: string };
  try {
    submitResult = await client.submit(signed);
  } catch (submitErr) {
    // Ambiguous submit: the node may have accepted the tx even though the HTTP
    // response was lost. If we have the derived key, rebuild the listen
    // descriptor and poll the chain by it — a tx that actually landed recovers
    // as success; one that never sent times out below as a genuine failure
    // (with the key preserved).
    if (!derivedRequestKey) throw submitErr;
    const descriptor: Record<string, unknown> = {
      requestKey: derivedRequestKey,
      chainId,
    };
    if (derivedNetworkId) descriptor.networkId = derivedNetworkId;
    submitResult = descriptor as { requestKey: string };
  }

  return {
    ok: true,
    chainId,
    requestKey: submitResult.requestKey,
    networkId: derivedNetworkId,
  };
}

/**
 * The successful outcome of {@link buildAndSignForDelivery}: a signed command
 * and its locally-derived request key, plus the resolved {@link ChainClient}
 * itself — `ChainClient` is already a public type, so handing one back is not
 * a new internals leak, and it's what lets a Pythia-routed caller read
 * `client.broadcast`/`client.openBatch` directly off the SAME client this
 * build/sign pass already resolved, instead of resolving (and paying for) a
 * second one.
 */
export interface BuildAndSignResult {
  ok: true;
  chainId: string;
  signed: unknown;
  requestKey: string | null;
  networkId?: string;
  client: ChainClient;
}

/** The failure shape {@link buildAndSignForDelivery} returns — the SAME shape
 * `submit` mode's own `{ ok: false, ... }` failure already uses (never a
 * throw, per F-002). */
export type BuildAndSignFailure = {
  ok: false;
  chainId: string;
  error: string;
  rawResult?: unknown;
  gasUsed?: number;
};

/**
 * Build, preflight/AUTO-gas-calibrate, and sign a codex transaction WITHOUT
 * submitting it — mirrors `runSubmit`'s own setup (signer derivation, client
 * creation, ceiling resolution) but stops where `buildAndSignTransaction`
 * stops, handing the caller the signed command, its locally-derived request
 * key (REQ-23), and the resolved client itself. Pythia's `broadcast`/
 * `appendToBatch` need an already-signed command handed to them directly,
 * never routed through `client.submit`.
 *
 * Never throws — wrapped exactly like `executeCodexTransaction`'s own
 * `"submit"` branch, including a zero-signers build-contract violation
 * (which `simulate` mode throws on, but `submit`/this function never do,
 * matching F-002's "never throws" contract rather than `simulate`'s
 * surface-build-errors one).
 */
export async function buildAndSignForDelivery(
  definition: CodexTxDefinition,
  ctx: ExecutorCtx,
): Promise<BuildAndSignResult | BuildAndSignFailure> {
  const { runtime } = ctx;
  const { chainId } = definition.config;
  try {
    const signers = effectiveSigners(definition, runtime.namespace);
    if (signers.length === 0) {
      return {
        ok: false,
        chainId,
        error: "At least one signer is required to build a codex transaction.",
      };
    }

    const client = runtime.createClient(runtime.getPactUrl(chainId));
    const ceiling = await resolveCeiling(ctx.config?.autoGasCeiling, client, chainId);

    const result = await buildAndSignTransaction(ctx, definition, signers, client, ceiling);
    if (!result.ok) return result;

    return {
      ok: true,
      chainId,
      signed: result.signed,
      requestKey: result.derivedRequestKey,
      networkId: result.networkId,
      client,
    };
  } catch (e) {
    const error = describeThrown(e, "submit");
    return { ok: false, chainId: definition.config.chainId, error };
  }
}

/**
 * Invoke a hook if present, swallowing any throw — mirrors
 * `chain-simulate.ts`'s own `safeHook` exactly (not imported from there: the
 * two files stay independent, matching how `chain-simulate.ts` itself doesn't
 * export it either). An observability hook must never be able to break the
 * real build/sign work it's merely observing.
 */
function safeHook<Args extends unknown[]>(hook: ((...args: Args) => void) | undefined, ...args: Args): void {
  if (!hook) return;
  try {
    hook(...args);
  } catch {
    // Best-effort, deliberately silent — see this function's own doc.
  }
}

/**
 * One definition mid-flight through its chainId group in
 * {@link buildAndSignBatchForDelivery}: its resolved signers, kind-tagged by
 * gas mode below. `index` is the position in the ORIGINAL `definitions`
 * array passed to `buildAndSignBatchForDelivery`, not the position within
 * the group — every result is written back there.
 */
interface PendingLeg {
  index: number;
  definition: CodexTxDefinition;
  signers: CodexTxDefinition["signers"];
}

/**
 * One AUTO-gas definition, built (ceiling-limited, UNSIGNED) and ready for
 * the combined `simulateBatch` sentinel-gas probe — mirrors
 * `buildAndSignTransaction`'s own AUTO-gas branch exactly, up to (not
 * including) calibration.
 */
interface PreparedAutoLeg extends PendingLeg {
  kind: "auto";
  tx: IUnsignedCommand;
}

/**
 * One manual-gas definition, built at its OWN declared gas (no ceiling
 * override — manual gas is never recalibrated) and signed for real UP FRONT
 * — mirrors `buildAndSignTransaction`'s own manual-gas branch exactly. Its
 * REAL signature array rides along in the combined `simulateBatch` call as a
 * correctness-check-ONLY probe (the node call underneath runs
 * `signatureVerification: false` regardless, the same mode the per-leg
 * `dirtyRead` this replaces already used — see
 * docs/work/pythia-manual-gas-batching/design.md's "Found while verifying"
 * citation chain). `status === "success"` means `signed` IS the final
 * result; nothing is rebuilt or re-signed for a manual-gas leg.
 */
interface PreparedManualLeg extends PendingLeg {
  kind: "manual";
  tx: IUnsignedCommand;
  signed: unknown;
}

type PreparedLeg = PreparedAutoLeg | PreparedManualLeg;

/**
 * Derive the REQ-23 request key + networkId from an already-signed
 * artifact — the EXACT extraction `buildAndSignTransaction` already uses
 * (`signedAny.hash`, parsing `signedAny.cmd` for `networkId`), shared here
 * so `buildAndSignGroup`'s AUTO-gas (post-calibration sign) and manual-gas
 * (pre-batch sign) success branches don't each reimplement it — that would
 * make this the extraction's THIRD independent copy in this file.
 */
function deriveRequestKeyAndNetworkId(signed: unknown): {
  requestKey: string | null;
  networkId?: string;
} {
  const signedAny = signed as { hash?: unknown; cmd?: unknown };
  const requestKey = typeof signedAny.hash === "string" ? signedAny.hash : null;
  let networkId: string | undefined;
  try {
    const parsed = JSON.parse(
      typeof signedAny.cmd === "string" ? signedAny.cmd : "{}",
    ) as { networkId?: string };
    if (typeof parsed.networkId === "string") networkId = parsed.networkId;
  } catch {
    /* cmd not JSON-parseable — leave networkId undefined */
  }
  return { requestKey, networkId };
}

/**
 * One chainId group's worth of definitions — BOTH gas modes — built/signed
 * off ONE combined `client.simulateBatch` call instead of N sequential
 * per-leg node round trips (AUTO-gas: N `preflightRead` calls, unchanged
 * since `pythia-simulate-batch-gas`/0.37.4; manual-gas: N `dirtyRead` calls,
 * newly batched by this topic — see docs/work/pythia-manual-gas-batching/
 * design.md for why routing a manual-gas leg's correctness check through
 * `simulateBatch` instead of `dirtyRead` is a pure batching change, not a
 * semantic one: both run the node at the identical `preflight: false,
 * signatureVerification: false` mode, verified against the real SDK).
 * Writes every definition's outcome (by its original index) into `results`;
 * never throws, matching this file's F-002 "never throws" posture — any
 * unexpected per-definition throw is caught and converted to a
 * `BuildAndSignFailure` for THAT definition alone, never aborting its
 * siblings' already-computed results.
 *
 * `ctx.resolver` is expected to already be the per-call
 * {@link cachingResolver} wrapper `buildAndSignBatchForDelivery` constructs
 * once — this function never wraps it itself.
 */
async function buildAndSignGroup(
  chainId: string,
  indices: number[],
  definitions: CodexTxDefinition[],
  ctx: ExecutorCtx,
  results: Array<BuildAndSignResult | BuildAndSignFailure>,
  onLegBuilt?: (index: number) => void,
): Promise<void> {
  const { runtime, resolver } = ctx;

  // Resolve signers per definition first — a zero-signers definition fails
  // alone (same message `buildAndSignForDelivery` already uses) and is
  // excluded from this group's simulate batch, REGARDLESS of its gas mode:
  // this used to be an AUTO-gas-only check here, since a manual-gas
  // definition got it for free from the per-definition
  // `buildAndSignForDelivery` call this function's own caller no longer
  // makes for manual-gas legs.
  const pending: PendingLeg[] = [];
  for (const index of indices) {
    const definition = definitions[index];
    const signers = effectiveSigners(definition, runtime.namespace);
    if (signers.length === 0) {
      results[index] = {
        ok: false,
        chainId: definition.config.chainId,
        error: "At least one signer is required to build a codex transaction.",
      };
      continue;
    }
    pending.push({ index, definition, signers });
  }
  if (pending.length === 0) return;

  // ONE client, ONE ceiling for the whole group — the entire point of
  // batching is to stop resolving these per-definition.
  const client = runtime.createClient(runtime.getPactUrl(chainId));
  const ceiling = await resolveCeiling(ctx.config?.autoGasCeiling, client, chainId);

  if (!client.simulateBatch) {
    // Unreachable in practice — callers check capability first — but must
    // degrade to a clear per-leg failure rather than throw. Applies to
    // BOTH gas modes now: a manual-gas leg has no alternative mechanism to
    // fall back to any more either.
    for (const leg of pending) {
      results[leg.index] = {
        ok: false,
        chainId: leg.definition.config.chainId,
        error: "Pythia simulateBatch capability missing from the resolved client.",
      };
    }
    return;
  }

  // Build (+ sign, for manual-gas) each surviving definition's cmd. An
  // unexpected throw here (e.g. a runtime missing `gasMeta`, or a rejecting
  // manual-gas sign) fails that ONE definition alone.
  const built: PreparedLeg[] = [];
  for (const leg of pending) {
    try {
      if (leg.definition.config.autoGasLimit) {
        // Ceiling-limited, UNSIGNED — exactly `buildAndSignTransaction`'s
        // own AUTO-gas branch.
        const tx = buildTransaction(runtime, leg.definition, leg.signers, ceiling);
        built.push({ kind: "auto", ...leg, tx });
      } else {
        // The definition's OWN declared gas, no override — manual gas is
        // never recalibrated — then signed for real UP FRONT, since there
        // is nothing left to recalibrate after the simulate call either.
        const tx = buildTransaction(runtime, leg.definition, leg.signers, undefined);
        const signed = await signTransaction(runtime, resolver, leg.signers, tx);
        built.push({ kind: "manual", ...leg, tx, signed });
      }
    } catch (e) {
      results[leg.index] = {
        ok: false,
        chainId: leg.definition.config.chainId,
        error: describeThrown(e, "submit"),
      };
    }
  }
  if (built.length === 0) return;

  // ONE combined cmds array — AUTO-gas entries carry no signatures (a
  // sentinel, pre-signature gas probe, unchanged from before this topic);
  // manual-gas entries carry their REAL signature array (safe: the node
  // call underneath is `signatureVerification: false` regardless, the same
  // mode `dirtyRead` already used for this exact leg — see this function's
  // own doc comment).
  const cmds = built.map((leg) =>
    leg.kind === "auto"
      ? { cmd: leg.tx.cmd, hash: leg.tx.hash, sigs: [] as unknown[] }
      : {
          cmd: leg.tx.cmd,
          hash: leg.tx.hash,
          sigs: (leg.signed as { sigs?: unknown[] }).sigs ?? [],
        },
  );

  let simResults: Array<{ index: number; response?: DirtyReadResult; error?: string }>;
  try {
    simResults = await client.simulateBatch(chainId, cmds);
  } catch (e) {
    const error = describeThrown(e, "submit");
    for (const leg of built) {
      results[leg.index] = { ok: false, chainId: leg.definition.config.chainId, error };
    }
    return;
  }
  const byLocalIndex = new Map(simResults.map((r) => [r.index, r] as const));

  // Process each surviving leg by its position in `cmds`/`built` —
  // sequentially, so one leg's unexpected throw (e.g. the AUTO-gas re-sign
  // rejecting) is caught and converted to a failure for THAT leg alone
  // without disturbing its siblings' already-written results.
  for (let i = 0; i < built.length; i++) {
    const leg = built[i];
    try {
      const result = byLocalIndex.get(i);
      if (!result) {
        results[leg.index] = {
          ok: false,
          chainId: leg.definition.config.chainId,
          error: "Pythia simulate-batch returned no result for this leg.",
        };
        continue;
      }
      if (result.response === undefined) {
        results[leg.index] = {
          ok: false,
          chainId: leg.definition.config.chainId,
          error: result.error
            ? `Pythia simulate-batch dial failed: ${result.error}`
            : "Pythia simulate-batch returned no result for this leg.",
        };
        continue;
      }
      // Shared across BOTH kinds: a manual-gas leg's correctness check and
      // an AUTO-gas leg's sentinel-gas probe fail identically here, with
      // the EXACT SAME message `dirtyReadError` would already produce for
      // this raw result — a manual-gas leg's failure wording is therefore
      // unchanged from what its OLD per-leg `dirtyRead` would have said.
      if (result.response.result.status !== "success") {
        results[leg.index] = {
          ok: false,
          chainId: leg.definition.config.chainId,
          error: dirtyReadError(result.response.result),
          rawResult: result.response.result,
        };
        continue;
      }

      let signed: unknown;
      if (leg.kind === "auto") {
        // Adopted ONLY here, per the design's one correctness-critical
        // branch: `result.response.result.status === "success"`.
        const gasUsed = result.response.gas || 0;
        if (gasUsed > ceiling) {
          results[leg.index] = {
            ok: false,
            chainId: leg.definition.config.chainId,
            error: `Transaction needs ${gasUsed} gas, over the block limit of ${ceiling} — no gas setting can mine it. Reduce the transaction's size or complexity.`,
            rawResult: result.response.result,
            gasUsed,
          };
          continue;
        }

        // Calibrated via `calibrateBatchedAutoGas`, NOT `calibrateAutoGas`
        // — see its own doc comment for why this call site needs
        // `simIncludesSize: false`, unlike `buildAndSignTransaction`'s
        // genuinely-`preflightRead`-sourced single-leg branch.
        let tx = leg.tx;
        if (gasUsed > 0) {
          const calibrated = calibrateBatchedAutoGas(runtime, tx, gasUsed, leg.signers, ceiling);
          tx = buildTransaction(runtime, leg.definition, leg.signers, calibrated);
        }
        signed = await signTransaction(runtime, resolver, leg.signers, tx);
      } else {
        // Manual gas: nothing to recalibrate — the ALREADY-SIGNED artifact
        // from the prepare step above IS the final result.
        signed = leg.signed;
      }

      const { requestKey, networkId } = deriveRequestKeyAndNetworkId(signed);
      results[leg.index] = {
        ok: true,
        chainId: leg.definition.config.chainId,
        signed,
        requestKey,
        networkId,
        client,
      };
      // Only fire the hook when a request key was genuinely derivable —
      // `submitBatchViaPythia`'s own finalize loop treats `ok:true` with a
      // `null` requestKey identically to a build failure (releases the
      // claim, audits `submit_failed`), so `onLegBuilt` must agree: firing
      // it on a result this same package treats as a failure moments later
      // would contradict "built_at is never stamped for a leg whose build
      // failed" (review-found, see docs/work/khronoton-live-build-progress/
      // design.md). Now applied uniformly to BOTH gas modes, not just
      // AUTO-gas.
      if (requestKey) safeHook(onLegBuilt, leg.index);
    } catch (e) {
      results[leg.index] = {
        ok: false,
        chainId: leg.definition.config.chainId,
        error: describeThrown(e, "submit"),
      };
    }
  }
}

/**
 * Drop-in replacement for calling {@link buildAndSignForDelivery} once per
 * definition: returns one result per input `definitions` entry, in the SAME
 * order, in the exact same `BuildAndSignResult | BuildAndSignFailure` union.
 * EVERY definition — AUTO-gas and manual-gas alike — is grouped by
 * `definition.config.chainId` (in practice usually one group) and
 * build/sign off ONE combined `client.simulateBatch` call per group instead
 * of N sequential per-leg node round trips: AUTO-gas adopts/calibrates gas
 * from the sentinel-gas probe (unchanged since `pythia-simulate-batch-gas`,
 * 0.37.4); manual-gas rides its REAL, already-signed `{cmd, hash, sigs}`
 * through the SAME combined call purely as a correctness check, replacing
 * its own former per-leg `dirtyRead` (see
 * `docs/work/pythia-manual-gas-batching/design.md` — the two node-side
 * modes are byte-for-byte identical, so this is a batching-only change, not
 * a semantic one). A per-call keypair cache ({@link cachingResolver}) is
 * threaded through every signing call this makes, across both gas modes, so
 * a signer shared by many legs in one call is resolved at most once.
 *
 * Never throws (F-002): every per-definition failure — including an
 * unexpected throw anywhere in a definition's own build/sign work — is
 * converted to a `BuildAndSignFailure` for that definition alone.
 *
 * `onLegBuilt`, if provided, is called once per definition, synchronously,
 * the instant THAT definition's result is written as `{ ok: true, ... }` —
 * for BOTH gas modes — with `index` being that definition's position in the
 * INPUT `definitions` array (the same index `results[index]` uses). Never
 * called for a failed build, nor for an `ok: true` result whose request key
 * could not be derived. Swallows its own throw (see `safeHook`) — never lets
 * an observability hook break real build/sign work.
 */
export async function buildAndSignBatchForDelivery(
  definitions: CodexTxDefinition[],
  ctx: ExecutorCtx,
  onLegBuilt?: (index: number) => void,
): Promise<Array<BuildAndSignResult | BuildAndSignFailure>> {
  const results: Array<BuildAndSignResult | BuildAndSignFailure> = new Array(definitions.length);

  const indicesByChain = new Map<string, number[]>();
  for (let index = 0; index < definitions.length; index++) {
    const definition = definitions[index];
    const indices = indicesByChain.get(definition.config.chainId) ?? [];
    indices.push(index);
    indicesByChain.set(definition.config.chainId, indices);
  }

  // Scoped to EXACTLY ONE call — see `cachingResolver`'s own doc comment for
  // why this must never be hoisted to module scope or shared cross-call.
  const cachedResolver = cachingResolver(ctx.resolver);
  const groupCtx: ExecutorCtx = { ...ctx, resolver: cachedResolver };

  for (const [chainId, indices] of indicesByChain) {
    await buildAndSignGroup(chainId, indices, definitions, groupCtx, results, onLegBuilt);
  }

  return results;
}

/**
 * Whether the chain's resolved {@link ChainClient} supports Pythia's batch
 * delivery surface — both `openBatch` and `broadcast` must exist; a client
 * missing either is not treated as Pythia-capable for routing purposes (a
 * client offering only `broadcast`, or only `openBatch`, can't actually
 * complete either the small-batch or the large-batch path). Never throws:
 * client creation itself can't throw (per `createClient`'s contract
 * elsewhere in this codebase), and no network call is made here.
 */
export async function hasPythiaBatchCapability(
  ctx: ExecutorCtx,
  chainId: string,
): Promise<boolean> {
  const { runtime } = ctx;
  const client = runtime.createClient(runtime.getPactUrl(chainId));
  return typeof client.openBatch === "function" && typeof client.broadcast === "function";
}

/**
 * Whether the chain's resolved {@link ChainClient} supports Pythia's batched
 * gas-simulation surface (`simulateBatch`) — mirrors
 * `hasPythiaBatchCapability`'s own shape exactly. Never throws: client
 * creation itself can't throw (per `createClient`'s contract elsewhere in
 * this codebase), and no network call is made here.
 */
export async function hasPythiaSimulateCapability(
  ctx: ExecutorCtx,
  chainId: string,
): Promise<boolean> {
  const { runtime } = ctx;
  const client = runtime.createClient(runtime.getPactUrl(chainId));
  return typeof client.simulateBatch === "function";
}

async function runFire(
  ctx: ExecutorCtx,
  definition: CodexTxDefinition,
  signers: CodexTxDefinition["signers"],
): Promise<FireResult> {
  const { runtime } = ctx;
  const listenMs = ctx.config?.listenTimeoutMs ?? LISTEN_TIMEOUT_MS;
  const { chainId } = definition.config;
  const client = runtime.createClient(runtime.getPactUrl(chainId));
  const ceiling = await resolveCeiling(ctx.config?.autoGasCeiling, client, chainId);

  const outcome = await submitTransaction(ctx, definition, signers, client, ceiling);
  if (!outcome.ok) {
    return {
      ok: false,
      mode: "fire",
      chainId: outcome.chainId,
      error: outcome.error,
      rawResult: outcome.rawResult,
      terminalIntent: computeTerminalIntent(definition.scheduleKind, "fire", false),
    };
  }

  // Listen, but NEVER let a timeout/error throw the request key away — a tx
  // whose confirmation we couldn't observe may still be on-chain, so return a
  // failure that PRESERVES the key for recovery instead of recording it NULL.
  let result: ListenResult;
  try {
    result = await listenWithTimeout(
      client.listen,
      { requestKey: outcome.requestKey, chainId: outcome.chainId, networkId: outcome.networkId },
      listenMs,
    );
  } catch (listenErr) {
    return {
      ok: false,
      mode: "fire",
      chainId: outcome.chainId,
      requestKey: outcome.requestKey,
      error:
        listenErr instanceof Error
          ? listenErr.message
          : "Transaction confirmation could not be observed.",
      terminalIntent: computeTerminalIntent(definition.scheduleKind, "fire", false),
    };
  }

  if (result.result.status === "failure") {
    return {
      ok: false,
      mode: "fire",
      chainId: outcome.chainId,
      requestKey: result.reqKey || outcome.requestKey,
      error: result.result.error?.message || "Transaction failed on-chain.",
      rawResult: result.result,
      terminalIntent: computeTerminalIntent(definition.scheduleKind, "fire", false),
    };
  }

  return {
    ok: true,
    mode: "fire",
    chainId: outcome.chainId,
    requestKey: result.reqKey || outcome.requestKey,
    rawResult: result.result,
    terminalIntent: computeTerminalIntent(definition.scheduleKind, "fire", true),
  };
}

/**
 * `submit` builds, signs, pre-flights, and submits — exactly what `fire` does
 * up through the submit-with-504-recovery step — but NEVER calls `listen`.
 * Confirmation is a separate poll (Phase 3's driver), not this call's job.
 */
async function runSubmit(
  ctx: ExecutorCtx,
  definition: CodexTxDefinition,
  signers: CodexTxDefinition["signers"],
): Promise<SubmitResult> {
  const { runtime } = ctx;
  const { chainId } = definition.config;
  const client = runtime.createClient(runtime.getPactUrl(chainId));
  const ceiling = await resolveCeiling(ctx.config?.autoGasCeiling, client, chainId);

  const outcome = await submitTransaction(ctx, definition, signers, client, ceiling);
  if (!outcome.ok) {
    return {
      ok: false,
      mode: "submit",
      chainId: outcome.chainId,
      error: outcome.error,
      rawResult: outcome.rawResult,
    };
  }

  return {
    ok: true,
    mode: "submit",
    requestKey: outcome.requestKey,
    chainId: outcome.chainId,
    networkId: outcome.networkId,
  };
}

/**
 * Execute a codex transaction in `simulate` (sign + pre-submit read, NO
 * submit) or `fire` (pre-flight read → submit → listen) mode against the
 * injected {@link ExecutorCtx}. That pre-submit/pre-flight read is
 * `ChainClient.preflightRead` for an AUTO-gas transaction (accurate gas,
 * including the transaction-size charge) and plain `ChainClient.dirtyRead`
 * for a MANUAL-gas one (see the module doc above for why) — both modes
 * inherit whichever the definition's `autoGasLimit` selects.
 *
 * `fire` mode NEVER throws on chain/sign/decrypt failure (F-002): every failure
 * mode — pre-flight-read failure, sign-incompletion, submit error, listen
 * timeout, and resolver/decrypt rejection — returns a structured
 * `{ ok: false, error, terminalIntent }`. A one-time entry whose fire threw
 * would otherwise get no terminalIntent and re-fire on the next tick.
 *
 * `simulate` mode surfaces build errors (zero signers, gas-station with no
 * signing key) as throws to the caller, but converts chain-side pre-submit-
 * read failures into structured results.
 */
export function executeCodexTransaction(
  definition: CodexTxDefinition,
  mode: "simulate",
  ctx: ExecutorCtx,
): Promise<SimulateResult>;
export function executeCodexTransaction(
  definition: CodexTxDefinition,
  mode: "fire",
  ctx: ExecutorCtx,
): Promise<FireResult>;
export function executeCodexTransaction(
  definition: CodexTxDefinition,
  mode: "submit",
  ctx: ExecutorCtx,
): Promise<SubmitResult>;
export async function executeCodexTransaction(
  definition: CodexTxDefinition,
  mode: ExecutorMode,
  ctx: ExecutorCtx,
): Promise<ExecutorResult> {
  const { runtime } = ctx;

  if (mode === "simulate") {
    // Build-shape + gas-payer contract validation runs eagerly so callers see
    // contract violations (zero signers, gas-station with no signing key) as a
    // throw in simulate.
    const signers = effectiveSigners(definition, runtime.namespace);
    if (signers.length === 0) {
      throw new Error(
        "At least one signer is required to build a codex transaction.",
      );
    }
    return runSimulate(ctx, definition, signers);
  }

  if (mode === "submit") {
    // Submit NEVER throws, same F-002 guarantee `fire` has: it's a step
    // toward on-chain submission, not a dry-run like `simulate`, so it
    // inherits `fire`'s never-throws contract rather than `simulate`'s
    // surface-build-errors contract.
    try {
      const signers = effectiveSigners(definition, runtime.namespace);
      if (signers.length === 0) {
        throw new Error(
          "At least one signer is required to build a codex transaction.",
        );
      }
      return await runSubmit(ctx, definition, signers);
    } catch (e) {
      const error = describeThrown(e, "submit");
      return {
        ok: false,
        mode: "submit",
        chainId: definition.config.chainId,
        error,
      };
    }
  }

  // Fire NEVER throws (F-002): every failure — including a gas-station signer
  // contract violation — returns a structured result so a one-time entry's spent
  // attempt is recorded instead of silently re-firing on the next tick.
  try {
    const signers = effectiveSigners(definition, runtime.namespace);
    if (signers.length === 0) {
      throw new Error(
        "At least one signer is required to build a codex transaction.",
      );
    }
    return await runFire(ctx, definition, signers);
  } catch (e) {
    const error = describeThrown(e, "fire");
    return {
      ok: false,
      mode: "fire",
      chainId: definition.config.chainId,
      error,
      terminalIntent: computeTerminalIntent(definition.scheduleKind, "fire", false),
    };
  }
}

/** The outcome of {@link dirtyReadPlan} — never a throw on a chain-side read failure. */
export type DirtyReadPlanResult = { ok: true; data: unknown } | { ok: false; error: string };

/**
 * Execute a PURE on-chain read as an unsigned, zero-signer `ChainRuntime.dirtyRead`
 * — never through {@link executeCodexTransaction}'s simulate path, and never
 * `preflightRead`.
 *
 * Why this exists (see `docs/work/aqp-planners-talos-routing/design.md`): every
 * AQP step planner's "plan read" (e.g. `URH_FvtStalePresentUsers`,
 * `URHC_BuildEvictPlans`, a live `coin.get-balance` probe) used to go through
 * `executeCodexTransaction(leg, "simulate", ctx)`, inheriting the STEP's own
 * `autoGasLimit` config verbatim. Under AUTO gas, `runSimulate` calls
 * `client.preflightRead(tx)` — Kadena's `/local` preflight mode runs the FULL
 * submission pipeline, including the coin contract's `buy-gas`/`redeem-gas`,
 * which enforces `GAS_PAYER`'s payable-module whitelist even though nothing is
 * actually being submitted. A pure read has no business triggering a gas-buy
 * check at all; switching the step to MANUAL gas doesn't fix this properly
 * either — it happens to land on `dirtyRead` today only as a side effect of
 * `runSimulate`'s own AUTO/MANUAL branch, not because anything here actually
 * decided a read should never consult the gas station.
 *
 * Builds the bare minimum transaction — `Pact.builder.execution(pactCode)` +
 * `setMeta({chainId, gasLimit})` + `setNetworkId` + an `addData` loop over
 * `payload` — with NO signer, NO gas PAYER at all (mirrors `tx-size.ts`'s own
 * `estimateTxSize`, which already proves the SDK's builder accepts a
 * zero-signer `createTransaction()` for an unrelated purpose). `dirtyRead` never
 * runs `buy-gas`/`redeem-gas`, so a read built and executed this way can never
 * hit the payable-module gate, regardless of the caller's own gas mode.
 *
 * `gasLimit` IS still set, deliberately — a REAL review finding caught an
 * earlier version of this function omitting it entirely, which left
 * `@kadena/client`'s own bare builder default (2500) in place. A `dirtyRead`
 * buys no gas, so there's no COST to setting the limit generously high — but
 * Pact's local EXECUTION still enforces whatever limit the command carries,
 * measured failure: `"Gas limit \"2500\"exceeded: 40001"` on one of
 * Ouronet's own `URH_`-prefixed HEAVY-READ entrypoints (a real, routine
 * 80,000-270,000+ gas scan, nowhere near 2500).
 *
 * The default is {@link PLAN_READ_GAS_CEILING} — a FIXED constant, deliberately
 * NOT `resolveCeiling`'s live-`getBlockGasLimit`/`AUTO_GAS_CEILING` resolution
 * `simulate`/`fire`/`submit` use. A SECOND real review finding (see
 * docs/work/aqp-evict-scale-aware/design.md) caught an earlier version of
 * this function sharing that exact resolution with the mined-write path: a
 * `dirtyRead` is never mined, so bounding it by the BLOCK's own gas ceiling
 * was always a borrowed convenience with no real justification, and it broke
 * live — Ouronet's own heavy, user-count-scaling plan reads measured
 * 5,000,000-15,000,000+ gas on real vaults, well past the 2,000,000 block
 * ceiling, so a correctly-shaped plan read failed with "Gas limit exceeded"
 * despite costing nothing and never touching a block. The optional
 * `ceilingOverride` still lets a caller substitute a different figure (e.g.
 * a test, or a future cheaper-probe caller); omitted, this now NEVER
 * consults `ctx.config?.autoGasCeiling` or any live block-limit fetch at all
 * — those govern a MINED write's real budget, an unrelated concern a pure
 * read must stay decoupled from.
 */
export async function dirtyReadPlan(
  runtime: ChainRuntime,
  chainId: string,
  pactCode: string,
  payload: Record<string, unknown>,
  ceilingOverride?: number,
): Promise<DirtyReadPlanResult> {
  const client = runtime.createClient(runtime.getPactUrl(chainId));
  const gasLimit = ceilingOverride ?? PLAN_READ_GAS_CEILING;
  const builder = runtime.Pact.builder.execution(pactCode) as PactBuilder;
  builder.setMeta({ chainId, gasLimit }).setNetworkId(runtime.networkId);
  for (const [key, value] of Object.entries(payload)) {
    builder.addData(key, value);
  }
  const tx = builder.createTransaction();
  const read = await client.dirtyRead(tx);
  if (read.result.status === "failure") {
    return { ok: false, error: read.result.error?.message ?? "dirty read failed" };
  }
  return { ok: true, data: read.result.data };
}
