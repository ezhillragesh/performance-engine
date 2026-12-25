import { useEffect, useState } from 'react'
import { flushSync } from 'react-dom'
import { trackAction } from 'performance-engine'
import { Header } from './home/Header'
import { Home } from './home/Home'
import { isScenarioId, SCENARIOS, type ScenarioId } from './scenarios/catalog'
import { Workspace } from './workspace/Workspace'

interface Route {
  page: 'home' | 'workspace'
  selected: ScenarioId
}

const DEFAULT_PROBLEM: ScenarioId = 'slow-network'
const WORKSPACE = <Workspace />

/** `#workspace`, `#<problem id>`, or a section of the home page. */
function routeFor(hash: string, selected: ScenarioId): Route {
  if (hash === 'workspace') return { page: 'workspace', selected }
  return { page: 'home', selected: isScenarioId(hash) ? hash : selected }
}

function currentHash(): string {
  return window.location.hash.slice(1)
}

/** Brings the target of a link into view: the browser cannot when it was hidden or has just moved. */
function reveal(hash: string): void {
  if (isScenarioId(hash)) {
    const link = document.getElementById(`link-${hash}`)
    const top = link?.getBoundingClientRect().top ?? 0
    if (top < 0 || top > window.innerHeight * 0.75) link?.scrollIntoView({ block: 'start' })
  } else if (hash === 'workspace' || hash === 'home') {
    window.scrollTo(0, 0)
  } else if (hash) {
    document.getElementById(hash)?.scrollIntoView({ block: 'start' })
  }
}

export default function App() {
  const [route, setRoute] = useState<Route>(() => routeFor(currentHash(), DEFAULT_PROBLEM))

  useEffect(() => {
    reveal(currentHash())
    const onHashChange = () => {
      const hash = currentHash()
      const name = SCENARIOS.find((scenario) => scenario.id === hash)?.label ?? (hash || 'home')
      // Navigation is an app action, so it gets its own named trace instead of adding its
      // renders to the click that followed the link.
      trackAction(`Open ${name}`, () => flushSync(() => setRoute((current) => routeFor(hash, current.selected))), { newTrace: true })
      reveal(hash)
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  return (
    <>
      <a className="skip-link" href="#problems">
        Skip to the problems
      </a>
      <Header />
      <main>
        <div id="page-home" className="page" hidden={route.page !== 'home'}>
          <Home selected={route.selected} />
        </div>
        <div id="page-workspace" className="page" hidden={route.page !== 'workspace'}>
          <p className="workspace-note">
            A healthy app, for comparison: use it, and performance-engine should report no costly problem. <a href="#healthy">Back to the problems</a>
          </p>
          {WORKSPACE}
        </div>
      </main>
    </>
  )
}
