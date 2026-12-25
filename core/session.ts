/**
 * Engine session: wires trackers, periodic analysis, publishing and the
 * DevTools bridge. See docs/CORE_API.md.
 */

import type { TrackedEvent } from "./types/events.js";
import type { Insight, PerformanceBudgets, SessionSummary, TraceSummary } from "./types/insights.js";
import type { WebVitals } from "./types/vitals.js";
import { ENGINE_VERSION, type EngineMode, type PerfSnapshot } from "./types/protocol.js";
import { analyzeContext } from "./analyzer/engine.js";
import { buildAnalysisContext, DEFAULT_INTERACTION_WINDOW_MS } from "./analyzer/context.js";
import { resolveBudgets } from "./analyzer/budgets.js";
import { computeSummary } from "./analyzer/summary.js";
import { buildTraceSummaries } from "./analyzer/traces.js";
import { defaultRules } from "./analyzer/rules/index.js";
import type { AnalysisRule } from "./analyzer/rules/shared.js";
import {
  clearEvents,
  DEFAULT_MAX_STORE_SIZE,
  getEvents,
  getRecentEvents,
  getStoreStats,
  getStoreVersion,
  isStorePaused,
  resetStore,
  setStorePaused,
} from "./logger/store.js";
import { startEventTracking } from "./tracker/eventTracker.js";
import { getOpenRequests, startNetworkTracking } from "./tracker/networkTracker.js";
import { startPerformanceTracking } from "./tracker/performanceTracker.js";
import { setRenderTrackingEnabled } from "./tracker/renderTracker.js";
import { emptyWebVitals, startWebVitalsTracking, type WebVitalsTracker } from "./tracker/webVitals.js";
import { generateSessionId, getCurrentSessionId, setCurrentSessionId } from "./tracker/id.js";
import { appWork, getSelfTime, ownWork, resetSelfTime } from "./tracker/selfTime.js";
import { getTimeOrigin, now } from "./tracker/time.js";
import { resetTraceContext, runDetached } from "./trace/traceContext.js";
import { setActionTrackingEnabled } from "./trace/actions.js";
import { getReactInstrumentationStatus, isReactInstrumented } from "./react/instrumentReact.js";
import { startDevtoolsBridge } from "./bridge/devtoolsBridge.js";
import { resolveAgentEndpoint, startAgentClient, type AgentOptions } from "./bridge/agentClient.js";
import { createReport, RENDERS_OFF, type PerfReport, type ReportOptions } from "./report/report.js";
import { formatReport } from "./report/markdown.js";
import { clearEngineGlobal, COPY_TOKEN, readEngineGlobal, writeEngineGlobal } from "./runtime/engineGlobal.js";

export interface DevtoolsOptions {
  /** Min interval between streamed snapshots, ms. Default 1000 (min 100). */
  snapshotIntervalMs?: number;
  /** Events per streamed snapshot. Default 1500. */
  maxEvents?: number;
}

export interface PerfEngineConfig {
  /** Default true — DOM interactions (click, dblclick, input, change, keydown, submit, pointerdown). */
  trackEvents?: boolean;
  /** Default true — fetch + XHR. */
  trackNetwork?: boolean;
  /** Default true — accepts trackRender()/instrumentReact()/profiler events. */
  trackRenders?: boolean;
  /** Default true — long-animation-frame, fallback longtask. */
  trackLongTasks?: boolean;
  /** Default true — Event Timing API (INP-style latency). */
  trackInteractions?: boolean;
  /** Default true — Core Web Vitals (LCP, INP, CLS, FCP, TTFB) with attribution, see `getWebVitals()`. */
  trackWebVitals?: boolean;
  /**
   * Share of page loads that record anything, 0..1 (default 1). Decided once
   * per `initPerfEngine` call; an unsampled session installs nothing, stays
   * empty and reports `sampled: false`.
   */
  sampleRate?: number;
  /** Default 2000 (min 50). */
  analysisIntervalMs?: number;
  /** Default 2000 (100..50 000), reset per session. */
  maxEvents?: number;
  budgets?: Partial<PerformanceBudgets>;
  customRules?: AnalysisRule[];
  replaceDefaultRules?: boolean;
  /** Min window for untagged legacy events, ms. Default 300. */
  interactionWindowMs?: number;
  /** Default true in browsers: starts the DevTools bridge. */
  devtools?: boolean | DevtoolsOptions;
  /**
   * Default false. Sends reports to a coding agent's hub on this machine
   * (`npx performance-engine mcp` or `report`). Loopback URLs only; any other
   * URL is refused. When left out while a session with `agent` is running in
   * the page (`performance-engine/auto`), its setting is kept. See
   * docs/CORE_API.md, "Agent reports".
   */
  agent?: boolean | AgentOptions;
  debug?: boolean;
  /** Full current list, called whenever it changes. */
  onInsights?: (insights: Insight[]) => void;
  /**
   * Default "app". "injected" is used by the extension-injected bundle; an
   * "app" session always replaces an "injected" one (docs/PROTOCOL.md).
   */
  mode?: EngineMode;
}

