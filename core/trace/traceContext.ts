/**
 * Causal trace context.
 *
 * A trace is opened by a *trigger* UI event at capture time and stays active
 * while tracked work keeps happening: the synchronous handler, microtasks and
 * following frames, until it has been idle for `IDLE_MS` (no attributed work)
 * or a hard cap of `MAX_SEGMENT_MS` is reached. Expiry is evaluated lazily
 * against the clock.
 *
 * The idle clock only starts when the task that (re)activated the trace has
 * finished: a trace is *pinned* until a message (or zero-delay timer) posted by
 * that task arrives, so a slow synchronous handler (e.g. 300ms of work before setState)
 * does not expire the trace before the render it causes.
 *
 * It is also held while the main thread is blocked: work that *started* inside
 * the idle period belongs to the trace however long it runs (a 200ms React
 * render after a response commits long after 120ms). A probe timer marks the
 * end of the idle period; while it is overdue but has not fired, the thread
 * has been busy since before the deadline (see `threadBlocked`).
 *
 * Events read `getActiveTraceId()` when they are *created* and never get
 * re-tagged later. Async work (fetch/XHR) captures the id at request start and
 * re-activates it via `activateTrace` when the response arrives. If another
 * interaction is live at that moment, the response only borrows the context
 * for its synchronous continuation and then hands it back (see
 * `activateTrace`).
 */

import type { UIEventType } from "../types/events.js";
import { generateTraceId } from "../tracker/id.js";
import { now, realNow } from "../tracker/time.js";

export const TRACE_IDLE_MS = 120;
export const TRACE_MAX_SEGMENT_MS = 2000;
/** pointerdown opens a pending trace that a click within this window joins. */
export const POINTER_JOIN_MS = 500;
/** Keystrokes in one field further apart than this belong to separate typing runs. */
export const TYPING_RUN_GAP_MS = 2000;
/** Follow-up events of one gesture (keydown->input, click->change/submit). */
export const GESTURE_JOIN_MS = 50;
const RING_SIZE = 64;
/** Active segments kept per trace, newest last: a long stream re-activates its trace per chunk. */
const MAX_SEGMENTS = 32;
/** An idle timer this late is lost (a faked or frozen timer), not held up by a busy thread. */
const MAX_BLOCK_MS = 10_000;

export const TRIGGER_EVENT_TYPES: ReadonlySet<UIEventType> = new Set<UIEventType>([
  "click",
  "dblclick",
  "keydown",
  "input",
  "change",
  "submit",
  "pointerdown",
]);

/** Follow-up event -> event types of the same gesture it joins. */
const GESTURE_FOLLOWUPS: Partial<Record<UIEventType, ReadonlySet<UIEventType>>> = {
  input: new Set<UIEventType>(["keydown", "pointerdown", "click"]),
  change: new Set<UIEventType>(["keydown", "input", "click", "pointerdown"]),
  submit: new Set<UIEventType>(["click", "keydown", "pointerdown"]),
  dblclick: new Set<UIEventType>(["click", "pointerdown"]),
  click: new Set<UIEventType>(["keydown"]), // Enter/Space on a button synthesises click
};

interface ActiveTrace {
  id: string;
  /** Start of the current active segment (re-activation starts a new one). */
  segmentStart: number;
  lastActivity: number;
  /** Last trigger type attributed to this trace and when it happened. */
  lastTriggerType: UIEventType | null;
  lastTriggerAt: number;
}

export interface TraceRecord {
  traceId: string;
  triggerType: UIEventType | "manual";
  /** Browser event timestamp of the trigger (Event.timeStamp) or capture time. */
  triggerTime: number;
  /** All trigger times of the gesture (pointerdown, click, ...). */
  triggerTimes: number[];
  startedAt: number;
  /** Last time work was attributed to the trace. */
  lastActivity: number;
  /** When the trace was live: [activated, last activity] of each activation. */
  segments: [start: number, lastActivity: number][];
}

interface Probe {
  /** When the timer should fire, on the real clock. */
  due: number;
  trace: ActiveTrace;
  /** `trace.lastActivity` the timer was set for. */
  since: number;
}

let active: ActiveTrace | null = null;
/** Trace whose idle clock is held until the current task ends (see header). */
let pinned: { id: string; token: number } | null = null;
let pinCounter = 0;
/** Pending idle probe of the active trace; `due` is on the real clock, like the timer. */
let probe: Probe | null = null;
/**
 * Trace hidden by `runDetached`: while set (and still the active trace),
 * `getActiveTraceId()` reports no trace. Cleared as soon as any other trace
 * becomes active, so real user input is never affected.
 */
