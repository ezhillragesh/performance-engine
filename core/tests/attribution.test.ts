/**
 * Who gets blamed: the right event, the right trace, the right code, once.
 * Each case is a wrong diagnosis seen on an ordinary app in Chromium.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { analyzeEvents } from "../analyzer/engine.js";
import { buildAnalysisContext } from "../analyzer/context.js";
import { evaluateBudgets } from "../analyzer/budgets.js";
import { buildTraceSummaries } from "../analyzer/traces.js";
import { analyzeContext } from "../analyzer/engine.js";
import { getEvents, getStoreStats, pushEvent, pushEvents, resetStore } from "../logger/store.js";
import { collectCommitRenders, type FiberLike } from "../react/instrumentReact.js";
import { sanitizeUrl, startNetworkTracking } from "../tracker/networkTracker.js";
import { setTimeSource } from "../tracker/time.js";
import { activateTrace, beginTrace, captureTraceId, findTraceActiveAt, getActiveTraceId, getRecentTraceRecords, onUserEvent, resetTraceContext, runDetached, TRACE_IDLE_MS } from "../trace/traceContext.js";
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

describe("typing in several fields", () => {
  /** Keystrokes 300ms apart; `field` picks the label, the run id and nothing else. */
  function typed(fields: string[], opts: { runs?: boolean; target?: (f: string) => string } = {}): TraceBuilder[] {
    return fields.map((field, i) => {
      const b = new TraceBuilder(`${field}${i}`);
      const at = i * 300;
      b.trigger("keydown", at, {
        target: opts.target?.(field) ?? "input.field", label: field, editable: true, eventId: `${field}-${i}`,
        ...(opts.runs ? { typingRun: `${field}-${fields.indexOf(field)}` } : {}),
      });
      b.commitAt(at + 5, ["Form", "Row", "Cell", "Total"], { durationMs: 3, commitTime: at + 9 });
      return b;
    });
  }
  const loops = (list: TraceBuilder[]): Insight[] =>
    ofType(analyzeEvents(list.flatMap((b) => b.events)), "keystroke-render-loop").sort((x, y) => (x.message < y.message ? -1 : 1));
  const covered = (list: Insight[]): unknown[] => list.map((i) => i.metadata!.traceIds);

  it.each([false, true])("keeps fields apart that share a descriptor (run ids: %s)", (runs) => {
    expect(covered(loops(typed(["First", "First", "Last", "Last"], { runs })))).toEqual([["First0", "First1"], ["Last2", "Last3"]]);
  });

  it.each([false, true])("loses no keystroke when the user alternates between fields (run ids: %s)", (runs) => {
    const found = loops(typed(["a", "b", "a", "b"], { runs, target: (f) => `input#${f}` }));
    expect(covered(found)).toEqual([["a0", "a2"], ["b1", "b3"]]);
  });

  it("keeps the id when the store has dropped the first keystrokes", () => {
    const list = typed(["q", "q", "q", "q"], { runs: true });
    expect(loops(list.slice(2))[0]!.id).toBe(loops(list)[0]!.id);
  });
});

describe("a task with a handler and a render", () => {
  it("counts the render once, for the script that did it", () => {
    const b = new TraceBuilder();
    b.trigger("click", 0, { target: "button#go" });
    b.longTask(1, 170, {
      scripts: [
        { invoker: "DIV#root.onclick", sourceFunctionName: "dispatchDiscreteEvent", duration: 100 },
        { invoker: "MessagePort.onmessage", sourceFunctionName: "performWorkUntilDeadline", duration: 62 },
      ],
    });
    b.commitAt(105, ["Table"], { durationMs: 60, commitTime: 165 });
    expect(ofType(analyzeEvents(b.events), "long-task")[0]!.cause).toBe("Most time went to: click handler on button#go (100 ms).");
  });
});

