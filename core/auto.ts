/**
 * `import "performance-engine/auto"` as the first line of the entry file:
 * records the page and makes reports available to a coding agent on this
 * machine. Runs on localhost only; under the `production` export condition
 * this module is replaced by the empty `auto.noop.ts`.
 */

import { instrumentReact } from "./react/instrumentReact.js";
import { isLoopbackHost } from "./report/loopback.js";
import { readEngineGlobal } from "./runtime/engineGlobal.js";
import { getActiveSession, initPerfEngine } from "./session.js";

try {
  if (typeof window !== "undefined" && typeof document !== "undefined") {
    if (!isLoopbackHost(window.location.hostname)) {
      console.info(`[performance-engine] auto is off on ${window.location.hostname}: it only runs on localhost. Open the app there to record it.`);
    } else if (!getActiveSession() && readEngineGlobal()?.kind !== "app") {
      // The second check covers another bundled copy of this module.
      instrumentReact();
      initPerfEngine({ agent: true });
    }
  }
} catch {
  // Never break the host app.
}

export {};
