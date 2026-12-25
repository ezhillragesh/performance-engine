import { memo, useEffect, useMemo, useState } from 'react'
import { beginRun } from '../diagnosis/store'
import { ScenarioCard } from './ScenarioCard'

const ROWS = Array.from({ length: 24 }, (_, index) => ({ id: index, label: `#${index + 1}` }))

/**
 * INTENTIONAL PROBLEM: not memoized, receives the parent's `version`, and
 * copies it into local state from an effect — so every click renders each of
 * the 24 rows twice within a couple of frames (≥ 48 renders in < 160ms).
 */
function BurstRow({ label, version }: { label: string; version: number }) {
  const [synced, setSynced] = useState(0)

  useEffect(() => {
    // Effect-driven state sync (anti-pattern). Scheduled in a frame callback so
    // the second render happens right after the commit, still inside the trace.
    const frame = requestAnimationFrame(() => setSynced((count) => count + 1))
    return () => cancelAnimationFrame(frame)
  }, [version])

  return (
    <li className="burst-cell" data-hot={synced % 2 === 0 ? 'true' : undefined}>
      <span>{label}</span>
      <span className="burst-cell__meta tabular">v{version}</span>
    </li>
  )
}

/** Fixed row: memoized, no effect-driven state, does not depend on `version`. */
const FixedBurstRow = memo(function FixedBurstRow({ label }: { label: string }) {
  return (
    <li className="burst-cell">
      <span>{label}</span>
    </li>
  )
})

export function RowList() {
  const [version, setVersion] = useState(0)
  const [fixed, setFixed] = useState(false)

  const onRun = (fixed: boolean) => {
    beginRun('render-burst', { expectation: { issueTypes: ['interaction-induced-render-burst'] }, fixed })
    setVersion((value) => value + 1)
  }

  // Harness, not the problem under test: the page around it re-renders when a
  // button is pressed; a memoized stage element keeps that from re-running the
  // deliberately expensive children at an arbitrary later moment.
  const stage = useMemo(
    () => (
      <>
        <p className="stage-caption tabular">
          Parent version <strong>{version}</strong>
        </p>
        <ul className="burst-grid" aria-label="Rows">
          {fixed
            ? ROWS.map((row) => <FixedBurstRow key={row.id} label={row.label} />)
            : ROWS.map((row) => <BurstRow key={row.id} label={row.label} version={version} />)}
        </ul>
      </>
    ),
    [fixed, version],
  )

  return (
    <ScenarioCard
      id="render-burst"
      title="One click renders 24 rows twice"
      problem="Every row re-renders with its parent, then once more from an effect."
      fix="Rows are memoized and hold no copied state, so the click renders only their parent."
      runLabel="Update parent"
      onRun={onRun}
      fixed={fixed}
      onFixedChange={setFixed}
    >
      {stage}
    </ScenarioCard>
  )
}
