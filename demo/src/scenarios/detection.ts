import type { A11yReport, Insight, IssueType, Severity } from 'performance-engine'

export interface Expectation {
  /** Insight types this scenario is designed to produce, best explanation first. Empty = any type (healthy control). */
  issueTypes: IssueType[]
  /**
   * Optional component-name fragments. When set, an insight only counts if its
   * source / root / affected components mention one of them. Used for
   * component-scoped rules so another scenario cannot satisfy this one.
   */
  components?: string[]
}

export interface RunMarker {
  /** `performance.now()` when the run started (same clock as insight windows). */
  startedAt: number
  /** Insight ids that already existed when the run started. */
  baseline: ReadonlySet<string>
}

function mentionsComponent(insight: Insight, names: string[]): boolean {
  const meta = insight.metadata
  const haystack: string[] = [insight.source]
  if (typeof meta?.rootComponent === 'string') haystack.push(meta.rootComponent)
  if (Array.isArray(meta?.affectedComponents)) haystack.push(...meta.affectedComponents)
  return names.some((name) => haystack.some((value) => value.includes(name)))
}

/** True when `insight` was produced by activity after the run started. */
function isAfterRun(insight: Insight, run: RunMarker): boolean {
  const meta = insight.metadata
  const windowEnd = meta?.timeWindowEnd ?? meta?.timeWindowStart
  if (typeof windowEnd === 'number') return windowEnd >= run.startedAt
  return !run.baseline.has(insight.id)
}

export function matchesExpectation(insight: Insight, expectation: Expectation, run: RunMarker): boolean {
  if (expectation.issueTypes.length > 0 && !expectation.issueTypes.includes(insight.issueType)) return false
  if (expectation.components && !mentionsComponent(insight, expectation.components)) return false
  return isAfterRun(insight, run)
}

const SEVERITY_RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 }

/** The insight to show for a run: expected type order first, then severity. */
export function findInsight(insights: readonly Insight[], expectation: Expectation, run: RunMarker): Insight | null {
  const rank = (insight: Insight) => {
    const type = expectation.issueTypes.indexOf(insight.issueType)
    return (type < 0 ? 0 : type) * 10 + SEVERITY_RANK[insight.severity]
  }
  let best: Insight | null = null
  for (const insight of insights) {
    if (!matchesExpectation(insight, expectation, run)) continue
    if (!best || rank(insight) < rank(best)) best = insight
  }
  return best
}

/** Errors and warnings of an audit. "Needs review" items are possible issues a person must confirm. */
export function auditIssues(report: A11yReport): A11yReport['findings'] {
  return report.findings.filter((finding) => finding.kind !== 'review')
}
