# When to use something else

performance-engine answers one question: which requests, long tasks and renders followed this click, and
which of them made it slow? These tools answer other questions, and you can use them alongside it. The
descriptions come from each project's own documentation, read on 2026-12-25. We have not benchmarked
them.

| Tool | What its documentation says | Use it when |
|------|-----------------------------|-------------|
| [React Profiler](https://react.dev/reference/react/Profiler) | Measures the rendering of a component tree, per commit. A similar profiler is in React Developer Tools | You know which part is slow and want its render times |
| [React Scan](https://github.com/aidenybai/react-scan) | Detects unnecessary renders and highlights the components on the page, with no code changes. Its README now recommends React Doctor | You want to see re-renders while you use the app |
| [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp) | Lets an agent control Chrome, record performance traces and extract insights from them | Your agent has to drive the browser, or the problem is page load or something other than an interaction |
| [React DevTools for agents](https://react.dev/reference/dev-tools/react-devtools-cdt-mcp) | Experimental. Gives agents the component tree and per-commit render times through Chrome DevTools MCP, in development builds | Your agent needs to inspect components, props and hooks |

An agent that already uses Chrome DevTools MCP does not need our MCP server. If the app imports
`performance-engine/auto`, the agent can evaluate `__PERF_ENGINE_GLOBAL__.report("markdown")` in the page.
