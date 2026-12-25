import { formatMs } from './format'
import type { Measurement } from './measure'

interface LanesProps {
  /** Null draws empty rows of the same size. */
  measurement: Measurement | null
  rows: number
  /** Length of the shared time axis (ms). */
  scaleMs: number
  label: string
}

/** Rows of what ran, on a time axis. The text of each row carries everything the bars show. */
export function Lanes({ measurement, rows, scaleMs, label }: LanesProps) {
  const lanes = measurement?.lanes ?? []
  const empty = Array.from({ length: Math.max(0, rows - lanes.length) }, (_, index) => index)
  const percent = (ms: number) => `${Math.min(100, (ms / Math.max(scaleMs, 1)) * 100)}%`

  return (
    <div className="lanes">
      {lanes.length > 0 ? (
        <ol aria-label={label}>
          {lanes.map((lane) => (
            <li key={lane.key} className="lane" data-kind={lane.kind}>
              <span className="lane__name">
                <span className="lane__label" title={lane.label}>
                  {lane.label}
                </span>
                {lane.count > 1 ? <span className="lane__count">×{lane.count}</span> : null}
              </span>
              <span className="lane__track" aria-hidden="true">
                {lane.bars.map((bar, index) => (
                  <i key={index} style={{ left: `min(${percent(bar.start)}, 100% - 2px)`, width: percent(bar.end - bar.start) }} />
                ))}
              </span>
              <span className="lane__ms">{formatMs(lane.ms)}</span>
            </li>
          ))}
        </ol>
      ) : null}
      {empty.map((row) => (
        <div key={row} className="lane" aria-hidden="true" />
      ))}
    </div>
  )
}
