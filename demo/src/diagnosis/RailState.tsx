import type { ScenarioId } from '../scenarios/catalog'
import { useEntry } from './store'

/** Outcome of the last run, beside the problem's name in the list. */
export function RailState({ id }: { id: ScenarioId }) {
  const { status } = useEntry(id)
  if (status === 'idle') return null
  if (status === 'waiting') return <span className="rail-state">Recording</span>
  const found = status === 'detected' || status === 'flagged'
  return <span className={`rail-state ${found ? 'text-bad' : 'text-good'}`}>{found ? 'Found' : 'Clear'}</span>
}
