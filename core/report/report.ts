/**
 * Agent report: a small, JSON-safe digest of a snapshot for coding agents and
 * people (docs/CORE_API.md, "Agent reports"). Pure: no DOM, no globals.
 *
 * Left out on purpose: UI label text (it can hold names), `document.title`
 * and raw error text.
 */

import type { UIEvent } from "../types/events.js";
import type { BudgetKey, Evidence, Insight, IssueType, Severity, TraceSummary } from "../types/insights.js";
import type { PerfSnapshot } from "../types/protocol.js";
import type { WebVitals } from "../types/vitals.js";
import { shortenUrls } from "../tracker/url.js";
import { cleanText, stripUrlSecrets } from "./text.js";

export const REPORT_VERSION = 1;

/** `ReactInstrumentationStatus`, or "unknown" when the snapshot alone cannot tell. */
export type ReportReactStatus = "not-installed" | "waiting" | "active" | "unknown";

export interface ReportOptions {
  /** Findings to include. Default 10, max 50. */
  limit?: number;
  /** Leave out findings below this severity. Default "low" (all). */
  minSeverity?: Severity;
}

/** What a snapshot does not know. `session.getReport()` fills this in. */
export interface ReportEnvironment {
  /** Page address; reduced to origin + path. */
  page?: string;
  react?: ReportReactStatus;
  /**
   * Whether React's marks were found in the DOM. "waiting" alone cannot tell
   * "React loaded before the engine" from "no React here"; left out = unknown.
   */
  reactOnPage?: boolean;
  /** False when `sampleRate` excluded this page load. */
  sampled?: boolean;
  /** What is not being recorded, in words, e.g. "network requests (off)". Leave it out only when unknown. */
  notRecorded?: readonly string[];
  /** Requests without a complete response (`getOpenRequests()`); they are not in the events yet. */
  openRequests?: readonly { method: string; url: string; startedAt: number; traceId?: string }[];
}

/** A request that had not finished when the report was made. */
export interface PendingRequest {
  /** `GET /api/x` */
  request: string;
  /** Time since it started, at `capturedAt`. */
  elapsedMs: number;
  /** The interaction that started it. Missing for requests no interaction started. */
  trigger?: string;
  /** Already over the request budget. */
  overBudget?: true;
}

export interface PerfFinding {
  /** `issueType|source|trigger target`: the same after a reload, for before / after checks. */
  key: string;
  /** Id of the strongest insight in this group. Valid for this session only. */
  id: string;
  type: IssueType;
  severity: Severity;
  /** 0-1, derived from the evidence. */
  confidence: number;
  /** Component, URL, script or metric the finding is about. */
  source: string;
  /** What the user did, e.g. `click button#save`. */
  trigger?: string;
  /** How often it happened: insights with the same key, a typing run counting once per keystroke. */
  count: number;
  /** Delay of the strongest one, ms. */
  delayMs: number;
  /** True when the delay or the render cost is an estimate, not a measurement. */
  estimated?: true;
  message: string;
  cause: string;
  fix: string;
  /** At most 4, strongest first. */
  evidence: string[];
  /** At most 8 steps in time order: `click button#save`, `GET /api/x 900 ms`, `render Table x6`. */
  chain?: string[];
}

