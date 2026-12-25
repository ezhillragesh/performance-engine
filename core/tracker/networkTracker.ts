/**
 * Network tracker: wraps fetch and XMLHttpRequest.
 *
 * - The active trace id is captured when the request *starts*; the trace is
 *   re-activated when the response is delivered so work caused by the
 *   response (renders) is attributed causally. A request without a trace
 *   delivers its response with no trace (`enterResponseContext`), never the
 *   interaction that happens to be live.
 * - URLs are sanitised (no query values, no origin for same-origin requests).
 * - fetch resolves at response *headers*; the body may still be downloading.
 *   In browsers the event is therefore recorded once the request's
 *   PerformanceResourceTiming entry arrives (i.e. when the body completed),
 *   falling back to the headers time after RESOURCE_WAIT_MS. XHR is recorded
 *   at `loadend`, which is already after the body.
 * - A Response built in the page (a mock, a fetch wrapper) has no such entry
 *   and is recorded at once. If a traced interaction starts reading its body
 *   straight away, it is recorded when that read ends; a body read later, or
 *   without a trace, is not part of `duration`.
 * - Installation is ref-counted and idempotent; the original functions are
 *   restored when the last tracker stops.
 */

import type { HttpMethod, NetworkEvent } from "../types/events.js";
import { pushEvent } from "../logger/store.js";
import { captureTraceId, enterResponseContext } from "../trace/traceContext.js";
import { endProgress, noteChunk, type BodyProgress } from "./bodyProgress.js";
import { generateEventId, getCurrentSessionId } from "./id.js";
import { now } from "./time.js";

const KNOWN_METHODS: ReadonlySet<string> = new Set<HttpMethod>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

export function normaliseMethod(method: string | undefined | null): NetworkEvent["method"] {
  if (!method) return "GET";
  const upper = String(method).toUpperCase();
  return KNOWN_METHODS.has(upper) ? (upper as HttpMethod) : upper;
}

const MAX_PARAM_NAME = 32;

/** `?<token>` without `=` parses as a parameter *name*: never keep one that long. */
function safeParamName(name: string): string {
  return name.length > MAX_PARAM_NAME ? "…" : name;
}

