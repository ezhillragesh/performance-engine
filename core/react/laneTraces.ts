/**
 * Which trace scheduled an update that React commits later.
 *
 * React renders a transition in 5ms slices, so it can commit long after the
 * interaction's idle period ended. React itself knows what is outstanding:
 * every scheduled update sets a bit (a "lane") in `root.pendingLanes`, and the
 * bit is cleared when that update commits. When a handler's task ends, and
 * whenever the trace context changes hands, the lanes that became pending
 * meanwhile are noted for the trace that was live; when a commit clears a
 * noted lane, that trace caused it.
 *
 * So the cause is recorded when the update is scheduled, not inferred from
 * times at the commit, and the trace's window does not grow. `pendingLanes`
 * exists since React 17, in development and production; without it (or
 * without WeakRef) nothing is noted and commits use the live trace only.
 */

import { onTraceLeave } from "../trace/traceContext.js";

interface RootLike {
  pendingLanes?: unknown;
}

interface Claim {
  lanes: number;
  /** Undefined: scheduled while no trace was live. */
  traceId: string | undefined;
}

/**
 * Lanes of ordinary updates (sync, continuous input, default, hydration).
 * They flush within a task or so; transitions use the higher bits.
 */
const ORDINARY_LANES = 0b111111;

let claimsByRoot = new WeakMap<object, Claim[]>();
let roots: WeakRef<object>[] = [];

function pendingOf(root: RootLike): number {
  return typeof root.pendingLanes === "number" ? root.pendingLanes : 0;
}

/** Notes lanes scheduled since the last call for `traceId`. */
function claimPending(traceId: string | undefined): void {
  let gone = false;
  for (const ref of roots) {
    const root = ref.deref();
    if (!root) {
      gone = true;
      continue;
    }
    let fresh = pendingOf(root);
    if (fresh === 0) continue;
    const claims = claimsByRoot.get(root)!;
    for (const c of claims) fresh &= ~c.lanes;
    if (fresh !== 0) claims.push({ lanes: fresh, traceId });
  }
  if (gone) roots = roots.filter((ref) => ref.deref() !== undefined);
}

/** Commits are no longer observed, so nothing noted so far can be settled. */
export function forgetRoots(): void {
  claimsByRoot = new WeakMap();
  roots = [];
}

export interface SettledUpdate {
  /** Trace that scheduled the update this commit completes (undefined: none was live). */
  traceId: string | undefined;
  /** An ordinary update rather than a transition. */
  ordinary: boolean;
}

/** Call once per commit of `root`: returns the noted update it completed, if any. */
export function settleCommit(root: object): SettledUpdate | undefined {
  if (typeof WeakRef !== "function" || typeof (root as RootLike).pendingLanes !== "number") return undefined;
  const claims = claimsByRoot.get(root);
  if (!claims) {
    claimsByRoot.set(root, []);
    roots.push(new WeakRef(root));
    onTraceLeave(claimPending);
    return undefined;
  }
  if (claims.length === 0) return undefined;
  const pending = pendingOf(root);
  let settled: SettledUpdate | undefined;
  let open = 0;
  for (const c of claims) {
    const done = c.lanes & ~pending;
    // React may finish several transitions in one commit: the latest one wins.
    if (done !== 0) settled = { traceId: c.traceId, ordinary: (done & ORDINARY_LANES) !== 0 };
    c.lanes &= pending;
    if (c.lanes !== 0) claims[open++] = c;
  }
  claims.length = open;
  return settled;
}