export interface PerfReport {
  v: typeof REPORT_VERSION;
  engineVersion: string;
  sessionId: string;
  /** Origin + path. Empty when unknown. */
  page: string;
  /** Epoch ms. */
  capturedAt: number;
  react: ReportReactStatus;
  /**
   * 0-100. Null unless an interaction was recorded and nothing that matters is
   * missing (an unfinished request, a tracker that is off, dropped events), so
   * a gap in the data never looks like a healthy page. Also null while renders
   * are not tracked. The notes say why.
   */
  score: number | null;
  /**
   * True when something that should have been measured was lost or turned off.
   * False with `score: null` when only React renders are not tracked, because
   * the page has no React or by choice.
   */
  incomplete: boolean;
  totals: {
    interactions: number;
    renders: number;
    requests: number;
    longTasks: number;
    /** The engine's own main-thread work, ms. Left out of the findings, budgets and score. */
    engineMs?: number;
  };
  vitals: Pick<WebVitals, "lcp" | "inp" | "cls" | "fcp" | "ttfb">;
  /** Budgets close to or over their limit. */
  budgets: { key: BudgetKey; actual: number; limit: number; status: "warn" | "fail" }[];
  /** Requests still open, those started by an interaction first. At most 10. */
  pending: PendingRequest[];
  /** Most severe first. */
  findings: PerfFinding[];
  /** Findings left out by `limit` or `minSeverity`. */
  omitted: number;
  /** Why the data may be incomplete. Read this before concluding that a page is fast. */
  notes: string[];
}

export const SEVERITIES: readonly Severity[] = ["low", "medium", "high", "critical"];
export const DEFAULT_REPORT_LIMIT = 10;
export const MAX_REPORT_LIMIT = 50;

/** Character caps, applied by the page and again by the Node side. */
export const TEXT_CAPS = {
  key: 400,
  id: 500,
  source: 160,
  trigger: 120,
  message: 300,
  cause: 400,
  fix: 400,
  evidence: 160,
  step: 120,
  note: 300,
  page: 300,
} as const;
export const MAX_EVIDENCE = 4;
export const MAX_CHAIN = 8;
export const MAX_PENDING = 10;
/** Components named in a chain; the others are counted. */
const MAX_CHAIN_COMPONENTS = 3;

const NO_INTERACTIONS =
  "No interaction has been recorded, so this report says nothing about how fast the page responds. Click or type in the page, then read the report again.";

// ── text ─────────────────────────────────────────────────────────────

type Clean = (value: unknown, max: number) => string;
/** Bounds the work on one text before anything else; far above any real message. */
const MAX_RAW_TEXT = 10_000;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Rule messages may name an element as `"Label" (button#save)`. The label is
 * page text, so only the descriptor stays: known labels are removed exactly,
 * then anything else of that shape (the event may be gone from the snapshot).
 */
