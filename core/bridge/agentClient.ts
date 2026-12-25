/**
 * Page side of the agent hub (`npx performance-engine mcp` / `report`): posts
 * the session's report to a server on this machine whenever it changes.
 *
 * One-way: the hub's reply is never read beyond its status. Off by default
 * (`PerfEngineConfig.agent`), loopback only.
 */

import { DEFAULT_AGENT_PORT } from "../report/loopback.js";
import { ownWork } from "../tracker/selfTime.js";
import { MAX_REPORT_LIMIT, type PerfReport, type ReportOptions } from "../report/report.js";

export interface AgentOptions {
  /** Hub address: `http://127.0.0.1:<port>` or `http://localhost:<port>`. Default port 4777. */
  url?: string;
}

/** Hub body limit is 64 kB; stay clear of it. */
const MAX_BODY_BYTES = 60_000;
const FIRST_SEND_MS = 300;
const MIN_INTERVAL_MS = 1000;
const SEND_TIMEOUT_MS = 5000;
/** An unchanged report is repeated, so a listener that started later or took the port over gets it. */
const REPEAT_MS = 15_000;
/** The same while an interaction waits for a request, for the first minute of it. */
const PENDING_REPEAT_MS = 2000;
const PENDING_FAST_MS = 60_000;
/** Every refused request logs a console error, so give up after these until the page reloads. */
export const AGENT_BACKOFF_MS: readonly number[] = [5000, 15_000, 60_000];

/** URL to post to, or null when `agent` is off or does not point to this machine. */
export function resolveAgentEndpoint(agent: boolean | AgentOptions | undefined | null): string | null {
  if (!agent) return null;
  const raw = typeof agent === "object" ? agent.url : undefined;
  if (raw === undefined) return `http://127.0.0.1:${DEFAULT_AGENT_PORT}/v1/report`;
  try {
    const url = new URL(raw);
    // Exactly what the hub answers: it binds 127.0.0.1, without TLS.
    if (url.protocol !== "http:" || (url.hostname !== "localhost" && url.hostname !== "127.0.0.1")) return null;
    return `${url.origin}/v1/report`;
  } catch {
    return null;
  }
}

/** Report as JSON within the hub's body limit: weakest findings go first. */
export function encodeReport(getReport: (options: ReportOptions) => PerfReport): string {
  for (let limit = MAX_REPORT_LIMIT; ; limit = Math.floor(limit / 2)) {
    const body = JSON.stringify(getReport({ limit }));
    if (limit === 0 || new TextEncoder().encode(body).length <= MAX_BODY_BYTES) return body;
  }
}

export interface AgentClientSession {
  getReport(options?: ReportOptions): PerfReport;
  subscribe(listener: () => void): () => void;
}

/** Building a report can wait for a gap in the page's own work, but not for long. */
const IDLE_TIMEOUT_MS = 1000;

function whenIdle(fn: () => void): void {
  if (typeof requestIdleCallback === "function") requestIdleCallback(fn, { timeout: IDLE_TIMEOUT_MS });
  else fn();
}

/** `send` must be the page's own fetch, not the engine's wrapper, or the engine reports its own traffic. */
export function startAgentClient(session: AgentClientSession, endpoint: string, send: typeof fetch): () => void {
  let stopped = false;
  let busy = false;
  let dirty = true;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The timer is only for a repeat: a change may come first. */
  let repeating = false;

  const schedule = (delay: number, repeat = false): void => {
    if (stopped || busy || (timer !== undefined && !repeating)) return;
    clearTimeout(timer);
    repeating = repeat;
    timer = setTimeout(() => {
      timer = undefined;
      whenIdle(() => {
        // Everything up to the request, JSON included, is the engine's work.
        if (!stopped && !busy) void ownWork(post);
      });
    }, delay);
  };

  const post = async (): Promise<void> => {
    const isRepeat = repeating && !dirty;
    let waiting = false;
    repeating = false;
    busy = true;
    dirty = false;
    let ok = false;
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), SEND_TIMEOUT_MS);
    try {
      const response = await send.call(globalThis, endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: encodeReport((options) => {
          const report = session.getReport(options);
          waiting = (report.pending ?? []).some((p) => p.trigger !== undefined && p.elapsedMs < PENDING_FAST_MS);
          return report;
        }),
        credentials: "omit",
        cache: "no-store",
        // Only the first address is known to be this machine.
        redirect: "error",
        signal: abort.signal,
      });
      ok = response.ok;
    } catch {
      // no hub, blocked by CSP, timeout: retried below
    }
    clearTimeout(timeout);
    busy = false;
    if (ok) {
      failures = 0;
      if (dirty) schedule(MIN_INTERVAL_MS);
      else schedule(waiting ? PENDING_REPEAT_MS : REPEAT_MS, true);
      return;
    }
    // Nobody listens any more. Wait for a change instead of logging errors for an idle page.
    if (isRepeat && !dirty) return;
    const delay = AGENT_BACKOFF_MS[failures];
    failures += 1;
    if (delay === undefined) stop();
    else schedule(delay);
  };

  const unsubscribe = session.subscribe(() => {
    dirty = true;
    schedule(MIN_INTERVAL_MS);
  });

  function stop(): void {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    unsubscribe();
  }

  schedule(FIRST_SEND_MS);
  return stop;
}
