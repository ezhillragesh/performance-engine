import { useEffect, useRef, type ReactNode, type Ref } from 'react'
import { flushSync } from 'react-dom'
import { captureTraceId, runDetached, runInTrace } from 'performance-engine'
import { Diagnosis } from '../diagnosis/Diagnosis'
import { STATUS_TEXT } from '../diagnosis/format'
import { useEntry } from '../diagnosis/store'
import type { ScenarioId } from './catalog'

interface ScenarioCardProps {
  id: ScenarioId
  title: string
  /** One sentence: what is wrong in the broken version. */
  problem: ReactNode
  /** One sentence: what the fixed version does instead. */
  fix?: ReactNode
  runLabel: string
  /** Runs the given version inside the current click. */
  onRun: (fixed: boolean) => void
  fixed?: boolean
  /** Absent for scenarios without a fixed version. */
  onFixedChange?: (fixed: boolean) => void
  /** Hover or focus on a button that would run the fixed version (used to prefetch). */
  onFixIntent?: () => void
  busy?: boolean
  statusLabel?: string
  stageRef?: Ref<HTMLDivElement>
  /** Replaces the engine diagnosis (accessibility findings). */
  result?: ReactNode
  /** The small app with the problem in it. */
  children: ReactNode
}

/** One problem: the app that has it, and beside it what the engine says about it. */
export function ScenarioCard({
  id,
  title,
  problem,
  fix,
  runLabel,
  onRun,
  fixed = false,
  onFixedChange,
  onFixIntent,
  busy = false,
  statusLabel,
  stageRef,
  result,
  children,
}: ScenarioCardProps) {
  const { status, problem: found } = useEntry(id)
  const runRef = useRef<HTMLButtonElement>(null)
  const tone = status === 'detected' || status === 'flagged' ? 'bad' : status === 'missed' || status === 'clean' ? 'good' : 'neutral'

  // The fix is offered now, so get it ready before the pointer reaches it (touch has no hover).
  const offered = found !== null
  useEffect(() => {
    if (offered) runDetached(() => onFixIntent?.())
  }, [offered, onFixIntent])

  // Swapping implementations is page plumbing: apply it outside the click's trace.
  const choose = (next: boolean) => {
    if (next !== fixed) runDetached(() => flushSync(() => onFixedChange?.(next)))
  }

  return (
    <article className="problem" data-scenario={id} data-status={status} aria-labelledby={`${id}-title`}>
      <div className="problem__app">
        <header className="problem__header">
          <h2 id={`${id}-title`}>{title}</h2>
          <p>{fixed ? fix : problem}</p>
        </header>
        <div className="problem__controls">
          <button
            type="button"
            className="button button--primary"
            data-scenario-run
            ref={runRef}
            // Not `disabled`: that would drop keyboard focus in the middle of a run.
            aria-disabled={busy}
            onClick={() => {
              if (!busy) onRun(fixed)
            }}
            onPointerEnter={fixed ? onFixIntent : undefined}
            onFocus={fixed ? onFixIntent : undefined}
          >
            {runLabel}
          </button>
          {onFixedChange ? (
            <div className="segmented" role="group" aria-label="Version">
              <button type="button" className="segmented__item" aria-label="Broken version" aria-pressed={!fixed} disabled={busy} onClick={() => choose(false)}>
                Broken
              </button>
              <button type="button" className="segmented__item" aria-label="Fixed version" aria-pressed={fixed} disabled={busy} onClick={() => choose(true)}>
                Fixed
              </button>
            </div>
          ) : null}
        </div>
        <div className="stage" ref={stageRef}>
          {children}
        </div>
        <p className="status-badge" data-tone={tone}>
          {statusLabel ?? STATUS_TEXT[status]}
        </p>
      </div>
      {result ?? (
        <Diagnosis
          id={id}
          runLabel={runLabel}
          busy={busy}
          onFixIntent={onFixIntent}
          onRunFixed={
            onFixedChange
              ? () => {
                  // The button makes room for the result, so hand its focus to one that stays.
                  runRef.current?.focus({ preventScroll: true })
                  const traceId = captureTraceId()
                  choose(true)
                  // `choose` left the click's trace; the run belongs to it.
                  if (traceId) runInTrace(traceId, () => onRun(true))
                  else onRun(true)
                }
              : undefined
          }
        />
      )}
    </article>
  )
}
