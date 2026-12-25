# performance-engine demo

The page at <https://ezhillragesh.github.io/performance-engine/>. It contains nine small apps you can run and one accessibility audit. `performance-engine` records the page itself, and everything shown as a diagnosis is its output.

```sh
npm install
npm run dev          # http://localhost:5173
npm run build        # typecheck and production build into dist/
npm run preview      # serve dist/ as a static host would
npm run lint
npm run e2e:install  # once: Chromium for the tests
npm run e2e          # every problem, broken and fixed, in the dev and the production build
```

Each problem has a link: `#slow-network`, `#slow-handler`, `#keystroke-loop`, `#render-burst`, `#wasted-renders`, `#state-thrash`, `#slow-component`, `#request-failure`, `#healthy`, `#a11y-issues`. `#workspace` is a larger app without deliberate problems. In the console, `__perfSession` is the live session.

## How it is put together

| Path | What it holds |
|---|---|
| `src/perf.ts` | Starts the engine. Must load before `react-dom` (see `src/main.tsx`) |
| `src/scenarios/` | The deliberate problems, marked `INTENTIONAL`, each with its fixed version |
| `src/diagnosis/` | Shows what the engine reported. Left out of the recording, and never updated in the click being measured |
| `src/home/`, `src/workspace/` | The page, and the healthy app |
| `mock/`, `server/` | The mock API: Vite middleware in development, a Service Worker in the build, `src/lib/mockFetch.ts` where no worker is available |
| `e2e/` | Playwright tests. `E2E_CPU_THROTTLE=3 npm run e2e` imitates a slow machine |

The build uses React's profiling bundle, because plain production React records no render times. `DEMO_REACT_PROFILING=0` turns that off, and the slow component can then not be reported. `DEMO_BASE=/some-path/` sets the public path. If `core/llms.txt` exists, the build publishes it as `llms.txt`.
