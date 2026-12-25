/**
 * Whether the UI rendered a response while its body was still arriving.
 *
 * Only a response whose body the app itself read in chunks takes part, and a
 * commit of its trace counts only when a new chunk was read since the last one
 * that counted. So a slow `json()` is never progressive, whatever else its
 * interaction renders meanwhile. Two such commits make it progressive.
 */

export interface BodyProgress {
  traceId: string;
  /** A chunk was read since the last commit that counted. */
  fresh: boolean;
  commits: number;
}

const MIN_COMMITS = 2;
const reading = new Set<BodyProgress>();

/** The app read a chunk: the next commit of the trace may show it. */
export function noteChunk(progress: BodyProgress): void {
  progress.fresh = true;
  reading.add(progress);
}

/** React committed work that belongs to `traceId`. */
export function noteCommit(traceId: string): void {
  for (const p of reading) {
    if (!p.fresh || p.traceId !== traceId) continue;
    p.fresh = false;
    p.commits += 1;
  }
}

/** The request is recorded (or given up): stops counting and tells the result. */
export function endProgress(progress: BodyProgress): boolean {
  reading.delete(progress);
  return progress.commits >= MIN_COMMITS;
}
