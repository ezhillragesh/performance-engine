import { useState } from 'react'
import { beginRun } from '../diagnosis/store'
import { apiUrl } from '../lib/api'
import type { Expectation } from './detection'
import { ScenarioCard } from './ScenarioCard'

/* INTENTIONAL PROBLEM: a retired endpoint that answers HTTP 500 and a 1.5s bulk export (budget: 1000ms). */
const PROBLEM_URLS = [apiUrl('v1/export'), apiUrl('export')]
/* Fix: the retired call is gone and the list asks for one page, which answers in ~120ms. */
const FIXED_URLS = [apiUrl('invoices/recent')]

// Scoped to the slow request (network-blocking-render source) or the network budget
// (budget-exceeded source), so an unrelated budget breach cannot satisfy this problem.
const EXPECTATION: Expectation = { issueTypes: ['network-blocking-render', 'budget-exceeded'], components: ['api/export', 'networkRequestMs'] }

interface RequestResult {
  url: string
  status: number | 'failed'
  ms: number
}

async function timedFetch(url: string): Promise<RequestResult> {
  const started = performance.now()
  try {
    const response = await fetch(url)
    await response.text()
    return { url, status: response.status, ms: Math.round(performance.now() - started) }
  } catch {
    return { url, status: 'failed', ms: Math.round(performance.now() - started) }
  }
}

/** Path for display, without the base URL (`/performance-engine/api/x` -> `/api/x`). */
function displayUrl(url: string): string {
  return url.slice(import.meta.env.BASE_URL.length - 1)
}

function RequestRow({ result }: { result: RequestResult }) {
  const ok = typeof result.status === 'number' && result.status < 400
  return (
    <li className="request-list__row">
      <code>{displayUrl(result.url)}</code>
      <span className={ok ? 'text-good' : 'text-bad'}>{result.status}</span>
      <span className="tabular request-list__ms">{result.ms} ms</span>
    </li>
  )
}

export function ExportPage() {
  const [fixed, setFixed] = useState(false)
  const [results, setResults] = useState<RequestResult[]>([])
  const [loading, setLoading] = useState(false)

  const onRun = (fixed: boolean) => {
    beginRun('request-failure', { expectation: EXPECTATION, fixed })
    setLoading(true)
    void Promise.all((fixed ? FIXED_URLS : PROBLEM_URLS).map(timedFetch)).then((next) => {
      setResults(next)
      setLoading(false)
    })
  }

  return (
    <ScenarioCard
      id="request-failure"
      title="One request fails, one is too slow"
      problem="An old endpoint answers HTTP 500. An export takes 1.5 s, over a 1 s budget."
      fix="The old call is gone and the list asks for one page, about 120 ms."
      runLabel="Send requests"
      onRun={onRun}
      busy={loading}
      fixed={fixed}
      onFixedChange={setFixed}
    >
      <ul className="request-list" aria-label="Request results">
        {results.length === 0 ? <li className="stage-caption">No requests sent yet.</li> : null}
        {results.map((result) => (
          <RequestRow key={result.url} result={result} />
        ))}
      </ul>
    </ScenarioCard>
  )
}
