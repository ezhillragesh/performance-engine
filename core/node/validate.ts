/**
 * Reports arrive from a web page, so they are rebuilt field by field: unknown
 * keys are dropped, text is cleaned and capped, numbers are checked, lists are
 * bounded. Nothing here recurses, so nesting depth does not matter.
 */

import { isLoopbackOrigin } from "../report/loopback.js";
import {
  MAX_CHAIN,
  MAX_EVIDENCE,
  MAX_PENDING,
  MAX_REPORT_LIMIT,
  REPORT_VERSION,
  SEVERITIES,
  TEXT_CAPS,
  isUnfinished,
  readVersion,
  type PendingRequest,
  type PerfFinding,
  type PerfReport,
  type ReportReactStatus,
} from "../report/report.js";
import { cleanText } from "../report/text.js";
import type { BudgetKey, IssueType, Severity } from "../types/insights.js";

/** A report as the hub keeps it. `origin` is the browser's Origin header, not a claim of the page. */
export interface StoredReport {
  origin: string;
  /** Epoch ms of the last change; repeats of the same report do not count. */
  receivedAt: number;
  report: PerfReport;
}

type Fields = Record<string, unknown>;

const REACT_STATUSES: readonly ReportReactStatus[] = ["not-installed", "waiting", "active", "unknown"];
const BUDGET_KEYS: readonly BudgetKey[] = [
  "interactionLatencyMs",
  "longTaskMs",
  "componentRenderMs",
  "rendersPerInteraction",
  "networkRequestMs",
  "wastedRenderPct",
];
/** One more than a page sends, for the note about rejected findings. */
const MAX_NOTES = 11;

function fields(value: unknown): Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {};
}

function list(value: unknown, max: number): unknown[] {
  return Array.isArray(value) ? value.slice(0, max) : [];
}

function texts(value: unknown, maxItems: number, maxLength: number): string[] {
  return list(value, maxItems)
    .map((item) => cleanText(item, maxLength))
    .filter((item) => item !== "");
}

/** Finite and not negative, else 0. */
function amount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function amountOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return allowed.find((item) => item === value);
}

function readFinding(value: unknown): PerfFinding | null {
  const f = fields(value);
  const severity = oneOf<Severity>(f.severity, SEVERITIES);
  // Not checked against today's rule names: a newer engine in the page may have more.
  const type = typeof f.type === "string" && /^[a-z][a-z0-9-]{0,59}$/.test(f.type) ? (f.type as IssueType) : undefined;
  const key = cleanText(f.key, TEXT_CAPS.key);
  const id = cleanText(f.id, TEXT_CAPS.id);
  if (!severity || !type || !key || !id) return null;
  const finding: PerfFinding = {
    key,
    id,
    type,
    severity,
    confidence: Math.min(1, amount(f.confidence)),
    source: cleanText(f.source, TEXT_CAPS.source),
    count: Math.max(1, Math.round(amount(f.count))),
    delayMs: Math.round(amount(f.delayMs)),
    message: cleanText(f.message, TEXT_CAPS.message),
    cause: cleanText(f.cause, TEXT_CAPS.cause),
    fix: cleanText(f.fix, TEXT_CAPS.fix),
    evidence: texts(f.evidence, MAX_EVIDENCE, TEXT_CAPS.evidence),
  };
  const trigger = cleanText(f.trigger, TEXT_CAPS.trigger);
  if (trigger) finding.trigger = trigger;
  if (f.estimated === true) finding.estimated = true;
  const chain = texts(f.chain, MAX_CHAIN, TEXT_CAPS.step);
  if (chain.length > 0) finding.chain = chain;
  return finding;
}

function readPending(value: unknown): PendingRequest | null {
  const p = fields(value);
  const request = cleanText(p.request, TEXT_CAPS.step);
  if (!request) return null;
  const pending: PendingRequest = { request, elapsedMs: Math.round(amount(p.elapsedMs)) };
  const trigger = cleanText(p.trigger, TEXT_CAPS.trigger);
  if (trigger) pending.trigger = trigger;
  if (p.overBudget === true) pending.overBudget = true;
  return pending;
}

