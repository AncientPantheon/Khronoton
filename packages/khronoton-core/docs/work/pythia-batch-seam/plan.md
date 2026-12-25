## Wave 1
- [x] T1: Add the `PythiaBatchStatus` type and five new optional `ChainClient` methods
      (`broadcast?`, `openBatch?`, `appendToBatch?`, `finalizeBatch?`, `getBatchStatus?`) to
      `src/server/seams.ts`, inserted in the `ChainClient` interface immediately after
      `pollRequestKeys?(...)` and before `submit(...)`. Signatures exactly:
      `broadcast?(cmds: unknown[], referenceTags?: Array<string | null | undefined>): Promise<void>`,
      `openBatch?(chainId?: string): Promise<{ batchId: string; chainId: string }>`,
      `appendToBatch?(batchId: string, cmds: unknown[], referenceTags?: Array<string | null | undefined>): Promise<void>`,
      `finalizeBatch?(batchId: string, totalExpected: number): Promise<{ total: number }>`,
      `getBatchStatus?(batchId: string): Promise<PythiaBatchStatus>`.
      `PythiaBatchStatus` is `{ batchId: string; chainId: string; total: number; finalized: boolean;
      queued: number; placed: number; mined: number; expiredUndelivered: Array<{ index: number;
      referenceTag?: string }> }`. Also barrel-export `PythiaBatchStatus` as a type from
      `src/server/index.ts`'s existing `export type { ... DirtyReadResult, ListenResult,
      ChainClient, Statement, AuditEvent } from "./seams.js"` block (add it to that same list).
      Done when: `npx tsc --noEmit` passes with zero errors; every existing `ChainClient`-shaped
      mock object across the current test suite (e.g. in `src/server/runs-driver.test.ts`,
      `src/server/executor.test.ts`) still typechecks with no edits, since all five new members
      are optional; a new `src/server/seams.test.ts` constructs one object literal satisfying
      `PythiaBatchStatus` with every field populated (including a non-empty `expiredUndelivered`
      entry with and without `referenceTag`) and asserts it compiles and is assignable to the
      type (e.g. via a typed `const x: PythiaBatchStatus = {...}` plus a trivial runtime
      assertion on one field, so the test fails if a future edit silently changes the shape).
  - files: `src/server/seams.ts`, `src/server/index.ts`, `src/server/seams.test.ts`
- [x] T2: Create `src/blockchain/pythia.ts` with three pure, directly-exported pieces: a
      `PythiaReferenceTagError extends Error` class; `validateReferenceTags(cmds: unknown[],
      referenceTags: Array<string | null | undefined> | undefined): void`, which does nothing
      when `referenceTags` is `undefined`, does nothing when every element is a `string`, `null`,
      or `undefined` AND `referenceTags.length === cmds.length`, and otherwise throws
      `PythiaReferenceTagError` with a message naming the offending index and its actual
      `typeof`/value (or the length mismatch); and `chunkPairs<T>(cmds: T[], referenceTags:
      Array<string | null | undefined> | undefined, chunkSize: number): Array<{ cmds: T[];
      referenceTags: Array<string | null | undefined> | undefined }>`, which splits `cmds` into
      consecutive groups of at most `chunkSize` (the final group may be smaller), and — only when
      `referenceTags` is NOT `undefined` — splits it into matching same-length, same-position
      groups; when `referenceTags` is `undefined`, every returned chunk's `referenceTags` is also
      `undefined` (never `[]`). Write `src/blockchain/pythia.test.ts` covering: (a)
      `validateReferenceTags` passes silently for an all-strings array, for an array mixing
      strings with `null`/`undefined`, and when `referenceTags` is omitted entirely; (b) it
      throws `PythiaReferenceTagError` for a number, for a boolean, and for a plain object at some
      index, and separately for a `referenceTags.length` that doesn't equal `cmds.length`; (c)
      `chunkPairs` with `cmds.length <= chunkSize` returns exactly one chunk containing everything;
      (d) `chunkPairs` with 2500 cmds and `chunkSize=1000` returns three chunks of sizes
      `[1000, 1000, 500]`, and when `referenceTags` is provided, each chunk's `referenceTags`
      slice lines up positionally with that chunk's `cmds` slice (spot-check a tag value at a
      specific global index lands in the correct chunk at the correct local index); (e) with
      `referenceTags` omitted (`undefined`), every chunk's `referenceTags` field is `undefined`,
      not `[]`. Done when: `npx vitest run src/blockchain/pythia.test.ts` passes with every case
      in (a)-(e) present as a separate `it(...)`.
  - files: `src/blockchain/pythia.ts`, `src/blockchain/pythia.test.ts`
- [x] T3: Wire the new `"./blockchain/pythia"` subpath into the package's build/export surface,
      matching the existing `"./blockchain/stoachain"` entry exactly: add an entry to
      `package.json`'s `"exports"` map — `"./blockchain/pythia": { "types":
      "./dist/blockchain/pythia.d.ts", "import": "./dist/blockchain/pythia.js", "require":
      "./dist/blockchain/pythia.js" }` (same three-condition shape as the `stoachain` entry at
      `package.json:42-45`) — and add `"blockchain/pythia": "src/blockchain/pythia.ts"` to the
      entry map object in `tsup.config.ts` (same object that currently has `"blockchain/
      stoachain": "src/blockchain/stoachain.ts"` per `tsup.config.ts:16`). This task only wires
      the two config files and does NOT itself require `src/blockchain/pythia.ts` to exist yet
      (T2, same wave, creates it independently) — the real build-success confirmation that the
      wiring works end-to-end is T4's own done-when (`npm run build`), which runs after both
      this task and T2 have landed. Done when: `grep -q '"./blockchain/pythia"' package.json`
      and `grep -q '"blockchain/pythia"' tsup.config.ts` both succeed, and each new entry's shape
      (the three conditions; the `src/blockchain/pythia.ts` path) matches the `stoachain` entry's
      shape exactly, verified by inspection against `package.json:42-45` / `tsup.config.ts:16`.
  - files: `package.json`, `tsup.config.ts`
