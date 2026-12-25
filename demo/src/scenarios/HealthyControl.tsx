import { memo, useDeferredValue, useMemo, useRef, useState, type RefObject } from 'react'
import { beginRun } from '../diagnosis/store'
import { simulateTyping } from '../lib/simulateTyping'
import { ScenarioCard } from './ScenarioCard'

const CITIES = ['Amsterdam', 'Berlin', 'Chennai', 'Dublin', 'Helsinki', 'Kyoto', 'Lisbon', 'Montréal', 'Oslo', 'Seoul', 'Sydney', 'Zürich']

/**
 * The control group: state is local to the leaf that needs it, the derived
 * list is cheap and memoized, and the expensive-looking part reads a deferred
 * value. Expect no insight that mentions a Healthy* component.
 */
const HealthySearch = memo(function HealthySearch({ inputRef }: { inputRef: RefObject<HTMLInputElement | null> }) {
  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
  const matches = useMemo(() => {
    const needle = deferredQuery.trim().toLowerCase()
    return needle ? CITIES.filter((city) => city.toLowerCase().includes(needle)) : CITIES
  }, [deferredQuery])

  return (
    <>
      <label className="field">
        <span className="field__label">Filter cities</span>
        <input
          ref={inputRef}
          className="input"
          type="text"
          name="city"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Type a city…"
          autoComplete="off"
          spellCheck={false}
        />
      </label>
      <ul className="city-list" aria-label="Matching cities">
        {matches.map((city) => (
          <li key={city} className="chip">
            {city}
          </li>
        ))}
        {matches.length === 0 ? <li className="stage-caption">No matches</li> : null}
      </ul>
    </>
  )
})

export function HealthyPage() {
  const [typing, setTyping] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const onRun = () => {
    const input = inputRef.current
    if (!input) return
    beginRun('healthy', { expectation: { issueTypes: [], components: ['Healthy'] }, fixed: false, typing: true, expectNone: true })
    setTyping(true)
    void simulateTyping(input, 'lisbon', 160).then(() => setTyping(false))
  }

  return (
    <ScenarioCard
      id="healthy"
      title="Nothing is wrong here"
      problem={
        <>
          A filter built well, so nothing should be reported. There is also <a href="#workspace">a whole healthy app</a>.
        </>
      }
      runLabel="Type for me"
      onRun={onRun}
      busy={typing}
    >
      <HealthySearch inputRef={inputRef} />
    </ScenarioCard>
  )
}
