/**
 * The engine's own work on the main thread (analysis, reports, snapshots),
 * measured so that it is never blamed on the app: long tasks and interactions
 * are recorded without it, and reports state how much it was.
 *
 * Callbacks into the app (listeners, custom rules) run inside `appWork` and
 * are not the engine's.
 */

import { now } from "./time.js";

export interface SelfTime {
  /** All of the engine's work since the session started, ms. */
  totalMs: number;
  /** The longest piece without a break, ms. */
  longestMs: number;
}

/** Entries reach the page within a frame or two, so a short history is enough. */
const MAX_INTERVALS = 200;
/** Shorter pieces only count towards the total. */
const MIN_INTERVAL_MS = 0.2;

let intervals: [start: number, end: number][] = [];
let total: SelfTime = { totalMs: 0, longestMs: 0 };
/** Start of the piece being measured, null outside engine work. */
let since: number | null = null;

function clock(): number | null {
  try {
    return now();
  } catch {
    return null; // bookkeeping must never reach the app
  }
}

function close(): void {
  const start = since;
  const end = clock();
  since = null;
  if (start === null || end === null || !(end > start)) return;
  total.totalMs += end - start;
  total.longestMs = Math.max(total.longestMs, end - start);
  if (end - start < MIN_INTERVAL_MS) return;
  intervals.push([start, end]);
  if (intervals.length > MAX_INTERVALS) intervals.shift();
}

/** Runs engine work and records when it ran. Nested calls are part of the outer one. */
export function ownWork<T>(fn: () => T): T {
  if (since !== null) return fn();
  since = clock();
  try {
    return fn();
  } finally {
    close();
  }
}

/** Runs app code called by the engine: the time it takes is the app's. */
export function appWork<T>(fn: () => T): T {
  if (since === null) return fn();
  close();
  try {
    return fn();
  } finally {
    since = clock();
  }
}

/** The engine's work between two times, ms. */
export function selfTimeWithin(start: number, end: number): number {
  let ms = 0;
  for (const [from, to] of intervals) ms += Math.max(0, Math.min(to, end) - Math.max(from, start));
  return ms;
}

export function getSelfTime(): SelfTime {
  return { ...total };
}

export function resetSelfTime(): void {
  intervals = [];
  total = { totalMs: 0, longestMs: 0 };
}