## Wave 2 (depends on Wave 1)
- [x] T4: In `src/blockchain/pythia.ts`, add `export interface PythiaConfig { baseUrl: string;
      apiKey: string; chunkSize?: number }` and `export function withPythiaBatching(runtime:
      ChainRuntime, config: PythiaConfig): ChainRuntime` (import `ChainRuntime`, `ChainClient`,
      `PythiaBatchStatus` as types from `../server/index.js`, matching how
      `src/blockchain/stoachain.ts:1` imports `ChainClient, ChainRuntime, ListenResult` from
      `"../server/index.js"`). `withPythiaBatching` returns a new object spreading every field of
      `runtime`, overriding only `createClient`: the override calls `runtime.createClient(url)`
      to get the real client, then returns an object spreading that real client's own fields
      (so `submit`/`listen`/`dirtyRead`/etc. pass through byte-identical) plus five new methods,
      each using global `fetch` (no injected fetch parameter, matching
      `src/blockchain/stoachain.ts`'s own `getBlockGasLimit`'s precedent of calling `fetch`
      directly) with header `"x-pythia-key": config.apiKey` on every call:
      `broadcast(cmds, referenceTags)` calls `validateReferenceTags(cmds, referenceTags)`
      BEFORE any fetch, then `POST ${config.baseUrl}/stoachain/broadcast` with JSON body
      `{ cmds, referenceTags }` (omit `referenceTags` from the body when `undefined`), throwing
      an `Error` whose message includes the response status and parsed/raw error body on any
      non-2xx or network failure, resolving `void` on success;
      `openBatch(chainId)` calls `POST ${config.baseUrl}/stoachain/batch` with body `{ chainId }`
      (omitted when `chainId` is `undefined`), parses and returns `{ batchId, chainId }` from the
      JSON response on 2xx, throws the same way on failure;
      `appendToBatch(batchId, cmds, referenceTags)` calls `validateReferenceTags(cmds,
      referenceTags)` BEFORE any fetch, then uses `chunkPairs(cmds, referenceTags, config.chunkSize
      ?? 1000)` and issues one `POST ${config.baseUrl}/stoachain/batch/${batchId}/append`
      sequentially per chunk (not concurrently) with body `{ cmds, referenceTags }` per chunk
      (omitting `referenceTags` from a chunk's body when that chunk's `referenceTags` is
      `undefined`), stopping and throwing immediately on the first chunk that fails (does not
      attempt remaining chunks), resolving `void` only once every chunk has succeeded;
      `finalizeBatch(batchId, totalExpected)` calls `POST
      ${config.baseUrl}/stoachain/batch/${batchId}/finalize` with body `{ totalExpected }`,
      returns `{ total }` parsed from the response on 2xx, throws on failure;
      `getBatchStatus(batchId)` calls `GET ${config.baseUrl}/stoachain/batch/${batchId}` with the
      `x-pythia-key` header (same as every other call), parses and returns the full
      `PythiaBatchStatus` shape from the JSON response on 2xx, throws on failure. Extend
      `src/blockchain/pythia.test.ts` with: a stub `ChainRuntime` whose `createClient` returns an
      object with a marker `submit`/`listen` pair, asserting `withPythiaBatching(stub,
      cfg).createClient(url).submit`/`.listen` are the SAME functions (pass-through, unchanged);
      `vi.stubGlobal("fetch", ...)` tests (matching `src/blockchain/stoachain.test.ts`'s own
      `getBlockGasLimit` mocking precedent) for: `broadcast` sends the right URL/method/header/
      body and resolves on a 2xx mock, and rejects (surfacing the mocked error body) on a mocked
      401; `broadcast` with an invalid `referenceTags` array throws `PythiaReferenceTagError`
      and the stubbed `fetch` is asserted never called; `openBatch` sends the right request and
      parses `{batchId, chainId}`; `appendToBatch` with 2500 cmds and `chunkSize: 1000` results
      in exactly 3 stubbed `fetch` calls each with <=1000 cmds in its body, all three to the same
      `batchId` URL; `appendToBatch` whose stubbed `fetch` fails on the 2nd of 3 chunks rejects
      the whole call and the stub records exactly 2 calls (never attempts the 3rd); `finalizeBatch`
      sends the right request and parses `{total}`; `getBatchStatus` sends a GET with the
      `x-pythia-key` header and parses every field of the handoff's documented shape including a
      non-empty `expiredUndelivered` entry. Done when: `npx vitest run
      src/blockchain/pythia.test.ts` passes with every case above present; `npx tsc --noEmit`
      passes; `npx vitest run` (full suite) passes with zero regressions; `npm run build` succeeds.
  - files: `src/blockchain/pythia.ts`, `src/blockchain/pythia.test.ts`