function createCleaner(snapshot: PerfSnapshot, origin: string): Clean {
  const labels = new Set<string>();
  for (const trace of snapshot.traces ?? []) if (trace.trigger?.label) labels.add(trace.trigger.label);
  for (const event of snapshot.events ?? []) if (event.type === "ui" && event.label) labels.add(event.label);
  const known = Array.from(labels).sort((a, b) => b.length - a.length);

  return (value, max) => {
    if (typeof value !== "string") return "";
    let text = value.slice(0, MAX_RAW_TEXT);
    if (text.includes('"')) {
      for (const label of known) {
        if (!text.includes(`"${label}"`)) continue;
        const quoted = `"${escapeRegExp(label)}"`;
        text = text.replace(new RegExp(`${quoted} \\((\\S+?)\\)(?=[\\s.,;:]|$)`, "g"), "$1");
        // `action "name"` is a developer's own name for an action, not page text.
        text = text.replace(new RegExp(`(action )?${quoted}`, "g"), (match, action) => (action ? match : "(label omitted)"));
      }
      // To the last quote: a label, and an element id, can contain quotes, spaces and brackets themselves.
      text = text.replace(/ (on|in) "[\s\S]*"(?: \(([^\s"]+?)\)(?=[\s.,;:]|$))?/g, (_match, word, target) => ` ${word} ${target ?? "an element"}`);
    }
    return cleanText(stripUrlSecrets(shortenUrls(text, origin)), max);
  };
}

function pagePath(page: string | undefined): string {
  if (!page) return "";
  try {
    const url = new URL(page);
    if (url.protocol !== "http:" && url.protocol !== "https:") return url.protocol;
    return cleanText(`${url.origin}${url.pathname}`, TEXT_CAPS.page);
  } catch {
    return "";
  }
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null;
}

// ── findings ─────────────────────────────────────────────────────────

function rank(severity: Severity): number {
  return SEVERITIES.indexOf(severity);
}

function delayOf(insight: Insight): number {
  return Math.round(finite(insight.impact?.estimatedDelayMs));
}

/** A typing run is one insight that covers several keystrokes. */
function occurrences(insight: Insight): number {
  return Math.max(1, Math.round(finite(insight.metadata?.keystrokeCount)));
}

function strongestFirst(a: Insight, b: Insight): number {
  return rank(b.severity) - rank(a.severity) || delayOf(b) - delayOf(a) || finite(b.confidence) - finite(a.confidence);
}

function evidenceText(e: Evidence): string {
  // These values only say how the link was made. A match by time is weaker than a trace: always say so.
  if (e.value === "unknown") return e.label;
  if (e.value === "trace") return "traced from the trigger, not matched by time";
  if (e.value === "time" || e.value === "time-window") return /matched by time/.test(e.label) ? e.label : `${e.label} (matched by time)`;
  // The label already gives the count, or names one task.
  if (e.unit === "count" && e.threshold === undefined && (e.label.includes(` ${e.value} `) || e.label.startsWith("Overlapping long task:"))) return e.label;
  const unit = e.unit === "ms" ? " ms" : e.unit === "%" ? "%" : "";
  const limit = e.threshold === undefined ? "" : ` (threshold ${e.threshold}${unit})`;
  return `${e.label}: ${e.value}${typeof e.value === "number" ? unit : ""}${limit}`;
}

/** React's own entry points: true, but they name nobody's code. */
const REACT_INTERNAL = /^(?:dispatch(?:Discrete|Continuous)?Event|performWork\w*|flushWork|processRootSchedule\w*)$/;

interface Step {
  start: number;
  /** Which steps to keep when there are too many. */
  weight: number;
  text: string;
}

/** Long tasks are matched to an interaction by time, so they are only said to overlap it. */
function chainOf(trace: TraceSummary, trigger: string, clean: Clean): string[] {
  const steps: Step[] = [];
  const renders = new Map<string, { start: number; count: number; ms: number }>();
  for (const span of trace.spans) {
    const ms = Math.round(finite(span.end - span.start));
    if (span.kind === "network") {
      // The detail starts with the status; the rest can be error text.
      const status = Number(/^\d{1,3}(?=\s|$)/.exec(span.detail ?? "")?.[0]);
      const outcome = status === 0 ? " (failed)" : status >= 400 ? ` (HTTP ${status})` : "";
      steps.push({ start: span.start, weight: 1e6 + ms, text: `${span.label} ${ms} ms${outcome}` });
    } else if (span.kind === "longtask") {
      const script = span.detail && !REACT_INTERNAL.test(span.detail) ? span.detail : "";
      steps.push({ start: span.start, weight: 1e6 + ms, text: `overlapping long task ${ms} ms${script ? ` in ${script}` : ""}` });
    } else if (span.kind === "render") {
      const entry = renders.get(span.label);
      if (entry) {
        entry.count += 1;
        entry.ms += ms;
      } else renders.set(span.label, { start: span.start, count: 1, ms });
    }
  }
  const components = Array.from(renders, ([name, r]) => ({ name, ...r })).sort((a, b) => b.ms - a.ms || b.count - a.count || a.start - b.start);
  for (const r of components.slice(0, MAX_CHAIN_COMPONENTS)) {
    steps.push({ start: r.start, weight: r.count + r.ms, text: r.count > 1 ? `render ${r.name} x${r.count}` : `render ${r.name}` });
  }
  const rest = components.slice(MAX_CHAIN_COMPONENTS);
  if (rest.length > 0) {
    const plural = rest.length === 1 ? "" : "s";
    steps.push({ start: Math.max(...rest.map((r) => r.start)), weight: 0, text: `render ${rest.length} more component${plural}` });
  }
  const kept = steps
    .sort((a, b) => b.weight - a.weight)
    .slice(0, MAX_CHAIN - 1)
    .sort((a, b) => a.start - b.start);
  return [trigger, ...kept.map((s) => clean(s.text, TEXT_CAPS.step))];
}

type Trigger = { eventType: string; target: string };

interface Triggers {
  traces: Map<string, TraceSummary>;
  of(traceId: string | undefined): Trigger | undefined;
}

function indexTriggers(snapshot: PerfSnapshot): Triggers {
  const traces = new Map<string, TraceSummary>();
  for (const trace of snapshot.traces ?? []) traces.set(trace.traceId, trace);
  // Snapshots hold the latest 100 traces; older triggers may still be in the events.
  const events = new Map<string, UIEvent>();
  for (const event of snapshot.events ?? []) {
    if (event.type === "ui" && event.traceId && (event.startsTrace || !events.has(event.traceId))) events.set(event.traceId, event);
  }
  return { traces, of: (traceId) => (traceId ? (traces.get(traceId)?.trigger ?? events.get(traceId)) : undefined) };
}

function triggerText(trigger: Trigger, clean: Clean): string {
  return clean(`${trigger.eventType} ${trigger.target}`, TEXT_CAPS.trigger);
}

/** Findings within `options`, and how many it left out. */
function createFindings(snapshot: PerfSnapshot, triggers: Triggers, clean: Clean, options: ReportOptions): Pick<PerfReport, "findings" | "omitted"> {
  const groups = new Map<string, { insights: Insight[]; trigger: string; trace?: TraceSummary }>();
  for (const insight of (snapshot.insights ?? []).slice().sort(strongestFirst)) {
    const traceId = insight.traceId ?? insight.metadata?.traceId;
    const trace = traceId ? triggers.traces.get(traceId) : undefined;
    const start = triggers.of(traceId);
    const target = start ? clean(start.target, TEXT_CAPS.trigger) : "";
    const key = cleanText(`${insight.issueType}|${clean(insight.source, TEXT_CAPS.source)}|${target}`, TEXT_CAPS.key);
    const group = groups.get(key);
    if (group) group.insights.push(insight);
    else groups.set(key, { insights: [insight], trigger: start ? triggerText(start, clean) : "", trace });
  }

  // Texts are cleaned only for the findings that are shown.
  const { limit, min } = resolveOptions(options);
  const shown = Array.from(groups)
    .filter(([, group]) => rank(group.insights[0]!.severity) >= min)
    .slice(0, limit);
  const findings: PerfFinding[] = [];
  for (const [key, { insights, trigger, trace }] of shown) {
    const top = insights[0]!;
    const finding: PerfFinding = {
      key,
      id: clean(top.id, TEXT_CAPS.id),
      type: top.issueType,
      severity: top.severity,
      confidence: finite(top.confidence),
      source: clean(top.source, TEXT_CAPS.source),
      count: insights.reduce((sum, insight) => sum + occurrences(insight), 0),
      delayMs: delayOf(top),
      message: clean(top.message, TEXT_CAPS.message),
      cause: clean(top.cause, TEXT_CAPS.cause),
      fix: clean(top.possibleFix, TEXT_CAPS.fix),
      evidence: (top.evidence ?? [])
        .slice()
        .sort((a, b) => finite(b.weight) - finite(a.weight))
        .slice(0, MAX_EVIDENCE)
        .map((e) => clean(evidenceText(e), TEXT_CAPS.evidence)),
    };
    if (trigger) finding.trigger = trigger;
    if (top.metadata?.impactEstimated === true || top.metadata?.renderCostUnknown === true) finding.estimated = true;
    if (trace && trigger) {
      const chain = chainOf(trace, trigger, clean);
      if (chain.length > 1) finding.chain = chain;
    }
    findings.push(finding);
  }
  return { findings, omitted: groups.size - findings.length };
}

function createPending(snapshot: PerfSnapshot, triggers: Triggers, clean: Clean, open: ReportEnvironment["openRequests"] = []): PendingRequest[] {
  const budget = snapshot.budgets?.networkRequestMs ?? Infinity;
  return open
    .map((r) => {
      const elapsedMs = Math.max(0, Math.round(finite(snapshot.capturedAt) - finite(r.startedAt)));
      const pending: PendingRequest = { request: clean(`${r.method} ${r.url}`, TEXT_CAPS.step), elapsedMs };
      if (r.traceId !== undefined) {
        const start = triggers.of(r.traceId);
        pending.trigger = start ? triggerText(start, clean) : "an earlier interaction";
      }
      if (elapsedMs > budget) pending.overBudget = true;
      return pending;
    })
    .sort((a, b) => Number(b.trigger !== undefined) - Number(a.trigger !== undefined) || b.elapsedMs - a.elapsedMs)
    .slice(0, MAX_PENDING);
}

/** True while a request that an interaction started is open: its delay is not known yet. */
export function isUnfinished(report: PerfReport): boolean {
  return (report.pending ?? []).some((p) => p.trigger !== undefined);
}

/** True when the report has anything to say. `score` can still be null, when data is missing. */
export function measuredAnything(report: PerfReport): boolean {
  return report.totals.interactions > 0 || report.findings.length + report.omitted > 0 || isUnfinished(report);
}

function resolveOptions(options: ReportOptions | undefined): { limit: number; min: number } {
  const requested = options?.limit;
  const limit =
    typeof requested === "number" && Number.isFinite(requested) ? Math.min(MAX_REPORT_LIMIT, Math.max(0, Math.floor(requested))) : DEFAULT_REPORT_LIMIT;
  return { limit, min: Math.max(0, rank(options?.minSeverity ?? "low")) };
}

/** Applies `limit` and `minSeverity` to a report (again), keeping `omitted` right. */
export function limitReport(report: PerfReport, options: ReportOptions = {}): PerfReport {
  const { limit, min } = resolveOptions(options);
  const findings = report.findings.filter((f) => rank(f.severity) >= min).slice(0, limit);
  return { ...report, findings, omitted: report.omitted + report.findings.length - findings.length };
}

// ── notes ────────────────────────────────────────────────────────────

function hasRenderTimings(snapshot: PerfSnapshot): boolean {
  return (
    (snapshot.summary.topComponents ?? []).some((c) => c.maxMs > 0) ||
    (snapshot.events ?? []).some((e) => e.type === "render" && (e.durationMs > 0 || (e.selfDurationMs ?? 0) > 0))
  );
}

/** As `notRecorded` names a session without render tracking. */
export const RENDERS_OFF = "renders (off)";

/** From here on a piece of the engine's own work is worth a note. */
const LONG_TASK_MS = 50;

/** Why the data may be incomplete, and whether any of it could hide a slow interaction. */
function createNotes(snapshot: PerfSnapshot, env: ReportEnvironment, react: ReportReactStatus, interacted: boolean): { notes: string[]; complete: boolean; renders: boolean } {
  const { summary } = snapshot;
  const notes: string[] = [];
  let complete = true;
  const gap = (note: string): void => {
    notes.push(note);
    complete = false;
  };
  if (env.sampled === false) return { notes: ["Nothing was recorded: sampleRate excluded this page load."], complete: false, renders: false };
  if (!interacted) gap(NO_INTERACTIONS);
  if (snapshot.paused) gap("Recording is paused, so recent activity is missing.");
  const rendersOff = env.notRecorded?.includes(RENDERS_OFF) ?? false;
  if (react === "waiting" && !rendersOff) {
    if (env.reactOnPage === false) {
      notes.push(
        "No React was found on this page, so no renders are recorded. Shadow roots and very large pages are not searched completely: if the app does use React, make the engine the first import of the entry file.",
      );
    } else if (env.reactOnPage) {
      gap("React is on this page but loaded before the engine, so no renders are recorded. Make the engine the first import of the entry file.");
    } else {
      gap(
        "React has not registered with the engine. Either it loaded first (make the engine the first import of the entry file) or this page does not use React. No renders are recorded.",
      );
    }
  } else if (react === "not-installed" && !rendersOff) {
    notes.push("React renders are not recorded: instrumentReact() was not called. Ignore this if the app does not use React.");
  }
  if (summary.renders > 0 && !hasRenderTimings(snapshot)) {
    gap("Renders have no timings (a React production build), so render findings rest on counts. Use a development or profiling build for costs.");
  }
  if (snapshot.droppedEvents > 0) {
    gap(`${snapshot.droppedEvents} older events were dropped to bound memory, so early activity may be missing.`);
  }
  if (env.notRecorded === undefined) {
    gap("Made from a snapshot alone, which does not say what was turned off or still pending. session.getReport() does.");
  } else if (env.notRecorded.length > 0) {
    notes.push(`Not recorded here: ${env.notRecorded.join(", ")}.`);
    // Web Vitals describe the page load, not an interaction. Renders have their own headline.
    if (env.notRecorded.some((name) => name !== RENDERS_OFF && !name.startsWith("Web Vitals"))) complete = false;
  }
  const longest = Math.round(finite(snapshot.selfTime?.longestMs));
  if (longest >= LONG_TASK_MS) {
    notes.push(`performance-engine itself blocked this page for up to ${longest} ms at once. That is left out of the findings, budgets and score.`);
  }
  return { notes, complete, renders: !rendersOff && react !== "waiting" && react !== "not-installed" };
}

/** A version is printed as plain text, so it must look like one. */
export function readVersion(value: unknown): string {
  return typeof value === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}[\w.+-]{0,30}$/.test(value) ? value : "unknown";
}

// ── report ───────────────────────────────────────────────────────────

/** Digest of a snapshot. `environment` adds what a snapshot does not carry (`session.getReport()` does this). */
export function createReport(snapshot: PerfSnapshot, options: ReportOptions = {}, environment: ReportEnvironment = {}): PerfReport {
  const page = pagePath(environment.page);
  const clean = createCleaner(snapshot, /^https?:\/\/[^/]+/.exec(page)?.[0] ?? "");
  const { summary, vitals } = snapshot;
  const seenReact = (snapshot.events ?? []).some((e) => e.type === "render" && e.source === "react-hook");
  const react = environment.react ?? (seenReact ? "active" : "unknown");
  const interacted = summary.interactions > 0 || (snapshot.traces ?? []).length > 0;
  const triggers = indexTriggers(snapshot);
  const pending = createPending(snapshot, triggers, clean, environment.openRequests);
  const { notes, complete, renders } = createNotes(snapshot, environment, react, interacted);
  const budgets: PerfReport["budgets"] = [];
  for (const b of summary.budgets ?? []) {
    if ((b.status === "warn" || b.status === "fail") && b.actual !== null) {
      budgets.push({ key: b.key, actual: Math.round(finite(b.actual) * 10) / 10, limit: b.limit, status: b.status });
    }
  }

  const report: PerfReport = {
    v: REPORT_VERSION,
    engineVersion: readVersion(snapshot.engineVersion),
    sessionId: snapshot.sessionId,
    page,
    capturedAt: Math.round(finite(snapshot.timeOrigin) + finite(snapshot.capturedAt)),
    react,
    score: finite(summary.score),
    incomplete: !complete,
    totals: {
      interactions: finite(summary.interactions),
      renders: finite(summary.renders),
      requests: finite(summary.requests),
      longTasks: finite(summary.longTasks),
    },
    vitals: {
      lcp: finiteOrNull(vitals?.lcp),
      inp: finiteOrNull(vitals?.inp),
      cls: finiteOrNull(vitals?.cls),
      fcp: finiteOrNull(vitals?.fcp),
      ttfb: finiteOrNull(vitals?.ttfb),
    },
    budgets,
    pending,
    ...createFindings(snapshot, triggers, clean, options),
    notes,
  };
  if (snapshot.selfTime) report.totals.engineMs = Math.round(finite(snapshot.selfTime.totalMs));
  if (!complete || !renders || isUnfinished(report)) report.score = null;
  return report;
}