export interface SnapshotOptions {
  /** Events to include (default 1500). */
  maxEvents?: number;
}

/** Resolved tracker flags (all false for an unsampled session). */
export interface PerfEngineFeatures {
  trackEvents: boolean;
  trackNetwork: boolean;
  trackRenders: boolean;
  trackLongTasks: boolean;
  trackInteractions: boolean;
  trackWebVitals: boolean;
}

export interface PerfEngineSession {
  readonly sessionId: string;
  /** "app" (default) or "injected". */
  readonly mode: EngineMode;
  /** Resolved tracker flags. */
  readonly features: Readonly<PerfEngineFeatures>;
  /** False when `sampleRate` excluded this page load (nothing is recorded). */
  readonly sampled: boolean;
  analyzeNow(): Insight[];
  getInsights(): Insight[];
  getEvents(): TrackedEvent[];
  getTraces(): TraceSummary[];
  getSummary(): SessionSummary;
  /** Core Web Vitals of the page so far (page-lifetime: not reset by `clear()`). */
  getWebVitals(): WebVitals;
  getSnapshot(options?: SnapshotOptions): PerfSnapshot;
  /** Short digest for a coding agent or a bug report; `formatReport()` turns it into Markdown. */
  getReport(options?: ReportOptions): PerfReport;
  getBudgets(): PerformanceBudgets;
  setBudgets(budgets: Partial<PerformanceBudgets>): void;
  pause(): void;
  resume(): void;
  isPaused(): boolean;
  /** Clears events + insights, keeps trackers (and Web Vitals, which are page state). */
  clear(): void;
  /** Fires after each analysis tick that processed new data. */
  subscribe(listener: (snapshot: PerfSnapshot) => void): () => void;
  /** Fires after clear(). */
  onReset(listener: () => void): () => void;
  /** Cheap token that changes whenever the snapshot content would change. */
  getChangeSignature(): string;
  /**
   * Idempotent. Uninstalls trackers and the bridge. A stopped session keeps
   * its last results; once a newer session started, it no longer reads or
   * changes the shared event store (pause/resume/clear become no-ops).
   */
  stop(): void;
}

const DEFAULT_ANALYSIS_INTERVAL_MS = 2000;
const MIN_ANALYSIS_INTERVAL_MS = 50;
/** setInterval treats larger delays (and Infinity) as 0, i.e. a busy loop. */
const MAX_TIMER_MS = 2_147_483_647;
const DEFAULT_SNAPSHOT_EVENTS = 1500;
const MAX_TRACES = 100;

/** `value` when it is a finite number, else `fallback` (untyped / NaN config must not disable a bound). */
function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Sampling decision for `sampleRate` (non-finite = 1). */
export function isSampledIn(sampleRate: number | undefined, random: () => number = Math.random): boolean {
  const rate = finiteOr(sampleRate, 1);
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  try {
    return random() < rate;
  } catch {
    return true;
  }
}

let activeSession: PerfEngineSession | null = null;

export function getActiveSession(): PerfEngineSession | null {
  return activeSession;
}

/** Cheap change signature: ids + the fields a panel would visibly re-render. */
function insightsSignature(insights: readonly Insight[]): string {
  let sig = "";
  for (const i of insights) {
    sig += `${i.id}~${i.severity}~${i.confidence}~${Math.round(i.impact.estimatedDelayMs)}~${i.evidence.length}~${i.metadata?.timeWindowEnd ?? ""}|`;
  }
  return sig;
}

