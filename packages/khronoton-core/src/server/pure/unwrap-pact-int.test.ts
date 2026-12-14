/**
 * unwrap-pact-int — the pure, recursive `{"int": n}` unwrapper
 * (`docs/work/scan-then-fan-builtins/design.md`'s `khronoton.dirty-read`
 * built-in needs a generic, value-preserving transform safe for any result
 * shape). One `it` per behavior the plan's T1 "done when" enumerates: a
 * bare int, Pact's big-int string form, a non-integer payload left
 * completely unchanged, a sibling `{"decimal": ...}` shape never
 * misinterpreted as an int, array/nested recursion, pass-through terminals,
 * and non-mutation of the input.
 */
import { describe, it, expect } from "vitest";

import { unwrapPactJson } from "./unwrap-pact-int.js";

describe("unwrapPactJson — a bare {\"int\": n} unwraps to the JS number", () => {
  it('{"int": 3} returns 3', () => {
    expect(unwrapPactJson({ int: 3 })).toBe(3);
  });
});

describe("unwrapPactJson — Pact's stringified big-int form unwraps via Number(...)", () => {
  it('{"int": "12345678901234567890"} returns Number("12345678901234567890")', () => {
    expect(unwrapPactJson({ int: "12345678901234567890" })).toBe(
      Number("12345678901234567890"),
    );
  });
});

describe("unwrapPactJson — a non-integer {\"int\": ...} payload is never valid Pact int encoding", () => {
  it('{"int": 1.5} is left completely unchanged and does not throw', () => {
    const input = { int: 1.5 };
    let result: unknown;
    expect(() => {
      result = unwrapPactJson(input);
    }).not.toThrow();
    expect(result).toEqual(input);
  });
});

describe("unwrapPactJson — a sibling shape like {\"decimal\": ...} is never misinterpreted as an int", () => {
  it('{"decimal": "1.114"} is left unchanged, still a string, never converted to a JS number', () => {
    const result = unwrapPactJson({ decimal: "1.114" }) as Record<string, unknown>;
    expect(result).toEqual({ decimal: "1.114" });
    expect(result.decimal).toBe("1.114");
  });
});

describe("unwrapPactJson — array recursion", () => {
  it("only int-shaped entries in a mixed array are unwrapped, same order, same length", () => {
    const result = unwrapPactJson([{ int: 1 }, "x", { int: 2 }]);
    expect(result).toEqual([1, "x", 2]);
  });
});

describe("unwrapPactJson — nested recursion through objects and arrays", () => {
  it('every {"int": n} at any depth is unwrapped', () => {
    const result = unwrapPactJson({ a: { int: 1 }, b: [{ int: 2 }, "x"] });
    expect(result).toEqual({ a: 1, b: [2, "x"] });
  });
});

describe("unwrapPactJson — terminal values pass through unchanged", () => {
  it("null passes through unchanged", () => {
    expect(unwrapPactJson(null)).toBe(null);
  });

  it("undefined passes through unchanged", () => {
    expect(unwrapPactJson(undefined)).toBe(undefined);
  });

  it("a bare number passes through unchanged", () => {
    expect(unwrapPactJson(42)).toBe(42);
  });

  it("a bare string passes through unchanged", () => {
    expect(unwrapPactJson("hello")).toBe("hello");
  });
});

describe("unwrapPactJson — never mutates its input", () => {
  it("the original nested literal's {\"int\":...} objects are still intact after the call", () => {
    const original = { a: { int: 1 }, b: [{ int: 2 }, "x"] };
    const snapshot = JSON.parse(JSON.stringify(original));
    unwrapPactJson(original);
    expect(original).toEqual(snapshot);
    expect(original.a).toEqual({ int: 1 });
    expect(original.b[0]).toEqual({ int: 2 });
  });
});
