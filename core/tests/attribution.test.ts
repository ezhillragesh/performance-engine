/**
 * Who gets blamed: the right event, the right trace, the right code, once.
 * Each case is a wrong diagnosis seen on an ordinary app in Chromium.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { analyzeEvents } from "../analyzer/engine.js";
import { buildAnalysisContext } from "../analyzer/context.js";
import { evaluateBudgets } from "../analyzer/budgets.js";
import { buildTraceSummaries } from "../analyzer/traces.js";
import { analyzeContext } from "../analyzer/engine.js";
import { getEvents, getStoreStats, pushEvent, pushEvents, resetStore } from "../logger/store.js";
import { collectCommitRenders, type FiberLike } from "../react/instrumentReact.js";
import { sanitizeUrl, startNetworkTracking } from "../tracker/networkTracker.js";
import { beginTrace, captureTraceId, getActiveTraceId, onUserEvent, resetTraceContext, TRACE_IDLE_MS } from "../trace/traceContext.js";
import type { Insight, IssueType } from "../types/insights.js";
import type { NetworkEvent, TrackedEvent } from "../types/events.js";
import { render, TraceBuilder } from "./fixtures.js";
// @ts-expect-error untyped extension module
import { validateInsights, validateTraces } from "../../extension/devtools/panel/validate.js";

const ofType = (list: readonly Insight[], type: IssueType): Insight[] => list.filter((i) => i.issueType === type);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Blocks the thread on the real clock, like a slow render. */
const busy = (ms: number): void => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};

beforeEach(() => {
  resetStore();
  resetTraceContext();
});
afterEach(() => {
  resetTraceContext();
});

describe("typing, then clicking a button", () => {
  function gesture(...types: ("pointerdown" | "change" | "click" | "input")[]): string {
    const b = new TraceBuilder();
    types.forEach((type, i) => b.trigger(type, 100 + i, { target: type === "change" || type === "input" ? "input#q" : "button#load" }));
    const [trace] = buildAnalysisContext(b.events).traces;
    return `${trace!.committedTrigger.eventType} ${trace!.committedTrigger.target}`;
  }

  it("blames the click, not the change of the field that lost focus", () => {
    expect(gesture("pointerdown", "change", "click")).toBe("click button#load");
  });

  it("keeps the first commit of every other gesture", () => {
    expect(gesture("pointerdown", "click", "input", "change")).toBe("click button#load"); // checkbox
    expect(gesture("pointerdown", "input", "change", "click")).toBe("input input#q"); // slider
    expect(gesture("pointerdown", "change")).toBe("change input#q"); // released elsewhere
    expect(gesture("change")).toBe("change input#q");
  });
});

describe("work that outlasts the idle period", () => {
  it("keeps the trace for a render that started inside it and blocked the thread", async () => {
    const id = beginTrace("click");
    await sleep(20); // the click task is over: the idle clock runs
    busy(TRACE_IDLE_MS + 60);
    expect(captureTraceId()).toBe(id);
  });

  it("still ends the trace when the page was idle", async () => {
    beginTrace("click");
    await sleep(TRACE_IDLE_MS + 60);
    expect(getActiveTraceId()).toBeUndefined();
    busy(TRACE_IDLE_MS + 60);
    expect(getActiveTraceId()).toBeUndefined();
  });

  it("gives a new interaction its own trace after a blocked thread", async () => {
    const first = beginTrace("click");
    await sleep(20);
    busy(TRACE_IDLE_MS + 60);
    expect(onUserEvent("keydown").traceId).not.toBe(first);
  });
});

describe("fetch", () => {
  const g = globalThis as { fetch?: typeof fetch };
  const realFetch = g.fetch;
  let stop: (() => void) | undefined;
  afterEach(() => {
    stop?.();
    stop = undefined;
    g.fetch = realFetch;
  });
  const errors = (): (string | undefined)[] =>
    getEvents().filter((e): e is NetworkEvent => e.type === "network").map((e) => e.error);

  it("re-enters the trace when the body settles, long after the headers", async () => {
    g.fetch = (async () => {
      const body = new ReadableStream({
        async start(controller) {
          await sleep(TRACE_IDLE_MS + 80);
          controller.enqueue(new TextEncoder().encode("[1]"));
          controller.close();
        },
      });
      return new Response(body);
    }) as typeof fetch;
    stop = startNetworkTracking();
    const id = beginTrace("click");
    const response = await g.fetch!("/slow-body");
    expect(await response.json()).toEqual([1]);
    expect(getActiveTraceId()).toBe(id);
  });

  it("stores a failure as a kind, never as the error's own text", async () => {
    const fail = (error: unknown) => (async () => Promise.reject(error)) as unknown as typeof fetch;
    const aborted = new AbortController();
    aborted.abort("jane@example.com left");
    const cases: [unknown, RequestInit?][] = [
      [new TypeError("Request cannot be constructed from a URL that includes credentials: https://u:s3cret@x/?token=1")],
      [new DOMException("x", "TimeoutError")],
      ["jane@example.com left", { signal: aborted.signal }],
    ];
    for (const [error, init] of cases) {
      g.fetch = fail(error);
      stop = startNetworkTracking();
      await g.fetch!("/x", init).catch(() => undefined);
      stop();
    }
    expect(errors()).toEqual(["network error", "timeout", "aborted"]);
  });

  it("keeps nothing of an unparseable URL and no token used as a parameter name", () => {
    expect(sanitizeUrl("http://user:pw@[bad/x", "http://a/")).toBe("(invalid URL)");
    expect(sanitizeUrl(`/r?${"e".repeat(60)}`, "http://a/")).toBe("/r?…");
  });
});