function safeCall<A>(fn: ((arg: A) => void) | undefined, arg: A, debug: boolean): void {
  if (!fn) return;
  try {
    appWork(() => fn(arg));
  } catch (error) {
    if (debug) console.warn("[perf-engine] listener threw", error);
  }
}

/**
 * Stops a session registered by another copy of core on this page (e.g. the
 * extension-injected bundle), so only one engine and one bridge ever run.
 */
function stopForeignSession(debug: boolean): void {
  const registered = readEngineGlobal();
  if (!registered || registered.copy === COPY_TOKEN) return;
  try {
    if (typeof registered.stop === "function") registered.stop();
  } catch (error) {
    if (debug) console.warn("[perf-engine] failed to stop the other engine copy", error);
  }
  // A well-behaved copy unregisters itself; make sure a broken one does not linger.
  if (readEngineGlobal() === registered) clearEngineGlobal(registered.sessionId);
}

export function initPerfEngine(userConfig: PerfEngineConfig = {}): PerfEngineSession {
  // Untyped callers (plain JS, a config loaded from JSON) may pass null.
  const config: PerfEngineConfig = userConfig !== null && typeof userConfig === "object" ? userConfig : {};
  // The app's own start after `performance-engine/auto` must not silence it, whichever copy of core runs it.
  const running = readEngineGlobal();
  const agent = config.agent ?? (running?.kind === "app" ? running.agent : undefined);
  activeSession?.stop();
  const mode: EngineMode = config.mode === "injected" ? "injected" : "app";
  const debug = config.debug ?? false;
  const sampled = isSampledIn(config.sampleRate);
  // An unsampled app session must not shut down an engine it does not replace.
  if (sampled) stopForeignSession(debug);

  const sessionId = generateSessionId();
  setCurrentSessionId(sessionId);
  resetStore(finiteOr(config.maxEvents, DEFAULT_MAX_STORE_SIZE));
  resetTraceContext();
  resetSelfTime();

  const features: PerfEngineFeatures = Object.freeze({
    trackEvents: sampled && (config.trackEvents ?? true),
    trackNetwork: sampled && (config.trackNetwork ?? true),
    trackRenders: sampled && (config.trackRenders ?? true),
    trackLongTasks: sampled && (config.trackLongTasks ?? true),
    trackInteractions: sampled && (config.trackInteractions ?? true),
    trackWebVitals: sampled && (config.trackWebVitals ?? true),
  });

  // Taken before the network tracker wraps fetch, so agent reports are never recorded as app traffic.
  const pageFetch: typeof fetch | undefined = typeof window !== "undefined" ? globalThis.fetch : undefined;

  const cleanups: Array<() => void> = [];
  const guard = (start: () => () => void): void => {
    try {
      cleanups.push(start());
    } catch (error) {
      if (debug) console.warn("[perf-engine] tracker failed to start", error);
    }
  };
  if (features.trackEvents) guard(() => startEventTracking());
  // Server-side fetch is shared across requests: only patch it in browsers.
  if (features.trackNetwork && typeof window !== "undefined") guard(() => startNetworkTracking());
  if (features.trackLongTasks || features.trackInteractions) {
    guard(() => startPerformanceTracking({ longTasks: features.trackLongTasks, interactions: features.trackInteractions }));
  }
  let vitalsTracker: WebVitalsTracker | null = null;
  if (features.trackWebVitals) {
    guard(() => {
      const tracker = startWebVitalsTracking();
      vitalsTracker = tracker;
      return () => tracker.stop();
    });
  }
  setRenderTrackingEnabled(features.trackRenders);
  setActionTrackingEnabled(sampled);
  /** False once a newer session took over the module-level store (see `stop()`). */
  const ownsStore = (): boolean => getCurrentSessionId() === sessionId;
  const vitalsRevision = (): number => (vitalsTracker as WebVitalsTracker | null)?.revision() ?? 0;
  const readVitals = (): WebVitals => {
    try {
      return (vitalsTracker as WebVitalsTracker | null)?.read() ?? emptyWebVitals();
    } catch {
      return emptyWebVitals();
    }
  };

  const customRules = Array.isArray(config.customRules)
    ? config.customRules.filter((rule): rule is AnalysisRule => rule !== null && typeof rule === "object" && typeof rule.run === "function").map(
        // The app's code: its time is not the engine's.
        (rule): AnalysisRule => ({ name: rule.name, run: (context, options) => appWork(() => rule.run(context, options)) }),
      )
    : [];
  const rules: readonly AnalysisRule[] = config.replaceDefaultRules ? customRules : insertBeforeBudgetRule(defaultRules, customRules);
  const interactionWindowMs = config.interactionWindowMs ?? DEFAULT_INTERACTION_WINDOW_MS;
  let budgets = resolveBudgets(config.budgets);
  let budgetsRev = 0;

  let insights: Insight[] = [];
  let signature = "";
  let summary: SessionSummary | null = null;
  let traces: TraceSummary[] = [];
  let analyzedVersion = -1;
  let analyzedBudgetsRev = -1;
  let notifiedVitalsRev = 0;
  let analyzing = false;
  let stopped = false;
  const listeners = new Set<(snapshot: PerfSnapshot) => void>();
  const resetListeners = new Set<() => void>();

  /**
   * How subscribers hear about a finished analysis:
   * - "now": synchronously (explicit API calls: analyzeNow, clear, setBudgets).
   * - "tick": synchronously but detached from the active trace — the timer is
   *   engine work, so UI updates it causes must not be blamed on the user's
   *   last interaction.
   * - "defer": lazy refresh from a getter (getInsights/getSnapshot, possibly
   *   inside an app event handler); delivered by the next tick instead of
   *   re-entering app code from inside its own handler.
   */
  type Notify = "now" | "tick" | "defer";
  let pendingInsights = false;
  let pendingSnapshot = false;

  const notify = (mode: "now" | "tick"): void => {
    const deliver = (): void => {
      if (pendingInsights) {
        pendingInsights = false;
        safeCall(config.onInsights, insights.slice(), debug);
      }
      if (pendingSnapshot) {
        pendingSnapshot = false;
        if (listeners.size > 0) {
          const snapshot = getSnapshot();
          for (const listener of Array.from(listeners)) safeCall(listener, snapshot, debug);
        }
      }
    };
    if (mode === "tick") runDetached(deliver);
    else deliver();
  };

  const runAnalysis = (force: boolean, mode: Notify): void => ownWork(() => analyse(force, mode));
  const analyse = (force: boolean, mode: Notify): void => {
    // A replaced session keeps its last results instead of analysing another session's events.
    if (analyzing || !ownsStore()) return;
    const version = getStoreVersion();
    // Web Vitals live outside the store: a change only needs a new snapshot, not a new analysis.
    const vitalsRev = vitalsRevision();
    if (vitalsRev !== notifiedVitalsRev) {
      notifiedVitalsRev = vitalsRev;
      pendingSnapshot = true;
    }
    if (!force && version === analyzedVersion && budgetsRev === analyzedBudgetsRev && summary) {
      if (mode !== "defer" && (pendingInsights || pendingSnapshot)) notify(mode);
      return;
    }
    analyzing = true;
    let changed = false;
    try {
      const context = buildAnalysisContext(getEvents(), { interactionWindowMs });
      const next = analyzeContext(context, { rules, budgets, debug, interactionWindowMs });
      summary = computeSummary(context, next, budgets);
      traces = buildTraceSummaries(context, next, MAX_TRACES);
      analyzedVersion = version;
      analyzedBudgetsRev = budgetsRev;
      const nextSignature = insightsSignature(next);
      changed = nextSignature !== signature;
      insights = next;
      signature = nextSignature;
    } catch (error) {
      if (debug) console.warn("[perf-engine] analysis failed", error);
    } finally {
      analyzing = false;
    }
    if (changed) pendingInsights = true;
    pendingSnapshot = true;
    if (mode !== "defer") notify(mode);
  };

  const ensureFresh = (): void => {
    if (!analyzing && ownsStore() && (getStoreVersion() !== analyzedVersion || budgetsRev !== analyzedBudgetsRev || !summary)) {
      runAnalysis(false, "defer");
    }
  };

  const getSummary = (): SessionSummary => {
    ensureFresh();
    // summary is only null if the very first analysis threw.
    return summary ?? computeSummary([], [], budgets);
  };

  const getSnapshot = (options?: SnapshotOptions): PerfSnapshot => ownWork(() => createSnapshot(options));
  const createSnapshot = (options: SnapshotOptions = {}): PerfSnapshot => {
    ensureFresh();
    const owner = ownsStore();
    const stats = getStoreStats();
    const requested = options.maxEvents;
    const maxEvents = typeof requested === "number" && !Number.isNaN(requested) ? Math.max(0, requested) : DEFAULT_SNAPSHOT_EVENTS;
    return {
      sessionId,
      engineVersion: ENGINE_VERSION,
      capturedAt: now(),
      timeOrigin: getTimeOrigin(),
      paused: owner && stats.paused,
      insights: insights.slice(),
      events: owner ? getRecentEvents(maxEvents) : [],
      droppedEvents: owner ? stats.droppedEvents : 0,
      traces: traces.slice(),
      summary: getSummary(),
      budgets: { ...budgets },
      vitals: readVitals(),
      selfTime: getSelfTime(),
    };
  };

  const getReport = (options?: ReportOptions): PerfReport => ownWork(() => buildReport(options));
  const buildReport = (options?: ReportOptions): PerfReport =>
    createReport(getSnapshot(), options, {
      page: typeof location !== "undefined" ? location.href : undefined,
      react: getReactInstrumentationStatus(),
      reactOnPage: getReactInstrumentationStatus() === "waiting" ? isReactOnPage() : undefined,
      sampled,
      notRecorded: sampled ? notRecorded(features) : [],
      openRequests: features.trackNetwork && !stopped && ownsStore() ? getOpenRequests() : [],
    });

  const intervalMs = Math.min(MAX_TIMER_MS, Math.max(MIN_ANALYSIS_INTERVAL_MS, finiteOr(config.analysisIntervalMs, DEFAULT_ANALYSIS_INTERVAL_MS)));
  let reactChecked = false;
  // An unsampled session has nothing to analyse: no timer at all.
  const intervalId: ReturnType<typeof setInterval> | undefined = !sampled ? undefined : setInterval(() => {
    if (debug && !reactChecked && features.trackRenders) {
      reactChecked = true;
      if (getReactInstrumentationStatus() === "waiting") {
        console.warn(
          "[perf-engine] instrumentReact() is installed but React never registered with the DevTools hook: " +
            "import the engine before react-dom (see docs/CORE_API.md). No React renders will be recorded.",
        );
      }
    }
    try {
      runAnalysis(false, "tick");
    } catch {
      // never throw from the timer
    }
  }, intervalMs);
  // Do not keep Node (SSR/tests) processes alive.
  (intervalId as { unref?: () => void } | undefined)?.unref?.();

  let stopBridge: () => void = () => undefined;
  let stopAgent: () => void = () => undefined;

  const session: PerfEngineSession = {
    sessionId,
    mode,
    features,
    sampled,
    analyzeNow(): Insight[] {
      runAnalysis(true, "now");
      return insights.slice();
    },
    getInsights(): Insight[] {
      ensureFresh();
      return insights.slice();
    },
    getEvents: (): TrackedEvent[] => (ownsStore() ? getEvents() : []),
    getTraces(): TraceSummary[] {
      ensureFresh();
      return traces.slice();
    },
    getSummary,
    getWebVitals: readVitals,
    getSnapshot,
    getReport,
    getBudgets: () => ({ ...budgets }),
    setBudgets(partial: Partial<PerformanceBudgets>): void {
      budgets = resolveBudgets(partial, budgets);
      budgetsRev += 1;
      runAnalysis(true, "now");
    },
    pause: (): void => {
      if (ownsStore()) setStorePaused(true);
    },
    resume: (): void => {
      if (ownsStore()) setStorePaused(false);
    },
    isPaused: (): boolean => ownsStore() && isStorePaused(),
    clear(): void {
      if (!ownsStore()) return;
      clearEvents();
      runAnalysis(true, "now");
      for (const listener of Array.from(resetListeners)) safeCall(listener, undefined, debug);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onReset(listener) {
      resetListeners.add(listener);
      return () => {
        resetListeners.delete(listener);
      };
    },
    getChangeSignature: () => `${getStoreVersion()}|${budgetsRev}|${isStorePaused()}|${vitalsRevision()}|${signature}`,
    stop(): void {
      if (stopped) return;
      stopped = true;
      if (intervalId !== undefined) clearInterval(intervalId);
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup();
        } catch {
          // ignore
        }
      }
      for (const stopClient of [stopBridge, stopAgent]) {
        try {
          stopClient();
        } catch {
          // ignore
        }
      }
      listeners.clear();
      resetListeners.clear();
      clearEngineGlobal(sessionId);
      if (activeSession === session) {
        activeSession = null;
        // Global flags belong to the active session only.
        setRenderTrackingEnabled(false);
        setActionTrackingEnabled(false);
        setStorePaused(false);
      }
    },
  };

  if (sampled && config.devtools !== false && typeof window !== "undefined") {
    const devtoolsOptions: DevtoolsOptions = typeof config.devtools === "object" ? config.devtools : {};
    try {
      stopBridge = startDevtoolsBridge(session, {
        snapshotIntervalMs: devtoolsOptions.snapshotIntervalMs,
        maxEvents: devtoolsOptions.maxEvents,
        getConfig: () => ({ ...features, react: isReactInstrumented(), mode }),
        deferInitialHello: mode === "injected",
      });
    } catch (error) {
      if (debug) console.warn("[perf-engine] devtools bridge failed to start", error);
    }
  }

  if (sampled && agent && typeof window !== "undefined") {
    const endpoint = resolveAgentEndpoint(agent);
    if (!endpoint) console.warn("[performance-engine] agent.url must be http://localhost:<port> or http://127.0.0.1:<port>; reports are not sent.");
    else if (typeof pageFetch === "function") stopAgent = startAgentClient(session, endpoint, pageFetch);
  }

  activeSession = session;
  if (sampled) {
    writeEngineGlobal({
      kind: mode,
      sessionId,
      stop: () => session.stop(),
      copy: COPY_TOKEN,
      engineVersion: ENGINE_VERSION,
      agent,
      report: (format, options) => (format === "markdown" ? formatReport(getReport(options)) : getReport(options)),
    });
  }
  return session;
}

