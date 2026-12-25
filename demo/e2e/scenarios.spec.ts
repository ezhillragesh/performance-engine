import { expect, test, type Page } from '@playwright/test'
import { badge, card, diagnosis, now, openProblem, readInsights, problems, run, setFixed, settled, since, watchConsole, type InsightSummary } from './helpers'

/**
 * Every problem, both versions, on a fresh page each: the broken version must produce the
 * problem's issue type, the Fixed version must not. Each check reads the page (`data-status`
 * and the diagnosis on screen) and the engine session itself.
 */
interface Case {
  id: string
  issueTypes: string[]
  /** Restricts which insights count (matched against `source`), like the problem's own expectation. */
  source?: RegExp
  /** Prepare the Fixed run the way a user would (e.g. hover to prefetch). */
  beforeFixedRun?: (page: Page) => Promise<void>
}

const CASES: Case[] = [
  { id: 'render-burst', issueTypes: ['interaction-induced-render-burst'] },
  { id: 'keystroke-loop', issueTypes: ['keystroke-render-loop'] },
  { id: 'slow-handler', issueTypes: ['interaction-render-latency', 'slow-interaction', 'long-task'] },
  {
    id: 'slow-network',
    issueTypes: ['network-blocking-render'],
    beforeFixedRun: async (page) => {
      // Hovering the button prefetches; a user reads the label before clicking.
      const prefetched = page.waitForResponse((response) => response.url().endsWith('/api/invoices'))
      await card(page, 'slow-network').locator('[data-scenario-run]').hover()
      await prefetched
    },
  },
  { id: 'state-thrash', issueTypes: ['state-thrashing'], source: /ThrashMeter/ },
  { id: 'wasted-renders', issueTypes: ['wasted-render'], source: /ExpensiveChart/ },
  { id: 'slow-component', issueTypes: ['slow-component'], source: /SlowWidget/ },
  { id: 'request-failure', issueTypes: ['network-blocking-render', 'budget-exceeded'], source: /api\/export|networkRequestMs/ },
]

/** Insights of the expected kind produced after `start`. Budget insights have no window: any one counts. */
function relevant(insights: InsightSummary[], scenario: Case, start: number): InsightSummary[] {
  return insights.filter(
    (insight) =>
      scenario.issueTypes.includes(insight.issueType) &&
      (!scenario.source || scenario.source.test(insight.source)) &&
      (insight.windowEnd === null || insight.windowEnd >= start),
  )
}

/** Fixed runs are judged this long after they start, however early the page reports its result. */
const FIXED_WINDOW_MS = 7_500

test.describe('Problems', () => {
  for (const scenario of CASES) {
    test(`${scenario.id}: problem version is detected`, async ({ page }) => {
      const console = watchConsole(page)
      const target = await openProblem(page, scenario.id)
      const start = await now(page)
      await run(target)
      await expect(target).toHaveAttribute('data-status', 'detected', { timeout: 15_000 })
      const found = relevant(await readInsights(page), scenario, start)
      expect(found.length).toBeGreaterThan(0)
      // The page shows the engine's own words for this run, with the work it measured.
      const shown = await diagnosis(target).locator('[data-message]').innerText()
      expect(found.map((insight) => insight.message)).toContain(shown)
      expect(await diagnosis(target).locator('.lane__ms').count()).toBeGreaterThan(0)
      // The only expected console error is the deliberate HTTP 500.
      expect(console.errors.filter((error) => !/status of 500/.test(error))).toEqual([])
    })

    test(`${scenario.id}: Fixed version is clean`, async ({ page }) => {
      const console = watchConsole(page)
      const target = await openProblem(page, scenario.id)
      await setFixed(target)
      await scenario.beforeFixedRun?.(page)
      const start = await now(page)
      await run(target)
      // "missed" for a Fixed version is the success state: the run timed out with no matching insight.
      await expect(target).toHaveAttribute('data-status', 'missed', { timeout: 15_000 })
      await expect(badge(target)).toHaveText('No problem')
      // "Clean" only counts if the run was measured: the click's own work is on screen.
      await expect(target.locator('[data-fixed-run="done"] .lane__ms').first()).toBeVisible()
      await page.waitForTimeout(Math.max(0, start + FIXED_WINDOW_MS - (await now(page))))
      expect(relevant(await readInsights(page), scenario, start)).toEqual([])
      expect(console.errors).toEqual([])
    })
  }

  test('healthy control produces zero insights', async ({ page }) => {
    const console = watchConsole(page)
    const target = await openProblem(page, 'healthy')
    const start = await settled(page)
    await run(target)
    await expect(target).toHaveAttribute('data-status', 'clean', { timeout: 15_000 })
    expect(problems(since(await readInsights(page), start))).toEqual([])
    expect(console.errors).toEqual([])
  })

  test('accessibility: issues found, Fixed version has no errors or warnings', async ({ page }) => {
    test.slow() // loads two rule engines (~1.3 MB) on first run
    const target = await openProblem(page, 'a11y-issues')
    const status = badge(target)

    await run(target, 15_000)
    await expect(status).toHaveText(/\d+ issues found$/, { timeout: 30_000 })
    await expect(target).toHaveAttribute('data-status', 'detected')

    // Toggling re-audits the new markup; the pointer stays there, as a user's would.
    await setFixed(target)
    await expect(status).toHaveText('No issues', { timeout: 30_000 })
    await expect(target).toHaveAttribute('data-status', 'clean')
  })
})

test('every problem in one visit: each reaches its expected state', async ({ page }) => {
  test.setTimeout(150_000)
  const console = watchConsole(page)
  await openProblem(page, 'slow-network')
  const problemsList = page.getByRole('region', { name: 'Problems to try' })

  for (const { id } of CASES) {
    await problemsList.locator(`#link-${id}`).click()
    await expect(card(page, id)).toBeVisible()
    await run(card(page, id))
    await expect(card(page, id), id).toHaveAttribute('data-status', 'detected', { timeout: 15_000 })
  }
  await problemsList.locator('#link-healthy').click()
  await run(card(page, 'healthy'))
  await expect(card(page, 'healthy')).toHaveAttribute('data-status', 'clean', { timeout: 15_000 })
  await problemsList.locator('#link-a11y-issues').click()
  await run(card(page, 'a11y-issues'), 15_000)
  await expect(badge(card(page, 'a11y-issues'))).toHaveText(/\d+ issues found$/, { timeout: 30_000 })
  expect(console.errors.filter((error) => !/status of 500/.test(error))).toEqual([])
})
