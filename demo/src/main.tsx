// IMPORT ORDER MATTERS. './lib/mockFetch' first: the engine must wrap the page's final
// `fetch`. './perf' second: instrumentReact() installs the React DevTools global hook that
// react-dom registers with when it is evaluated below. Moving it later silently disables
// per-component render tracking.
import './lib/mockFetch'
import './perf'
import { startTransition, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { startMockApi } from './lib/api'
import './styles/tokens.css'
import './styles/base.css'
import './styles/components.css'
import './styles/shell.css'
import './styles/home.css'
import './styles/workspace.css'

const root = document.getElementById('root')
if (!root) throw new Error('#root element missing')

void startMockApi()

// The first render is a transition so React yields while mounting the page, instead of one
// long task that the engine would (correctly) report on page load.
const reactRoot = createRoot(root)
startTransition(() => {
  reactRoot.render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
})
