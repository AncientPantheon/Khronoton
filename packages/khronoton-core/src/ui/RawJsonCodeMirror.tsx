import type { ReactNode } from "react";
import type { Extension } from "@codemirror/state";
import CodeMirror from "@uiw/react-codemirror";
import { json } from "@codemirror/lang-json";
import { EditorView } from "@codemirror/view";
import { khronotonEditorTheme } from "./PactCodeMirror.js";

/**
 * The browser-only CodeMirror surface for the Raw JSON pane — the read-only
 * sibling of `PactCodeMirror.tsx`, kept in its own module for the exact same
 * reason: `@uiw/react-codemirror` touches `window`/DOM as its view
 * initialises, so it must only ever be reached via a dynamic `import()`
 * (`RawJsonViewer.tsx`'s own `lazy(...)` call), never statically imported
 * here or anywhere a server render or Node/jsdom module load could pull it.
 *
 * Reuses `khronotonEditorTheme` as-is (not a copy) so this pane matches the
 * Pact editor's exact dark-panel/gold-accent theme with zero drift risk.
 * `extensions` differs from `PactCodeMirror` in two ways: the standard
 * CodeMirror 6 JSON grammar (`@codemirror/lang-json`) in place of Pact's own
 * language support, and `EditorView.lineWrapping` — without it, a step's
 * ~1000-char pactCode string (one single JSON line) overflows horizontally
 * with no scrollbar and is silently cut off.
 *
 * `style={{ height: resolvedHeight }}` on the `<CodeMirror>` call (below) is
 * the other half of the fix, for a DIFFERENT symptom (no vertical scroll on
 * a real cronoton's 65+-line JSON). `@uiw/react-codemirror`'s `height` prop
 * alone only injects a THEME rule targeting the internal `.cm-editor` node
 * (`'&': { height }`, see its own `dimensionTheme.js`) — it never sets an
 * inline style on the actual wrapper `<div>` the library renders. Without an
 * inline height on that wrapper, the wrapper's own height is `auto`, and per
 * CSS, a percentage height (`.cm-editor { height: 100% }`) resolves to
 * `auto` against a non-definite-height ancestor — so `.cm-editor` grows to
 * fit the ENTIRE document instead of being bounded, and `RawJsonViewer`'s
 * `overflow: "hidden"` wrapper then clips the overflow instead of scrolling
 * it. `style` is not in the library's excluded-props list, so it passes
 * straight through to that wrapper div, giving it the definite height the
 * percentage math needs. A short Pact snippet never grows large enough to
 * expose this; a full cronoton's raw JSON always does.
 */

const JSON_BASIC_SETUP = {
  lineNumbers: true,
  foldGutter: false,
  closeBrackets: false,
  autocompletion: false,
  highlightActiveLine: false,
};

/**
 * Built ONCE at module load, same reasoning (and same reconfigure-avoidance
 * precedent) as `PactCodeMirror.tsx`'s `PACT_EDITOR_EXTENSIONS`: stateless,
 * so one stable module-level array avoids an unnecessary
 * `StateEffect.reconfigure` on every render. Kept behind a function
 * (`buildRawJsonEditorExtensions`) rather than a bare export so
 * `RawJsonCodeMirror.test.ts` has a call-site seam to exercise without
 * rendering the React component or touching the DOM.
 */
const RAW_JSON_EXTENSIONS: Extension[] = [json(), EditorView.lineWrapping];

export function buildRawJsonEditorExtensions(): Extension[] {
  return RAW_JSON_EXTENSIONS;
}

export interface RawJsonCodeMirrorProps {
  value: string;
  /** Pixel height (number) or any CSS height (e.g. "100%" to fill a flex parent). */
  height: number | string;
}

export default function RawJsonCodeMirror({ value, height }: RawJsonCodeMirrorProps): ReactNode {
  const resolvedHeight = typeof height === "number" ? `${height}px` : height;
  return (
    <CodeMirror
      value={value}
      height={resolvedHeight}
      style={{ height: resolvedHeight }}
      theme={khronotonEditorTheme}
      extensions={buildRawJsonEditorExtensions()}
      basicSetup={JSON_BASIC_SETUP}
      editable={false}
      readOnly
    />
  );
}