let detachedId: string | null = null;
let pendingPointer: { traceId: string; at: number } | null = null;
let leaveListener: ((outgoing: string | undefined) => void) | null = null;
const ring: TraceRecord[] = [];
const ringById = new Map<string, TraceRecord>();

/**
 * Registers the (single) listener told who owns the work scheduled since the
 * last call: `outgoing` is the live trace, undefined when there is none or it
 * is uncertain. Called before the context changes hands and at certain
 * moments while a trace is live.
 */
export function onTraceLeave(listener: (outgoing: string | undefined) => void): void {
  leaveListener = listener;
}

/** Lateness of the idle probe up to which nothing else can have slipped in before it. */
const TIMELY_MS = 4;

/**
 * Timers run late while React renders in slices or the machine is busy. What
 * was scheduled between the deadline and now can then be anyone's, unless the
 * current task is known to have begun before the deadline.
 */
function pastDeadline(trace: ActiveTrace): boolean {
  if (pinned !== null && pinned.id === trace.id) return false;
  const late = -remainingMs(trace, now());
  const age = taskAgeMs();
  return late > TIMELY_MS && !(age !== Number.POSITIVE_INFINITY && age >= late);
}

/** Tells the listener whose work has been going on until now. Call it before extending the trace. */
function notifyOwner(): void {
  if (leaveListener === null) return;
  try {
    leaveListener((active !== null && pastDeadline(active)) || active === null || detachedId === active.id ? undefined : active.id);
  } catch {
    // bookkeeping must never reach the app
  }
}

/** Makes `next` the live trace (not detached); the only place `active` is replaced. */
function switchTo(next: ActiveTrace | null): void {
  if (active !== next) notifyOwner();
  active = next;
  detachedId = null;
}

/** Hides the live trace `id` (or, with null, shows it again) until the next switch. */
function setDetached(id: string | null): void {
  if (detachedId === id) return;
  notifyOwner();
  detachedId = id;
}

/** Time left until `trace` expires by the clock alone (negative when past it). */
function remainingMs(trace: ActiveTrace, t: number): number {
  return Math.min(trace.lastActivity + TRACE_IDLE_MS, trace.segmentStart + TRACE_MAX_SEGMENT_MS) - t;
}

/**
 * True while the idle probe is overdue: its timer could not run, so the
 * current task began before the idle period ended. Browsers throttle the
 * timers of a hidden page, so there a late timer says nothing.
 */
function threadBlocked(): boolean {
  if (probe === null) return false;
  const late = realNow() - probe.due;
  return late > 0 && late < MAX_BLOCK_MS && !(typeof document !== "undefined" && document.visibilityState === "hidden");
}

function isExpired(trace: ActiveTrace, t: number): boolean {
  if (pinned !== null && pinned.id === trace.id) return false;
  const left = remainingMs(trace, t);
  return left < 0 && (!threadBlocked() || taskAgeMs() < -left);
}

/**
 * How long the current task has been running, when it is an event's (React
 * renders in message events). The idle timer can be late although no single
 * task blocks the thread; a task younger than the deadline is then not the
 * trace's. Infinity when unknown.
 */
function taskAgeMs(): number {
  const at = (globalThis as { event?: { timeStamp?: unknown } }).event?.timeStamp;
  const age = typeof at === "number" && at > 0 ? realNow() - at : -1;
  return age >= 0 ? age : Number.POSITIVE_INFINITY;
}

const scheduleMicrotask: (cb: () => void) => void =
  typeof queueMicrotask === "function" ? queueMicrotask : (cb) => void Promise.resolve().then(cb);

let afterTask: { callbacks: (() => void)[]; post: () => void } | null = null;

/**
 * A message is delivered right after the current task, while even a 0ms timer
 * can wait 40ms behind React's render slices, which would lengthen the trace.
 */
function messageQueue(): typeof afterTask {
  if (afterTask !== null) return afterTask;
  if (typeof document === "undefined" || typeof MessageChannel !== "function") return null;
  try {
    const { port1, port2 } = new MessageChannel();
    const callbacks: (() => void)[] = [];
    port1.onmessage = () => {
      for (const cb of callbacks.splice(0)) cb();
    };
    (port1 as { unref?: () => void }).unref?.(); // jsdom on Node: do not keep the process alive
    afterTask = { callbacks, post: () => port2.postMessage(null) };
  } catch {
    // fall back to timers
  }
  return afterTask;
}

