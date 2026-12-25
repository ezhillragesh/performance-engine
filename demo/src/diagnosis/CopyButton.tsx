import { useEffect, useState } from 'react'
import { runDetached } from 'performance-engine'
import { flushSync } from 'react-dom'

interface CopyButtonProps {
  text: string
  label: string
  className?: string
}

type State = 'idle' | 'copied' | 'failed'

export function CopyButton({ text, label, className = 'button button--secondary' }: CopyButtonProps) {
  const [state, setState] = useState<State>('idle')

  useEffect(() => {
    if (state === 'idle') return
    const timer = window.setTimeout(() => setState('idle'), 2000)
    return () => window.clearTimeout(timer)
  }, [state])

  const copy = () => {
    const show = (next: State) => runDetached(() => flushSync(() => setState(next)))
    // `clipboard` is undefined outside secure contexts.
    Promise.resolve()
      .then(() => navigator.clipboard.writeText(text))
      .then(
        () => show('copied'),
        () => show('failed'),
      )
  }

  return (
    <button type="button" className={`${className} copy-button`} onClick={copy}>
      {/* Every label occupies the same grid cell, so the button keeps its width. */}
      <span data-shown={state === 'idle'}>{label}</span>
      <span data-shown={state === 'copied'} role="status">
        {state === 'copied' ? 'Copied' : ''}
      </span>
      <span data-shown={state === 'failed'} role="status">
        {state === 'failed' ? 'Copy failed' : ''}
      </span>
    </button>
  )
}