/** Elements searched for React's marks. A root is near the top of the document. */
const MAX_REACT_SEARCH = 1000;

/** Whether React DOM rendered or hydrated here: it marks its root and elements with own properties. Undefined when it cannot be checked. */
function isReactOnPage(): boolean | undefined {
  try {
    const marked = (node: object): boolean => Object.keys(node).some((key) => /^(?:__react(?:Container|Fiber|InternalInstance)\$|_reactRootContainer$)/.test(key));
    if (marked(document)) return true;
    const elements = document.getElementsByTagName("*");
    for (let i = 0; i < elements.length && i < MAX_REACT_SEARCH; i += 1) if (marked(elements[i]!)) return true;
    return false;
  } catch {
    return undefined;
  }
}

/** What this session cannot see, in words: turned off in the config or missing in this browser. */
function notRecorded(features: PerfEngineFeatures): string[] {
  let supported: readonly string[] = [];
  try {
    supported = PerformanceObserver.supportedEntryTypes ?? [];
  } catch {
    // no PerformanceObserver
  }
  const out: string[] = [];
  if (!features.trackEvents) out.push("clicks and typing (off)");
  if (!features.trackNetwork) out.push("network requests (off)");
  if (!features.trackRenders) out.push(RENDERS_OFF);
  if (!features.trackLongTasks) out.push("long tasks (off)");
  else if (!supported.includes("long-animation-frame") && !supported.includes("longtask")) out.push("long tasks (not supported by this browser)");
  if (!features.trackInteractions) out.push("interaction latency (off)");
  else if (!supported.includes("event")) out.push("interaction latency (not supported by this browser)");
  if (!features.trackWebVitals) out.push("Web Vitals (off)");
  return out;
}

/** Custom rules run before the budget rule so it can see their coverage. */
function insertBeforeBudgetRule(base: readonly AnalysisRule[], extra: readonly AnalysisRule[]): AnalysisRule[] {
  if (extra.length === 0) return base.slice();
  const idx = base.findIndex((r) => r.name === "budget-exceeded");
  if (idx < 0) return [...base, ...extra];
  return [...base.slice(0, idx), ...extra, ...base.slice(idx)];
}