describe("when a trace is live", () => {
  it("does not own a task that starts between two chunks of its stream", async () => {
    let clock = 1000;
    setTimeSource(() => clock);
    try {
      const id = beginTrace("click", 990);
      await sleep(5);
      for (clock = 1500; clock <= 3000; clock += 500) {
        activateTrace(id);
        await sleep(5); // each chunk in a task of its own
      }
      expect([995, 1000, 1119, 1501, 1619, 3100].map((t) => findTraceActiveAt(t))).toEqual(Array(6).fill(id));
      expect([1130, 1400, 1700, 2900, 3130].map((t) => findTraceActiveAt(t))).toEqual(Array(5).fill(undefined));
    } finally {
      setTimeSource(undefined);
    }
  });

  it("ends without waiting for a throttled timer when the page is hidden", async () => {
    vi.stubGlobal("document", { visibilityState: "hidden" });
    try {
      const id = beginTrace("click");
      await sleep(5);
      expect(getActiveTraceId()).toBe(id);
      busy(TRACE_IDLE_MS + 30); // no timer can fire
      expect(getActiveTraceId()).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("starts the idle clock when the handler's task ends, not when a late 0ms timer fires", async () => {
    vi.stubGlobal("document", {});
    const setTimer = setTimeout;
    vi.stubGlobal("setTimeout", (run: () => void, ms = 0) => setTimer(run, ms + 60));
    try {
      beginTrace("click");
      const at = performance.now();
      await new Promise((resolve) => setTimer(resolve, TRACE_IDLE_MS + 45));
      expect(getRecentTraceRecords()[0]!.lastActivity).toBeLessThan(at + 40);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([[["setTimeout"]], [["setTimeout", "performance"]]] as const)("its timers come to an end under fake timers (%s)", (toFake) => {
    vi.useFakeTimers({ toFake: [...toFake] });
    try {
      onUserEvent("click");
      captureTraceId();
      vi.runAllTimers();
      expect(vi.getTimerCount()).toBe(0);
      expect(getActiveTraceId()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("requests", () => {
  function streamed(commits: number[], progressive = false): TraceBuilder {
    const b = new TraceBuilder();
    b.trigger("click", 0);
    b.request("/api/chat", 10, 3000, { responseStart: 60, ...(progressive ? { progressive } : {}) });
    for (const t of commits) b.commitAt(t, ["Chat", "Message"], { durationMs: 1, commitTime: t + 1 });
    return b;
  }

  it("does not call a streamed answer a slow request", () => {
    const context = buildAnalysisContext(streamed([100, 900, 1800, 3015], true).events);
    expect(ofType(analyzeContext(context), "network-blocking-render")).toHaveLength(0);
    expect(evaluateBudgets(context).find((r) => r.key === "networkRequestMs")!.status).toBe("pass");
  });

  it("still does when something else rendered while the body was arriving", () => {
    const context = buildAnalysisContext(streamed([100, 900, 1800, 3015]).events);
    expect(ofType(analyzeContext(context), "network-blocking-render")).toHaveLength(1);
    expect(evaluateBudgets(context).find((r) => r.key === "networkRequestMs")!.actual).toBe(3000);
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

describe("renders per interaction", () => {
  const actual = (events: readonly TrackedEvent[]): number | null =>
    evaluateBudgets(buildAnalysisContext(events)).find((r) => r.key === "rendersPerInteraction")!.actual;

  it("counts re-renders, not the UI an interaction opens", () => {
    const b = new TraceBuilder();
    b.trigger("click", 0);
    b.commitAt(10, Array.from({ length: 60 }, () => "Row"), { phase: "mount" });
    b.commitAt(20, ["List", "Row"]);
    expect(actual(b.events)).toBe(2);
    expect(buildTraceSummaries(buildAnalysisContext(b.events))[0]!.renderCount).toBe(62);
  });

  it("counts the busiest second, so a long stream is not one huge interaction", () => {
    const b = new TraceBuilder();
    b.trigger("click", 0);
    for (let i = 0; i < 100; i += 1) b.commitAt(100 + i * 100, ["Message"]);
    expect(actual(b.events)).toBe(11);
  });
});

describe("updates that commit after the trace went idle", () => {
  const TRANSITION = 256;
  const DEFAULT = 32;
  interface Root {
    current: FiberLike;
    pendingLanes: number;
  }
  function makeRoot(): Root {
    const child: FiberLike = { tag: 0, type: function View() {}, flags: 1, memoizedProps: {}, alternate: null };
    const root = { current: { tag: 3, child, alternate: null } as FiberLike, pendingLanes: 0 };
    collectCommitRenders(root); // the first commit makes the root known
    return root;
  }
  const commit = (root: Root, remaining = 0): string | undefined => {
    root.pendingLanes = remaining;
    return collectCommitRenders(root)[0]!.traceId;
  };
  const idle = (): Promise<void> => sleep(TRACE_IDLE_MS + 40);

  it("gives a transition to the interaction that started it, without re-opening its window", async () => {
    const root = makeRoot();
    const id = beginTrace("click");
    root.pendingLanes = TRANSITION;
    await idle();
    expect(getActiveTraceId()).toBeUndefined();
    expect(commit(root)).toBe(id);
    expect(getActiveTraceId()).toBeUndefined();
  });

  it("leaves unrelated commits and later updates alone while the transition is pending", async () => {
    const root = makeRoot();
    const id = beginTrace("click");
    root.pendingLanes = TRANSITION;
    await idle();
    expect(commit(root, TRANSITION)).toBeUndefined(); // a timer's update, committed first
    expect(commit(root)).toBe(id);
    expect(commit(root)).toBeUndefined();
  });

  it("does not claim a transition that was pending before the click", async () => {
    const root = makeRoot();
    root.pendingLanes = TRANSITION;
    beginTrace("click");
    await idle();
    expect(commit(root)).toBeUndefined();
  });

  it("keeps an earlier trace's ordinary update out of a newer interaction, except in that one's own task", async () => {
    const root = makeRoot();
    const first = beginTrace("click");
    root.pendingLanes = DEFAULT;
    const second = beginTrace("keydown");
    expect(commit(root)).toBe(second); // flushed together with the keystroke's own update
    await idle();

    const third = beginTrace("click");
    root.pendingLanes = DEFAULT;
    beginTrace("keydown");
    await sleep(20);
    expect(commit(root)).toBe(third);
    expect(first).not.toBe(second);
  });

  it("claims nothing that was scheduled between the deadline and a late idle timer", async () => {
    const root = makeRoot();
    const id = beginTrace("click");
    root.pendingLanes = TRANSITION;
    await sleep(20);
    busy(TRACE_IDLE_MS + 40); // the timer is overdue, as between two render slices
    root.pendingLanes = TRANSITION | DEFAULT; // someone else's update
    await sleep(5);
    expect(getActiveTraceId()).toBeUndefined();
    expect(commit(root, TRANSITION)).toBeUndefined();
    expect(commit(root)).toBe(id);
  });

  it("claims nothing for the trace when detached work runs while the idle timer is late", async () => {
    const root = makeRoot();
    beginTrace("click");
    await sleep(20);
    busy(TRACE_IDLE_MS + 40);
    root.pendingLanes = DEFAULT; // someone else's update
    runDetached(() => undefined); // the engine's own analysis interval
    await sleep(5);
    expect(commit(root)).toBeUndefined();
  });

  it("does not give a late idle timer's trace to a task that began after the deadline", async () => {
    const g = globalThis as { event?: unknown };
    const root = makeRoot();
    const id = beginTrace("click");
    await sleep(20);
    busy(TRACE_IDLE_MS + 40);
    try {
      g.event = { timeStamp: performance.now() - TRACE_IDLE_MS - 30 }; // a render slice since before the deadline
      expect(getActiveTraceId()).toBe(id);
      g.event = { timeStamp: performance.now() - 5 }; // a new one, the timer still has not run
      root.pendingLanes = DEFAULT;
      expect(commit(root)).toBeUndefined();
    } finally {
      delete g.event;
    }
  });

  it("does not blame the live interaction for an update made by detached work", async () => {
    const root = makeRoot();
    const id = beginTrace("click");
    await sleep(20);
    runDetached(() => {
      root.pendingLanes = DEFAULT; // the engine's own UI, committed in a later task
    });
    await sleep(5);
    expect(getActiveTraceId()).toBe(id);
    expect(commit(root)).toBeUndefined();
    expect(getActiveTraceId()).toBe(id);
  });

  it("works without lanes (React 16, other renderers)", () => {
    const id = beginTrace("click");
    const root = { current: makeRoot().current };
    collectCommitRenders(root);
    expect(collectCommitRenders(root)[0]!.traceId).toBe(id);
  });
});

describe("streamed bodies", () => {
  const g = globalThis as { fetch?: typeof fetch };
  const realFetch = g.fetch;
  let stop: (() => void) | undefined;
  const GAP = TRACE_IDLE_MS + 40;
  const source = (chunks: number): ReadableStream<Uint8Array> => {
    let i = 0;
    return new ReadableStream({
      async pull(controller) {
        await sleep(GAP);
        if (i === chunks) controller.close();
        else controller.enqueue(new TextEncoder().encode(`c${i++}`));
      },
    });
  };
  async function open(body: ReadableStream | string | null = source(2)): Promise<{ id: string; response: Response; native: Response }> {
    const native = new Response(body);
    g.fetch = (async () => native) as unknown as typeof fetch;
    stop = startNetworkTracking();
    const id = beginTrace("click");
    return { id, response: await g.fetch!("/chat"), native };
  }
  afterEach(() => {
    stop?.();
    stop = undefined;
    g.fetch = realFetch;
  });

  /** Trace live after each chunk. */
  async function drain(stream: ReadableStream): Promise<(string | undefined)[]> {
    const live: (string | undefined)[] = [];
    const reader = stream.getReader();
    while (!(await reader.read()).done) live.push(getActiveTraceId());
    return live;
  }

  it("re-enters the trace for every chunk of a reader", async () => {
    const { id, response } = await open();
    expect(await drain(response.body!)).toEqual([id, id]);
  });

  it("follows for-await, clone, tee and pipeThrough", async () => {
    const { id, response } = await open(source(1));
    const live: (string | undefined)[] = [];
    for await (const _ of response.clone().body as unknown as AsyncIterable<Uint8Array>) live.push(getActiveTraceId());
    expect(live).toEqual([id]);
    const [left, right] = response.body!.tee();
    void right.cancel();
    expect(await drain(left.pipeThrough(new TransformStream()))).toEqual([id]);
  });

  it("only borrows the context from a newer interaction", async () => {
    const { id, response } = await open(source(1));
    const reader = response.body!.getReader();
    const read = reader.read().then(() => getActiveTraceId());
    await sleep(GAP - 30);
    const newer = beginTrace("keydown");
    expect(await read).toBe(id);
    await sleep(5);
    expect(getActiveTraceId()).toBe(newer);
  });

  it("hands the app the same native objects and the same outcomes", async () => {
    const { response, native } = await open("text");
    expect(response).toBe(native);
    expect(response).toBeInstanceOf(Response);
    expect(Object.keys(response)).toEqual([]);
    expect(response.body).toBeInstanceOf(ReadableStream);
    expect(response.body).toBe(response.body);
    expect(await response.text()).toBe("text");
    expect(response.bodyUsed).toBe(true);
    await expect(response.json()).rejects.toThrow(TypeError); // body already used
    expect(() => response.clone()).toThrow(TypeError);
  });

  it("supports what HTTP libraries do with a response", async () => {
    // Progress tracking (axios): read the body by hand and build a new response from it.
    let { response } = await open("abc");
    const reader = response.body!.getReader();
    const copy = new ReadableStream({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
    });
    expect(await new Response(copy, response).text()).toBe("abc");
    stop!();

    // Overwriting a reader on the response (ky), and native consumers of the stream (mocking libraries).
    ({ response } = await open("[1]"));
    const clone = response.clone();
    response.json = async () => "custom";
    expect(await response.json()).toBe("custom");
    expect(await new Response(clone.body).json()).toEqual([1]);
    stop!();

    ({ response } = await open("piped"));
    const seen: number[] = [];
    await response.body!.pipeTo(new WritableStream({ write: (c: Uint8Array) => void seen.push(c.length) }));
    expect(seen).toEqual([5]);
    stop!();

    ({ response } = await open(null));
    expect(response.body).toBeNull();
  });

  it("passes stream errors and cancellation through unchanged", async () => {
    const failure = new Error("connection lost");
    let cancelled: unknown;
    let { response } = await open(new ReadableStream({ start: (c) => c.error(failure) }));
    await expect(response.body!.getReader().read()).rejects.toBe(failure);
    stop!();
    ({ response } = await open(new ReadableStream({ cancel: (reason) => void (cancelled = reason) })));
    await response.body!.cancel("enough");
    expect(cancelled).toBe("enough");
  });

  it("wraps nothing on a request that no interaction started", async () => {
    g.fetch = (async () => new Response("x")) as unknown as typeof fetch;
    stop = startNetworkTracking();
    const response = await g.fetch!("/poll");
    expect(Object.getOwnPropertyNames(response)).toEqual(Object.getOwnPropertyNames(new Response("x")));
  });
});

describe("overlapping requests to one URL", () => {
  it("keeps each request's own timing when the first one ends last", async () => {
    const g = globalThis as Record<string, unknown>;
    const saved = { PerformanceObserver: g.PerformanceObserver, fetch: g.fetch };
    const hadDocument = "document" in g;
    let deliver: ((entry: unknown) => void) | undefined;
    g.PerformanceObserver = class {
      static supportedEntryTypes = ["resource"];
      constructor(cb: (list: { getEntries(): unknown[] }) => void) {
        deliver = (entry) => cb({ getEntries: () => [entry] });
      }
      observe(): void {}
      disconnect(): void {}
    };
    if (!hadDocument) g.document = {};
    g.fetch = async () => Object.defineProperty(new Response("x"), "url", { value: "http://localhost/api/race" });
    const stop = startNetworkTracking();
    try {
      const call = async (): Promise<number> => {
        const at = performance.now();
        await (g.fetch as typeof fetch)("http://localhost/api/race");
        return at;
      };
      const entry = (startTime: number, ms: number, initiatorType = "fetch"): unknown => ({
        name: "http://localhost/api/race", initiatorType, startTime, responseEnd: startTime + ms, transferSize: 1, encodedBodySize: 1, decodedBodySize: 1,
      });
      const first = await call();
      await sleep(30);
      const second = await call();
      busy(5);
      deliver!(entry(second, 2, "img")); // not a fetch: ignored
      deliver!(entry(second, 4));
      deliver!(entry(first, 25));
      const durations = getEvents().map((e) => Math.round((e as NetworkEvent).duration));
      expect(durations).toHaveLength(2);
      expect(durations[0]).toBeGreaterThanOrEqual(24);
      expect(durations[1]).toBeLessThanOrEqual(6);
    } finally {
      stop();
      g.PerformanceObserver = saved.PerformanceObserver;
      g.fetch = saved.fetch;
      if (!hadDocument) delete g.document;
    }
  });
});
