/**
 * What the engine said about each scenario run.
 *
 * Kept outside React on purpose: the scenario stages hold deliberately slow components, so
 * nothing here may re-render them. Only the reporting UI subscribes (it is excluded from
 * instrumentation in ../perf.ts). It never updates in the visitor's click: every write is applied
 * synchronously and detached from any live trace, from a timer or an engine notification.
 */
import { useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import { captureTraceId, runDetached, type Insight, type PerfSnapshot, type TraceSummary } from 'performance-engine'
import { session } from '../perf'
import { runMsOf, SCENARIOS, type ScenarioId } from '../scenarios/catalog'
import { findInsight, type Expectation, type RunMarker } from '../scenarios/detection'
import { measureSource, measureTrace, type Measurement } from './measure'

export type ScenarioStatus =
  | 'idle'
  | 'waiting'
  | 'detected' // the expected insight appeared after the run started
  | 'missed' // the window closed without it (the success state of a fixed version)
  | 'clean' // nothing expected, nothing found
  | 'flagged' // nothing expected, but something was found

export interface Outcome {
  insight: Insight | null
  measurement: Measurement | null
}

export interface Entry {
  status: ScenarioStatus
  /** Which version the latest run used. */
  fixed: boolean
  problem: Outcome | null
  repaired: Outcome | null
}

export interface RunOptions {
  expectation: Expectation
  fixed: boolean
  /** The scenario types into a field: measure its keystrokes, not the click that started it. */
  typing?: boolean
  /** Healthy control: success means no matching insight. */
  expectNone?: boolean
}

export const MAX_PROBLEM_LANES = 5
export const MAX_REPAIRED_LANES = 3
/**
 * "Recording" appears this long after the click. Rendering it sooner would flush the effects of
 * the scenario's own first commit outside its trace, and change what is being measured.
 */
const RECORDING_DELAY_MS = 200
/** Long tasks are reported after the frame they delayed: wait for them before freezing a result. */
const SETTLE_MS = 400
/** After the scenario's work ends, how long a missing insight may still arrive (several analysis ticks). */
const CONFIRM_MS = 2500

const IDLE: Entry = { status: 'idle', fixed: false, problem: null, repaired: null }
const entries = new Map<ScenarioId, Entry>(SCENARIOS.map(({ id }) => [id, IDLE]))
const listeners = new Set<() => void>()

interface ActiveRun extends RunMarker {
  options: RunOptions
  traceId: string | undefined
  timers: number[]
}
const active = new Map<ScenarioId, ActiveRun>()

/** Baseline without an analysis: analysing inside the click handler would add its cost to the interaction being measured. */
let latest: PerfSnapshot | null = null

function write(id: ScenarioId, patch: Partial<Entry>): void {
  entries.set(id, { ...(entries.get(id) ?? IDLE), ...patch })
  runDetached(() =>
    flushSync(() => {
      for (const listener of listeners) listener()
    }),
  )
}

/** The interaction a run is measured by: the click itself, or its most expensive keystroke. */
function traceOf(run: ActiveRun, snapshot: PerfSnapshot): TraceSummary | undefined {
  if (!run.options.typing) return snapshot.traces.find((trace) => trace.traceId === run.traceId)
  let best: TraceSummary | undefined
  for (const trace of snapshot.traces) {
    if (trace.start < run.startedAt || trace.trigger.eventType === 'click') continue
    if (!best || trace.renderCount > best.renderCount) best = trace
  }
  return best
}

function rendersOf(trace: TraceSummary | undefined, component: string): number {
  return trace ? trace.spans.filter((span) => span.kind === 'render' && span.label === component).length : 0
}

function capture(run: ActiveRun, snapshot: PerfSnapshot, insight: Insight | null): Outcome {
  const maxLanes = run.options.fixed ? MAX_REPAIRED_LANES : MAX_PROBLEM_LANES
  const cited = insight?.traceId ? snapshot.traces.find((trace) => trace.traceId === insight.traceId && trace.start >= run.startedAt - 1000) : undefined
  const trace = cited ?? traceOf(run, snapshot)
  if (insight) {
    // Aggregate insights (wasted renders…) cover work far beyond one interaction.
    const own = run.options.typing ? null : measureSource(insight, snapshot, run.startedAt, maxLanes)
    if (own && own.renders > rendersOf(trace, insight.source)) return { insight, measurement: own }
  }
  return { insight, measurement: trace ? measureTrace(trace, maxLanes) : null }
}

function stop(id: ScenarioId): void {
  const run = active.get(id)
  if (!run) return
  for (const timer of run.timers) window.clearTimeout(timer)
  active.delete(id)
}

function record(id: ScenarioId, outcome: Outcome, status: ScenarioStatus): void {
  const fixed = active.get(id)?.options.fixed === true
  write(id, fixed ? { status, repaired: outcome } : { status, problem: outcome })
}

function inspect(id: ScenarioId, snapshot: PerfSnapshot, moment: 'tick' | 'settled' | 'timeout'): void {
  const run = active.get(id)
  if (!run) return
  const { expectation, expectNone, fixed } = run.options
  const insight = findInsight(snapshot.insights, expectation, run)
  // An insight can appear before the request and long task it belongs to are complete, so the
  // result is taken once, after the run's work has been recorded, and never changes afterwards.
  if (performance.now() < run.startedAt + runMsOf(id) + SETTLE_MS) return

  if (insight) {
    record(id, capture(run, snapshot, insight), expectNone ? 'flagged' : 'detected')
    stop(id)
    return
  }
  if (moment === 'timeout') {
    record(id, capture(run, snapshot, null), expectNone ? 'clean' : 'missed')
    stop(id)
  } else if (moment === 'settled' && (fixed || expectNone)) {
    // Show the measurement as soon as there is one; "No problem" waits for the full window.
    record(id, capture(run, snapshot, null), 'waiting')
  }
}

/** Call first thing in a Run handler, inside the click it should be measured by. */
export function beginRun(id: ScenarioId, options: RunOptions): void {
  stop(id)
  const later = (ms: number, moment: 'settled' | 'timeout') =>
    window.setTimeout(() => runDetached(() => inspect(id, session.getSnapshot(), moment)), ms)
  const started = window.setTimeout(
    () => write(id, options.fixed ? { status: 'waiting', fixed: true, repaired: null } : { status: 'waiting', fixed: false, problem: null, repaired: null }),
    RECORDING_DELAY_MS,
  )
  active.set(id, {
    options,
    startedAt: performance.now(),
    baseline: new Set(latest?.insights.map((insight) => insight.id)),
    traceId: captureTraceId(),
    timers: [started, later(runMsOf(id) + SETTLE_MS, 'settled'), later(runMsOf(id) + CONFIRM_MS, 'timeout')],
  })
}

/** For the accessibility problem, whose result is an audit rather than an engine insight. */
export function publishStatus(id: ScenarioId, status: ScenarioStatus): void {
  write(id, { status })
}

session.subscribe((snapshot) => {
  latest = snapshot
  for (const id of [...active.keys()]) inspect(id, snapshot, 'tick')
})

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useEntry(id: ScenarioId): Entry {
  const read = () => entries.get(id) ?? IDLE
  return useSyncExternalStore(subscribe, read, read)
}
