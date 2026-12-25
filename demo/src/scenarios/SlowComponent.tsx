import { useEffect, useMemo, useState } from 'react'
import { beginRun } from '../diagnosis/store'
import { busyWait } from './busyWork'
import { ScenarioCard } from './ScenarioCard'

/** More than twice the 16ms component budget, so a single render is enough evidence. */
const RENDER_COST_MS = 36
const DATASET = 'q3-forecast'

function computeForecast(dataset: string): string {
  busyWait(RENDER_COST_MS)
  return `${dataset}: +${(dataset.length * 1.7).toFixed(1)}%`
}

/** INTENTIONAL PROBLEM: recomputes a 36ms forecast during every render. */
function SlowWidget({ refreshes }: { refreshes: number }) {
  const forecast = computeForecast(DATASET)
  return widgetBody(forecast, refreshes)
}

/* Fix: the forecast depends only on the dataset, so it is computed once, after paint, and cached. */
const forecastCache = new Map<string, string>()

function useForecast(dataset: string): string | null {
  const [forecast, setForecast] = useState(() => forecastCache.get(dataset) ?? null)
  useEffect(() => {
    if (forecast !== null) return
    const timer = window.setTimeout(() => {
      const value = forecastCache.get(dataset) ?? computeForecast(dataset)
      forecastCache.set(dataset, value)
      setForecast(value)
    }, 0)
    return () => window.clearTimeout(timer)
  }, [dataset, forecast])
  return forecast
}

function SlowWidgetFixed({ refreshes }: { refreshes: number }) {
  const forecast = useForecast(DATASET)
  return widgetBody(forecast ?? 'Calculating…', refreshes)
}

/** Plain helper, not a component: keeps each Run to the renders the scenario is about. */
function widgetBody(forecast: string, refreshes: number) {
  return (
    <div className="widget">
      <span className="widget__value tabular">{forecast}</span>
      <span className="stage-caption tabular">Rendered {refreshes}×</span>
    </div>
  )
}

export function ForecastPage() {
  const [fixed, setFixed] = useState(false)
  const [refreshes, setRefreshes] = useState(0)

  const onRun = (fixed: boolean) => {
    beginRun('slow-component', { expectation: { issueTypes: ['slow-component'], components: ['SlowWidget'] }, fixed })
    setRefreshes((count) => count + 1)
  }

  // Harness, not the problem under test: the widget mounts on the first Run (opening the
  // page must not render it), and the memoized stage keeps badge updates from re-rendering it.
  const stage = useMemo(() => {
    if (refreshes === 0) return <p className="stage-caption">The forecast is not on the page yet.</p>
    return fixed ? <SlowWidgetFixed refreshes={refreshes} /> : <SlowWidget refreshes={refreshes} />
  }, [fixed, refreshes])

  return (
    <ScenarioCard
      id="slow-component"
      title="One component takes 36 ms to render"
      problem={
        __REACT_RENDER_TIMING__
          ? 'It recalculates its forecast during every render.'
          : 'This build of React records no render times, so the engine cannot report it here.'
      }
      fix="The forecast is calculated once after paint and cached, so renders only read it."
      runLabel="Render forecast"
      onRun={onRun}
      fixed={fixed}
      onFixedChange={setFixed}
    >
      {stage}
    </ScenarioCard>
  )
}
