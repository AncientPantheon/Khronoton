import { describe, it, expect } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { buildRawJsonEditorExtensions } from "./RawJsonCodeMirror.js";

/**
 * Plain `.ts` (not `.tsx`) — mirrors `PactCodeMirror.test.ts`'s own safe
 * boundary exactly: only the pure `buildRawJsonEditorExtensions` export is
 * exercised here, never the React component itself. The real CodeMirror
 * `EditorView` reads `window`/DOM as it initialises, so it cannot be
 * constructed under jsdom/Node.
 */

describe("buildRawJsonEditorExtensions", () => {
  it("includes EditorView.lineWrapping, so a ~1000-char pactCode line wraps instead of overflowing with no horizontal scrollbar", () => {
    const extensions = buildRawJsonEditorExtensions();
    expect(Array.isArray(extensions)).toBe(true);
    expect(extensions).toContain(EditorView.lineWrapping);
  });

  it("returns the JSON language support alongside line wrapping", () => {
    const extensions = buildRawJsonEditorExtensions();
    expect(extensions.length).toBeGreaterThanOrEqual(2);
  });

  it("is accepted by EditorState.create without throwing", () => {
    expect(() =>
      EditorState.create({
        doc: '{\n  "a": 1\n}',
        extensions: buildRawJsonEditorExtensions(),
      }),
    ).not.toThrow();
  });

  it("returns the SAME array reference across calls, so CodeMirror never sees an unnecessary reconfigure", () => {
    // Same precedent as `buildPactEditorExtensions`: `@uiw/react-codemirror`'s
    // useCodeMirror hook watches `extensions` BY REFERENCE and dispatches a
    // full StateEffect.reconfigure (discarding tokenizer state) whenever that
    // reference changes.
    expect(buildRawJsonEditorExtensions()).toBe(buildRawJsonEditorExtensions());
  });
});
