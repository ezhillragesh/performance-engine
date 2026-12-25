import { useId, useState, useTransition } from 'react'
import { beginRun } from '../diagnosis/store'
import { busyWait, chunkedWork } from './busyWork'
import { ScenarioCard } from './ScenarioCard'

export function ReportPage() {
  const [blockMs, setBlockMs] = useState(280)
  const [fixed, setFixed] = useState(false)
  const [completed, setCompleted] = useState(0)
  const [working, setWorking] = useState(false)
  const [isPending, startTransition] = useTransition()
  const sliderId = useId()

  const onRun = (fixed: boolean) => {
    beginRun('slow-handler', { expectation: { issueTypes: ['interaction-render-latency', 'slow-interaction', 'long-task'] }, fixed })
    if (!fixed) {
      // INTENTIONAL PROBLEM: the click handler blocks the main thread before
      // React can render anything — input delay, a long task and a late first render.
      busyWait(blockMs)
      setCompleted((count) => count + 1)
      return
    }

    // Fix: acknowledge immediately, then do the work in small slices that
    // yield to the browser, and commit the result as a transition.
    setWorking(true)
    void chunkedWork(blockMs, 8).then(() => {
      startTransition(() => {
        setCompleted((count) => count + 1)
        setWorking(false)
      })
    })
  }

  return (
    <ScenarioCard
      id="slow-handler"
      title="A click handler blocks the page"
      problem="The handler computes before React can draw, so the page freezes."
      fix="The same work runs in 8 ms slices and yields to the browser between them."
      runLabel="Recalculate"
      onRun={onRun}
      busy={working || isPending}
      fixed={fixed}
      onFixedChange={setFixed}
    >
      <div className="slider-field">
        <div className="slider-field__row">
          <label htmlFor={sliderId}>Work in the handler</label>
          <output htmlFor={sliderId} className="tabular" aria-label="Work in milliseconds">
            {blockMs} ms
          </output>
        </div>
        <input
          id={sliderId}
          className="slider"
          type="range"
          name="blocking-time"
          min={50}
          max={600}
          step={10}
          value={blockMs}
          onChange={(event) => setBlockMs(Number(event.target.value))}
        />
      </div>
      <p className="stage-caption tabular">
        Completed runs: <strong>{completed}</strong>
      </p>
    </ScenarioCard>
  )
}