describe("naming the code behind a long task", () => {
  const react = { invoker: "DIV#root.onclick", sourceFunctionName: "dispatchDiscreteEvent", sourceURL: "http://x/deps/react-dom_client.js", duration: 280 };

  function slowClick(script: typeof react, renderMs: number): TrackedEvent[] {
    const b = new TraceBuilder();
    b.trigger("pointerdown", 0, { target: "button#save" });
    b.trigger("click", 5, { target: "button#save", domTimestamp: 5 });
    b.commitAt(286 - renderMs, ["Form"], { durationMs: renderMs, selfDurationMs: renderMs, commitTime: 286 });
    b.longTask(5, 300, { scripts: [script] });
    b.timing(5, 304, { processingMs: 281, target: "button#save" });
    return b.events;
  }

  it("names the handler instead of React's event dispatcher, and keeps the raw script as evidence", () => {
    const insights = analyzeEvents(slowClick(react, 1));
    const task = ofType(insights, "long-task")[0]!;
    expect(task.source).toBe("click handler on button#save");
    expect(task.evidence.some((e) => e.label.includes("dispatchDiscreteEvent"))).toBe(true);
    for (const i of insights) expect(`${i.source} ${i.message} ${i.cause}`).not.toMatch(/dispatchDiscreteEvent|react-dom/);
  });

  it("recognises the dispatcher when the build minified it", () => {
    const min = { ...react, sourceFunctionName: "Nd", sourceURL: "http://x/assets/index.js" };
    expect(ofType(analyzeEvents(slowClick(min, 1)), "long-task")[0]!.source).toBe("click handler on button#save");
  });

  it("names the component when rendering filled the task", () => {
    expect(ofType(analyzeEvents(slowClick(react, 250)), "long-task")[0]!.source).toBe("React rendering of Form");
  });

  it("leaves the app's own functions alone", () => {
    const own = { ...react, sourceFunctionName: "onSave", sourceURL: "http://x/src/form.js" };
    expect(ofType(analyzeEvents(slowClick(own, 1)), "long-task")[0]!.source).toContain("onSave");
  });

  it("keeps the insight id when a later task becomes the longest script, and does not call a time match causal", () => {
    const b = new TraceBuilder();
    b.trigger("click", 0);
    b.longTask(5, 100, { scripts: [{ invoker: "x", sourceFunctionName: "parse", duration: 90 }] });
    const before = ofType(analyzeEvents(b.events), "long-task")[0]!;
    b.longTask(110, 300, { scripts: [{ invoker: "x", sourceFunctionName: "layout", duration: 290 }] });
    const after = ofType(analyzeEvents(b.events), "long-task")[0]!;
    expect(after.id).toBe(before.id);
    expect(after.source).not.toBe(before.source);
    expect(after.evidence.some((e) => e.label.startsWith("Causally"))).toBe(false);
  });
});

describe("one typing run is one insight", () => {
  function type(count: number, gap: number, start = 0): TraceBuilder[] {
    return Array.from({ length: count }, (_, i) => {
      const b = new TraceBuilder();
      const t = start + i * gap;
      b.trigger("keydown", t, { target: "input#q", editable: true });
      b.commitAt(t + 2, ["Form", "A", "B", "C", "D", "E"], { durationMs: 3, selfDurationMs: 3 });
      return b;
    });
  }
  const events = (list: TraceBuilder[]): TrackedEvent[] => list.flatMap((b) => b.events);

  it("groups keystrokes, links every trace and suppresses their render bursts", () => {
    const keys = type(18, 70);
    const context = buildAnalysisContext(events(keys));
    const insights = analyzeContext(context);
    const loops = ofType(insights, "keystroke-render-loop");
    expect(loops).toHaveLength(1);
    expect(loops[0]!.message).toContain("18 keystrokes");
    expect(ofType(insights, "interaction-induced-render-burst")).toHaveLength(0);
    for (const t of buildTraceSummaries(context, insights)) expect(t.insightIds).toContain(loops[0]!.id);
  });

  it("keeps its id while the user keeps typing", () => {
    const keys = type(18, 70);
    const id = (n: number): string => ofType(analyzeEvents(events(keys.slice(0, n))), "keystroke-render-loop")[0]!.id;
    expect(new Set([id(1), id(5), id(18)]).size).toBe(1);
  });

  it("separates runs that are far apart", () => {
    const list = [...type(3, 70), ...type(3, 70, 10_000)];
    expect(ofType(analyzeEvents(events(list)), "keystroke-render-loop")).toHaveLength(2);
  });
});

