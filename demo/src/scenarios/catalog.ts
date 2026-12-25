/** The ten problems, in the order the page lists them. */
export interface ScenarioEntry {
  id: string
  /** Label in the list. */
  label: string
  /** How long the scenario keeps producing work after its Run button is pressed. */
  runMs: number
}

export const SCENARIOS = [
  { id: 'slow-network', label: 'Slow request', runMs: 1300 },
  { id: 'slow-handler', label: 'Slow click handler', runMs: 800 },
  { id: 'keystroke-loop', label: 'Typing lag', runMs: 1700 },
  { id: 'render-burst', label: 'Render burst', runMs: 400 },
  { id: 'wasted-renders', label: 'Wasted renders', runMs: 3200 },
  { id: 'state-thrash', label: 'State thrashing', runMs: 700 },
  { id: 'slow-component', label: 'Slow component', runMs: 400 },
  { id: 'request-failure', label: 'Failing requests', runMs: 1800 },
  { id: 'healthy', label: 'Healthy control', runMs: 1500 },
  { id: 'a11y-issues', label: 'Accessibility', runMs: 300 },
] as const satisfies readonly ScenarioEntry[]

export type ScenarioId = (typeof SCENARIOS)[number]['id']

export function isScenarioId(value: string): value is ScenarioId {
  return SCENARIOS.some((scenario) => scenario.id === value)
}

export function runMsOf(id: ScenarioId): number {
  return SCENARIOS.find((scenario) => scenario.id === id)?.runMs ?? 0
}
