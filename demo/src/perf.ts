/**
 * performance-engine bootstrap.
 *
 * This module must be evaluated before `react-dom`: `instrumentReact()` installs (or
 * chains) `__REACT_DEVTOOLS_GLOBAL_HOOK__`, and React registers with that hook when
 * `react-dom` is first evaluated. ES modules evaluate in import order (see main.tsx).
 *
 * The DevTools bridge is started by `initPerfEngine` itself (docs/PROTOCOL.md); the demo
 * never posts messages to the extension.
 */
import { initPerfEngine, instrumentReact } from 'performance-engine'
import type { PerfEngineSession } from 'performance-engine'

declare global {
  interface Window {
    /** Exposed for debugging from the browser console. */
    __perfSession?: PerfEngineSession
  }
}

/**
 * The page's own reporting UI. It renders because the engine reported something, so
 * recording it would put the demo's chrome into the traces it is showing.
 */
const REPORTING_UI = ['ScenarioCard', 'Diagnosis', 'Lanes', 'RailState', 'CopyButton', 'AuditFindings']

instrumentReact({ ignore: REPORTING_UI })

export const session: PerfEngineSession = initPerfEngine({
  // Shorter than the default 2s: a visitor is waiting for the diagnosis.
  analysisIntervalMs: 750,
  budgets: {
    interactionLatencyMs: 200,
    longTaskMs: 50,
    componentRenderMs: 16,
    networkRequestMs: 1000,
  },
})

window.__perfSession = session
