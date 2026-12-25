import type { ScenarioId } from '../scenarios/catalog'
import { CopyButton } from './CopyButton'
import { formatMs, summarize, toMarkdown } from './format'
import { Lanes } from './Lanes'
import { MAX_PROBLEM_LANES, MAX_REPAIRED_LANES, useEntry } from './store'

interface DiagnosisProps {
  id: ScenarioId
  runLabel: string
  /** Absent for the healthy control, which has nothing to fix. */
  onRunFixed?: () => void
  onFixIntent?: () => void
  busy: boolean
}

/**
 * What performance-engine reported about the last run, in its own words. A sibling of the slow
 * app, never its parent. Everything rendered here is listed in `ignore` (../perf.ts).
 * Heights are reserved for the filled state, so a result arriving moves nothing.
 */
export function Diagnosis({ id, runLabel, onRunFixed, onFixIntent, busy }: DiagnosisProps) {
  const { status, fixed, problem, repaired } = useEntry(id)
  const insight = problem?.insight ?? null
  const control = onRunFixed === undefined
  const scaleMs = Math.max(problem?.measurement?.spanMs ?? 0, repaired?.measurement?.spanMs ?? 0)
  const waitingFor = (version: 'broken' | 'fixed') => status === 'waiting' && fixed === (version === 'fixed')

  let heading: string
  if (insight) heading = insight.message
  else if (repaired?.insight) heading = repaired.insight.message
  else if (status === 'waiting') heading = 'Recording…'
  else if (status === 'clean' || status === 'missed') heading = 'performance-engine found nothing to report in this run.'
  else heading = `Press “${runLabel}” to see the diagnosis here.`

  return (
    <section className="diagnosis" aria-label="Diagnosis" data-diagnosis={status}>
      <div className="diagnosis__meta">
        <h3>Diagnosis</h3>
        {insight ? <code>{insight.issueType}</code> : null}
      </div>
      <p className="diagnosis__message" role="status" data-message={insight?.id}>
        {heading}
      </p>

      <div className="diagnosis__chart">
        <p className="diagnosis__axis">
          <span>{control ? 'This run' : 'Broken version'}</span>
          <span>{problem?.measurement ? `0 to ${formatMs(scaleMs)}` : waitingFor('broken') ? 'Recording' : 'Not run'}</span>
        </p>
        <Lanes measurement={problem?.measurement ?? null} rows={MAX_PROBLEM_LANES} scaleMs={scaleMs} label="What ran, slowest version" />

        {onRunFixed ? (
          <div className="diagnosis__fixed" data-fixed-run={repaired ? 'done' : 'none'}>
            <p className="diagnosis__axis">
              <span>Fixed version</span>
              <span>{repaired?.measurement ? summarize(repaired.measurement) : waitingFor('fixed') ? 'Recording' : 'Not run'}</span>
            </p>
            {repaired?.measurement || waitingFor('fixed') || !problem ? (
              <Lanes measurement={repaired?.measurement ?? null} rows={MAX_REPAIRED_LANES} scaleMs={scaleMs} label="What ran, fixed version" />
            ) : (
              <div className="diagnosis__try">
                <button type="button" className="button button--secondary" onClick={onRunFixed} onPointerEnter={onFixIntent} onFocus={onFixIntent} disabled={busy}>
                  Run the fixed version
                </button>
              </div>
            )}
          </div>
        ) : null}
      </div>

      <div className="diagnosis__why">
        <div>
          <h4>Cause</h4>
          <p>{insight?.cause ?? (control ? 'None expected: this is what the fixed versions look like.' : 'Shown after a run.')}</p>
        </div>
        <div>
          <h4>Suggested fix</h4>
          <p>{insight?.possibleFix ?? (control ? 'None needed.' : 'Shown after a run.')}</p>
        </div>
      </div>

      <div className="diagnosis__actions">
        {insight ? <CopyButton text={toMarkdown(insight, problem?.measurement ?? null)} label="Copy as Markdown" /> : null}
      </div>
    </section>
  )
}