/** Page address on the sending origin; anything else falls back to the origin. */
function readPage(value: unknown, origin: string): string {
  try {
    const url = new URL(String(value));
    if (url.origin === origin) return cleanText(`${origin}${url.pathname}`, TEXT_CAPS.page);
  } catch {
    // not a URL
  }
  return origin;
}

/** The report rebuilt from untrusted JSON, or null when it is not one. */
export function readReport(value: unknown, origin: string): PerfReport | null {
  const r = fields(value);
  if (r.v !== REPORT_VERSION) return null;
  if (typeof r.sessionId !== "string" || !/^[\w-]{1,80}$/.test(r.sessionId)) return null;
  const totals = fields(r.totals);
  const vitals = fields(r.vitals);
  const budgets: PerfReport["budgets"] = [];
  for (const item of list(r.budgets, BUDGET_KEYS.length)) {
    const b = fields(item);
    const key = oneOf(b.key, BUDGET_KEYS);
    const status = oneOf(b.status, ["warn", "fail"] as const);
    if (key && status) budgets.push({ key, actual: amount(b.actual), limit: amount(b.limit), status });
  }
  const sent = Array.isArray(r.findings) ? r.findings.length : 0;
  const findings = list(r.findings, MAX_REPORT_LIMIT)
    .map(readFinding)
    .filter((f): f is PerfFinding => f !== null);
  const rejected = sent - findings.length;
  const notes = texts(r.notes, MAX_NOTES, TEXT_CAPS.note);
  if (rejected > 0) notes.push(`${rejected} finding${rejected === 1 ? "" : "s"} from the page could not be read and ${rejected === 1 ? "is" : "are"} missing here.`);
  const score = amountOrNull(r.score);
  const engineMs = amountOrNull(totals.engineMs);
  const report: PerfReport = {
    v: REPORT_VERSION,
    engineVersion: readVersion(r.engineVersion),
    sessionId: r.sessionId,
    page: readPage(r.page, origin),
    capturedAt: amount(r.capturedAt),
    react: oneOf(r.react, REACT_STATUSES) ?? "unknown",
    score: score === null ? null : Math.min(100, score),
    incomplete: rejected > 0 || (typeof r.incomplete === "boolean" ? r.incomplete : score === null),
    totals: {
      interactions: Math.round(amount(totals.interactions)),
      renders: Math.round(amount(totals.renders)),
      requests: Math.round(amount(totals.requests)),
      longTasks: Math.round(amount(totals.longTasks)),
      ...(engineMs === null ? {} : { engineMs: Math.round(engineMs) }),
    },
    vitals: {
      lcp: amountOrNull(vitals.lcp),
      inp: amountOrNull(vitals.inp),
      cls: amountOrNull(vitals.cls),
      fcp: amountOrNull(vitals.fcp),
      ttfb: amountOrNull(vitals.ttfb),
    },
    budgets,
    pending: list(r.pending, MAX_PENDING)
      .map(readPending)
      .filter((p): p is PendingRequest => p !== null),
    findings,
    omitted: Math.round(amount(r.omitted)) + rejected,
    notes,
  };
  // The same rule as in the page: a gap is never a healthy score.
  if (report.incomplete || report.totals.interactions === 0 || isUnfinished(report)) report.score = null;
  return report;
}

/** Another hub process's list, checked as strictly as a page's report. */
export function readStoredReports(value: unknown, max: number): StoredReport[] {
  const out: StoredReport[] = [];
  for (const item of list(value, max)) {
    const s = fields(item);
    if (typeof s.origin !== "string" || !isHttpOrigin(s.origin)) continue;
    const report = readReport(s.report, s.origin);
    if (report) out.push({ origin: s.origin, receivedAt: amount(s.receivedAt), report });
  }
  return out;
}

/** A serialized http(s) origin such as `https://staging.example.com`. */
export function isHttpOrigin(value: string): boolean {
  if (isLoopbackOrigin(value)) return true;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
  } catch {
    return false;
  }
}
