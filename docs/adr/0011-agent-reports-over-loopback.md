# 0011. Give coding agents a report over loopback, from inside the npm package

- Status: Accepted
- Date: 2026-12-25

## Context

Findings were readable only in the DevTools panel or through JavaScript in the page. A coding agent works
in a terminal and in the source, so it could not see them unless a person copied them over. An agent
needs a short report, a way to fetch it, and a stable name for each finding so it can check its own fix.

The data comes from a web page. The reader is a language model that can edit code and run commands. Both
facts shape the design.

## Decision

- **One report format.** `createReport()` reduces a snapshot to at most 50 findings (10 by default), each
  with a trigger, cause, fix, evidence, timeline and a `key` that is the same after a reload. `notes`
  say when data is missing, `pending` lists requests that have not finished, and `score` is `null` when data is missing or renders are not tracked.
- **A command that needs no setup.** `performance-engine <url>` opens the page in an installed browser with a
  temporary profile, adds the engine before the page's own scripts and prints the report. It talks to the
  browser over a pipe and opens no port.
- **Three ways to read it from an app that includes the package.** `session.getReport()` in code, `__PERF_ENGINE_GLOBAL__.report()` for tools that can
  run script in the page, and a POST to a hub on `127.0.0.1:4777`.
- **The hub belongs to the reader.** `performance-engine mcp` (stdio, two read-only tools) and
  `performance-engine report` each start it and stop it when they exit. If the port is taken by another
  performance-engine process, the second one reads from the first and takes over when it exits.
- **Off by default.** `initPerfEngine({ agent: true })` turns the page client on. `performance-engine/auto` does
  it on localhost only, and resolves to an empty module under the `production` condition.
- **One direction.** The page sends and the agent reads. Nothing sends a command to the page.
- **Same package, no dependency.** The MCP server is written by hand and speaks the 2026-07-28 revision and
  the earlier ones that start with `initialize`.

## Threat model

| Threat | Mitigation | What remains |
|--------|------------|--------------|
| Another device reads or posts reports | The hub binds `127.0.0.1` | None expected |
| A website reads reports through the browser | Reads refuse any request with `Origin` or `Sec-Fetch-Site`. `Host` is checked, which stops DNS rebinding | None expected |
| A website posts false reports | A POST needs an origin on this machine, or one passed with `--allow-origin`, and `application/json`, which forces a preflight | Any page on localhost can post |
| Another program on this machine reads reports | None. There is no token | Accepted: such a program can already read the source and the browser profile |
| The launched browser exposes the user's own profile or weakens the browser | It uses a new profile and a mock keychain, and keeps the sandbox and web security on | A sign-in made there is on disk until the profile is deleted at the end. After `kill -9` it stays until the next run |
| Oversized or malformed input | 64 kB per report, 20 sessions, a 5 s timeout, and every field rebuilt and capped (`core/node/validate.ts`) | None expected |
| Text in the page instructs the agent | Labels, page titles and raw error text are left out. Control and invisible characters, backticks and angle brackets are removed. The tools say that names and URLs are untrusted, and they only read | **Reduced, not solved.** A URL path or element id can still contain a sentence |

## Consequences

- Data can now leave the machine. The hub sends nothing, but an agent passes what it reads to its model
  provider. [PRIVACY.md](../PRIVACY.md) says so.
- The package contains Node code and a `bin`. Browser bundles do not include it, because `core/index.ts` does
  not import `core/node/`.
- `sideEffects` is no longer `false`. It lists `dist/auto.js`, so bundlers keep that import and can still drop
  everything else.
- We maintain an MCP implementation and a small browser client, and changes to either protocol are work for
  us.
- Starting a browser depends on the platform. It has been tested on macOS only.
- A page with a strict `connect-src` policy blocks the POST. The page global still works.
- When no hub is running, the browser console shows a few failed requests after each load.

## Alternatives considered

- **The official MCP SDK.** It would have been the first runtime dependency, at about 4.5 MB installed, for two
  tools.
- **A second npm package.** Cleaner to separate, but users would have two versions to keep in step.
- **An MCP server over HTTP.** It would stay open to the browser and need authentication. Stdio does not.
- **A Vite plugin.** It would remove the port, but only for Vite users.
- **Commands to the page**, such as clear or reload. They would turn a reader into something that can be
  misused, and agents that need this can drive a browser.
- **Downloading a browser, or depending on Playwright or Puppeteer.** The command uses an installed Chrome,
  Chromium or Edge and stops with exit code 3 if there is none.
- **Clicking for the user.** `--headless` covers loading only. Agents that drive a browser can read the page
  global.
- **A hosted backend.** It contradicts [0009](./0009-privacy-by-construction.md).
