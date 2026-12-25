import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startAgentClient } from "../bridge/agentClient.js";
import { getEvents, resetStore } from "../logger/store.js";
import { readReport } from "../node/validate.js";
import { formatReport } from "../report/markdown.js";
import type { PerfReport } from "../report/report.js";
import { initPerfEngine } from "../session.js";
import { interactionFromEntry, longTaskFromEntry } from "../tracker/performanceTracker.js";
import { appWork, getSelfTime, ownWork, resetSelfTime, selfTimeWithin } from "../tracker/selfTime.js";
import { setTimeSource } from "../tracker/time.js";
import { onUserEvent, resetTraceContext } from "../trace/traceContext.js";

let clock = 0;
const g = globalThis as { PerformanceObserver?: unknown };
const realObserver = g.PerformanceObserver;
const observers: { type: string; cb: (list: { getEntries(): unknown[] }) => void }[] = [];
let supported: string[] = [];

class FakeObserver {
  static get supportedEntryTypes(): string[] {
    return supported;
  }
  constructor(private cb: (list: { getEntries(): unknown[] }) => void) {}
  observe(options: { type: string }): void {
    observers.push({ type: options.type, cb: this.cb });
  }
  disconnect(): void {}
}

function emit(type: string, ...entries: unknown[]): void {
  for (const o of observers.filter((x) => x.type === type)) o.cb({ getEntries: () => entries });
}

const spend = (ms: number) => (): void => void (clock += ms);
/** Engine work of `ms` from `start`. */
function engineRan(start: number, ms: number): void {
  clock = start;
  ownWork(spend(ms));
}
const frame = (startTime: number, duration: number, blockingDuration: number, ...scripts: [start: number, ms: number][]) => ({
  startTime,
  duration,
  blockingDuration,
  scripts: scripts.map(([start, ms]) => ({ invoker: "TimerHandler:setTimeout", sourceURL: "https://app/renamed.js", startTime: start, duration: ms })),
});

beforeEach(() => {
  clock = 0;
  setTimeSource(() => clock);
  resetStore();
  resetTraceContext();
  resetSelfTime();
  observers.length = 0;
  supported = ["long-animation-frame", "event"];
  g.PerformanceObserver = FakeObserver;
});

afterEach(() => {
  g.PerformanceObserver = realObserver;
  setTimeSource(undefined);
});

describe("measuring", () => {
  it("counts nested work once and leaves the app's callbacks out", () => {
    clock = 100;
    ownWork(() => {
      clock += 10;
      ownWork(spend(5));
      appWork(spend(80));
      clock += 20;
    });
    expect(getSelfTime()).toEqual({ totalMs: 35, longestMs: 20 });
    expect(selfTimeWithin(0, 1000)).toBe(35);
    expect(selfTimeWithin(110, 200)).toBe(10); // 110-115 and 195-200
  });

  it("closes the piece when the work throws", () => {
    expect(() => ownWork(() => { clock += 7; throw new Error("x"); })).toThrow("x");
    clock += 100;
    expect(getSelfTime().totalMs).toBe(7);
  });
});

describe("long animation frames", () => {
  const loaf = (entry: ReturnType<typeof frame>) => longTaskFromEntry(entry, "long-animation-frame");

  it("drops a script that was the engine's, and the rendering added to it", () => {
    engineRan(1000, 124);
    expect(loaf(frame(1000, 140, 86, [1000, 126]))).toMatchObject({ blockingDuration: 0, selfMs: 124 });
    expect(loaf(frame(1000, 140, 86, [1000, 126])).scripts ?? []).toEqual([]);
  });

  it("subtracts the engine's part of an app task", () => {
    engineRan(1100, 40);
    const event = loaf(frame(1000, 200, 150, [1000, 200]));
    expect(event).toMatchObject({ blockingDuration: 110, selfMs: 40 });
    expect(event.scripts![0]!.duration).toBe(160);
  });

  it("keeps the app's own long script in a frame the engine dominated", () => {
    engineRan(1100, 130);
    expect(loaf(frame(1000, 230, 130, [1000, 100], [1100, 130]))).toMatchObject({ blockingDuration: 50, scripts: [{ duration: 100 }] });
  });

  it("changes nothing when the engine ran at another time", () => {
    engineRan(500, 100);
    expect(loaf(frame(1000, 200, 150, [1000, 200]))).toMatchObject({ blockingDuration: 150 });
    expect(loaf(frame(1000, 200, 150, [1000, 200])).selfMs).toBeUndefined();
  });
});

