/**
 * Names for the scripts of a long task.
 *
 * The browser attributes a task to the function it called, which in a React
 * app is React's own root listener (`dispatchDiscreteEvent · DIV#root.onclick`)
 * or its scheduler (`performWorkUntilDeadline · MessagePort.onmessage`). Those
 * are true but name nobody's code, so they are translated to the interaction's
 * handler or to the component whose rendering filled the task. Callers keep
 * `rawScriptName` as evidence.
 */

import type { LongTaskEvent, LongTaskScript } from "../types/events.js";
import type { InteractionTrace, RenderCommit } from "./context.js";
import { cascadeRoot } from "./rules/shared.js";

const REACT_EVENT_FUNCTIONS: ReadonlySet<string> = new Set(["dispatchDiscreteEvent", "dispatchContinuousEvent", "dispatchEvent"]);
const REACT_WORK_FUNCTIONS: ReadonlySet<string> = new Set([
  "performWorkUntilDeadline",
  "performWorkOnRootViaSchedulerTask",
  "processRootScheduleInMicrotask",
  "flushWork",
]);
const REACT_FILE = /(?:^|[/@])(?:react-dom|scheduler)(?:[-_./@]|$)/;
/** Missing or minified: such a name tells the reader nothing, so describing the script loses nothing. */
const MINIFIED_NAME = /^[\w$]{0,3}$/;
/** Share of a script that rendering must fill before the script is named after it. */
const RENDER_SHARE = 0.5;

/** The script as the browser reported it. */
export function rawScriptName(script: LongTaskScript): string {
  const base = [script.sourceFunctionName, script.invoker].filter(Boolean).join(" · ");
  return script.sourceURL ? `${base} @ ${script.sourceURL}` : base;
}

/** `DIV#root.onclick` -> element "div#root", type "click". */
function parseHandler(invoker: string): { element: string; type: string } | undefined {
  const match = /^(.*)\.on([a-z]+)$/.exec(invoker);
  return match ? { element: match[1]!.toLowerCase(), type: match[2]! } : undefined;
}

/** Compares tag and id only: an invoker carries no class names. */
function isSameElement(element: string, target: string): boolean {
  const wanted = target.toLowerCase().split(/[.[: ]/)[0]!;
  return element === wanted || element === wanted.split("#")[0];
}

function commitsWithin(task: LongTaskEvent, trace: InteractionTrace): RenderCommit[] {
  const end = task.timestamp + task.duration;
  return trace.commits.filter((c) => c.commitTime >= task.timestamp && c.commitTime <= end);
}

/** What `script` was doing, in terms of the app when that is known. */
export function describeScript(script: LongTaskScript, task: LongTaskEvent, trace: InteractionTrace | undefined): string {
  const fn = script.sourceFunctionName ?? "";
  const handler = parseHandler(script.invoker);
  const reactWork = REACT_WORK_FUNCTIONS.has(fn);
  const react = reactWork || REACT_EVENT_FUNCTIONS.has(fn) || (script.sourceURL !== undefined && REACT_FILE.test(script.sourceURL));
  const event = handler && trace?.uiEvents.find((u) => u.eventType === handler.type);
  // Production builds minify React's names, but a listener on another element than the target is still a delegated one.
  const delegated = MINIFIED_NAME.test(fn) && handler !== undefined && event !== undefined && !isSameElement(handler.element, event.target);
  // React's scheduler, minified: a message task in which this trace committed.
  const message = MINIFIED_NAME.test(fn) && script.invoker === "MessagePort.onmessage";

  if (trace && (react || delegated || message)) {
    const commits = commitsWithin(task, trace);
    if (commits.length > 0) {
      let cost = 0;
      for (const c of commits) cost += c.maxDurationMs;
      if (cost >= script.duration * RENDER_SHARE || (cost === 0 && (message || reactWork))) {
        return `React rendering of ${cascadeRoot(commits.flatMap((c) => c.renders))}`;
      }
    }
  }
  if (event && (react || delegated)) return `${event.eventType} handler on ${event.target}`;
  if (reactWork) return "React rendering";
  if (react && handler) return `${handler.type} handler`;
  return rawScriptName(script);
}
