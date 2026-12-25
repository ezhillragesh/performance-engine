# Development

How to build, check and release the repository. The design is in [ARCHITECTURE.md](./ARCHITECTURE.md),
and the invariants that code changes must keep are in [AGENTS.md](../AGENTS.md).

## Setup

You need Node.js `^22.22.2 || ^24.15.0 || >=26` with npm, and Chrome 116 or later for the extension.
The published package itself supports Node 18 or later.

```sh
npm run setup          # npm ci in core/ and demo/
npm run dev            # demo dev server with a mock API
npm run check          # every gate except the browser tests
npm run e2e            # Playwright (first time: npm --prefix demo run e2e:install)
```

There are no workspaces. `core/` and `demo/` each have their own `package.json` and lockfile, and the
root `package.json` only holds scripts. The extension has no dependencies and no build step.

To load the extension, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**
and pick `extension/`. After changing extension files, reload the extension there and reopen DevTools.
To work on its UI without installing it, serve `extension/` and open `/dev/preview.html`; the options
are in [EXTENSION.md](./EXTENSION.md#developing-the-extension).

Two couplings to remember:

- The demo compiles core from source with its own, stricter settings. A core change can typecheck in
  `core/` and still break `npm --prefix demo run build`.
- The extension uses core through generated files in `extension/vendor/`. After any core change, run
  `npm run build:extension` and commit the result with the change. Never edit those files by hand.

## Checks

`npm run check` runs these in order. CI runs the same commands.

| Check | Command | What it covers |
|-------|---------|----------------|
| Core types | `npm --prefix core run typecheck` | Sources and tests |
| Core tests | `npm --prefix core test` | Engine tests, then the accessibility suite in jsdom |
| Package | `npm --prefix core run check:package` | Builds, packs the tarball and uses it as a consumer would: Node without a DOM, three TypeScript resolution modes, esbuild tree-shaking |
| Generated files | `npm run check:vendor` | Rebuilds `extension/vendor/` and fails on any difference from what is committed |
| Extension | `npm run check:extension` | Syntax of classic scripts and ES modules. Plain `node --check` misses broken ES modules on Node 24 |
| Demo | `npm run check:demo` | Lint, typecheck and production build |

`npm run e2e` is separate because it needs a browser. It runs every demo scenario and its fixed version
against the dev server and the production build. `E2E_CPU_THROTTLE=3 npm run e2e` reproduces a slow CI
machine.

Two more checks run by hand. Neither is part of CI:

- `node core/scripts/check-attribution.mjs` drives a small React app in a real browser, in development and
  production builds, and checks which interaction the engine blames. It uses React and Playwright from
  `demo/node_modules` and takes about 40 seconds. Run it after changing tracing, React or network code.
- `node core/scripts/check-launch.mjs` runs `performance-engine <url>` from the packed tarball. Run
  `npm --prefix core run build` first. It opens browser windows; `--headless-only` avoids that. The launcher has been
  tested on macOS only.

Two tests assert speed: `core/tests/perf-budget.test.ts` and `core/a11y/__tests__/perf.test.ts`. Both
can fail on a busy machine, so rerun them alone before investigating.

Every core fix comes with a regression test. A new rule needs a positive and a negative test, and a demo
scenario whose fixed version does not trigger it.

## Upgrading an accessibility engine

IBM Equal Access and axe-core are pinned to exact versions and shipped unchanged.

1. Set the new exact version in `core/package.json` and `demo/package.json`.
2. Update `IBM_ACE_VERSION` or `AXE_CORE_VERSION` in `core/a11y/loaders.ts`. The build refuses a mismatch.
3. Run `cd core && npm install && npm run build:extension && npm test`.
4. `unified-coverage.test.ts` lists rule ids that are new or gone. Map each new one to a rule in
   `core/a11y/catalog/unified.ts`, or add a rule in our own words, and run the tests again.
5. Update the version and copyright lines in `THIRD_PARTY_NOTICES.md`, then rebuild.

## Releasing

One version number covers the npm package and the extension.

1. Set the same version in `core/package.json` (then `cd core && npm install` for the lockfile), in
   `ENGINE_VERSION` in `core/types/protocol.ts` and in `extension/manifest.json`.
2. Run `npm run build:extension`, so the generated files carry the new version.
3. In `CHANGELOG.md`, rename the top section to `## [X.Y.Z] - YYYY-MM-DD`, start a new Unreleased section
   and update the links at the bottom.
4. Run `npm run check`, `npm run e2e` and `npm run package:extension`. Load the contents of the zip
   unpacked once.
5. Commit as `chore(release): vX.Y.Z`, then `git tag vX.Y.Z && git push origin main vX.Y.Z`.

The tag starts [`release.yml`](../.github/workflows/release.yml). It repeats the checks, confirms that the
tag matches both versions and that the changelog has a dated section, publishes to npm with provenance,
and creates a GitHub release with the extension zip. If the version is already on npm, it skips the
publish and still creates the release. An npm version number can never be reused. Starting the workflow
by hand runs the checks and `npm publish --dry-run`.

The Chrome Web Store upload is manual. The text and images are in
[`store/chrome-web-store/`](../store/chrome-web-store/LISTING.md).

[`pages.yml`](../.github/workflows/pages.yml) deploys the demo on every push to `main` that touches
`core/` or `demo/`.

### One-time setup

- **npm trusted publishing:** on npmjs.com, open the package settings, then Trusted publishing, and add
  GitHub Actions with repository `ezhillragesh/performance-engine` and workflow `release.yml`. No npm
  token is stored in GitHub.
- **GitHub environment:** create one named `release`. With required reviewers, a pushed tag waits for
  approval before it publishes.
- **GitHub Pages:** set the source to GitHub Actions.
- **Security reports:** turn on private vulnerability reporting, which [SECURITY.md](../SECURITY.md)
  links to.
