import type { Insight } from 'performance-engine'
import type { ScenarioStatus } from './store'
import type { Measurement } from './measure'

/** A 0 is a run shorter than the browser's clock can tell, not a free one. */
export function formatMs(ms: number): string {
  return ms < 1 ? '<1 ms' : `${Math.round(ms)} ms`
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

export function summarize({ requests, renders, spanMs }: Measurement): string {
  return `${plural(renders, 'render')}, ${plural(requests, 'request')}, ${formatMs(spanMs)}`
}

export const STATUS_TEXT: Record<ScenarioStatus, string> = {
  idle: 'Not run',
  waiting: 'Recording',
  detected: 'Problem found',
  flagged: 'Problem found',
  missed: 'No problem',
  clean: 'No problem',
}

/** The diagnosis as pasted into an issue or a chat: engine text, unedited. */
export function toMarkdown(insight: Insight, measurement: Measurement | null): string {
  const lines = [`### ${insight.message}`, '', `**Rule:** \`${insight.issueType}\` (${insight.severity})`]
  lines.push(`**Cause:** ${insight.cause}`, `**Suggested fix:** ${insight.possibleFix}`)
  if (measurement) {
    lines.push('', '| What ran | Times | Total |', '|---|---|---|')
    for (const lane of measurement.lanes) lines.push(`| ${lane.label} | ${lane.count} | ${formatMs(lane.ms)} |`)
  }
  return lines.join('\n')
}
