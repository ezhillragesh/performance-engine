import { describe, expect, it } from "vitest";
import { analyzeContext } from "../analyzer/engine.js";
import { buildAnalysisContext } from "../analyzer/context.js";
import { DEFAULT_BUDGETS } from "../analyzer/budgets.js";
import { computeSummary } from "../analyzer/summary.js";
import { buildTraceSummaries } from "../analyzer/traces.js";
import { formatReport } from "../report/markdown.js";
import { createReport, limitReport, REPORT_VERSION } from "../report/report.js";
import { cleanText } from "../report/text.js";
import { emptyWebVitals } from "../tracker/webVitals.js";
import type { TrackedEvent } from "../types/events.js";
import type { Insight } from "../types/insights.js";
import type { PerfSnapshot } from "../types/protocol.js";
import { longTask, syntheticEvents, TraceBuilder, ui } from "./fixtures.js";

function snapshotOf(events: TrackedEvent[], patch: Partial<PerfSnapshot> = {}): PerfSnapshot {
  const sorted = events.slice().sort((a, b) => a.timestamp - b.timestamp);
  const context = buildAnalysisContext(sorted);
  const insights = analyzeContext(context, { budgets: DEFAULT_BUDGETS });
  return {
    sessionId: "session-1",
    engineVersion: "1.2.3",
    capturedAt: 5000,
    timeOrigin: 1_700_000_000_000,
    paused: false,
    insights,
    events: sorted,
    droppedEvents: 0,
    traces: buildTraceSummaries(context, insights, 100),
    summary: computeSummary(context, insights, DEFAULT_BUDGETS),
    budgets: DEFAULT_BUDGETS,
    vitals: emptyWebVitals(),
    ...patch,
  };
}

const LABEL = 'Pay Jane "JD" Doe (VIP)';

function slowClick(at: number, target = "button#pay", label = LABEL): TrackedEvent[] {
  const b = new TraceBuilder();
  b.trigger("click", at, { target, label });
  b.commitAt(at + 400, ["App", "Table"]);
  return b.events;
}

function insight(patch: Partial<Insight>): Insight {
  return {
    id: "long-task|a|1",
    issueType: "long-task",
    category: "main-thread",
    severity: "medium",
    source: "a",
    message: "m",
    cause: "c",
    possibleFix: "f",
    confidence: 0.5,
    impact: { estimatedDelayMs: 10 },
    evidence: [],
    ...patch,
  };
}

const ACTIVE = { react: "active", page: "http://localhost:5173/orders?token=abc#frag", notRecorded: [] } as const;

