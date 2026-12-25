import { unifiedRule, type A11yFinding, type A11yReport } from 'performance-engine'
import { auditIssues } from '../scenarios/detection'

interface AuditFindingsProps {
  report: A11yReport | null
  partial: boolean
  fixed: boolean
  failure: string | null
}

interface Group {
  finding: A11yFinding
  title: string
  count: number
}

function groupByRule(findings: readonly A11yFinding[]): Group[] {
  const groups = new Map<string, Group>()
  for (const finding of findings) {
    const group = groups.get(finding.ruleId)
    if (group) group.count += 1
    else groups.set(finding.ruleId, { finding, title: unifiedRule(finding.ruleId)?.title ?? finding.message, count: 1 })
  }
  return [...groups.values()]
}

/** Findings of the accessibility audit, in the place of the engine diagnosis. */
export function AuditFindings({ report, partial, fixed, failure }: AuditFindingsProps) {
  const issues = report ? auditIssues(report) : []
  const review = report ? report.findings.length - issues.length : 0
  const groups = groupByRule(issues)

  let heading = 'Press “Audit this form” to see the findings here.'
  if (failure) heading = `The audit could not run: ${failure}`
  else if (report && partial) heading = 'Checking the remaining rules…'
  else if (report && issues.length > 0) heading = `${issues.length} accessibility issues in this form.`
  else if (report) heading = `No errors or warnings${fixed ? ' in the fixed version' : ''}.`

  return (
    <section className="diagnosis" aria-label="Audit findings">
      <div className="diagnosis__meta">
        <h3>Accessibility audit</h3>
        <code>WCAG 2.2 AA</code>
      </div>
      <p className="diagnosis__message" role="status">
        {heading}
      </p>
      <ul className="findings" aria-label="Findings">
        {groups.map(({ finding, title, count }) => (
          <li key={finding.ruleId}>
            <span className="findings__title">
              {title}
              {count > 1 ? <span className="lane__count"> ×{count}</span> : null}
            </span>
            <span className="findings__wcag">{finding.bestPractice ? 'Best practice' : finding.wcag}</span>
          </li>
        ))}
      </ul>
      <p className="diagnosis__note">
        {review > 0 ? `${review} more need a person to check. ` : ''}
        An automated audit finds some accessibility problems, not all of them.
      </p>
    </section>
  )
}
