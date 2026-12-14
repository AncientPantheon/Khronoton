/**
 * unwrap-pact-int — the pure, recursive Pact `{"int": n}`-unwrapping walk
 * (`docs/work/scan-then-fan-builtins/design.md`'s `khronoton.dirty-read`
 * built-in: "the one generic, value-preserving transform safe for ANY
 * result shape — no domain-specific key renaming, since a generic built-in
 * can't know the callee's own key convention").
 *
 * Mirrors `planners/evict.ts`'s module-local `unwrapPactInt` helper's exact
 * acceptance rules for what counts as valid Pact integer encoding — a
 * single own `"int"` key whose value is either a JS number satisfying
 * `Number.isInteger` or a string matching `/^-?\d+$/` (Pact's own encoding
 * for integers too large for a JS safe integer) — but `unwrapPactJson` is a
 * value-preserving WALK, not a validator: an object shaped like `{"int":
 * ...}` that fails those rules (e.g. `{"int": 1.5}`) is left completely
 * unchanged rather than rejected, the same way `unwrapPactInt` would return
 * `null` for it. No DB, no chain client, no I/O — pure and dependency-free,
 * following `run-advance.ts`/`split-plan.ts`/`yields.ts`'s convention of
 * keeping types local to the module that owns them.
 */

/** True for a plain object whose OWN keys are exactly `["int"]` — the one
 *  shape `unwrapPactJson` considers for integer unwrapping before checking
 *  whether the `int` value itself is actually valid Pact int encoding. */
function isIntShape(value: unknown): value is { int: unknown } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value as Record<string, unknown>);
  return keys.length === 1 && keys[0] === "int";
}

/** The unwrapped number for a valid `int` payload, or `undefined` when the
 *  payload is not valid Pact integer encoding (mirrors `evict.ts`'s
 *  `unwrapPactInt`'s acceptance rules exactly). */
function unwrapIntValue(inner: unknown): number | undefined {
  if (typeof inner === "number" && Number.isInteger(inner)) return inner;
  if (typeof inner === "string" && /^-?\d+$/.test(inner)) return Number(inner);
  return undefined;
}

/**
 * Recursively walks `value`. A plain object matching Pact's integer
 * encoding (exactly one own key, `"int"`, with a valid payload) is replaced
 * by the unwrapped JS number. An array has `unwrapPactJson` applied to each
 * element, returning a new array in the same order. Any other plain object
 * has every own value recursively passed through `unwrapPactJson`, returning
 * a new object with the same keys — the object's own shape is never
 * renamed or altered, only its values. Every other value (`null`,
 * `undefined`, a bare number/string/boolean) passes through unchanged. The
 * input is never mutated — every container is rebuilt, not modified in
 * place.
 */
export function unwrapPactJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => unwrapPactJson(item));
  }
  if (isIntShape(value)) {
    const unwrapped = unwrapIntValue(value.int);
    if (unwrapped !== undefined) return unwrapped;
    return value;
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, unwrapPactJson(v)]),
    );
  }
  return value;
}
