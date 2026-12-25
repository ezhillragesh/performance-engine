import type { ReactNode } from 'react'
import { RailState } from '../diagnosis/RailState'
import { OrderPage } from '../scenarios/A11yIssues'
import { SCENARIOS, type ScenarioId } from '../scenarios/catalog'
import { HealthyPage } from '../scenarios/HealthyControl'
import { TextPage } from '../scenarios/KeystrokeLoop'
import { RowList } from '../scenarios/RenderBurst'
import { ExportPage } from '../scenarios/RequestFailure'
import { ForecastPage } from '../scenarios/SlowComponent'
import { ReportPage } from '../scenarios/SlowHandler'
import { InvoicePage } from '../scenarios/SlowNetwork'
import { SwitchPage } from '../scenarios/StateThrash'
import { DashboardPage } from '../scenarios/WastedRenders'

/*
 * Every problem stays mounted and `hidden` toggles, so choosing one keeps the state of the
 * others and re-renders only this list. The hoisted elements are referentially stable:
 * React never renders the scenarios because the selection changed.
 */
const STAGES: Record<ScenarioId, ReactNode> = {
  'slow-network': <InvoicePage />,
  'slow-handler': <ReportPage />,
  'keystroke-loop': <TextPage />,
  'render-burst': <RowList />,
  'wasted-renders': <DashboardPage />,
  'state-thrash': <SwitchPage />,
  'slow-component': <ForecastPage />,
  'request-failure': <ExportPage />,
  healthy: <HealthyPage />,
  'a11y-issues': <OrderPage />,
}
const STATES: Record<string, ReactNode> = Object.fromEntries(SCENARIOS.map(({ id }) => [id, <RailState id={id} />]))

/** The list selects what the bench beside it shows; on narrow screens each one opens in place. */
export function Problems({ selected }: { selected: ScenarioId }) {
  return (
    <section id="problems" className="problems" aria-label="Problems to try">
      {SCENARIOS.map(({ id, label }) => (
        <div key={id} className="problems__item">
          <a id={`link-${id}`} className="problems__link" href={`#${id}`} aria-current={id === selected ? 'true' : undefined}>
            <span>{label}</span>
            {STATES[id]}
          </a>
          <div className="problems__bench" hidden={id !== selected}>
            {STAGES[id]}
          </div>
        </div>
      ))}
    </section>
  )
}
