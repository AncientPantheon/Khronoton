# Raw JSON pane — vertical scroll + line wrapping — Design

Handoff: `Z:\StoaChain\_hub\AncientHoldings\docs\work\chained-cronoton-edit\khronoton-agent-handoff-server-resolver.md`
§5b item 5. Follow-on to `docs/work/chained-builder-result-pane-and-json-gutter/design.md`
(0.25.0), which gave the read-only Raw JSON pane its CodeMirror line-number gutter but
introduced these two regressions.

## The bugs

1. **No vertical scroll.** A real cronoton's raw JSON (`OuroMinterStageTwoV2`) is well over
   65 lines; the pane is cut off near the viewport bottom with no way to see the rest.
2. **No line wrapping.** A step's `pactCode` string is one ~1000-char JSON line that overflows
   horizontally with no scrollbar — silently cut off.

## Root cause (confirmed by reading `node_modules/@uiw/react-codemirror`'s own source, not
guessed)

`RawJsonCodeMirror.tsx` passed only `height={resolvedHeight}` to `<CodeMirror>`. That prop
only injects a THEME rule (`EditorView.theme({'&': {height}})`, see the library's
`theme/dimensionTheme.js`) targeting the internal `.cm-editor` node — it never sets an inline
style on the wrapper `<div>` the library itself renders (`esm/index.js`'s `_excluded` prop
list omits `style`, confirming `style` is the library's own intended escape hatch, not a
workaround). Without an inline height, that wrapper's own height is `auto`; per CSS, a
percentage height (`.cm-editor { height: 100% }`) resolves to `auto` against a non-definite
ancestor, so `.cm-editor` grows to fit the WHOLE document instead of being bounded — and
`RawJsonViewer.tsx`'s `overflow: "hidden"` wrapper then clips that overflow instead of
scrolling it. A short Pact-code snippet never grows large enough to expose this; a full
cronoton's raw JSON always does. (`PactCodeMirror.tsx` has the same latent gap — out of scope
here since it was never reported as a visible bug, flagged as a backlog note.)

Separately, no extension anywhere set `EditorView.lineWrapping` — plain CodeMirror 6 default
is no-wrap, hence the silently-cut-off long `pactCode` line.

## Fix

In `src/ui/RawJsonCodeMirror.tsx`:
- `style={{ height: resolvedHeight }}` added alongside the existing `height={resolvedHeight}`
  prop — gives the library's own wrapper `<div>` the definite height its percentage-height
  `.cm-editor` theme rule needs to resolve against, so CodeMirror's own internal
  `.cm-scroller` (already `overflow: auto` in CodeMirror's base theme) engages correctly
  instead of growing unbounded.
- `extensions` now built via a new exported `buildRawJsonEditorExtensions()` — `[json(),
  EditorView.lineWrapping]` — mirroring `PactCodeMirror.tsx`'s existing
  `buildPactEditorExtensions()` precedent exactly (stable module-level array, so
  `@uiw/react-codemirror`'s by-reference watch on `extensions` never forces an unnecessary
  `StateEffect.reconfigure`, and the function gives `RawJsonCodeMirror.test.ts` a call-site
  seam without rendering the real component under jsdom).

`RawJsonViewer.tsx` and `PactCodeMirror.tsx` are unchanged — the fix is entirely inside the
lazy-loaded `RawJsonCodeMirror.tsx` module, never touching the SSR-safe fallback `<pre>` path.

## Test coverage

`RawJsonCodeMirror.test.ts` (new, plain `.ts`, same jsdom-safe boundary as
`PactCodeMirror.test.ts`): asserts `buildRawJsonEditorExtensions()` contains
`EditorView.lineWrapping`, is accepted by a headless `EditorState.create`, and returns a
stable reference across calls. The `style`/`resolvedHeight` half of the fix (bug #1, the more
severe symptom) has no direct test — CodeMirror can't be mounted/measured under jsdom at all
(the documented constraint this whole module's docblock already states), so this is the same
reachable-boundary tradeoff the rest of this pane's test suite already accepts.

## Deferred (explicitly marked optional in the handoff, not implemented here)

Rendering a `pactCode` string's escaped `\n` as real line breaks inside the Raw JSON pane
(nice-to-have, secondary) — left for a future pass if requested.