describe("createReport", () => {
  it("groups repeats under one key that survives a reload", () => {
    const first = createReport(snapshotOf([...slowClick(1000), ...slowClick(5000), ...slowClick(9000)]), {}, ACTIVE);
    const second = createReport(snapshotOf(slowClick(300), { sessionId: "session-2" }), {}, ACTIVE);
    const a = first.findings.find((f) => f.type === "interaction-render-latency")!;
    const b = second.findings.find((f) => f.type === "interaction-render-latency")!;
    expect(a.count).toBe(3);
    expect(b.count).toBe(1);
    expect(a.key).toBe(b.key);
    expect(a.key).toBe(`interaction-render-latency|${a.source}|button#pay`);
    expect(a.id).not.toBe(b.id);
    expect(a.trigger).toBe("click button#pay");
    expect(a.chain![0]).toBe("click button#pay");
  });

  it("counts every keystroke of a grouped typing run", () => {
    const report = createReport(snapshotOf([], { insights: [insight({ metadata: { keystrokeCount: 7 } }), insight({ id: "x", metadata: { keystrokeCount: 2 } })] }));
    expect(report.findings[0]!.count).toBe(9);
  });

  it("keeps the page to origin and path, and time as epoch ms", () => {
    const report = createReport(snapshotOf(slowClick(1000)), {}, ACTIVE);
    expect(report).toMatchObject({ v: REPORT_VERSION, page: "http://localhost:5173/orders", capturedAt: 1_700_000_005_000 });
  });

  it("orders by severity and applies limit and minSeverity, counting what it left out", () => {
    const insights = (["low", "critical", "medium", "high"] as const).map((severity) => insight({ id: severity, source: severity, severity }));
    const snapshot = snapshotOf([], { insights });
    expect(createReport(snapshot).findings.map((f) => f.severity)).toEqual(["critical", "high", "medium", "low"]);
    const limited = createReport(snapshot, { limit: 1, minSeverity: "high" });
    expect(limited.findings).toHaveLength(1);
    expect(limited.omitted).toBe(3);
    expect(limitReport(createReport(snapshot), { limit: Number.NaN }).findings).toHaveLength(4);
    expect(createReport(snapshotOf([], { insights: Array.from({ length: 80 }, (_, i) => insight({ id: `${i}`, source: `${i}` })) }), { limit: 999 }).findings).toHaveLength(50);
  });

  it("says a match by time is a match by time", () => {
    const b = new TraceBuilder();
    b.trigger("click", 1000, { target: "button#go" });
    const task = longTask(1010, 300, { traceId: b.traceId });
    const report = createReport(snapshotOf([...b.events, task]), {}, ACTIVE);
    const text = JSON.stringify(report);
    expect(report.findings.some((f) => f.type === "long-task" && f.evidence.some((e) => e.includes("matched by time")))).toBe(true);
    expect(text).toContain("overlapping long task 300 ms");
    expect(text).not.toMatch(/caus(ed|ally)[^"]*long task/i);
  });
});

describe("privacy", () => {
  it("never carries UI labels", () => {
    const events = [...slowClick(1000), longTask(1050, 200)];
    const typing = new TraceBuilder();
    typing.trigger("input", 8000, { target: "input#q", label: "Search patients", editable: true });
    typing.commitAt(8010, Array.from({ length: 12 }, (_, i) => `Row${i}`));
    const report = createReport(snapshotOf([...events, ...typing.events]), { limit: 50 }, ACTIVE);
    expect(report.findings.length).toBeGreaterThan(1);
    const text = JSON.stringify(report) + formatReport(report);
    for (const part of ["Jane", "JD", "VIP", "Search patients"]) expect(text).not.toContain(part);
    expect(text).toContain("button#pay");
    expect(text).toContain("input#q");
  });

  it("removes a label it no longer has the event for", () => {
    const withLabel = [
      insight({ id: "1", message: 'First render after click on "Jane" (button#pay) took 9ms.' }),
      insight({ id: "2", source: "b", message: 'Typing in "Jane (x)" (input.w-[calc(1px)]): 3 keystrokes (slow).' }),
    ];
    const report = createReport(snapshotOf([], { insights: withLabel }));
    expect(report.findings.map((f) => f.message)).toEqual([
      "First render after click on button#pay took 9ms.",
      "Typing in input.w-[calc(1px)]: 3 keystrokes (slow).",
    ]);
  });

  it("keeps developer action names", () => {
    const report = createReport(snapshotOf([ui("click", 1, { label: "Open" })], { insights: [insight({ message: 'First render after action "Open" took 9ms.' })] }));
    expect(report.findings[0]!.message).toBe('First render after action "Open" took 9ms.');
  });

  it("shows a failed request by status, never by its error text", () => {
    const b = new TraceBuilder();
    b.trigger("click", 1000);
    b.request("/api/pay", 1010, 700, { status: 0, error: "customer jane@example.com left" });
    b.commitAt(1750, ["App"]);
    const report = createReport(snapshotOf(b.events), {}, ACTIVE);
    expect(JSON.stringify(report)).not.toContain("jane@example.com");
    expect(JSON.stringify(report)).toContain("GET /api/pay 700 ms (failed)");
  });

  it("strips credentials and query values", () => {
    const report = createReport(snapshotOf([], { insights: [insight({ message: "GET https://u:p4ss@x.test/a?token=abc&b=2 took 9ms" })] }));
    expect(report.findings[0]!.message).toBe("GET https://x.test/a took 9ms");
  });

  it("removes hidden characters, code and links from text", () => {
    expect(cleanText("a\u202eb\u200bc\n# x `y` <b> ![i](http://e.test)\u{E0041}", 200)).toBe("a b c # x y b ![i] (http://e.test)");
    const long = cleanText("é".repeat(500), 100);
    expect(long).toHaveLength(100);
    expect(cleanText(long, 100)).toBe(long);
    expect(cleanText(`${"x".repeat(98)}😀😀`, 100)).toBe(`${"x".repeat(98)}…`);
  });
});

describe("notes and headline", () => {
  const idle = snapshotOf([]);

  it("an idle page is not a healthy page", () => {
    const report = createReport(idle, {}, ACTIVE);
    expect(report.score).toBeNull();
    expect(report.notes[0]).toMatch(/^No interaction has been recorded/);
    const text = formatReport(report);
    expect(text).toContain("NOTHING MEASURED YET");
    expect(text).not.toMatch(/No problems found|Score/);
  });

  it("a used page without findings says so, and has no notes", () => {
    const b = new TraceBuilder();
    b.trigger("click", 1000);
    b.commitAt(1005, ["App"], { durationMs: 1, selfDurationMs: 1 });
    const report = createReport(snapshotOf(b.events), {}, ACTIVE);
    expect(report.findings).toEqual([]);
    expect(report.notes).toEqual([]);
    expect(report.score).toBe(100);
    expect(formatReport(report)).toContain("**No problems found** in 1 recorded interaction.");
  });

  it.each([
    ["React loaded first", idle, { react: "waiting" }, /React has not registered/],
    ["no instrumentReact", idle, { react: "not-installed" }, /instrumentReact\(\) was not called/],
    ["paused", { ...idle, paused: true }, ACTIVE, /paused/],
    ["dropped events", { ...idle, droppedEvents: 1000 }, ACTIVE, /1000 older events were dropped/],
    ["turned off", idle, { notRecorded: ["network requests (off)"] }, /Not recorded here: network requests \(off\)/],
    ["production build", snapshotOf(slowClick(1000)), ACTIVE, /Renders have no timings/],
    ["not sampled", idle, { sampled: false }, /sampleRate excluded/],
  ] as const)("explains: %s", (_name, snapshot, environment, expected) => {
    expect(createReport(snapshot as PerfSnapshot, {}, environment).notes.join("\n")).toMatch(expected);
  });
});

describe("size", () => {
  it("ten findings of a mixed session stay under 10 kB of JSON and 9 kB of Markdown", () => {
    const snapshot = snapshotOf(syntheticEvents(400));
    const report = createReport(snapshot, {}, ACTIVE);
    expect(report.findings).toHaveLength(10);
    expect(report.omitted).toBeGreaterThan(0);
    expect(JSON.stringify(report).length).toBeLessThan(10_000);
    expect(JSON.stringify(report).length).toBeLessThan(JSON.stringify(snapshot).length / 20);
    expect(formatReport(report).length).toBeLessThan(9_000);
  });

  it("stays bounded when every text is as long as it can be", () => {
    const long = "word ".repeat(1000);
    const evidence = Array.from({ length: 20 }, () => ({ kind: "measurement" as const, label: long, value: 1, weight: 0.1 }));
    const insights = Array.from({ length: 10 }, (_, i) => insight({ id: `${i}`, source: `${i} ${long}`, message: long, cause: long, possibleFix: long, evidence }));
    expect(JSON.stringify(createReport(snapshotOf([], { insights }))).length).toBeLessThan(30_000);
  });
});
