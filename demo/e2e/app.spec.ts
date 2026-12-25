import { expect, test, type Locator, type Page } from '@playwright/test'
import { badge, card, diagnosis, openProblem, openWorkspace, problems, readInsights, settled, since, watchConsole, type InsightSummary } from './helpers'

/**
 * Count-only render rules (no cost threshold) note any click that re-renders 6+ components,
 * or keystroke that re-renders 3+, at low/medium severity even when it takes a few ms.
 * The control surface must not produce anything beyond those notes.
 */
const COUNT_ONLY = new Set(['interaction-induced-render-burst', 'keystroke-render-loop'])
function costly(insights: InsightSummary[]): InsightSummary[] {
  return insights.filter((i) => !COUNT_ONLY.has(i.issueType) || i.severity === 'high' || i.severity === 'critical')
}

test.describe('A healthy app (the control)', () => {
  test('loads mail from the mock API; using it costs nothing measurable', async ({ page }) => {
    const console = watchConsole(page)
    await openWorkspace(page)
    const rows = page.locator('.message-row')
    await expect(rows.first()).toBeVisible()
    expect(await rows.count()).toBe(10) // 12 seeded messages, 2 archived
    const start = await settled(page)

    await rows.nth(2).click()
    await expect(rows.nth(2)).toHaveAttribute('aria-current', 'true')

    await page.getByRole('searchbox', { name: 'Search mail' }).fill('metrics')
    await expect(rows).toHaveCount(1)
    await page.getByRole('button', { name: 'Clear search' }).click()
    await expect(rows).toHaveCount(10)

    await page.getByRole('group', { name: 'Filter by category' }).getByRole('button', { name: 'Finance' }).click()
    await page.getByRole('navigation', { name: 'Workspace views' }).getByRole('button', { name: /Tasks/ }).click()
    await page.getByRole('textbox', { name: 'New follow-up' }).fill('Ship the demo')
    await page.getByRole('button', { name: 'Add' }).click()
    await expect(page.getByText('Ship the demo')).toBeVisible()

    // Let an analysis tick run over everything above.
    await page.waitForTimeout(2_500)
    expect(costly(problems(since(await readInsights(page), start)))).toEqual([])
    expect(console.errors).toEqual([])
  })

  test('typing in the search creates no insights, not even the count-only notes', async ({ page }) => {
    await openWorkspace(page)
    await expect(page.locator('.message-row')).toHaveCount(10)
    const start = await settled(page)

    // Quick keys, then slow ones: with a pause after each, every key also runs its own search.
    const search = page.getByRole('searchbox', { name: 'Search mail' })
    await search.pressSequentially('metr', { delay: 60 })
    await expect(page.locator('.message-row')).toHaveCount(1)
    await search.pressSequentially('ics', { delay: 500 })
    await expect(page.locator('.message-row')).toHaveCount(1)

    await page.waitForTimeout(2_500)
    expect(problems(since(await readInsights(page), start))).toEqual([])
  })

  test('moving around the page keeps state and creates no insights', async ({ page }) => {
    await openWorkspace(page)
    await expect(page.locator('.message-row').first()).toBeVisible()
    await page.getByRole('searchbox', { name: 'Search mail' }).fill('metrics')
    await expect(page.locator('.message-row')).toHaveCount(1)
    const start = await settled(page)

    await page.getByRole('link', { name: 'Back to the problems' }).click()
    await expect(page).toHaveURL(/#healthy$/)
    await expect(card(page, 'healthy')).toBeVisible()
    await expect(page.getByRole('heading', { level: 1, name: /Click a slow button/ })).toBeVisible()

    // Keyboard: the list is made of links, so Enter opens the focused problem.
    await page.locator('#link-render-burst').focus()
    await page.keyboard.press('Enter')
    await expect(card(page, 'render-burst')).toBeVisible()
    await expect(card(page, 'healthy')).toBeHidden()
    await expect(page.locator('#link-render-burst')).toHaveAttribute('aria-current', 'true')

    await page.goBack()
    await page.goBack()
    await expect(page.locator('#page-workspace')).toBeVisible()
    await expect(page.locator('.message-row')).toHaveCount(1)

    await page.waitForTimeout(2_500)
    expect(problems(since(await readInsights(page), start))).toEqual([])
  })
})

/** A hero run with the diagnosis on screen; resolves with the text the engine produced. */
async function runHero(page: Page): Promise<Locator> {
  const hero = card(page, 'slow-network')
  await hero.getByRole('button', { name: 'Load invoices' }).click()
  await expect(hero).toHaveAttribute('data-status', 'detected', { timeout: 15_000 })
  return hero
}

async function geometry(hero: Locator): Promise<number[]> {
  return hero.evaluate((element) => {
    // e2e files compile without DOM types; this runs in the page.
    type Box = { getBoundingClientRect(): { top: number; height: number } }
    const root = element as unknown as Box & { querySelector(selector: string): Box | null }
    const top = root.getBoundingClientRect().top
    const parts = ['.stage', '.diagnosis__chart', '.diagnosis__fixed', '.diagnosis__why'].map((selector) => root.querySelector(selector)!.getBoundingClientRect().top - top)
    return [root.getBoundingClientRect().height, ...parts].map(Math.round)
  })
}

test.describe('The first screen', () => {
  test('one click shows the engine’s diagnosis; the fixed version clears it', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await openProblem(page, 'slow-network')
    await page.goto('./')
    const hero = card(page, 'slow-network')
    await expect(hero.getByRole('button', { name: 'Load invoices' })).toBeInViewport()
    const start = await settled(page)
    const before = await geometry(hero)

    await runHero(page)
    const insight = (await readInsights(page)).find((item) => item.issueType === 'network-blocking-render')!
    const panel = diagnosis(hero)
    await expect(panel).toContainText(insight.message)
    await expect(panel).toContainText(insight.cause)
    await expect(panel).toContainText(insight.possibleFix)
    await expect(panel.getByRole('list', { name: 'What ran, slowest version' })).toContainText('GET /api/invoices')
    expect(await geometry(hero)).toEqual(before)

    // Both sides leave out page-load work and machine-timed notes; what is left must not change.
    const found = async () => problems(since(await readInsights(page), start)).map((item) => `${item.issueType} ${item.source}`)
    const brokenRun = await found()
    expect(brokenRun.length).toBeGreaterThan(0)
    await panel.getByRole('button', { name: 'Run the fixed version' }).click()
    await expect(panel.getByRole('list', { name: 'What ran, fixed version' })).toContainText('InvoicePage')
    await expect(hero).toHaveAttribute('data-status', 'missed', { timeout: 15_000 })
    await expect(badge(hero)).toHaveText('No problem')
    expect(await geometry(hero)).toEqual(before)
    // Neither the fixed run nor drawing the diagnosis was reported as a problem.
    expect(await found()).toEqual(brokenRun)
  })

  test('links lead to the repository, the package and the extension', async ({ page }) => {
    await openProblem(page, 'slow-network')
    for (const href of [
      'https://github.com/ezhillragesh/performance-engine',
      'https://www.npmjs.com/package/performance-engine',
      'https://github.com/ezhillragesh/performance-engine/releases/latest',
    ]) {
      await expect(page.locator(`a[href="${href}"]`).first()).toBeVisible()
    }
    await expect(page.getByText('npx performance-engine http://localhost:5173')).toBeVisible()
    await expect(page.getByText('npm i -D performance-engine')).toBeVisible()
    await expect(page.getByText('claude mcp add performance-engine -- npx -y performance-engine mcp')).toBeVisible()
    await expect(page.getByText('npx performance-engine report --wait 60')).toBeVisible()
  })

  for (const width of [375, 768]) {
    test(`fits a ${width}px screen before and after a run`, async ({ page }) => {
      await page.setViewportSize({ width, height: 812 })
      await openProblem(page, 'slow-network')
      const overflow = () =>
        page.evaluate(() => {
          const g = globalThis as unknown as { document: { documentElement: { scrollWidth: number } }; innerWidth: number }
          return g.document.documentElement.scrollWidth - g.innerWidth
        })
      expect(await overflow()).toBeLessThanOrEqual(0)
      const before = await geometry(card(page, 'slow-network'))
      await runHero(page)
      expect(await overflow()).toBeLessThanOrEqual(0)
      expect(await geometry(card(page, 'slow-network'))).toEqual(before)
    })
  }
})

test.describe('without Service Workers', () => {
  test.use({ serviceWorkers: 'block' })

  test('the page answers its own requests and the engine still measures them', async ({ page }) => {
    const console = watchConsole(page)
    await page.goto('./')
    await runHero(page)
    const request = await page.evaluate(() => {
      const session = (globalThis as unknown as { __perfSession: { getSnapshot(): { events: Array<{ type: string; url?: string; status?: number; duration?: number }> } } }).__perfSession
      return session.getSnapshot().events.find((event) => event.type === 'network' && event.url?.endsWith('/api/invoices'))
    })
    expect(request?.status).toBe(200)
    expect(request?.duration).toBeGreaterThanOrEqual(890)

    await page.goto('./#workspace')
    await expect(page.locator('.message-row')).toHaveCount(10)
    expect(console.errors).toEqual([])
  })
})