it("takes the engine's work out of an interaction, in the phase where it ran", () => {
  engineRan(1010, 60);
  const event = interactionFromEntry({ name: "click", startTime: 1000, duration: 200, processingStart: 1080, processingEnd: 1150, interactionId: 1 });
  expect(event).toMatchObject({ duration: 140, inputDelay: 20, processingMs: 70, presentationDelay: 50, selfMs: 60 });
});

it("the agent client waits for an idle moment, and counts building and encoding as the engine's work", async () => {
  vi.useFakeTimers();
  const idle: (() => void)[] = [];
  vi.stubGlobal("requestIdleCallback", (fn: () => void) => idle.push(fn));
  const send = vi.fn(async () => new Response(null, { status: 204 }));
  const getReport = vi.fn(() => (spend(126)(), { pending: [] }) as unknown as PerfReport);
  const stop = startAgentClient({ getReport, subscribe: () => () => {} }, "http://127.0.0.1:4777/v1/report", send);
  try {
    vi.advanceTimersByTime(500);
    expect(getReport).not.toHaveBeenCalled();
    idle.forEach((fn) => fn());
    expect(send).toHaveBeenCalledTimes(1);
    expect(getSelfTime().totalMs).toBe(126);
  } finally {
    stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

describe("session", () => {
  /** A custom rule cannot stand in for the engine (its time is the app's), so slow work is added to the clock. */
  const session = (extra = {}) => initPerfEngine({ trackRenders: false, trackNetwork: false, trackEvents: false, trackWebVitals: false, analysisIntervalMs: 60_000, ...extra });

  it("reports no finding and no long task for its own work, and says how much it was", () => {
    const s = session();
    try {
      onUserEvent("click", 1000);
      engineRan(1000, 126);
      emit("long-animation-frame", frame(1000, 140, 90, [1000, 126]));
      const report = s.getReport();
      expect(report.findings).toEqual([]);
      expect(report.totals).toMatchObject({ longTasks: 0, engineMs: 126 });
      expect(report.budgets).toEqual([]);
      expect(report.notes.join()).toContain("performance-engine itself blocked this page for up to 126 ms");
      expect(formatReport(readReport(report, "")!)).toContain("own work: 126 ms");
    } finally {
      s.stop();
    }
  });

  it("still reports the app's long task", () => {
    const s = session();
    try {
      emit("long-animation-frame", frame(1000, 200, 150, [1000, 200]));
      expect(s.getReport().findings.map((f) => f.type)).toContain("long-task");
    } finally {
      s.stop();
    }
  });

  it("does not store a legacy long task that was only long because of the engine", () => {
    supported = ["longtask"];
    const s = session();
    try {
      engineRan(1000, 30);
      engineRan(2000, 90);
      emit("longtask", { startTime: 1000, duration: 70 }, { startTime: 2000, duration: 100 }, { startTime: 3000, duration: 80 });
      expect(getEvents().map((e) => e.timestamp)).toEqual([3000]);
    } finally {
      s.stop();
    }
  });

  it("does not count custom rules and listeners as its own work", () => {
    vi.useFakeTimers();
    const listener = vi.fn(spend(200));
    const s = session({ customRules: [{ name: "slow", run: () => { clock += 300; return []; } }] });
    try {
      s.subscribe(listener);
      emit("long-animation-frame", frame(1000, 200, 150, [1000, 200]));
      vi.advanceTimersByTime(60_000);
      expect(listener).toHaveBeenCalled();
      expect(s.getSnapshot().selfTime!.totalMs).toBe(0);
    } finally {
      s.stop();
      vi.useRealTimers();
    }
  });
});