function currentHref(): string | undefined {
  try {
    return typeof location !== "undefined" && typeof location.href === "string" ? location.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Same-origin -> `/path`, cross-origin -> `host/path`. Query values are
 * removed; parameter names are kept (`/search?q&page`). Hash is dropped.
 */
export function sanitizeUrl(rawUrl: string, baseHref: string | undefined = currentHref()): string {
  try {
    const base = baseHref ?? "http://localhost/";
    const parsed = new URL(rawUrl, base);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return parsed.protocol; // data:, blob: … never include payloads
    }
    const baseOrigin = new URL(base).origin;
    const prefix = parsed.origin === baseOrigin ? "" : parsed.host;
    let query = "";
    if (parsed.search.length > 1) {
      const names = Array.from(new Set(Array.from(parsed.searchParams.keys(), safeParamName)));
      query = `?${names.join("&")}`;
    }
    return `${prefix}${parsed.pathname}${query}`;
  } catch {
    // Unparseable: it may hold credentials or tokens anywhere, so keep none of it.
    return "(invalid URL)";
  }
}

function absoluteUrl(rawUrl: string): string | undefined {
  try {
    return new URL(rawUrl, currentHref() ?? "http://localhost/").href;
  } catch {
    return undefined;
  }
}

interface ResourceMatch {
  responseEnd: number;
  fromCache: boolean;
  responseSize?: number;
}

interface ResourceEntryLike {
  name: string;
  initiatorType?: string;
  startTime: number;
  responseEnd: number;
  transferSize: number;
  encodedBodySize: number;
  decodedBodySize: number;
}

function matchFromEntry(entry: ResourceEntryLike): ResourceMatch {
  const match: ResourceMatch = {
    responseEnd: entry.responseEnd,
    fromCache: entry.transferSize === 0 && entry.decodedBodySize > 0,
  };
  if (entry.encodedBodySize > 0) match.responseSize = entry.encodedBodySize;
  return match;
}

/** A request starts at most this long before its resource entry says it did (clock rounding). */
const START_TOLERANCE_MS = 5;

/** `initiatorType` of the entries that can belong to a request (an <img> may share its URL). */
const ENTRY_TYPE = { fetch: "fetch", xhr: "xmlhttprequest" } as const;

function couldBelongTo(entry: ResourceEntryLike, meta: RequestMeta): boolean {
  return (
    entry.responseEnd > 0 &&
    entry.startTime + START_TOLERANCE_MS >= meta.start &&
    (entry.initiatorType === undefined || entry.initiatorType === ENTRY_TYPE[meta.initiator])
  );
}

/**
 * Best-effort correlation with the PerformanceResourceTiming entry: the one
 * that started closest after the request (several can share its URL).
 */
function findResourceTiming(meta: RequestMeta): ResourceMatch | undefined {
  try {
    if (!meta.href || typeof performance === "undefined" || typeof performance.getEntriesByName !== "function") {
      return undefined;
    }
    let best: ResourceEntryLike | undefined;
    for (const entry of performance.getEntriesByName(meta.href, "resource") as unknown as ResourceEntryLike[]) {
      if (couldBelongTo(entry, meta) && (!best || entry.startTime < best.startTime)) best = entry;
    }
    return best && matchFromEntry(best);
  } catch {
    return undefined;
  }
}

interface RequestMeta {
  rawUrl: string;
  /** Absolute URL at request time (the page may navigate before the response). */
  href: string | undefined;
  method: NetworkEvent["method"];
  start: number;
  traceId: string | undefined;
  initiator: "fetch" | "xhr";
  /** Resource timing that arrived before the response reached the page. */
  timing?: ResourceMatch;
  /** Chunks the app read from the body, and what was rendered from them (traced fetches). */
  progress?: BodyProgress;
  /** Last time the app's read of the body made progress. */
  bodyAt?: number;
  /** Told when the app starts / ends reading the body (page-built responses only). */
  onBodyRead?: () => void;
  onBodyEnd?: () => void;
  /** Removes XHR listeners (set while a request is in flight). */
  cleanup?: () => void;
}

interface Outcome {
  status: number;
  error?: string;
  responseSize?: number;
  /** When the response headers arrived (fetch only). */
  headersAt?: number;
}

function record(meta: RequestMeta, outcome: Outcome, known?: ResourceMatch, observedEnd?: number): void {
  try {
    const progressive = meta.progress !== undefined && endProgress(meta.progress);
    const end = observedEnd ?? now();
    const timing = known ?? findResourceTiming(meta);
    const latest = now();
    const endTime = timing && timing.responseEnd >= meta.start && timing.responseEnd <= latest + 1 ? timing.responseEnd : end;
    const duration = Math.max(0, Math.round((endTime - meta.start) * 100) / 100);
    const event: NetworkEvent = {
      type: "network",
      url: sanitizeUrl(meta.rawUrl),
      method: meta.method,
      duration,
      endTime: meta.start + duration,
      status: outcome.status,
      fromCache: timing?.fromCache ?? false,
      initiator: meta.initiator,
      timestamp: meta.start,
      eventId: generateEventId(),
      sessionId: getCurrentSessionId(),
    };
    const size = timing?.responseSize ?? outcome.responseSize;
    if (size !== undefined) event.responseSize = size;
    if (outcome.headersAt !== undefined) event.responseStart = Math.min(Math.max(outcome.headersAt, meta.start), meta.start + duration);
    if (progressive) event.progressive = true;
    if (outcome.error !== undefined) event.error = outcome.error;
    if (meta.traceId !== undefined) event.traceId = meta.traceId;
    pushEvent(event);
  } catch {
    // never throw into the host app
  }
}

/**
 * Closed set of failure labels. The error's own text is never stored: it can
 * contain the full URL (with credentials or query values) or an abort reason
 * written by the app.
 */
function failureKind(err: unknown, signal: AbortSignal | null | undefined): "aborted" | "timeout" | "network error" {
  const nameOf = (value: unknown): unknown => (value && typeof value === "object" ? (value as { name?: unknown }).name : undefined);
  if (nameOf(err) === "TimeoutError") return "timeout";
  if (signal?.aborted) return nameOf(signal.reason) === "TimeoutError" ? "timeout" : "aborted";
  return nameOf(err) === "AbortError" ? "aborted" : "network error";
}

function signalOf(input: unknown, init: RequestInit | undefined): AbortSignal | null | undefined {
  if (init?.signal) return init.signal;
  return hasRequestCtor() && input instanceof Request ? input.signal : undefined;
}

function hasRequestCtor(): boolean {
  return typeof Request !== "undefined";
}

function describeFetchInput(input: unknown, init: RequestInit | undefined): { rawUrl: string; method: NetworkEvent["method"] } {
  let rawUrl = "";
  let method: string | undefined = init?.method;
  if (typeof input === "string") {
    rawUrl = input;
  } else if (hasRequestCtor() && input instanceof Request) {
    rawUrl = input.url;
    method = method ?? input.method;
  } else if (input && typeof input === "object" && "href" in input) {
    rawUrl = String((input as URL).href);
  } else if (input !== undefined && input !== null) {
    rawUrl = String(input);
  }
  return { rawUrl, method: normaliseMethod(method) };
}

function contentLength(response: Response): number | undefined {
  try {
    const header = response.headers?.get?.("content-length");
    if (!header) return undefined;
    const size = Number(header);
    return Number.isFinite(size) && size >= 0 ? size : undefined;
  } catch {
    return undefined;
  }
}

// ── deferred fetch recording (body completion) ───────────────────────

/** Max wait for a fetch's resource timing entry before recording with headers timing. */
export const RESOURCE_WAIT_MS = 10_000;

interface PendingFetch {
  meta: RequestMeta;
  outcome: Outcome;
  headersAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

let pendingFetches: PendingFetch[] = [];
/** Fetches that have not reached their headers yet: an entry may be theirs, not a pending one's. */
let openFetches = new Set<RequestMeta>();
/** XHRs between send() and loadend (or the open() that cancels them). */
const openXhrs = new Set<RequestMeta>();
let resourceObserver: { disconnect(): void } | null = null;

function resourceTimingObservable(): boolean {
  try {
    // Browsers only: Node exposes PerformanceObserver but not for patched fetches.
    if (typeof document === "undefined" || typeof PerformanceObserver === "undefined") return false;
    const types = (PerformanceObserver as unknown as { supportedEntryTypes?: readonly string[] }).supportedEntryTypes;
    return Array.isArray(types) && types.includes("resource");
  } catch {
    return false;
  }
}

function flushPending(item: PendingFetch, match?: ResourceMatch): void {
  const idx = pendingFetches.indexOf(item);
  if (idx < 0) return;
  pendingFetches.splice(idx, 1);
  if (item.timer !== undefined) clearTimeout(item.timer);
  item.meta.onBodyRead = item.meta.onBodyEnd = undefined;
  record(item.meta, item.outcome, match, Math.max(item.headersAt, item.meta.bodyAt ?? 0));
}

/**
 * Gives each entry to the request for that URL that started closest before
 * it. Overlapping requests to one URL finish in any order, so "the oldest one"
 * would swap their timings.
 */
function onResourceEntries(entries: readonly ResourceEntryLike[]): void {
  for (const entry of entries) {
    let item: PendingFetch | undefined;
    let meta: RequestMeta | undefined;
    const closer = (m: RequestMeta): boolean =>
      m.href === entry.name && m.timing === undefined && couldBelongTo(entry, m) && (!meta || m.start > meta.start);
    for (const p of pendingFetches) {
      if (!closer(p.meta)) continue;
      item = p;
      meta = p.meta;
    }
    for (const m of openFetches) {
      if (!closer(m)) continue;
      item = undefined;
      meta = m;
    }
    if (item) flushPending(item, matchFromEntry(entry));
    else if (meta) meta.timing = matchFromEntry(entry);
  }
}

function ensureResourceObserver(): boolean {
  if (resourceObserver) return true;
  try {
    const observer = new PerformanceObserver((list) => {
      try {
        onResourceEntries(list.getEntries() as unknown as ResourceEntryLike[]);
      } catch {
        // never throw from an observer callback
      }
    });
    observer.observe({ type: "resource" } as PerformanceObserverInit);
    resourceObserver = observer;
    return true;
  } catch {
    return false;
  }
}

/**
 * Records a fetch whose headers arrived: immediately when the body timing is
 * already known or cannot be observed, else when its resource entry arrives.
 */
function recordFetch(meta: RequestMeta, outcome: Outcome): void {
  const headersAt = now();
  outcome.headersAt = headersAt;
  if (meta.timing || !meta.href || !resourceTimingObservable() || !ensureResourceObserver()) {
    record(meta, outcome, meta.timing, headersAt);
    return;
  }
  const item: PendingFetch = { meta, outcome, headersAt, timer: undefined };
  pendingFetches.push(item);
  waitThenFlush(item, RESOURCE_WAIT_MS);
}

function waitThenFlush(item: PendingFetch, ms: number): void {
  if (item.timer !== undefined) clearTimeout(item.timer);
  item.timer = setTimeout(() => flushPending(item), ms);
  (item.timer as { unref?: () => void }).unref?.();
}

/**
 * True for a Response built by page code. Opaque responses have an empty url
 * too, but another type; one served by a service worker has the request's url.
 */
function isPageBuilt(response: Response): boolean {
  return response.url === "" && response.type === "default";
}

/** Records a page-built response: now, or when the read its caller starts right away has ended. */
function recordPageBuilt(meta: RequestMeta, outcome: Outcome): void {
  const headersAt = now();
  outcome.headersAt = headersAt;
  if (meta.traceId === undefined) {
    record(meta, outcome, meta.timing, headersAt); // its body is not watched
    return;
  }
  const item: PendingFetch = { meta, outcome, headersAt, timer: undefined };
  pendingFetches.push(item);
  meta.onBodyEnd = () => flushPending(item);
  // The caller's continuation runs before the next task: by then it is reading or it is not.
  waitThenFlush(item, 0);
  meta.onBodyRead = () => {
    meta.onBodyRead = undefined;
    waitThenFlush(item, RESOURCE_WAIT_MS);
  };
}

function stopResourceObserver(): void {
  for (const item of pendingFetches.slice()) flushPending(item);
  pendingFetches = [];
  openFetches = new Set();
  try {
    resourceObserver?.disconnect();
  } catch {
    // ignore
  }
  resourceObserver = null;
}

// ── install state (ref-counted) ──────────────────────────────────────

let refCount = 0;
let restoreFns: Array<() => void> = [];

const BODY_READERS = ["json", "text", "blob", "arrayBuffer", "formData", "bytes"] as const;

/**
 * A response keeps re-opening its trace for this long after the request
 * started. Longer than a streamed answer, shorter than an event stream that
 * stays open for the life of the page and is no longer news about the click.
 */
export const BODY_TRACE_MAX_MS = 60_000;

type AnyFn = (this: unknown, ...args: unknown[]) => unknown;

/**
 * Replaces `target[name]` on this one object (own, non-enumerable, writable).
 * `wrap` must call the original first and outside any try, so the app gets
 * exactly the original's result, exception and `this`.
 *
 * Known limit: `for (key in response)` no longer lists the wrapped names, since
 * a non-enumerable own property hides the prototype's. Making them enumerable
 * would put them into `Object.keys()` and `{ ...response }` instead, which is
 * more likely to break an app than a missing key in a for-in loop.
 */
function wrapMethod(target: object, name: PropertyKey, wrap: (original: AnyFn) => AnyFn): void {
  try {
    const original = (target as Record<PropertyKey, unknown>)[name];
    if (typeof original !== "function") return;
    const own = Object.prototype.hasOwnProperty.call(target, name);
    // Looked up at call time: the app may give the object another prototype (a Response subclass).
    const current: AnyFn = function (this: unknown, ...args) {
      const inherited: unknown = own ? original : Reflect.get(Object.getPrototypeOf(target) ?? {}, name, this);
      return (typeof inherited === "function" ? (inherited as AnyFn) : (original as AnyFn)).apply(this, args);
    };
    Object.defineProperty(target, name, { configurable: true, writable: true, value: wrap(current) });
  } catch {
    // frozen or exotic object: leave it alone
  }
}

/**
 * `fetch` resolves at the headers; the body arrives later, possibly long after
 * the response window closed. What a traced response's body delivers therefore
 * opens the window again: when `json()` & co. settle, and for every chunk read
 * from the stream (also through `clone()`, `tee()` and `pipeThrough()`).
 *
 * Only JavaScript-visible methods of this response's own objects are wrapped.
 * The browser's internal consumers (`new Response(stream)`, `pipeTo`, caches,
 * service workers) never call them and see the untouched native objects.
 */
function reenterOnBody(response: Response, meta: RequestMeta): void {
  const { traceId, start: startedAt } = meta;
  if (traceId === undefined) return;

  const enter = (): void => {
    try {
      if (refCount > 0 && now() - startedAt <= BODY_TRACE_MAX_MS) enterResponseContext(traceId);
    } catch {
      // ignore
    }
  };
  /** Bookkeeping for one settled read; `chunk` when it delivered part of the body. */
  const onRead = (chunk: boolean): void => {
    try {
      meta.bodyAt = now();
      if (!chunk) meta.onBodyEnd?.();
      else if (meta.progress) noteChunk(meta.progress);
    } catch {
      // ignore
    }
  };
  /** The same outcome as the original's, with the trace live for the caller's continuation. */
  const enteringMethod =
    (chunked: boolean) =>
    (original: AnyFn): AnyFn =>
      function (this: unknown, ...args: unknown[]) {
        const result = original.apply(this, args);
        if (refCount === 0 || !(result instanceof Promise)) return result;
        meta.onBodyRead?.();
        return result.then(
          (value: unknown) => {
            onRead(chunked && (value as { done?: boolean } | undefined)?.done === false);
            enter();
            return value;
          },
          (error: unknown) => {
            onRead(false);
            enter();
            throw error;
          },
        );
      };

  const seen = new WeakSet<object>();
  const wrapStream = (stream: unknown): void => {
    if (typeof ReadableStream !== "function" || !(stream instanceof ReadableStream) || seen.has(stream)) return;
    seen.add(stream);
    wrapMethod(stream, "getReader", (original) => function (this: unknown, ...args) {
      const reader = original.apply(this, args);
      if (reader && typeof reader === "object") wrapMethod(reader, "read", enteringMethod(true));
      return reader;
    });
    const iterate = (original: AnyFn): AnyFn =>
      function (this: unknown, ...args) {
        const iterator = original.apply(this, args);
        if (iterator && typeof iterator === "object") wrapMethod(iterator, "next", enteringMethod(true));
        return iterator;
      };
    wrapMethod(stream, "values", iterate);
    wrapMethod(stream, Symbol.asyncIterator, iterate);
    wrapMethod(stream, "tee", (original) => function (this: unknown, ...args) {
      const branches = original.apply(this, args);
      if (Array.isArray(branches)) branches.forEach(wrapStream);
      return branches;
    });
    wrapMethod(stream, "pipeThrough", (original) => function (this: unknown, ...args) {
      const readable = original.apply(this, args);
      wrapStream(readable);
      return readable;
    });
  };

  for (const name of BODY_READERS) wrapMethod(response, name, enteringMethod(false));
  wrapMethod(response, "clone", (original) => function (this: unknown, ...args) {
    const copy = original.apply(this, args);
    if (copy && typeof copy === "object") reenterOnBody(copy as Response, meta);
    return copy;
  });
  try {
    // `body` is an accessor on the prototype; reading it early would be harmless but is not our call.
    const original = bodyGetter(response);
    if (!original) return;
    const own = Object.prototype.hasOwnProperty.call(response, "body");
    Object.defineProperty(response, "body", {
      configurable: true,
      get(this: unknown) {
        const getBody = own ? original : (bodyGetter(Object.getPrototypeOf(response) as object) ?? original);
        const stream = getBody.call(this);
        wrapStream(stream);
        return stream;
      },
    });
  } catch {
    // ignore
  }
}

function bodyGetter(response: object): AnyFn | undefined {
  for (let o: object | null = response; o; o = Object.getPrototypeOf(o) as object | null) {
    const own = Object.getOwnPropertyDescriptor(o, "body");
    if (own) return own.get as AnyFn | undefined;
  }
  return undefined;
}

function installFetch(): void {
  const target = globalThis as { fetch?: typeof fetch };
  const originalFetch = target.fetch;
  if (typeof originalFetch !== "function") return;
  // Cleared on uninstall: if someone wrapped fetch after us we cannot unhook,
  // so the patch stays in their chain as a pure pass-through.
  let live = true;

  const patchedFetch = function patchedFetch(
    this: unknown,
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    if (!live) return originalFetch.call(globalThis, input, init);
    let meta: RequestMeta | undefined;
    try {
      const { rawUrl, method } = describeFetchInput(input, init);
      meta = { rawUrl, href: absoluteUrl(rawUrl), method, start: now(), traceId: captureTraceId(), initiator: "fetch" };
      if (resourceTimingObservable()) ensureResourceObserver();
      openFetches.add(meta);
    } catch {
      meta = undefined;
    }
    let pending: Promise<Response>;
    try {
      pending = originalFetch.call(globalThis, input, init);
    } catch (error) {
      if (meta) openFetches.delete(meta);
      throw error;
    }
    if (!meta) return pending;
    const m = meta;
    return pending.then(
      (response) => {
        if (!live) return response; // stopped meanwhile: nothing to record, nothing to re-enter
        // Bookkeeping must never turn the app's successful fetch into a rejection.
        try {
          openFetches.delete(m);
          const outcome: Outcome = { status: response.status };
          const len = contentLength(response);
          if (len !== undefined) outcome.responseSize = len;
          if (!response.ok && response.status >= 400) outcome.error = `HTTP ${response.status}`;
          if (m.traceId !== undefined) m.progress = { traceId: m.traceId, fresh: false, commits: 0 };
          if (isPageBuilt(response)) recordPageBuilt(m, outcome);
          else recordFetch(m, outcome);
          // Response window: the caller's continuation runs next and inherits the request's
          // trace, or no trace at all when the request had none (never the live interaction).
          enterResponseContext(m.traceId);
          reenterOnBody(response, m);
        } catch {
          // ignore
        }
        return response;
      },
      (err: unknown) => {
        if (!live) throw err;
        try {
          openFetches.delete(m);
          record(m, { status: 0, error: failureKind(err, signalOf(input, init)) });
          enterResponseContext(m.traceId);
        } catch {
          // ignore: the app sees its own error, not ours
        }
        throw err;
      },
    );
  };

  target.fetch = patchedFetch as typeof fetch;
  restoreFns.push(() => {
    live = false;
    // Only restore if nobody wrapped fetch after us.
    if (target.fetch === (patchedFetch as typeof fetch)) target.fetch = originalFetch;
    stopResourceObserver();
  });
}

const xhrMeta = new WeakMap<XMLHttpRequest, RequestMeta>();

function installXhr(): void {
  const XHR = (globalThis as { XMLHttpRequest?: typeof XMLHttpRequest }).XMLHttpRequest;
  if (!XHR || !XHR.prototype) return;
  const proto = XHR.prototype;
  const originalOpen = proto.open;
  const originalSend = proto.send;
  let live = true;

  const patchedOpen = function patchedOpen(this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]): void {
    if (!live) return (originalOpen as (...args: unknown[]) => void).call(this, method, url, ...rest);
    try {
      // open() on an in-flight request cancels it without firing abort/loadend:
      // detach its listeners (or they would also fire for the next request).
      const previous = xhrMeta.get(this);
      if (previous?.cleanup) {
        previous.cleanup();
        record(previous, { status: 0, error: "aborted" });
      }
      xhrMeta.set(this, {
        rawUrl: typeof url === "string" ? url : String(url),
        href: absoluteUrl(String(url)),
        method: normaliseMethod(method),
        start: 0,
        traceId: undefined,
        initiator: "xhr",
      });
    } catch {
      // ignore
    }
    // `open` has overloads; forward the original arguments verbatim.
    return (originalOpen as (...args: unknown[]) => void).call(this, method, url, ...rest);
  };

  const patchedSend = function patchedSend(this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null): void {
    let sending: (() => void) | undefined;
    try {
      const meta = live ? xhrMeta.get(this) : undefined;
      // Already in flight: the browser rejects this send(), and the first one goes on.
      if (meta && !meta.cleanup) {
        meta.start = now();
        meta.traceId = captureTraceId();
        let failure: string | undefined;
        const xhr = this;
        const onFail = (ev: Event): void => {
          failure = ev.type === "abort" ? "aborted" : ev.type === "timeout" ? "timeout" : "network error";
        };
        // Listener errors would surface in the app's window.onerror: keep them inside.
        const onReady = (): void => {
          try {
            if (xhr.readyState === 4) enterResponseContext(meta.traceId);
          } catch {
            // ignore
          }
        };
        const cleanup = (): void => {
          meta.cleanup = undefined;
          openXhrs.delete(meta);
          xhr.removeEventListener("loadend", onDone);
          xhr.removeEventListener("readystatechange", onReady);
          xhr.removeEventListener("error", onFail);
          xhr.removeEventListener("abort", onFail);
          xhr.removeEventListener("timeout", onFail);
        };
        const onDone = (): void => {
          try {
            cleanup();
            const outcome: Outcome = { status: xhr.status };
            if (failure) outcome.error = failure;
            else if (xhr.status >= 400) outcome.error = `HTTP ${xhr.status}`;
            record(meta, outcome);
          } catch {
            // ignore
          }
        };
        this.addEventListener("readystatechange", onReady);
        this.addEventListener("error", onFail);
        this.addEventListener("abort", onFail);
        this.addEventListener("timeout", onFail);
        this.addEventListener("loadend", onDone);
        meta.cleanup = cleanup;
        openXhrs.add(meta);
        sending = cleanup;
      }
    } catch {
      // bookkeeping failures must not prevent the request
    }
    try {
      return originalSend.call(this, body);
    } catch (error) {
      // Never sent (wrong state): no loadend will follow. A second send() of a request in flight keeps the first.
      sending?.();
      throw error;
    }
  };

  proto.open = patchedOpen as typeof proto.open;
  proto.send = patchedSend;
  restoreFns.push(() => {
    live = false;
    if (proto.open === (patchedOpen as typeof proto.open)) proto.open = originalOpen;
    if (proto.send === patchedSend) proto.send = originalSend;
    // In-flight requests are given up like fetches: a stopped tracker records nothing.
    for (const meta of openXhrs) meta.cleanup?.();
    openXhrs.clear();
  });
}

/**
 * Requests whose response has not fully arrived, so they are not in the store
 * yet. Read-only. Without `traceId`: started outside any interaction (page
 * load, polling, `runDetached`). A request sent before tracking began is
 * unknown to the tracker and not listed.
 */
export function getOpenRequests(): { method: string; url: string; startedAt: number; traceId?: string }[] {
  return [...openFetches, ...pendingFetches.map((p) => p.meta), ...openXhrs].map((m) => ({
    method: m.method,
    url: sanitizeUrl(m.rawUrl),
    startedAt: m.start,
    ...(m.traceId === undefined ? {} : { traceId: m.traceId }),
  }));
}

/**
 * Starts tracking network requests. Safe to call multiple times: the
 * patches are installed once and removed when every returned cleanup has run.
 */
export function startNetworkTracking(): () => void {
  if (refCount === 0) {
    restoreFns = [];
    try {
      installFetch();
      installXhr();
    } catch {
      // partial install is fine
    }
  }
  refCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    refCount -= 1;
    if (refCount === 0) {
      for (const restore of restoreFns) {
        try {
          restore();
        } catch {
          // ignore
        }
      }
      restoreFns = [];
    }
  };
}

export function isNetworkTrackingInstalled(): boolean {
  return refCount > 0;
}