describe("requests", () => {
  function streamed(commits: number[]): TraceBuilder {
    const b = new TraceBuilder();
    b.trigger("click", 0);
    b.request("/api/chat", 10, 3000, { responseStart: 60 });
    for (const t of commits) b.commitAt(t, ["Chat", "Message"], { durationMs: 1, commitTime: t + 1 });
    return b;
  }

  it("does not call a streamed answer a slow request", () => {
    const context = buildAnalysisContext(streamed([100, 900, 1800, 3015]).events);
    expect(ofType(analyzeContext(context), "network-blocking-render")).toHaveLength(0);
    expect(evaluateBudgets(context).find((r) => r.key === "networkRequestMs")!.status).toBe("pass");
  });

  it("still does when the UI waited for the whole body", () => {
    const context = buildAnalysisContext(streamed([3015]).events);
    expect(ofType(analyzeContext(context), "network-blocking-render")).toHaveLength(1);
    expect(evaluateBudgets(context).find((r) => r.key === "networkRequestMs")!.status).toBe("fail");
  });

  it("links a slow render to the response without render timings (production build)", () => {
    const b = new TraceBuilder();
    b.trigger("click", 0);
    b.request("/api/items", 10, 700);
    b.commitAt(1110, ["List", "Row"], { commitTime: 1110 }); // known only by its end
    expect(ofType(analyzeEvents(b.events), "network-blocking-render")).toHaveLength(0);
    b.longTask(712, 400);
    expect(ofType(analyzeEvents(b.events), "network-blocking-render")).toHaveLength(1);
  });
});

describe("no cause is claimed without evidence", () => {
  it("does not blame the handler for a delay nothing measured", () => {
    const b = new TraceBuilder();
    b.trigger("click", 0);
    b.commitAt(106, ["Timer"], { durationMs: 1 });
    const cause = (): string => ofType(analyzeEvents(b.events), "interaction-render-latency")[0]!.cause;
    expect(cause()).not.toContain("Synchronous work");
    b.timing(0, 120, { processingMs: 100 });
    expect(cause()).toContain("Synchronous work");
  });

  it("caps an animation at medium but not a tight feedback loop", () => {
    const loop = (gap: number): Insight => {
      const events = Array.from({ length: 30 }, (_, i) =>
        render("Counter", i * gap, { instanceId: "Counter#1", commitId: i + 1, stateChanged: true, phase: "update", durationMs: 1, traceId: "t" }),
      );
      return ofType(analyzeEvents(events), "state-thrashing")[0]!;
    };
    expect(loop(16.7).severity).toBe("medium");
    expect(loop(3).severity).toBe("critical");
  });

  it("does not read a recomputed useMemo as a state change", () => {
    const hook = (memoizedState: unknown): unknown => ({ memoizedState, queue: null, next: null });
    const fiber = (v: number, alternate: FiberLike | null): FiberLike => ({
      tag: 0,
      type: function Label() {},
      flags: 1,
      memoizedProps: { v },
      memoizedState: hook([{ x: v }, [v]]),
      alternate,
    });
    const root = (child: FiberLike, alternate: FiberLike | null): FiberLike => ({ tag: 3, child, alternate });
    const a = fiber(1, null);
    const b = fiber(2, a);
    const [event] = collectCommitRenders({ current: root(b, root(a, null)) });
    expect(event).toMatchObject({ stateChanged: false, changedProps: ["v"], wasted: false });
  });
});

describe("limits", () => {
  it("one huge commit does not push out the click that caused it", () => {
    const b = new TraceBuilder();
    pushEvent(b.trigger("click", 0));
    pushEvents(b.commitAt(10, Array.from({ length: 2500 }, () => "Row"), { phase: "mount" }));
    expect(getStoreStats().size).toBeLessThanOrEqual(2000);
    expect(buildAnalysisContext(getEvents()).traces).toHaveLength(1);
    const times = getEvents().map((e) => e.timestamp);
    expect(times).toEqual([...times].sort((x, y) => x - y));
  });

  it("the panel keeps insights whose long ids differ only at the end, and their trace links", () => {
    const long = "x".repeat(220);
    const raw = ["a", "b", "c"].map((s) => ({ id: `long-task|${long}|${s}`, issueType: "long-task", message: s }));
    const kept = validateInsights(raw) as Insight[];
    expect(kept).toHaveLength(3);
    const [trace] = validateTraces([{ traceId: "t", start: 0, insightIds: raw.map((r) => r.id) }]) as { insightIds: string[] }[];
    expect(trace!.insightIds).toEqual(kept.map((i) => i.id));
  });
});