/** Runs `cb` after the current task (and its microtasks) have finished. */
function scheduleAfterTask(cb: () => void): void {
  const queue = messageQueue();
  if (queue) {
    queue.callbacks.push(cb);
    queue.post();
  } else if (typeof setTimeout === "function") {
    const handle = setTimeout(cb, 0) as unknown as { unref?: () => void };
    handle.unref?.();
  } else {
    scheduleMicrotask(cb);
  }
}

/**
 * Keeps one timer due at the end of the active trace's idle period (at most
 * one per 120ms). When it fires and nothing happened since it was set, the
 * trace is over, whatever the clock says: under fake timers the clock may stand
 * still, and setting the timer again and again would never end.
 */
function armProbe(trace: ActiveTrace, delayMs: number): void {
  if (typeof setTimeout !== "function") return;
  const mine: Probe = { due: realNow() + delayMs, trace, since: trace.lastActivity };
  probe = mine;
  const handle = setTimeout(() => {
    if (probe !== mine) return;
    probe = null;
    releasePin(); // this is a new task, so the pinning one has ended
    if (!active) return;
    if (active !== mine.trace || active.lastActivity !== mine.since) {
      const left = remainingMs(active, now());
      if (left >= 0) {
        notifyOwner();
        armProbe(active, left + 1);
        return;
      }
    }
    switchTo(null);
  }, delayMs) as unknown as { unref?: () => void };
  handle.unref?.();
}

/**
 * Holds the idle clock of `id` until the current task ends; when it does, the
 * idle period (and the gesture-join window) is measured from that moment.
 */
function pinUntilTaskEnd(id: string): void {
  if (pinned !== null && pinned.id === id) return;
  pinCounter += 1;
  const token = pinCounter;
  pinned = { id, token };
  scheduleAfterTask(() => {
    if (pinned !== null && pinned.token === token) releasePin();
  });
}

/** The task that pinned a trace has ended: its idle clock starts now. */
function releasePin(): void {
  if (pinned === null) return;
  const { id } = pinned;
  pinned = null;
  const t = now();
  if (active && active.id === id) {
    if (t > active.lastActivity) active.lastActivity = t;
    if (active.lastTriggerType !== null && t > active.lastTriggerAt) active.lastTriggerAt = t;
    notifyOwner(); // the handler is done: what it scheduled is known now
  }
  markActivity(id, t);
}

function remember(record: TraceRecord): void {
  ring.push(record);
  ringById.set(record.traceId, record);
  if (ring.length > RING_SIZE) {
    const removed = ring.shift();
    if (removed) ringById.delete(removed.traceId);
  }
}

function markActivity(traceId: string, t: number): void {
  const record = ringById.get(traceId);
  if (!record || t <= record.lastActivity) return;
  record.lastActivity = t;
  record.segments[record.segments.length - 1]![1] = t;
}

function addTriggerTime(traceId: string, time: number): void {
  const record = ringById.get(traceId);
  if (record && record.triggerTimes.length < 8) record.triggerTimes.push(time);
}

function setActive(id: string, t: number, triggerType: UIEventType | null): ActiveTrace {
  const next: ActiveTrace = {
    id,
    segmentStart: t,
    lastActivity: t,
    lastTriggerType: triggerType,
    lastTriggerAt: triggerType ? t : Number.NEGATIVE_INFINITY,
  };
  switchTo(next);
  const segments = ringById.get(id)?.segments;
  if (segments && t > segments[segments.length - 1]![1] + TRACE_IDLE_MS) {
    segments.push([t, t]);
    if (segments.length > MAX_SEGMENTS) segments.shift();
  }
  markActivity(id, t);
  pinUntilTaskEnd(id);
  if (probe === null || realNow() - probe.due > MAX_BLOCK_MS) armProbe(next, TRACE_IDLE_MS + 1);
  return next;
}

/** The currently active trace id, or undefined when idle. */
export function getActiveTraceId(): string | undefined {
  if (!active) return undefined;
  if (isExpired(active, now())) {
    switchTo(null);
    return undefined;
  }
  if (detachedId === active.id) return undefined;
  return active.id;
}

