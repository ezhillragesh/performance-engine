import { memo, useEffect, useRef, useState } from 'react'
import { CloseIcon, SearchIcon } from '../shell/Icons'

interface SearchBarProps {
  /** The search in effect when the field appears. From then on the field owns its text. */
  initialValue: string
  onSearch: (query: string) => void
}

/** The list is searched once typing pauses for this long, not on every keystroke. */
const SEARCH_DELAY_MS = 200

/**
 * Search field; press "/" anywhere (outside inputs) to focus it. The text is local state,
 * so a keystroke renders this field and nothing else in the app.
 */
export const SearchBar = memo(function SearchBar({ initialValue, onSearch }: SearchBarProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [text, setText] = useState(initialValue)
  const timer = useRef<number | undefined>(undefined)

  useEffect(() => () => window.clearTimeout(timer.current), [])

  const type = (next: string) => {
    setText(next)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => onSearch(next), SEARCH_DELAY_MS)
  }

  const clear = () => {
    window.clearTimeout(timer.current)
    setText('')
    onSearch('')
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target
      if (target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) {
        return
      }
      // Pages stay mounted while hidden; only take "/" when the field is on screen.
      const input = inputRef.current
      if (!input?.checkVisibility()) return
      event.preventDefault()
      input.focus()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return (
    <div className="search" role="search">
      <SearchIcon className="search__icon" />
      <input
        ref={inputRef}
        className="search__input"
        type="search"
        name="q"
        value={text}
        onChange={(event) => type(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            clear()
            event.currentTarget.blur()
          }
        }}
        placeholder="Search mail"
        aria-label="Search mail"
        autoComplete="off"
        spellCheck={false}
      />
      {text ? (
        <button type="button" className="search__clear" aria-label="Clear search" onClick={clear}>
          <CloseIcon width={12} height={12} />
        </button>
      ) : (
        <kbd className="search__hint" aria-hidden="true">
          /
        </kbd>
      )}
    </div>
  )
},
  // `initialValue` is read once, so a new one is no reason to render.
  (before, after) => before.onSearch === after.onSearch,
)
