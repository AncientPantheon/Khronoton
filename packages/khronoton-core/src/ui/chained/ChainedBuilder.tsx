/**
 * ChainedBuilder — the full-page multi-step cronoton builder, laid out as a
 * CENTERED, WIDTH-CAPPED FILMSTRIP: a fixed step rail on the left, then up to
 * `fit` panes side by side — Pact code / Result / Fields / Raw JSON — each a
 * toggle chip (shown/hidden), never more than the measured width can hold, so
 * there is NO horizontal scroll at any width. Adding a pane past capacity
 * drops the oldest; the whole rail+panes block is measured via a
 * `ResizeObserver` and capped + centred so the void on an ultrawide splits
 * evenly instead of all trailing on the right. "Result" (added post-0.24.0)
 * holds the dry-run `SimPanel` output and the executed-run `RunHistory`
 * block — both used to render as unbounded blocks appended below the whole
 * filmstrip, which could blow out the page's height on a long chain; now
 * they're bounded + internally scrollable INSIDE this pane, subject to the
 * exact same fit/eviction math as any other pane (see `ensurePaneVisible`,
 * which forces it on screen the moment Simulate is CLICKED — not after it
 * resolves — the same way a manual toggle-click would; a streaming run's
 * live progress needs the pane visible for its whole duration, not only
 * revealed once there's nothing left to report progress on).
 *
 * The Pact pane and the Fields pane both reflect the SELECTED step (the
 * rail's selection). The Fields pane is itself split into two tabs — "Step
 * config" (default, the dominant per-step surface) and "Whole cronoton"
 * (name / description / schedule / trigger-only), the latter flashing amber
 * until a name is entered. The Pact editor flex-fills its pane's height (no
 * fixed pixel height, no clip, no vertical scroll) — see `PactCodeEditor`'s
 * `fill` prop; its ancestor chain MUST stay bounded (see that component's own
 * doc for the exact chain) and this component itself must be mounted with a
 * bounded height (see `ChainedBuilderProps` usage note below) or it collapses.
 *
 * Commit routing: exactly ONE `single` step + no variant → `adapter.commit`
 * (a plain single cronoton, the "Step 0" case); otherwise → `adapter.commitChain`.
 * Whole-chain dry-run → `adapter.simulateChain`, or, when the injected
 * adapter provides it, the STREAMING `adapter.simulateChainStream` instead —
 * same final result either way, but the latter reports live per-step AND
 * per-leg progress while it runs (see `handleSimulate`'s own doc for why
 * per-leg matters: a single planner step fanning out into many legs, e.g.
 * 172 signed `/local` round trips, is the real freeze a per-step-only
 * signal would miss). EDIT mode (`editId` set)
 * overrides all of this: Save always goes through `adapter.updateChain`
 * with the chain shape, regardless of step count or variant — the existing
 * row was created through the chain store, so an edit must update through
 * the same store regardless of how few steps it currently has.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";

import type {
  ChainCommitBody,
  ChainSimulateHooks,
  ChainSimulateView,
  CodexSignerDescriptor,
  CommitBody,
} from "../../handlers/index.js";
import { useKhronotonAdapter, useKhronotonConfig } from "../../provider/context.js";
import type { ServerResolverOption } from "../../provider/context.js";
import type { KhronotonAdapter } from "../../provider/adapter.js";
import { runGated } from "../../provider/runGated.js";
import type { CodexCronotonRunLegRow, CodexCronotonRunRow } from "../../server/index.js";
import { canMutate, type Access } from "../access.js";
import { LegStatusBadge } from "../badges.js";
import { ExplorerLink } from "../explorer.js";
import { RawJsonViewer } from "../RawJsonViewer.js";
import { builderToCommit, makeEmptyBuilderState, type BuilderState } from "../builder-state.js";
import { errorMessage } from "../confirm-flows.js";
import {
  appendStep,
  canCommitChain,
  chainedBuilderToCommit,
  clearVariantIfOrphaned,
  earlierYields,
  isSingleStepChain,
  jsonToChainedBuilderState,
  makeEmptyChainedBuilderState,
  makeEmptyStepState,
  moveStep,
  removeStep,
  replaceStep,
  selectedAfterMove,
  stepLabel,
  type ChainedBuilderState,
  type StepState,
} from "../chained-builder-state.js";
import { ScheduleStep } from "../builder/ScheduleStep.js";
import { useLiveGasFloor } from "../builder/live-gas-floor.js";
import { StepRail, VARIANT_SELECTION } from "./StepRail.js";
import { StepWorkspace } from "./StepWorkspace.js";
import { formatStepResult } from "./step-result-text.js";

export const DEFAULT_CHAINED_BUILDER_ROBOTS = "noindex,nofollow";

// ── Dry-run breakdown (one row per step / the single-tx variant) ──────────────
function SimRow({
  title,
  ok,
  gasUsed,
  detail,
  error,
  resultLine,
}: {
  title: string;
  ok: boolean;
  gasUsed?: number;
  detail?: string;
  error?: string;
  /** The deterministic, structured-yield-derived result line (formatStepResult). */
  resultLine?: string;
}): ReactNode {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "baseline",
        gap: 8,
        flexWrap: "wrap",
        padding: "6px 8px",
        borderRadius: "var(--khr-radius)",
        background: "var(--khr-inset)",
        borderLeft: `3px solid ${ok ? "var(--khr-success)" : "var(--khr-error)"}`,
      }}
    >
      <span style={{ fontWeight: 600, fontSize: 12, minWidth: 120 }}>{title}</span>
      <span style={{ fontSize: 11, color: ok ? "var(--khr-success)" : "var(--khr-error)" }}>
        {ok ? "✓ ok" : "✗ failed"}
      </span>
      {typeof gasUsed === "number" && (
        <span style={{ fontSize: 11, color: "var(--khr-text-dim)" }}>gas {gasUsed}</span>
      )}
      {detail && <span style={{ fontSize: 11, color: "var(--khr-text-dim)" }}>{detail}</span>}
      {error && (
        <span style={{ fontSize: 11, color: "var(--khr-error)", flexBasis: "100%", fontFamily: "var(--khr-mono-font)" }}>
          {error}
        </span>
      )}
      {resultLine && (
        <span
          style={{
            fontSize: 11,
            color: "var(--khr-text-dim)",
            flexBasis: "100%",
            fontFamily: "var(--khr-mono-font)",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
          }}
          title="Deterministic result line (formatStepResult) — rendered from the structured yield"
        >
          {resultLine}
        </span>
      )}
    </div>
  );
}

function SimPanel({ sim, cronotonName }: { sim: ChainSimulateView; cronotonName: string }): ReactNode {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: sim.ok ? "var(--khr-success)" : "var(--khr-error)" }}>
          Dry run: {sim.ok ? "chain OK" : "chain failed"}
        </span>
        <span style={{ fontSize: 11, color: "var(--khr-text-dim)" }}>
          {sim.steps.filter((s) => s.ok).length}/{sim.steps.length} steps ok · signed /local (true mode)
        </span>
      </div>
      {sim.error && (
        <div style={{ fontSize: 11, color: "var(--khr-error)", fontFamily: "var(--khr-mono-font)" }}>{sim.error}</div>
      )}
      {sim.singleTx && (
        <SimRow
          title="Step 0 · single-tx"
          ok={sim.singleTx.ok}
          gasUsed={sim.singleTx.gasUsed}
          detail={
            sim.singleTx.fits
              ? "fits the ceiling"
              : sim.singleTx.hardFailure
                ? "would error at fire time"
                : "would not be used"
          }
          error={sim.singleTx.error}
        />
      )}
      {sim.steps.map((s) => (
        <SimRow
          key={s.stepIndex}
          title={`Step ${s.stepIndex + 1} · ${s.mode}`}
          ok={s.ok}
          gasUsed={s.gasUsed}
          detail={
            typeof s.plannedCount === "number" ? `${s.plannedCount} leg${s.plannedCount === 1 ? "" : "s"}` : ""
          }
          error={s.error}
          resultLine={formatStepResult({
            cronotonName,
            stepIndex: s.stepIndex,
            totalSteps: sim.steps.length,
            ok: s.ok,
            yieldAs: s.yieldAs,
            yielded: s.yielded,
            error: s.error,
          })}
        />
      ))}
    </div>
  );
}

// ── Run history (edit mode only) — real EXECUTED-run observability, distinct
// from `SimPanel` above (a DRY-RUN preview). Rendered inside the "result"
// pane (see the `panes` array + the `p.key === "result"` branch below),
// ALONGSIDE `SimPanel` — both used to render as unbounded blocks appended
// below the whole pane filmstrip, which could blow out the page's height on
// a long chain (see docs/work/chained-builder-result-pane-and-json-gutter/
// design.md); now both are bounded + internally scrollable inside one pane,
// fully subject to the SAME `panes`/`fit`/PANE_MIN/PANE_MAX/eviction math as
// every other pane, not exempt from it. See also
// docs/work/chained-run-history/design.md for `RunHistory` itself.
function groupLegsByStep(legs: CodexCronotonRunLegRow[]): Map<number, CodexCronotonRunLegRow[]> {
  const groups = new Map<number, CodexCronotonRunLegRow[]>();
  for (const l of legs) {
    const group = groups.get(l.step_index) ?? [];
    group.push(l);
    groups.set(l.step_index, group);
  }
  return groups;
}

