/**
 * Turns engine output (a trace's spans, or the renders an insight is about) into chart rows.
 * Spans of the same kind and label share a row, so 48 renders of one component read as
 * one line with 48 marks.
 */
import type { Insight, PerfSnapshot, TraceSpan, TraceSummary } from 'performance-engine'

export type LaneKind = 'interaction' | 'main' | 'network' | 'render'

export interface Lane {
  key: string
  kind: LaneKind
  label: string
  /** Marks on this row. */
  count: number
  /** Total measured time of the marks (ms). */
  ms: number
  /** Offsets from the start of the chart (ms). */
  bars: { start: number; end: number }[]
}

export interface Measurement {
  lanes: Lane[]
  /** Interactions/components beyond the rows shown. */
  hidden: number
  /** Chart length: from the trigger to the end of the last thing it caused (ms). */
  spanMs: number
  renders: number
  requests: number
}

const MAX_BARS = 80

/** `GET /performance-engine/api/invoices` -> `GET /api/invoices`. */
export function shortUrl(label: string): string {
  const base = import.meta.env.BASE_URL
  return base === '/' ? label : label.replace(base, '/')
}

/** `GET /api/v1/export 500`: a failure is named, not only coloured. */
function requestLabel(span: TraceSpan): string {
  const status = Number.parseInt(span.detail ?? '', 10)
  const outcome = status >= 400 ? ` ${status}` : status === 0 ? ' failed' : ''
  return `${shortUrl(span.label)}${outcome}`
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

interface Mark {
  kind: LaneKind
  label: string
  start: number
  end: number
}

function build(marks: Mark[], origin: number, maxLanes: number): Measurement {
  const rows = new Map<string, Lane>()
  let last = origin
  for (const mark of marks) {
    const key = `${mark.kind}:${mark.label}`
    let row = rows.get(key)
    if (!row) {
      row = { key, kind: mark.kind, label: mark.label, count: 0, ms: 0, bars: [] }
      rows.set(key, row)
    }
    row.count += 1
    row.ms += mark.end - mark.start
    if (row.bars.length < MAX_BARS) row.bars.push({ start: Math.max(0, mark.start - origin), end: Math.max(0, mark.end - origin) })
    last = Math.max(last, mark.end)
  }
  const all = [...rows.values()]
  // Never drop the trigger, a request or a long task; of the components keep the costliest.
  const fixed = all.filter((row) => row.kind !== 'render')
  const renders = all.filter((row) => row.kind === 'render').sort((a, b) => b.ms - a.ms)
  const kept = new Set([...fixed, ...renders].slice(0, maxLanes))
  return {
    lanes: all.filter((row) => kept.has(row)),
    hidden: all.length - kept.size,
    spanMs: last - origin,
    renders: renders.reduce((total, row) => total + row.count, 0),
    requests: marks.filter((mark) => mark.kind === 'network').length,
  }
}

export function measureTrace(trace: TraceSummary, maxLanes: number): Measurement {
  const marks: Mark[] = []
  let caused = trace.start + (trace.latencyMs ?? 0)
  for (const span of trace.spans) {
    if (span.kind === 'interaction' || span.kind === 'commit') continue
    const kind: LaneKind = span.kind === 'longtask' ? 'main' : span.kind
    const label = kind === 'main' ? 'Main thread blocked' : kind === 'network' ? requestLabel(span) : span.label
    marks.push({ kind, label, start: span.start, end: span.end })
    caused = Math.max(caused, span.end)
  }
  const name = trace.trigger.label ? `“${trace.trigger.label}”` : trace.trigger.target
  marks.unshift({ kind: 'interaction', label: `${capitalize(trace.trigger.eventType)} ${name}`, start: trace.start, end: caused })
  return build(marks, trace.start, maxLanes)
}

/** For insights that span many interactions or none: the renders of the component they name. */
export function measureSource(insight: Insight, snapshot: PerfSnapshot, since: number, maxLanes: number): Measurement | null {
  const marks: Mark[] = []
  for (const event of snapshot.events) {
    if (event.type !== 'render' || event.timestamp < since || event.componentName !== insight.source) continue
    marks.push({ kind: 'render', label: event.componentName, start: event.timestamp, end: event.timestamp + event.durationMs })
  }
  const first = marks[0]
  return first ? build(marks, first.start, maxLanes) : null
}
