/** Markdown for a report: short enough for an agent's context, readable by a person. Pure. */

import type { BudgetKey } from "../types/insights.js";
import { cleanText, escapeMarkdown } from "./text.js";
import { isUnfinished, type PendingRequest, type PerfFinding, type PerfReport } from "./report.js";

const BUDGET_TEXT: Record<BudgetKey, [name: string, unit: string]> = {
  interactionLatencyMs: ["interaction latency (p75)", " ms"],
  longTaskMs: ["longest long task", " ms"],
  componentRenderMs: ["slowest component render", " ms"],
  rendersPerInteraction: ["renders per interaction", ""],
  networkRequestMs: ["slowest request", " ms"],
  wastedRenderPct: ["wasted renders", "%"],
};

function code(text: string): string {
  return `\`${cleanText(text, 500)}\``;
}

/** Text that may contain names from the page, inside a line that never starts with it. */
function prose(text: string): string {
  return escapeMarkdown(cleanText(text, 500));
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function headline(report: PerfReport): string {
  const total = report.findings.length + report.omitted;
  const { interactions } = report.totals;
  const seen = plural(interactions, "recorded interaction");
  if (total > 0) {
    return `**${plural(total, "finding")}** from ${seen}${report.omitted > 0 ? `; ${report.omitted} not shown` : ""}.${
      isUnfinished(report) ? " **NOT FINISHED:** a request is still pending, see below." : report.incomplete ? " The data is incomplete, see the notes." : ""
    }`;
  }
  if (isUnfinished(report)) return "**NOT FINISHED. This is not a healthy result.** A request that an interaction started is still pending.";
  if (interactions > 0 && report.incomplete) {
    return `**Incomplete data. This is not a healthy result.** Nothing was found in ${seen}, but something is missing, see the notes.`;
  }
  if (report.score === null && interactions === 0) return "**NOTHING MEASURED YET. This is not a healthy result.** See the notes.";
  if (report.budgets.some((b) => b.status === "fail")) return `**A budget is over its limit**, without a finding that explains it, in ${seen}.`;
  if (report.score === null) {
    return `**No problems found in what was measured**, in ${seen}. React renders are not tracked on this page, so render problems would not show here.`;
  }
  return `**No problems found** in ${seen}. Only what was used while recording was measured.`;
}

function vitalsLine(report: PerfReport): string {
  const v = report.vitals;
  const parts: string[] = [];
  const ms = (name: string, value: number | null): void => {
    if (value !== null) parts.push(`${name} ${Math.round(value)} ms`);
  };
  ms("LCP", v.lcp);
  ms("INP", v.inp);
  if (v.cls !== null) parts.push(`CLS ${Math.round(v.cls * 1000) / 1000}`);
  ms("FCP", v.fcp);
  ms("TTFB", v.ttfb);
  return parts.join(", ");
}

function findingLines(f: PerfFinding, index: number): string[] {
  const facts = [`${f.delayMs} ms${f.estimated ? " (estimated)" : ""}`, `confidence ${f.confidence}`];
  if (f.count > 1) facts.push(`seen ${f.count} times, worst shown`);
  const lines = [`## ${index}. ${f.severity}: ${f.type} in ${code(f.source)}`, "", `- Problem: ${prose(f.message)}`, `- Delay: ${facts.join(", ")}`];
  // The timeline starts with the trigger.
  if (f.trigger && !f.chain) lines.push(`- Trigger: ${code(f.trigger)}`);
  lines.push(`- Cause: ${prose(f.cause)}`, `- Fix: ${prose(f.fix)}`);
  if (f.evidence.length > 0) lines.push(`- Evidence: ${f.evidence.map(prose).join("; ")}`);
  if (f.chain && f.chain.length > 0) lines.push(`- Timeline: ${f.chain.map(code).join(" → ")}`);
  lines.push(`- Key: ${code(f.key)}`);
  return lines;
}

function pendingText(p: PendingRequest): string {
  const by = p.trigger === undefined ? "" : `, started by ${prose(p.trigger)}`;
  return `${prose(p.request)} still pending after ${(p.elapsedMs / 1000).toFixed(1)} s${by}${p.overBudget ? " (over the request budget)" : ""}`;
}

export function formatReport(report: PerfReport): string {
  const t = report.totals;
  const lines = [`# Performance report${report.page ? `: ${code(report.page)}` : ""}`, "", headline(report), ""];
  const pending = report.pending ?? [];
  if (pending.length > 0) lines.push("Still pending:", ...pending.map((p) => `- ${pendingText(p)}`), "");
  if (report.notes.length > 0) lines.push("Notes from the page:", ...report.notes.map((n) => `- ${prose(n)}`), "");
  if (report.score !== null) lines.push(`- Score: ${report.score}/100`);
  lines.push(
    `- Recorded: ${plural(t.interactions, "interaction")}, ${plural(t.renders, "render")}, ${plural(t.requests, "request")}, ${plural(t.longTasks, "long task")}`,
  );
  if (t.engineMs !== undefined) lines.push(`- performance-engine's own work: ${t.engineMs} ms in total, not counted above or in findings`);
  const vitals = vitalsLine(report);
  if (vitals) lines.push(`- Web Vitals: ${vitals}`);
  if (report.budgets.length > 0) {
    const text = report.budgets.map((b) => {
      const [name, unit] = BUDGET_TEXT[b.key];
      return `${name} ${b.actual}${unit} (limit ${b.limit}${unit}${b.status === "warn" ? ", close" : ""})`;
    });
    lines.push(`- Budgets: ${text.join("; ")}`);
  }
  lines.push(`- React: ${report.react}. Session: ${code(report.sessionId)}. Captured: ${isoTime(report.capturedAt)}. Engine ${report.engineVersion}.`);
  report.findings.forEach((f, i) => lines.push("", ...findingLines(f, i + 1)));
  return `${lines.join("\n")}\n`;
}

function isoTime(epochMs: number): string {
  const date = new Date(epochMs);
  return Number.isNaN(date.getTime()) ? "unknown" : date.toISOString();
}