/**
 * Runs `fn` — and the microtasks it schedules — without attributing anything
 * to the currently active trace. Used for work that is *not* caused by the
 * user's interaction even though it happens while a trace is still open, e.g.
 * the engine's own analysis tick notifying subscribers (a UI that renders
 * engine stats would otherwise be blamed on whatever the user clicked last).
 *
 * The active trace is not ended: work captured after the current microtask
 * checkpoint is attributed to it again, and any newly started or re-activated
 * trace (user input, a response arriving) is unaffected.
 */
export function runDetached<T>(fn: () => T): T {
  const id = active && !isExpired(active, now()) ? active.id : null;
  if (id === null || detachedId !== null) return fn();
  setDetached(id);
  try {
    return fn();
  } finally {
    // Two hops: frameworks flush synchronous updates in a microtask queued by
    // `fn` (e.g. React's useSyncExternalStore), which must also run detached.
    scheduleMicrotask(() =>
      scheduleMicrotask(() => {
        if (detachedId === id) setDetached(null);
      }),
    );
  }
}

/** True while the task that (re)activated the live trace is still running. */
export function isTriggerTaskRunning(): boolean {
  return active !== null && pinned !== null && pinned.id === active.id;
}

/**
 * Returns the active trace id and records that work was attributed to it
 * (extends the idle deadline). Call this when *capturing* an event.
 */
export function captureTraceId(): string | undefined {
  const id = getActiveTraceId();
  if (id && active) {
    notifyOwner();
    const t = now();
    active.lastActivity = t;
    markActivity(id, t);
  }
  return id;
}

/** Starts a new trace explicitly (tests / custom triggers). */
export function beginTrace(
  triggerType: UIEventType | "manual" = "manual",
  triggerTime?: number,
): string {
  const t = now();
  const id = generateTraceId();
  const tt = triggerTime ?? t;
  remember({ traceId: id, triggerType, triggerTime: tt, triggerTimes: [tt], startedAt: t, lastActivity: t, segments: [[t, t]] });
  setActive(id, t, triggerType === "manual" ? null : triggerType);
  return id;
}

/**
 * Makes `traceId` the active trace for one idle period (the "response
 * window"), e.g. when a request started by that trace resolves.
 *
 * If a *different* trace is still live (the user has started a newer
 * interaction meanwhile), `traceId` only borrows the context for the current
 * synchronous continuation and its microtasks; the live trace is then
 * restored instead of being silently replaced for a whole idle period.
 */
export function activateTrace(traceId: string): void {
  const t = now();
  if (active && active.id === traceId && !isExpired(active, t)) {
    notifyOwner();
    setDetached(null);
    active.lastActivity = t;
    markActivity(traceId, t);
    pinUntilTaskEnd(traceId);
    return;
  }
  const live = active && !isExpired(active, t) ? active : null;
  const savedDetached = detachedId;
  const borrowed = setActive(traceId, t, null);
  if (!live) return;
  // Hand the context back once the continuation (and the synchronous
  // framework flushes it queues as microtasks) has run.
  scheduleMicrotask(() =>
    scheduleMicrotask(() => {
      if (active !== borrowed) return;
      const back = now();
      if (back > live.lastActivity) live.lastActivity = back;
      switchTo(live);
      detachedId = savedDetached === live.id ? savedDetached : null;
      markActivity(live.id, back);
    }),
  );
}

/**
 * Context for a response's continuation (fetch resolution, XHR readyState 4):
 * - the request had a trace: `activateTrace(traceId)` (response window, or a
 *   borrow when a newer interaction is live);
 * - the request had NO trace (e.g. started at page load): a live interaction
 *   is hidden for the synchronous continuation and the framework flushes it
 *   queues as microtasks, then restored. Nothing the response causes there is
 *   blamed on whatever the user happens to be doing.
 */
export function enterResponseContext(traceId: string | undefined): void {
  if (traceId !== undefined) {
    activateTrace(traceId);
    return;
  }
  const t = now();
  const live = active && !isExpired(active, t) ? active : null;
  if (!live || detachedId === live.id) return;
  setDetached(live.id);
  scheduleMicrotask(() =>
    scheduleMicrotask(() => {
      if (detachedId === live.id && active === live) setDetached(null);
    }),
  );
}

/**
 * Runs `fn` with `traceId` active. The trace stays active afterwards for one
 * idle period so microtasks/renders caused by `fn` inherit it.
 */
export function runInTrace<T>(traceId: string, fn: () => T): T {
  activateTrace(traceId);
  try {
    return fn();
  } finally {
    if (active && active.id === traceId) {
      active.lastActivity = now();
      markActivity(traceId, active.lastActivity);
    }
  }
}

