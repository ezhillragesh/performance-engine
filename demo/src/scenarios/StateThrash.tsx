import { useEffect, useRef, useState } from 'react'
import { beginRun } from '../diagnosis/store'
import { ScenarioCard } from './ScenarioCard'

const THRASH_DURATION_MS = 500
const FIGHT_INTERVAL_MS = 25

type Side = 'left' | 'right'

/**
 * INTENTIONAL PROBLEM: two effects fight over `side`. Each one flips the value
 * back 25ms after the other wrote it, for as long as `active` is true —
 * ~20 renders of ThrashMeter in 500ms.
 */
function ThrashMeter({ active }: { active: boolean }) {
  const [side, setSide] = useState<Side>('left')
  const [flips, setFlips] = useState(0)

  // Effect A: "left" must become "right".
  useEffect(() => {
    if (!active || side !== 'left') return
    const timer = window.setTimeout(() => {
      setSide('right')
      setFlips((count) => count + 1)
    }, FIGHT_INTERVAL_MS)
    return () => window.clearTimeout(timer)
  }, [active, side])

  // Effect B: "right" must become "left".
  useEffect(() => {
    if (!active || side !== 'right') return
    const timer = window.setTimeout(() => {
      setSide('left')
      setFlips((count) => count + 1)
    }, FIGHT_INTERVAL_MS)
    return () => window.clearTimeout(timer)
  }, [active, side])

  return <MeterView side={side} caption={`${flips} flips`} />
}

/** Fixed: the displayed side is derived from a single source of truth — no competing writers. */
function ThrashMeterFixed({ active }: { active: boolean }) {
  const side: Side = active ? 'right' : 'left'
  return <MeterView side={side} caption={active ? 'Settled' : 'Idle'} />
}

function MeterView({ side, caption }: { side: Side; caption: string }) {
  return (
    <div className="thrash">
      <div className="thrash__track" data-side={side}>
        <span className="thrash__knob" />
      </div>
      <span className="stage-caption tabular">{caption}</span>
    </div>
  )
}

export function SwitchPage() {
  const [fixed, setFixed] = useState(false)
  const [active, setActive] = useState(false)
  const stopTimer = useRef<number | undefined>(undefined)

  useEffect(() => () => window.clearTimeout(stopTimer.current), [])

  const onRun = (fixed: boolean) => {
    beginRun('state-thrash', { expectation: { issueTypes: ['state-thrashing'], components: ['ThrashMeter'] }, fixed })
    setActive(true)
    window.clearTimeout(stopTimer.current)
    stopTimer.current = window.setTimeout(() => setActive(false), THRASH_DURATION_MS)
  }

  return (
    <ScenarioCard
      id="state-thrash"
      title="Two effects fight over one value"
      problem="Each effect undoes the other every 25 ms, for half a second."
      fix="The value is derived from one piece of state, so it changes once per run."
      runLabel="Flip the switch"
      onRun={onRun}
      busy={active}
      fixed={fixed}
      onFixedChange={setFixed}
    >
      {fixed ? <ThrashMeterFixed active={active} /> : <ThrashMeter active={active} />}
    </ScenarioCard>
  )
}