function RunHistory({
  id,
  cronotonName,
  steps,
  adapter,
}: {
  id: string;
  cronotonName: string;
  steps: StepState[];
  adapter: Pick<KhronotonAdapter, "listRuns" | "listRunLegs">;
}): ReactNode {
  const config = useKhronotonConfig();
  const [runs, setRuns] = useState<CodexCronotonRunRow[] | null>(null);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [legs, setLegs] = useState<CodexCronotonRunLegRow[] | null>(null);
  const [yields, setYields] = useState<Record<string, unknown>>({});
  const [legsError, setLegsError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setRuns(null);
    setRunsError(null);
    adapter.listRuns!(id).then(
      (view) => {
        if (cancelled) return;
        setRuns(view.runs);
        setSelectedRunId(view.runs[0]?.id ?? null);
      },
      (error) => {
        if (!cancelled) setRunsError(errorMessage(error));
      },
    );
    return () => {
      cancelled = true;
    };
    // `adapter`/`id` are stable for the lifetime of a mounted edit session —
    // intentionally NOT re-run on `steps` changing (an in-progress form edit
    // must never silently re-fetch run history out from under the operator).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adapter, id]);

  useEffect(() => {
    if (!selectedRunId) {
      setLegs(null);
      setYields({});
      return;
    }
    let cancelled = false;
    setLegsError(null);
    adapter.listRunLegs!(id, selectedRunId).then(
      (view) => {
        if (cancelled) return;
        setLegs(view.legs);
        setYields(view.yields);
      },
      (error) => {
        if (!cancelled) setLegsError(errorMessage(error));
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adapter, id, selectedRunId]);

  if (runsError) {
    return (
      <div style={panel}>
        <div style={colTitle}>Run history</div>
        <p style={{ fontSize: 12, color: "var(--khr-error)" }}>{runsError}</p>
      </div>
    );
  }
  if (!runs) {
    return (
      <div style={panel}>
        <div style={colTitle}>Run history</div>
        <p style={{ fontSize: 12, color: "var(--khr-text-dim)" }}>Loading run history…</p>
      </div>
    );
  }
  if (runs.length === 0) {
    return (
      <div style={panel}>
        <div style={colTitle}>Run history</div>
        <p style={{ fontSize: 12, color: "var(--khr-text-dim)" }}>No runs yet.</p>
      </div>
    );
  }

  const selectedRun = runs.find((r) => r.id === selectedRunId) ?? null;
  const groups = legs ? groupLegsByStep(legs) : new Map<number, CodexCronotonRunLegRow[]>();
  // The step indexes to render: every index this run has REACHED (0..the run's
  // own `step_index`, inclusive — the barrier it's currently working, or the
  // last one it reached if terminal), unioned with any index that genuinely
  // has leg rows (defensive). A step past the barrier has no data yet and is
  // deliberately NOT rendered as "0 legs" — that would misrepresent "not
  // reached" as "reached and planned nothing."
  const stepIndexes = new Set<number>();
  if (selectedRun) {
    for (let i = 0; i <= selectedRun.step_index && i < steps.length; i += 1) stepIndexes.add(i);
  }
  for (const key of groups.keys()) stepIndexes.add(key);
  const sortedStepIndexes = Array.from(stepIndexes).sort((a, b) => a - b);

  return (
    <div style={panel}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginBottom: 10, flexWrap: "wrap" }}>
        <div style={colTitle}>Run history</div>
        <select
          aria-label="Select run"
          value={selectedRunId ?? ""}
          onChange={(e) => setSelectedRunId(e.target.value)}
          style={{ ...field, width: "auto" }}
        >
          {runs.map((r) => (
            <option key={r.id} value={r.id}>
              {r.started_at} · {r.status}
            </option>
          ))}
        </select>
      </div>
      {legsError && (
        <p style={{ fontSize: 11, color: "var(--khr-error)" }}>{legsError}</p>
      )}
      {legs && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {sortedStepIndexes.map((stepIndex) => {
            const stepLegs = groups.get(stepIndex) ?? [];
            const step = steps[stepIndex];
            const isPlanner = step?.mode === "planner";
            // `stepIndex === selectedRun.step_index` is the CURRENT barrier —
            // the step this run is (or was, if terminal) actively working.
            // Zero legs there is ambiguous by itself: it's the healthy
            // "planner decided nothing was owed, barrier cleared" case ONLY
            // once the run is genuinely past it (an EARLIER index) or the
            // whole run succeeded on this exact step; it's a REAL failure
            // when the run terminalized `failed` at this exact step before a
            // single leg was ever written (`runs-driver.ts`'s
            // `handleReplanStep` catches a plan-time throw with
            // `stepHasAnyLegs === false` and calls `handleFailRun` — leaving
            // this step with no legs and no error_message to show, since
            // there is no leg row to carry one). A review finding caught an
            // earlier version of this file treating ALL three cases
            // identically ("(nothing to do)" + a fabricated `ok: true`
            // result sentence even on the step that aborted the run) —
            // exactly the "which step stopped it and WHY" question this
            // whole feature exists to answer, answered wrong.
            const isCurrentBarrier = selectedRun !== null && stepIndex === selectedRun.step_index;
            const stepFailedWithNoLegs =
              stepLegs.length === 0 && isCurrentBarrier && selectedRun?.status === "failed";
            const stepDoneWithNoLegs =
              stepLegs.length === 0 && (!isCurrentBarrier || selectedRun?.status === "succeeded");
            const allConfirmed =
              !stepFailedWithNoLegs &&
              (stepDoneWithNoLegs || (stepLegs.length > 0 && stepLegs.every((l) => l.status === "confirmed")));
            const resultLine =
              step?.yieldAs && allConfirmed
                ? formatStepResult({
                    cronotonName,
                    stepIndex,
                    totalSteps: steps.length,
                    ok: true,
                    yieldAs: step.yieldAs,
                    yielded: yields[step.yieldAs],
                  })
                : undefined;
            // The zero-legs annotation: exactly one of these three is ever
            // true for a given step, so they're mutually exclusive branches,
            // not independent conditions that could both render.
            const zeroLegsNote = stepLegs.length === 0
              ? stepFailedWithNoLegs
                ? "run failed before this step planned any legs"
                : stepDoneWithNoLegs
                  ? "nothing to do"
                  : "not yet planned"
              : null;
            return (
              <div key={stepIndex} data-testid={`run-history-step-${stepIndex}`}>
                <div
                  style={{
                    fontSize: 11,
                    fontWeight: 600,
                    color: stepFailedWithNoLegs ? "var(--khr-error)" : "var(--khr-text-dim)",
                    marginBottom: 4,
                  }}
                >
                  Step {stepIndex + 1}/{steps.length}
                  {isPlanner && stepLegs.length > 0 && (
                    <span> · {stepLegs.length} leg{stepLegs.length === 1 ? "" : "s"} planned</span>
                  )}
                  {zeroLegsNote && <span> · {zeroLegsNote}</span>}
                </div>
                {stepLegs.length === 0 ? null : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    {stepLegs.map((l) => (
                      <div key={l.id} style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
                        <LegStatusBadge status={l.status} />
                        {l.request_key && (
                          <ExplorerLink requestKey={l.request_key} base={config.explorerBase} />
                        )}
                        {l.error_message && (
                          <span
                            style={{
                              fontSize: 11,
                              color: "var(--khr-error)",
                              fontFamily: "var(--khr-mono-font)",
                            }}
                          >
                            {l.error_message}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {resultLine && (
                  <p
                    style={{
                      fontSize: 11,
                      color: "var(--khr-text-dim)",
                      fontFamily: "var(--khr-mono-font)",
                      marginTop: 4,
                    }}
                  >
                    {resultLine}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Mount contract: `<ChainedBuilder>` renders `height: 100%` and expects its
 * parent to be BOUNDED (a fixed height, or `calc(100vh - <chrome>)`, etc.) —
 * it flex-fills whatever height it's given rather than growing the page, so
 * an unbounded ancestor (e.g. `height: auto` all the way up) collapses it to
 * zero. The reference preview harness uses
 * `#root { height: calc(100vh - 40px); overflow: hidden }`.
 */
export interface ChainedBuilderProps {
  access: Access;
  onDone?: (id?: string) => void;
  robots?: string;
  /**
   * Present → EDIT mode: Save calls `adapter.updateChain(editId, …)` in place
   * (never `adapter.commit`/`adapter.commitChain`) and `onDone` is called with
   * this id, not whatever the response echoes. Absent → create (unchanged).
   * Mirrors the single-tx `Builder`'s own `editId` contract.
   */
  editId?: string;
  /**
   * The existing cronoton, as the SAME document shape `chainedBuilderToCommit`
   * emits — read ONCE at mount to seed the builder (via the same Raw-JSON
   * import logic the in-builder "Paste / import" affordance uses), ignored on
   * any subsequent prop change. A host that needs to switch edit targets on an
   * already-mounted instance should `key={editId}` the element to force a
   * remount, rather than relying on this prop being reactive — re-seeding on
   * every render where the host happens to pass a fresh (even if logically
   * identical) object reference would silently discard in-progress edits.
   * Only meaningful alongside `editId`; a parse failure renders a clear error
   * instead of a blank editable form.
   */
  initialDocument?: ChainCommitBody;
  /**
   * Per-pane width cap in pixels — above this a pane just wastes width on a
   * wide monitor, so it caps + the whole workspace centres instead. Default
   * `600`. Clamped to never be less than the resolved `paneMinWidth` (a
   * misconfigured `paneMaxWidth < paneMinWidth` clamps to `paneMinWidth`
   * rather than inverting the width cap).
   */
  paneMaxWidth?: number;
  /**
   * Below this a pane is too cramped, so "Fit: Auto" renders fewer panes
   * side by side. Default `360`. Feeds `autoFit` directly — a larger value
   * lowers the automatic pane count at any given width.
   */
  paneMinWidth?: number;
  /** Left rail column width in pixels (actions + gate + step rail). Default `210`. */
  railWidth?: number;
  /**
   * Registry-driven server-resolver options for the "Server resolver"
   * select — mirrors `BuilderHeader`'s own `serverResolverOptions` prop
   * (the single-tx builder's internal header subcomponent; `Builder` itself
   * does not currently thread such a prop through, so this is a NEW
   * top-level capability for `ChainedBuilder`, not parity with an existing
   * one). Falls back to `useKhronotonConfig().serverResolverOptions` when
   * omitted, same fallback precedent `BuilderHeader` already uses. The base
   * "None (ordinary cronoton)" option is always added by this component
   * itself (any `value: ""` entry in this list is filtered out, not
   * duplicated) — a host does not need to remember to include it.
   */
  serverResolverOptions?: ServerResolverOption[];
}

const field: CSSProperties = {
  width: "100%",
  background: "var(--khr-inset)",
  border: "1px solid var(--khr-border)",
  color: "var(--khr-text)",
  borderRadius: "var(--khr-radius)",
  padding: "6px 8px",
  fontSize: 12,
  outline: "none",
};
const panel: CSSProperties = {
  border: "1px solid var(--khr-border)",
  borderRadius: "var(--khr-radius-lg)",
  background: "var(--khr-panel)",
  padding: 14,
};
const colTitle: CSSProperties = {
  fontSize: 11,
  textTransform: "uppercase",
  letterSpacing: "0.06em",
  color: "var(--khr-accent)",
  marginBottom: 8,
  fontWeight: 600,
};
// One filmstrip pane = a FULL page width that scroll-snaps into place. It is a
// plain column (cards inside carry the borders), so a pane can hold one card
// (Pact / Raw) or two (Fields = whole-cronoton + per-step).
const paneStyle: CSSProperties = {
  minWidth: 0,
  minHeight: 0,
  overflow: "hidden", // the pane fills; its single card scrolls internally if needed
  display: "flex",
  flexDirection: "column",
  gap: 12,
};

/**
 * `JSON.stringify` has no depth cap of its own — a pathologically deep (but
 * otherwise valid) hand-typed raw-JSON payload/planner-params value can
 * overflow the call stack (see the 0.19.1 fix for `codeText`, the read-only
 * preview's own prior instance of exactly this). Shared by `codeText` AND
 * the edit-mode dirty check below, so there's one try/catch, not two.
 *
 * `pretty` defaults to `false` (compact) — the dirty check's own two
 * comparison values (`baselineDocJson`/`commitBodyJson`) MUST stay on the
 * SAME side of this default, since the check is a plain string-equality
 * test: pretty-printing only one of them would make every comparison read
 * as "dirty" even when nothing actually changed. Only `codeText` (the
 * read-only preview a human actually looks at) passes `pretty: true` — see
 * that call site's own comment for why this parameter exists at all (a
 * regression this file already shipped once).
 */
function safeStringifyOrNull(value: unknown, pretty = false): string | null {
  try {
    return pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
  } catch {
    return null;
  }
}

export function ChainedBuilder({
  access,
  onDone,
  robots = DEFAULT_CHAINED_BUILDER_ROBOTS,
  editId,
  initialDocument,
  paneMaxWidth = 600,
  paneMinWidth = 360,
  railWidth = 210,
  serverResolverOptions,
}: ChainedBuilderProps): ReactNode {
  const adapter = useKhronotonAdapter();
  const config = useKhronotonConfig();
  const liveFloorAnu = useLiveGasFloor();

  // Edit-mode seed: computed ONCE at mount (never re-run on a later prop
  // change — see `initialDocument`'s own doc comment for why), reusing the
  // SAME Raw-JSON import logic the in-builder "Paste / import" affordance
  // uses, so an existing cronoton's document round-trips through the exact
  // same parser a pasted document would. All three results (seeded state,
  // any load error, the dirty-check baseline) come from ONE parse, not three.
  const [{ initialState, loadError, baselineDocJson }] = useState<{
    initialState: ChainedBuilderState;
    loadError: string | null;
    baselineDocJson: string | null;
  }>(() => {
    if (!initialDocument) {
      return { initialState: makeEmptyChainedBuilderState(), loadError: null, baselineDocJson: null };
    }
    const result = jsonToChainedBuilderState(JSON.stringify(initialDocument));
    if (!result.ok) {
      return { initialState: makeEmptyChainedBuilderState(), loadError: result.error, baselineDocJson: null };
    }
    // The baseline is derived from the ROUND-TRIPPED state, never the raw
    // `initialDocument` text — `jsonToChainedBuilderState` is deliberately
    // LENIENT (e.g. a missing `description` defaults to `""`) and
    // `chainedBuilderToCommit` always emits some fields the source document
    // may have omitted (e.g. an explicit `payload: {}` on a single-mode
    // step). Diffing against the raw prop would flag a freshly-loaded,
    // UNTOUCHED cronoton as "dirty" purely from this round-trip
    // normalization, not from anything the operator actually changed.
    return {
      initialState: result.state,
      loadError: null,
      baselineDocJson: safeStringifyOrNull(chainedBuilderToCommit(result.state)),
    };
  });
  const [state, setState] = useState<ChainedBuilderState>(initialState);
  const [selected, setSelected] = useState<number>(0);
  const [signers, setSigners] = useState<CodexSignerDescriptor[]>([]);
  const [committing, setCommitting] = useState(false);
  const [sim, setSim] = useState<ChainSimulateView | null>(null);
  const [simulating, setSimulating] = useState(false);
  // Live progress while a STREAMING dry run (`adapter.simulateChainStream`)
  // is in flight — `legDone`/`legTotal` are present ONLY while the current
  // step is a planner mid-fan-out (cleared by every `onStepStart`, so a
  // later `mode:'single'` step never inherits a stale leg counter from an
  // earlier planner step). `null` whenever no streaming run is in flight
  // (including the whole non-streaming `simulateChain` fallback path, which
  // never touches this at all).
  const [simProgress, setSimProgress] = useState<{
    stepIndex: number;
    stepTotal: number;
    legDone?: number;
    legTotal?: number;
  } | null>(null);

  // Raw JSON pane's unlock/paste/import affordance (the pane itself stays
  // read-only — this is a separate, explicit "load a new state" flow).
  const [importOpen, setImportOpen] = useState(false);
  const [importDraft, setImportDraft] = useState("");
  const [importError, setImportError] = useState<string | null>(null);

  // ── Panes / columns ──────────────────────────────────────────────────────────
  // The three panes (Pact / Fields / Raw JSON) are ALWAYS present; `fit` only
  // changes how many show side-by-side. Each pane has a MAX width (PANE_MAX) so
  // it stays a readable column on an ultrawide instead of stretching — the whole
  // workspace caps at `fit × PANE_MAX` and centres. "Auto" picks the most panes
  // that clear PANE_MIN for the measured column width; 1/2/3 force it.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [fitMode, setFitMode] = useState<"auto" | 1 | 2 | 3>("auto");
  const [rootWidth, setRootWidth] = useState(0);
  // Which panes are on screen. We never render more than `fit`, so there is NO
  // horizontal scroll — the pager toggles which panes occupy the slots.
  //
  // Default: the selected step's code + its fields — EXCEPT in edit mode
  // when the adapter supports the read-only run-history tier (`listRuns`/
  // `listRunLegs`, both optional), where "result" (the Run History block,
  // see the `panes` array below) replaces "pact" as the second default pane.
  // This preserves the 0.24.0 behavior an operator opening an existing
  // cronoton always saw — Run History rendered unconditionally, no click
  // required — while keeping the default pane COUNT at 2, same as create
  // mode, rather than seeding 3 panes and immediately relying on the
  // fit-capacity slice below to silently drop one of them.
  const [visiblePanes, setVisiblePanes] = useState<string[]>(() =>
    Boolean(editId) && adapter.listRuns && adapter.listRunLegs ? ["result", "fields"] : ["pact", "fields"],
  );
  // The Fields pane is split into two top-level tabs so the step config (default,
  // dominant) isn't crowded by the whole-cronoton config (name / schedule).
  const [fieldsTab, setFieldsTab] = useState<"step" | "whole">("step");
  // Whole-cronoton Name / Description share ONE field (a sub-toggle) to save height.
  const [wholeField, setWholeField] = useState<"name" | "description">("name");

  const panes = useMemo(
    () => [
      { key: "pact", label: "Pact code" },
      // Between Pact code and Fields, per the handoff: the dry-run preview
      // (SimPanel) and the real executed-run history (RunHistory) used to
      // render as unbounded full-width blocks APPENDED below the whole pane
      // filmstrip — on a long chain (13+ steps) either block could be taller
      // than the viewport, dragging the whole page into one giant scroll
      // instead of scrolling inside its own box. Now a pane like any other:
      // bounded by the SAME `paneStyle` box every pane already uses, with its
      // own internal scroll (see the `p.key === "result"` branch below).
      { key: "result", label: "Result" },
      { key: "fields", label: "Fields" },
      { key: "raw", label: "Raw JSON" },
    ],
    [],
  );

  // Measure the FULL builder width (stable — independent of the capped body
  // below) so "Auto" picks the pane count and the body can cap + centre as one
  // block without the cap feeding back into the pane count.
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => setRootWidth(entries[0]?.contentRect.width ?? el.clientWidth));
    ro.observe(el);
    setRootWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const GAP = 14;
  const RAIL = railWidth; // left column (actions + gate + step rail) width — integrator-settable, default 210
  const PANE_MIN = paneMinWidth; // below this a pane is too cramped → fewer panes — integrator-settable, default 360
  // Integrator-settable, default 600 — NOT separately clamped against PANE_MIN
  // here: `paneW`'s own outer `Math.max(PANE_MIN, …)` below already fully
  // absorbs a misconfigured `paneMaxWidth < paneMinWidth` (it rescues the
  // result up to PANE_MIN regardless of what PANE_MAX resolves to), so a
  // second clamp on PANE_MAX itself would be dead weight with no observable
  // effect of its own — confirmed by hand-tracing every call site; PANE_MAX
  // is consumed nowhere else.
  const PANE_MAX = paneMaxWidth;
  // Width the panes may use once the rail is taken out, measured from the FULL
  // builder — so capping the body below never feeds back into the pane count.
  const availPanes = Math.max(0, rootWidth - RAIL - GAP);
  const autoFit = Math.max(
    1,
    Math.min(panes.length, Math.floor((availPanes + GAP) / (PANE_MIN + GAP)) || 1),
  );
  // `fit` = how many panes the width can HOLD (the capacity the Fit control caps).
  const fit = Math.min(panes.length, fitMode === "auto" ? autoFit : fitMode);
  // The panes actually rendered: the toggled-on ones, capped at the capacity (so
  // the strip never overflows → no horizontal scroll). The pager drops the oldest.
  const renderedPanes = panes.filter((p) => visiblePanes.includes(p.key)).slice(-fit);
  const shown = Math.max(1, renderedPanes.length);
  // Size the panes to how many are ACTUALLY shown (not the capacity), capped at
  // PANE_MAX — so 2 visible panes get the full width each, not a third's share.
  const rawShare = Math.floor((availPanes - (shown - 1) * GAP) / shown);
  const preferredPaneW = Math.max(PANE_MIN, Math.min(PANE_MAX, rawShare || PANE_MAX));
  // PANE_MIN is a PREFERENCE ("don't show a pane narrower than this"), not a
  // guarantee — `autoFit` is what's supposed to pick a `shown` count small
  // enough that PANE_MIN actually fits, but that assumption breaks the moment
  // an integrator passes a `paneMinWidth` larger than the measured available
  // width (or forces more panes via the Fit control than the width can really
  // hold). Rescuing a too-tight width UP to the preference would overflow —
  // the pane's own `flex: 0 0 ${paneW}px` never shrinks — so the preference
  // must NEVER win over `rawShare` (the actual per-pane share of the measured
  // width), including when `rawShare` is zero or negative (essentially no
  // room at all: clamps down to 0, an invisible-but-non-overflowing pane,
  // rather than falling back to the preference). This is the one invariant
  // this component cannot relax at ANY prop value: `railWidth`/`paneMinWidth`
  // can make a pane unusably narrow, but never wider than what's measured.
  //
  // One thing this does NOT (and cannot) fix: `railWidth` itself is not
  // clamped against the measured total width, so a `railWidth` that ALONE
  // exceeds the mount's own width still overflows regardless of `paneW` — a
  // deliberately out-of-scope misconfiguration (asking for a rail wider than
  // the whole app), not a "pane sizing" bug this prop's own contract covers.
  const paneW = Math.min(preferredPaneW, Math.max(0, rawShare));
  const workspaceMaxWidth = shown * paneW + (shown - 1) * GAP;
  // The whole block (rail + gap + workspace) caps here and CENTRES, so the void
  // on an ultrawide splits evenly left/right instead of all trailing on the right.
  const bodyMaxWidth = RAIL + GAP + workspaceMaxWidth;
  // The Whole-cronoton tab flashes while nothing identifies the cronoton yet, so
  // the operator knows to fill it in even though the default view is Step config.
  const wholeIncomplete = state.name.trim().length === 0;

  // Pager: toggle a pane on/off. Adding one past the `fit` cap drops the oldest,
  // so at most `fit` render and the strip stays scroll-free. Never empties.
  //
  // While an import is open, "raw" is PINNED — never one of the dropped-oldest
  // panes — because the entire import UI (textarea, draft, Capture/Cancel, any
  // inline error) only renders inside the `p.key === "raw"` branch below; were
  // it evicted mid-edit by clicking some OTHER pane's chip, the whole thing
  // would unmount with zero on-screen trace that anything was pending (the
  // state itself survives, but there's no way to see or Cancel it until "Raw
  // JSON" is toggled back on). Evict the next-oldest NON-"raw" pane(s) instead;
  // if there's no room left once "raw" is excluded, the newly-toggled pane
  // simply doesn't fit yet (same as any other fit-capacity miss).
  // The shared "add `key`, evict-the-oldest-if-over-capacity" mechanics —
  // factored out of `togglePane` so `ensurePaneVisible` (below) can force a
  // pane on screen the SAME way a manual toggle-click would, without
  // duplicating the "raw" pin-while-importing exception.
  const addPaneEvictingOldest = useCallback(
    (cur: string[], key: string): string[] => {
      if (cur.includes(key)) return cur;
      const next = [...cur, key];
      if (next.length <= fit) return next;
      if (importOpen && next.includes("raw")) {
        const toDrop = next.length - fit;
        const dropped = new Set<string>();
        for (const k of next) {
          if (dropped.size >= toDrop) break;
          if (k !== "raw") dropped.add(k);
        }
        return next.filter((k) => !dropped.has(k));
      }
      return next.slice(next.length - fit);
    },
    [fit, importOpen],
  );

  const togglePane = useCallback(
    (key: string) =>
      setVisiblePanes((cur) => {
        if (cur.includes(key)) return cur.length > 1 ? cur.filter((k) => k !== key) : cur;
        return addPaneEvictingOldest(cur, key);
      }),
    [addPaneEvictingOldest],
  );

  // Forces `key` on screen (e.g. "result" right after a successful Simulate)
  // — a no-op if it's already visible, otherwise the exact same add/evict
  // mechanics a manual toggle-click on that pane's own chip would run.
  const ensurePaneVisible = useCallback(
    (key: string) => setVisiblePanes((cur) => addPaneEvictingOldest(cur, key)),
    [addPaneEvictingOldest],
  );

  // Signer descriptors (once) — the Gas Payer + Signatures pickers read them.
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const v = await adapter.signers();
        if (active && v.ok) setSigners(v.signers);
      } catch {
        /* optional */
      }
    })();
    return () => {
      active = false;
    };
  }, [adapter]);

  const isEdit = Boolean(editId);
  // An editId without a document yet (the host's own fetch still in flight,
  // if it mounts eagerly rather than waiting) stays gated — the alternative
  // is a confusingly blank CREATE-shaped form rendered under an "edit" label.
  // A document that failed to parse (`loadError`) stays gated too, with a
  // DISTINCT message below — never treated the same as "still loading."
  const editReady = !isEdit || (Boolean(initialDocument) && loadError === null);

  // The commit-routing predicate + the single-cronoton body it routes to, both
  // needed up front: `codeText` (below) must preview whichever shape
  // `handleCommit` will actually send, not always the chain shape. Edit mode
  // ALWAYS uses the chain shape via `updateChain` regardless of this
  // predicate — the existing row was created through the chain store (it has
  // rows in `codex_cronoton_steps` already), so routing an edit through the
  // single-tx `adapter.commit`/`edit` would target the wrong store entirely.
  const isSingleCronoton = isSingleStepChain(state);
  // What `codeText` (the Raw JSON preview) and the header title should
  // actually DISPLAY as — NOT the same as the raw `isSingleCronoton`
  // predicate. In edit mode Save always sends the chain shape via
  // `updateChain` regardless of step count (see `handleCommit`'s own `isEdit`
  // branch, which never consults `isSingleCronoton`), so the preview/title
  // must stay pinned to the chain shape in edit mode too — otherwise an
  // operator editing a chain down to one step would be SHOWN a plain
  // single-cronoton preview while a different (chain-shaped) document is
  // what actually gets persisted on Save.
  const previewAsSingle = !isEdit && isSingleCronoton;

  const singleCronotonBody = useCallback((): CommitBody => {
    const step = state.steps[0];
    const synthetic: BuilderState = {
      ...makeEmptyBuilderState(),
      name: state.name,
      description: state.description,
      pactCode: step.pactCode,
      config: step.config,
      payload: step.payload,
      gasPayer: step.gasPayer,
      signers: step.signers,
      schedule: state.schedule,
      externalFireable: state.externalFireable,
      serverResolver: state.serverResolver,
    };
    return builderToCommit(synthetic);
  }, [state]);

  // `commitBody` already maps every step through `stepStateToStepInput` once;
  // `canCommitChain` reuses that mapping (`commitBody.steps`) instead of
  // re-deriving it independently, so the per-step pipeline runs once per
  // keystroke, not twice. `codeText` mirrors `handleCommit`'s own routing: a
  // single-step chain with no variant commits via `singleCronotonBody()` (a
  // plain `CommitBody`), not the chain shape, so the Raw JSON pane matches.
  const commitBody = useMemo(() => chainedBuilderToCommit(state), [state]);
  const gate = useMemo(() => canCommitChain(state, commitBody.steps), [state, commitBody]);
  // `JSON.stringify` recurses once per nesting level, with no depth cap of
  // its own — a pathologically deep (but otherwise perfectly valid) raw-mode
  // payload or planner-params value, typed directly into the existing
  // Payload/Planner-params raw-JSON textareas (stored as plain text with no
  // serialize step of its own, so nothing rejects it on the way in), can
  // overflow the call stack right here on every render. Unlike
  // `jsonToChainedBuilderState`'s own internal re-serialize (guarded, since a
  // deep IMPORT target is rejected with a clean parse error before ever
  // reaching state), this live preview has no earlier guarded call to lean
  // on — it must guard itself, or the whole component crashes on render
  // instead of the Raw JSON pane merely failing to preview.
  const codeText = useMemo(() => {
    // `pretty: true` — a human reads this pane; the original (0.19.1-era)
    // implementation pretty-printed it, but that was silently LOST when
    // this call was factored into the shared `safeStringifyOrNull` helper
    // during 0.21.0's edit-mode work (every test asserting on this pane's
    // content used a substring/regex match, and `@testing-library`'s
    // default text matching normalizes whitespace — including newlines —
    // before comparing, so the regression passed every existing test
    // undetected; only the hub's own live usage surfaced it).
    const text = safeStringifyOrNull(previewAsSingle ? singleCronotonBody() : commitBody, true);
    return text ?? "Could not render the Raw JSON preview: value is too deeply nested to serialize.";
  }, [commitBody, previewAsSingle, singleCronotonBody]);
  // Edit-mode dirty check: the CHAIN shape (never the single-cronoton shape —
  // Save always diffs/sends the chain body regardless of `isSingleCronoton`)
  // against the baseline captured once at mount. A stringify failure on
  // EITHER side is treated as dirty ("can't prove it's clean" must never
  // silently disable Save; only "can prove it's clean" may).
  const commitBodyJson = useMemo(() => safeStringifyOrNull(commitBody), [commitBody]);
  const isDirty = baselineDocJson === null || commitBodyJson === null || commitBodyJson !== baselineDocJson;

  // The primary action's label/enable state — "Save changes" only enables
  // once the commit gate passes AND the state has actually diverged from the
  // loaded baseline (requirement: a strong, explicit Save, never implicitly
  // armed on a no-op "edit"). `editReady` gates it too, defensively — the
  // button is never rendered at all while `!editReady` (see the top-level
  // return below), but keeping it in the disabled expression costs nothing
  // and avoids a future refactor accidentally exposing it early.
  const primaryLabel = committing
    ? isEdit
      ? "Saving…"
      : "Creating…"
    : isEdit
      ? "Save changes"
      : isSingleCronoton
        ? "Create cronoton"
        : "Create chained cronoton";
  const primaryDisabled =
    committing || !canMutate(access) || !gate.ok || (isEdit && (!editReady || !isDirty));
  // Styling mirrors `primaryDisabled` (so the button visually reflects the
  // dirty check too) ONLY in edit mode — the CREATE path's styling formula
  // is left untouched byte-for-byte (`gate.ok` alone for colors; the
  // `canMutate`-omitting `committing || !gate.ok` for cursor is a harmless
  // pre-existing quirk this change does not touch), since create must behave
  // identically whether or not this feature exists.
  const primaryLooksEnabled = isEdit ? !primaryDisabled : gate.ok;
  const primaryCursorEnabled = isEdit ? !primaryDisabled : !(committing || !gate.ok);

  // ── Mutations ────────────────────────────────────────────────────────────────
  const patchStep = useCallback(
    (index: number, next: StepState) =>
      setState((s) => ({ ...s, steps: replaceStep(s.steps, index, next) })),
    [],
  );
  const patchVariant = useCallback(
    (next: StepState) => setState((s) => ({ ...s, singleTxVariant: next })),
    [],
  );
  const addStep = useCallback(() => {
    setState((s) => ({ ...s, steps: appendStep(s.steps) }));
    setSelected(state.steps.length); // select the new last step
  }, [state.steps.length]);
  const onRemove = useCallback(
    (index: number) => {
      // Shrinking back to 1 step hides the rail's variant row (and with it the
      // only control that can disable the variant) — clear an orphaned variant
      // here, same as `onToggleVariant(false)` does when unchecked explicitly.
      const nextLength = removeStep(state.steps, index).length;
      setState((s) => {
        const steps = removeStep(s.steps, index);
        return { ...s, steps, singleTxVariant: clearVariantIfOrphaned(steps, s.singleTxVariant) };
      });
      setSelected((cur) => {
        if (cur === VARIANT_SELECTION) return nextLength < 2 ? 0 : cur;
        return cur >= index && cur > 0 ? cur - 1 : cur;
      });
    },
    [state.steps],
  );
  const onMove = useCallback(
    (index: number, delta: number) => {
      setState((s) => ({ ...s, steps: moveStep(s.steps, index, delta) }));
      // Follow the moved content so the editor/fields panes (which derive
      // purely from `state.steps[selected]`) don't silently keep showing
      // whatever landed in the OLD slot.
      setSelected((cur) => selectedAfterMove(cur, index, delta, state.steps.length));
    },
    [state.steps.length],
  );
  const onToggleVariant = useCallback((enable: boolean) => {
    setState((s) => ({ ...s, singleTxVariant: enable ? makeEmptyStepState("single") : null }));
    if (!enable) setSelected((cur) => (cur === VARIANT_SELECTION ? 0 : cur));
  }, []);

  // ── Commit ───────────────────────────────────────────────────────────────────
  // (`isSingleCronoton` / `singleCronotonBody` are defined above, alongside
  // `codeText`, which previews whichever body this actually sends.)
  const handleCommit = useCallback(async () => {
    setCommitting(true);
    try {
      if (isEdit && editId) {
        // Edit mode ALWAYS updates in place via the chain shape — never
        // `adapter.commit`/`adapter.commitChain` (create), regardless of
        // `isSingleCronoton`; see that predicate's own comment for why. Goes
        // through the SAME `runGated`/`onNeedConfirm` path create uses — no
        // new client confirm plumbing. `onDone` gets the KNOWN `editId`, not
        // whatever the response echoes back — never ambiguous about which
        // row was just saved.
        if (!adapter.updateChain) {
          window.alert("This backend does not support updating chained cronotons (no updateChain).");
          return;
        }
        await runGated((opts) => adapter.updateChain!(editId, commitBody, opts), {
          onNeedConfirm: config.onNeedConfirm,
        });
        onDone?.(editId);
      } else if (isSingleCronoton) {
        const res = await runGated((opts) => adapter.commit(singleCronotonBody(), opts), {
          onNeedConfirm: config.onNeedConfirm,
        });
        onDone?.(res.codexCronotonId);
      } else {
        if (!adapter.commitChain) {
          window.alert("This backend does not support chained cronotons (no commitChain).");
          return;
        }
        const res = await runGated((opts) => adapter.commitChain!(chainedBuilderToCommit(state), opts), {
          onNeedConfirm: config.onNeedConfirm,
        });
        onDone?.(res.codexCronotonId);
      }
    } catch (e) {
      window.alert(errorMessage(e));
    } finally {
      setCommitting(false);
    }
  }, [adapter, commitBody, config.onNeedConfirm, editId, isEdit, isSingleCronoton, onDone, singleCronotonBody, state]);

  // ── Simulate the whole chain ─────────────────────────────────────────────────
  // Prefers `adapter.simulateChainStream` (per-step AND per-leg progress —
  // the real win for a single step that fans out into many legs, e.g. 172)
  // when the injected adapter provides it; falls back to the one-shot
  // `adapter.simulateChain` otherwise, unchanged. Either way the FINAL `sim`
  // is always the real resolved `ChainSimulateView` — the hooks below only
  // ever drive `simProgress` (the live top line) and an INCREMENTAL `sim`
  // (reusing `SimPanel`'s own rendering as cards fill in), never a second,
  // possibly-divergent source of truth for the actual result.
  const handleSimulate = useCallback(async () => {
    if (!adapter.simulateChain && !adapter.simulateChainStream) {
      window.alert("This backend does not support whole-chain simulation (no simulateChain).");
      return;
    }
    setSimulating(true);
    setSim(null);
    setSimProgress(null);
    // Shown immediately, not only once the whole dry run resolves — a long
    // streaming run needs its progress line visible THE WHOLE TIME it's
    // running, not just revealed at the very end once there's nothing left
    // to report progress on.
    ensurePaneVisible("result");
    try {
      const body = chainedBuilderToCommit(state);
      let res: ChainSimulateView;
      if (adapter.simulateChainStream) {
        const partial: ChainSimulateView = { ok: true, steps: [] };
        const hooks: ChainSimulateHooks = {
          onStart: (info) => setSimProgress({ stepIndex: 0, stepTotal: info.stepTotal }),
          onSingleTx: (singleTx) => {
            partial.singleTx = singleTx;
            setSim({ ...partial, steps: [...partial.steps] });
          },
          onStepStart: (p) => setSimProgress({ stepIndex: p.stepIndex, stepTotal: p.stepTotal }),
          onLeg: (p) =>
            // `simulateChainBody`'s own guaranteed walk order always fires
            // `onStepStart` for this exact step before any of its `onLeg`
            // events, so `prev` is never actually null on this package's
            // own direct call path — this fallback exists only in case a
            // HOST's real transport (NDJSON/SSE/…, entirely outside this
            // package's control) ever drops/reorders that earlier event;
            // `p.stepIndex + 1` is a last-resort guess (never accurate, but
            // never worse than showing nothing).
            setSimProgress((prev) => ({
              stepIndex: p.stepIndex,
              stepTotal: prev?.stepTotal ?? p.stepIndex + 1,
              legDone: p.legDone,
              legTotal: p.legTotal,
            })),
          onStep: (step) => {
            partial.steps = [...partial.steps, step];
            partial.ok = partial.steps.every((s) => s.ok);
            setSim({ ...partial, steps: [...partial.steps] });
          },
        };
        res = await runGated((opts) => adapter.simulateChainStream!(body, hooks, opts), {
          onNeedConfirm: config.onNeedConfirm,
        });
      } else {
        res = await runGated((opts) => adapter.simulateChain!(body, opts), {
          onNeedConfirm: config.onNeedConfirm,
        });
      }
      setSim(res);
    } catch (e) {
      // A streaming run may have already populated `sim` incrementally
      // (via `onSingleTx`/`onStep`) before the call ultimately rejected —
      // e.g. a transport drop mid-stream. `ensurePaneVisible` above made
      // the Result pane visible up front specifically so progress stays on
      // screen the whole time a stream runs, so a failure MUST actively
      // clear that partial state here — otherwise it renders identically
      // to a genuine (if small) complete result instead of nothing, which
      // is strictly worse than the pre-streaming behavior (`sim` was always
      // still `null` on a failure, since nothing had been set yet).
      setSim(null);
      window.alert(errorMessage(e));
    } finally {
      setSimulating(false);
      setSimProgress(null);
    }
  }, [adapter, config.onNeedConfirm, state, ensurePaneVisible]);

  // ── Raw JSON pane: unlock / paste / import ───────────────────────────────────
  // The pane itself stays read-only by default (no accidental typing) — these
  // three only control the IMPORT affordance layered on top of it.
  const handleCaptureImport = useCallback(() => {
    const result = jsonToChainedBuilderState(importDraft);
    if (!result.ok) {
      setImportError(result.error);
      return;
    }
    // A LOAD, not a merge — the new state's shape may not match the old
    // selection/dry-run at all, so reset every bit of derived UI state that
    // assumed the PREVIOUS state's shape, same as a fresh mount would.
    setState(result.state);
    setSelected(0);
    setFieldsTab("step");
    setWholeField("name");
    setSim(null);
    setImportOpen(false);
    setImportDraft("");
    setImportError(null);
  }, [importDraft]);

  const handleImportFile = useCallback((file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setImportDraft(reader.result);
        setImportError(null);
      } else {
        setImportError("Could not read the selected file.");
      }
    };
    reader.onerror = () => setImportError("Could not read the selected file.");
    reader.readAsText(file);
  }, []);

  const closeImportPanel = useCallback(() => {
    setImportOpen(false);
    setImportDraft("");
    setImportError(null);
  }, []);

  // ── Schedule (reuse ScheduleStep via a synthesized BuilderState) ─────────────
  const scheduleHostState: BuilderState = {
    ...makeEmptyBuilderState(),
    schedule: state.schedule,
    externalFireable: state.externalFireable,
  };
  const onScheduleChange = (next: BuilderState) =>
    setState((s) => ({ ...s, schedule: next.schedule }));

  // ── Server resolver (mirrors BuilderHeader's own registry-driven select) ────
  // The prop, else the provider config — same precedent as the single-tx
  // `Builder`'s `BuilderHeader`. The base "None" option is OWNED by this
  // component (never relies on the host remembering to include it), and any
  // stray `value:""` entry the host passes is filtered, not duplicated.
  const resolverRegistry = (serverResolverOptions ?? config.serverResolverOptions).filter(
    (opt) => opt.value !== "",
  );
  const resolverOptions: ServerResolverOption[] = [
    { value: "", label: "None (ordinary cronoton)" },
    ...resolverRegistry,
    // CRITICAL (per the handoff): a persisted resolver that isn't in the
    // registry (e.g. a system-only binding operators can't pick fresh) must
    // still display correctly — a <select> with no matching <option> would
    // otherwise silently read back as "" and mislabel a system cronoton as
    // "None". Appended last so it never shadows a real registry entry.
    ...(state.serverResolver && !resolverRegistry.some((opt) => opt.value === state.serverResolver)
      ? [{ value: state.serverResolver, label: `${state.serverResolver} (system cronoton)` }]
      : []),
  ];
  const selectedResolverNote = state.serverResolver
    ? resolverRegistry.find((opt) => opt.value === state.serverResolver)?.note
    : undefined;

  const selectedStep: StepState | null =
    selected === VARIANT_SELECTION ? state.singleTxVariant : state.steps[selected] ?? null;
  const isVariant = selected === VARIANT_SELECTION;

  const stepWorkspaceCommon = selectedStep
    ? {
        step: selectedStep,
        onChange: (next: StepState) => (isVariant ? patchVariant(next) : patchStep(selected, next)),
        descriptors: signers,
        earlierYieldNames: isVariant ? [] : earlierYields(state.steps, selected),
        variant: isVariant,
      }
    : null;

  return (
    <div
      ref={rootRef}
      className="khronoton-ui"
      style={{ display: "flex", flexDirection: "column", gap: 14, width: "100%", height: "100%", minHeight: 0 }}
    >
      <meta name="robots" content={robots} />
      <style>{`@keyframes khr-attn-pulse{0%,100%{opacity:1}50%{opacity:.4}}.khr-attn{animation:khr-attn-pulse 1.1s ease-in-out infinite;color:var(--khr-amber)!important;}`}</style>

      {/* Header: title + (when bound) a resolver pill — both ALWAYS visible,
          regardless of which pane(s) are currently toggled on/off, so an
          operator on the Pact-code pane still sees what the cronoton is
          bound to without switching to the Fields tab (the editable select
          itself stays on Fields — this is read-only visibility only).
          No `Builder.tsx`-style `EDIT_BANNER` block here (yet) — deliberately
          out of scope for this pass, same as the design doc's "unsaved
          changes?" confirm; the "Edit " title prefix is the one minimal,
          unambiguous edit-mode signal this pass adds. */}
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
        <div style={{ fontSize: 15, fontWeight: 700 }}>
          {isEdit ? "Edit " : ""}
          {previewAsSingle ? "Cronoton" : "Chained cronoton"} builder
        </div>
        {state.serverResolver && (
          <span
            style={{
              fontSize: 11,
              fontWeight: 600,
              padding: "3px 10px",
              borderRadius: "var(--khr-radius)",
              background: "var(--khr-accent-tint)",
              color: "var(--khr-accent)",
            }}
            title="Fire-time server resolver this cronoton is bound to"
          >
            ⟳ {state.serverResolver}
          </span>
        )}
      </div>

      {loadError ? (
        <p style={{ color: "var(--khr-error)", padding: "1rem 0" }}>
          Could not load this cronoton for editing: {loadError}
        </p>
      ) : !editReady ? (
        <p style={{ color: "var(--khr-text-dim)", padding: "1rem 0" }}>Loading cronoton…</p>
      ) : (
      /* The workspace fills the remaining height: left column (actions + gate +
          step rail) + the panes. Both columns are height-bounded here, so the
          rail and the panes scroll on their own instead of growing the page. */
      <div
        data-testid="chained-builder-body"
        style={{ flex: 1, minHeight: 0, width: "100%", maxWidth: bodyMaxWidth, alignSelf: "center", display: "flex", gap: 14, alignItems: "stretch" }}
      >
        {/* Left column: Simulate / Create as menu items, the gate, then the rail.
            Width is `RAIL` (the resolved `railWidth` prop) — NOT a separate
            hardcoded literal. The two must never desync: `RAIL` is also what
            the width math above (`availPanes`/`bodyMaxWidth`) assumes, so a
            custom `railWidth` would otherwise silently break the
            no-horizontal-scroll invariant the moment it differs from 210. */}
        <div
          data-testid="chained-builder-rail"
          style={{ width: RAIL, flexShrink: 0, minHeight: 0, display: "flex", flexDirection: "column", gap: 12 }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <button
              type="button"
              onClick={() => void handleCommit()}
              disabled={primaryDisabled}
              style={{
                width: "100%",
                padding: "9px 12px",
                borderRadius: "var(--khr-radius)",
                border: "1px solid var(--khr-accent)",
                background: primaryLooksEnabled ? "var(--khr-accent)" : "var(--khr-inset)",
                color: primaryLooksEnabled ? "var(--khr-bg)" : "var(--khr-text-dim)",
                cursor: primaryCursorEnabled ? "pointer" : "default",
                fontSize: 13,
                fontWeight: 600,
              }}
            >
              {primaryLabel}
            </button>
            <button
              type="button"
              onClick={() => void handleSimulate()}
              disabled={simulating}
              style={{
                width: "100%",
                padding: "8px 12px",
                borderRadius: "var(--khr-radius)",
                border: "1px solid var(--khr-border)",
                background: "var(--khr-inset)",
                color: "var(--khr-text)",
                cursor: simulating ? "default" : "pointer",
                fontSize: 13,
              }}
            >
              {simulating ? "Simulating…" : "Simulate chain"}
            </button>
          </div>

          {/* Validation gate — why Create is disabled. */}
          {!gate.ok && (
            <ul style={{ margin: 0, paddingLeft: 16, color: "var(--khr-amber)", fontSize: 11, lineHeight: 1.45, display: "flex", flexDirection: "column", gap: 2 }}>
              {gate.reasons.slice(0, 6).map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          )}

          {/* Step rail — scrolls on its own when there are more steps than fit. */}
          <div style={{ flex: 1, minHeight: 0, overflowY: "auto", margin: "-2px", padding: 2 }}>
            <StepRail
              steps={state.steps}
              variant={state.singleTxVariant}
              selected={selected}
              onSelect={setSelected}
              onAdd={addStep}
              onRemove={onRemove}
              onMove={onMove}
              onToggleVariant={onToggleVariant}
            />
          </div>
        </div>

        {/* The panes column — now ≈ workspaceMaxWidth wide (the body caps + centres). */}
        <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: "flex", flexDirection: "column" }}>
          {/* The workspace caps at `fit × PANE_MAX` and centres, so panes stay a
              readable width on an ultrawide instead of stretching. */}
          <div
            style={{
              width: "100%",
              maxWidth: workspaceMaxWidth,
              alignSelf: "flex-start",
              flex: 1,
              minHeight: 0,
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
          {/* ── Single control line: panes · fit ─────────────────────────────── */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 10,
              border: "1px solid var(--khr-border)",
              borderRadius: "var(--khr-radius)",
              padding: 4,
              background: "var(--khr-inset)",
            }}
          >
            {/* Panes: toggle which panes are on screen (at most `fit` at once). */}
            <div style={{ display: "flex", gap: 2 }}>
              {panes.map((p) => {
                const on = visiblePanes.includes(p.key);
                return (
                  <button
                    key={p.key}
                    type="button"
                    onClick={() => togglePane(p.key)}
                    aria-pressed={on}
                    title={on ? `Hide ${p.label}` : `Show ${p.label}`}
                    style={{
                      fontSize: 12,
                      padding: "5px 14px",
                      borderRadius: "var(--khr-radius)",
                      border: "none",
                      cursor: "pointer",
                      fontWeight: on ? 600 : 400,
                      background: on ? "var(--khr-accent-tint)" : "transparent",
                      color: on ? "var(--khr-accent)" : "var(--khr-text-dim)",
                    }}
                  >
                    {p.label}
                  </button>
                );
              })}
            </div>

            {/* Fit: how many panes side-by-side (Auto = as many as the width clears). */}
            <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 11, color: "var(--khr-text-dim)" }}>Fit</span>
              <div style={{ display: "flex", gap: 2, border: "1px solid var(--khr-border)", borderRadius: "var(--khr-radius)", padding: 2 }}>
                {(["auto", 1, 2, 3] as const).map((m) => {
                  const active = fitMode === m;
                  const forcedTooMany = typeof m === "number" && m > panes.length;
                  const labelTxt = m === "auto" ? `Auto${fitMode === "auto" ? ` (${fit})` : ""}` : String(m);
                  return (
                    <button
                      key={String(m)}
                      type="button"
                      disabled={forcedTooMany}
                      onClick={() => setFitMode(m)}
                      title={m === "auto" ? "Fit as many panes as the width allows" : `Show ${m} pane${m === 1 ? "" : "s"} side by side`}
                      style={{
                        fontSize: 11,
                        padding: "3px 10px",
                        borderRadius: "var(--khr-radius)",
                        border: "none",
                        cursor: forcedTooMany ? "not-allowed" : "pointer",
                        opacity: forcedTooMany ? 0.35 : 1,
                        fontWeight: active ? 600 : 400,
                        background: active ? "var(--khr-accent-tint)" : "transparent",
                        color: active ? "var(--khr-accent)" : "var(--khr-text-dim)",
                      }}
                    >
                      {labelTxt}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Track — fills the remaining column height; holds at most `fit` panes
              so it never scrolls sideways. Each pane fills its own height (the
              Pact editor fills; the Fields pane scrolls inside its active tab). */}
          <div
            style={{
              position: "relative",
              display: "flex",
              alignItems: "stretch",
              gap: 14,
              flex: 1,
              minHeight: 300,
            }}
          >
            {renderedPanes.map((p) => (
              <section
                key={p.key}
                data-testid={`chained-builder-pane-${p.key}`}
                style={{ ...paneStyle, flex: `0 0 ${paneW}px`, overflow: "hidden" }}
              >
                {p.key === "pact" && (
                  <div style={{ ...panel, flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
                    <div style={colTitle}>
                      {isVariant ? "Step 0 · single-tx variant" : stepLabel(state.steps, selected)} — code
                    </div>
                    {stepWorkspaceCommon ? (
                      <StepWorkspace {...stepWorkspaceCommon} pane="editor" liveFloorAnu={liveFloorAnu} fillEditor />
                    ) : (
                      <p style={{ color: "var(--khr-text-dim)" }}>Select a step.</p>
                    )}
                  </div>
                )}

                {p.key === "fields" && (
                  <div style={{ ...panel, flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
                    {/* Two top-level tabs: Step config (default, dominant) · Whole
                        cronoton. The whole-cronoton tab flashes until it's filled. */}
                    <div
                      style={{
                        display: "flex",
                        gap: 2,
                        border: "1px solid var(--khr-border)",
                        borderRadius: "var(--khr-radius)",
                        padding: 2,
                        background: "var(--khr-inset)",
                        marginBottom: 12,
                        flexShrink: 0,
                      }}
                    >
                      {([
                        { key: "step", label: isVariant ? "Variant config" : "Step config" },
                        { key: "whole", label: "Whole cronoton" },
                      ] as const).map((t) => {
                        const active = fieldsTab === t.key;
                        const flash = t.key === "whole" && wholeIncomplete && !active;
                        return (
                          <button
                            key={t.key}
                            type="button"
                            onClick={() => setFieldsTab(t.key)}
                            className={flash ? "khr-attn" : undefined}
                            style={{
                              flex: 1,
                              fontSize: 12,
                              padding: "7px 4px",
                              borderRadius: "var(--khr-radius)",
                              border: "none",
                              cursor: "pointer",
                              fontWeight: active ? 600 : 400,
                              background: active ? "var(--khr-accent-tint)" : "transparent",
                              color: active ? "var(--khr-accent)" : "var(--khr-text-dim)",
                            }}
                          >
                            {t.label}
                            {t.key === "whole" && wholeIncomplete && (
                              <span style={{ marginLeft: 6, color: "var(--khr-amber)" }}>•</span>
                            )}
                          </button>
                        );
                      })}
                    </div>

                    {/* Active tab body — scrolls inside the pane when tall. */}
                    <div style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
                      {fieldsTab === "step" ? (
                        <>
                          <div style={colTitle}>
                            {isVariant ? "Step 0 · single-tx variant" : `${stepLabel(state.steps, selected)} config`} — changes per step
                          </div>
                          {stepWorkspaceCommon ? (
                            <StepWorkspace {...stepWorkspaceCommon} pane="fields" liveFloorAnu={liveFloorAnu} />
                          ) : (
                            <p style={{ color: "var(--khr-text-dim)" }}>Select a step.</p>
                          )}
                        </>
                      ) : (
                        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                          {/* Name / Description share ONE field (sub-toggle) to save height. */}
                          <div>
                            <div style={{ display: "flex", gap: 2, marginBottom: 6 }}>
                              {([
                                { key: "name", label: "Name" },
                                { key: "description", label: "Description" },
                              ] as const).map((f) => {
                                const active = wholeField === f.key;
                                return (
                                  <button
                                    key={f.key}
                                    type="button"
                                    onClick={() => setWholeField(f.key)}
                                    style={{
                                      fontSize: 11,
                                      padding: "4px 12px",
                                      borderRadius: "var(--khr-radius)",
                                      border: "none",
                                      cursor: "pointer",
                                      fontWeight: active ? 600 : 400,
                                      background: active ? "var(--khr-accent-tint)" : "transparent",
                                      color: active ? "var(--khr-accent)" : "var(--khr-text-dim)",
                                    }}
                                  >
                                    {f.label}
                                    {f.key === "name" && wholeIncomplete && (
                                      <span style={{ marginLeft: 5, color: "var(--khr-amber)" }}>•</span>
                                    )}
                                  </button>
                                );
                              })}
                            </div>
                            {wholeField === "name" ? (
                              <input
                                style={field}
                                value={state.name}
                                onChange={(e) => setState((s) => ({ ...s, name: e.target.value }))}
                                placeholder="StoicismRewardFlow"
                              />
                            ) : (
                              <input
                                style={field}
                                value={state.description}
                                onChange={(e) => setState((s) => ({ ...s, description: e.target.value }))}
                                placeholder="What this cronoton does (optional)"
                              />
                            )}
                          </div>

                          {/* Server resolver: fire-time payload-filling binding (e.g.
                              `stoicism-mint`/`pool-payout`). "None" is this
                              component's OWN base option — a host never needs to
                              remember to include it, mirroring `BuilderHeader`'s own
                              base-option/registry handling. The hint below is a
                              deliberate SUPERSET of `BuilderHeader`'s own hint,
                              not byte-for-byte parity: it always shows once a
                              resolver is selected, with a generic fallback line
                              when the option has no `note` of its own — unlike
                              `BuilderHeader`, which shows nothing at all in that
                              case. */}
                          <div>
                            <div style={{ fontSize: 11, color: "var(--khr-text-dim)", marginBottom: 4 }}>
                              Server resolver
                            </div>
                            <select
                              aria-label="Server resolver"
                              style={field}
                              value={state.serverResolver ?? ""}
                              onChange={(e) =>
                                setState((s) => ({ ...s, serverResolver: e.target.value || undefined }))
                              }
                            >
                              {resolverOptions.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                            {state.serverResolver && (
                              <p style={{ fontSize: 10, color: "var(--khr-accent)", margin: "4px 0 0" }}>
                                {selectedResolverNote ?? "⟳ Server-resolved: payload filled at fire time."}
                              </p>
                            )}
                          </div>

                          <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--khr-text-dim)" }}>
                            <input
                              type="checkbox"
                              checked={state.externalFireable}
                              onChange={(e) => setState((s) => ({ ...s, externalFireable: e.target.checked }))}
                            />
                            Trigger-only (no schedule — fired on demand)
                          </label>
                          {!state.externalFireable && <ScheduleStep state={scheduleHostState} onChange={onScheduleChange} />}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {p.key === "result" && (
                  <div style={{ ...panel, flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
                    <div style={colTitle}>Result</div>
                    <div style={{ flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", gap: 14 }}>
                      {simulating && simProgress && (
                        <p style={{ fontSize: 11, color: "var(--khr-text-dim)", margin: 0 }}>
                          Simulating step {simProgress.stepIndex + 1}/{simProgress.stepTotal}
                          {typeof simProgress.legDone === "number" && typeof simProgress.legTotal === "number"
                            ? ` · leg ${simProgress.legDone}/${simProgress.legTotal}`
                            : ""}
                        </p>
                      )}
                      {sim && <SimPanel sim={sim} cronotonName={state.name} />}
                      {isEdit && editId && adapter.listRuns && adapter.listRunLegs && (
                        <RunHistory id={editId} cronotonName={state.name} steps={state.steps} adapter={adapter} />
                      )}
                      {!sim && !(isEdit && editId && adapter.listRuns && adapter.listRunLegs) && (
                        <p style={{ fontSize: 12, color: "var(--khr-text-dim)" }}>
                          Run "Simulate chain" to preview a dry run, or open an existing cronoton to see its run
                          history.
                        </p>
                      )}
                    </div>
                  </div>
                )}

                {p.key === "raw" && (
                  <div style={{ ...panel, flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
                      <div style={colTitle}>Raw cronoton JSON{importOpen ? " — import" : " (read-only)"}</div>
                      <button
                        type="button"
                        onClick={() => (importOpen ? closeImportPanel() : setImportOpen(true))}
                        style={{
                          fontSize: 11,
                          padding: "4px 10px",
                          borderRadius: "var(--khr-radius)",
                          border: "1px solid var(--khr-border)",
                          background: importOpen ? "var(--khr-accent-tint)" : "transparent",
                          color: importOpen ? "var(--khr-accent)" : "var(--khr-text-dim)",
                          cursor: "pointer",
                        }}
                      >
                        {importOpen ? "Close" : "Paste / import"}
                      </button>
                    </div>

                    {importOpen ? (
                      <div style={{ display: "flex", flexDirection: "column", gap: 8, flex: 1, minHeight: 0 }}>
                        <p style={{ fontSize: 10, color: "var(--khr-text-dim2)", margin: 0 }}>
                          Paste a raw chained-cronoton JSON document, or upload a <code>.json</code> file, then
                          Capture — this REPLACES the whole form below with what you load.
                        </p>
                        <label
                          style={{
                            fontSize: 11,
                            color: "var(--khr-accent)",
                            cursor: "pointer",
                            alignSelf: "flex-start",
                          }}
                        >
                          Upload .json file
                          <input
                            type="file"
                            accept=".json,application/json"
                            style={{ display: "none" }}
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              if (file) handleImportFile(file);
                              e.target.value = "";
                            }}
                          />
                        </label>
                        <textarea
                          aria-label="Import JSON"
                          value={importDraft}
                          onChange={(e) => {
                            setImportDraft(e.target.value);
                            setImportError(null);
                          }}
                          spellCheck={false}
                          placeholder='{ "name": "...", "steps": [ ... ] }'
                          style={{
                            flex: 1,
                            minHeight: 120,
                            resize: "none",
                            background: "var(--khr-inset)",
                            border: "1px solid var(--khr-border)",
                            borderRadius: "var(--khr-radius)",
                            padding: 10,
                            fontFamily: "var(--khr-mono-font)",
                            fontSize: 12,
                            color: "var(--khr-text)",
                          }}
                        />
                        {importError && (
                          <p style={{ fontSize: 11, color: "var(--khr-error)", margin: 0, fontFamily: "var(--khr-mono-font)" }}>
                            {importError}
                          </p>
                        )}
                        <div style={{ display: "flex", gap: 8 }}>
                          <button
                            type="button"
                            onClick={handleCaptureImport}
                            disabled={importDraft.trim().length === 0}
                            style={{
                              fontSize: 12,
                              padding: "6px 14px",
                              borderRadius: "var(--khr-radius)",
                              border: "1px solid var(--khr-accent)",
                              background: "var(--khr-accent)",
                              color: "var(--khr-bg)",
                              cursor: importDraft.trim().length === 0 ? "default" : "pointer",
                              opacity: importDraft.trim().length === 0 ? 0.5 : 1,
                            }}
                          >
                            Capture &amp; parse
                          </button>
                          <button
                            type="button"
                            onClick={closeImportPanel}
                            style={{
                              fontSize: 12,
                              padding: "6px 14px",
                              borderRadius: "var(--khr-radius)",
                              border: "1px solid var(--khr-border)",
                              background: "transparent",
                              color: "var(--khr-text-dim)",
                              cursor: "pointer",
                            }}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <RawJsonViewer value={codeText} />
                        <p style={{ fontSize: 10, color: "var(--khr-text-dim2)", marginTop: 6 }}>
                          The form drives this live. Use "Paste / import" above to load your own raw JSON instead.
                        </p>
                      </>
                    )}
                  </div>
                )}
              </section>
            ))}
          </div>
          </div>
        </div>
      </div>
      )}
    </div>
  );
}