export interface TriggerResult {
  traceId: string | undefined;
  /** True when this event opened a new trace. */
  startsTrace: boolean;
}

/**
 * Called by the UI tracker at capture time. Decides whether the event starts
 * a trace, joins the current gesture, or is merely attributed.
 */
export function onUserEvent(eventType: UIEventType, domTimestamp?: number): TriggerResult {
  const t = now();
  if (!TRIGGER_EVENT_TYPES.has(eventType)) {
    return { traceId: captureTraceId(), startsTrace: false };
  }

  if (eventType === "click" && pendingPointer && t - pendingPointer.at <= POINTER_JOIN_MS) {
    const joined = pendingPointer.traceId;
    pendingPointer = null;
    // Re-activate as a fresh segment: the click commits the gesture.
    setActive(joined, t, "click");
    addTriggerTime(joined, domTimestamp ?? t);
    return { traceId: joined, startsTrace: false };
  }

  const current = active && !isExpired(active, t) ? active : null;
  const followsFrom = GESTURE_FOLLOWUPS[eventType];
  if (
    current &&
    followsFrom &&
    current.lastTriggerType !== null &&
    followsFrom.has(current.lastTriggerType) &&
    // Same task as the previous trigger (e.g. click -> submit, keydown ->
    // input after a slow keydown handler), or shortly after it finished.
    ((pinned !== null && pinned.id === current.id) || t - current.lastTriggerAt <= GESTURE_JOIN_MS)
  ) {
    setDetached(null);
    current.lastActivity = t;
    current.lastTriggerType = eventType;
    current.lastTriggerAt = t;
    markActivity(current.id, t);
    addTriggerTime(current.id, domTimestamp ?? t);
    return { traceId: current.id, startsTrace: false };
  }

  const traceId = beginTrace(eventType, domTimestamp);
  pendingPointer = eventType === "pointerdown" ? { traceId, at: t } : null;
  return { traceId, startsTrace: true };
}

/**
 * Trace whose trigger time is closest to `time` within ±`toleranceMs`
 * (used to attribute Event Timing entries).
 */
export function findTraceByTriggerTime(time: number, toleranceMs = 50): string | undefined {
  let best: TraceRecord | undefined;
  let bestDelta = toleranceMs;
  for (let i = ring.length - 1; i >= 0; i -= 1) {
    const record = ring[i]!;
    // Programmatic traces have no browser input to match.
    if (record.triggerType === "manual" || record.triggerType === "action") continue;
    for (const triggerTime of record.triggerTimes) {
      const delta = Math.abs(triggerTime - time);
      if (delta < bestDelta || (delta === bestDelta && !best)) {
        best = record;
        bestDelta = delta;
      }
    }
  }
  return best?.traceId;
}

/**
 * Most recent trace that was live at `time` (used for long tasks). Between two
 * activations, e.g. two chunks of a streamed answer, a trace is not live.
 */
export function findTraceActiveAt(time: number): string | undefined {
  for (let i = ring.length - 1; i >= 0; i -= 1) {
    const record = ring[i]!;
    const { segments } = record;
    for (let s = segments.length - 1; s >= 0; s -= 1) {
      const [from, last] = segments[s]!;
      const start = from === record.startedAt ? Math.min(from, record.triggerTime) : from;
      if (time >= start - 1 && time <= last + TRACE_IDLE_MS) return record.traceId;
    }
  }
  return undefined;
}

/**
 * Ends `traceId` early if it is the active trace: work captured afterwards is
 * no longer attributed to it (a response it is waiting for still re-activates
 * it). No-op for any other trace.
 */
export function endTrace(traceId: string): void {
  if (pinned !== null && pinned.id === traceId) pinned = null;
  if (pendingPointer !== null && pendingPointer.traceId === traceId) pendingPointer = null;
  if (active !== null && active.id === traceId) {
    markActivity(traceId, now());
    switchTo(null);
  }
}

export function getRecentTraceRecords(): TraceRecord[] {
  return ring.map((r) => ({ ...r, triggerTimes: r.triggerTimes.slice(), segments: r.segments.map(([from, last]) => [from, last]) }));
}

export function resetTraceContext(): void {
  active = null;
  detachedId = null;
  pinned = null;
  probe = null;
  pendingPointer = null;
  ring.length = 0;
  ringById.clear();
}
