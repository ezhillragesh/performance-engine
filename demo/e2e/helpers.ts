import { expect, type Locator, type Page } from '@playwright/test'

export interface InsightSummary {
  issueType: string
  source: string
  severity: string
  /** `performance.now()` end of the insight's window, when it has one. */
  windowEnd: number | null
}

/** Insights currently reported by the demo's engine session (`window.__perfSession`). */
export function readInsights(page: Page): Promise<InsightSummary[]> {
  return page.evaluate(() => {
    const session = (globalThis as unknown as { __perfSession: { getInsights(): Array<{ issueType: string; source: string; severity: string; metadata?: Record<string, unknown> }> } }).__perfSession
    return session.getInsights().map((insight) => {
      const end = insight.metadata?.timeWindowEnd ?? insight.metadata?.timeWindowStart
      return { issueType: insight.issueType, source: insight.source, severity: insight.severity, windowEnd: typeof end === 'number' ? end : null }
    })
  })
}

export function now(page: Page): Promise<number> {
  return page.evaluate(() => performance.now())
}

/**
 * `performance.now()` once the page is idle (page-load work finished). Page load itself can
 * produce real long tasks on a slow CPU (bundle parse + first render); tests that assert "this
 * action creates nothing" start counting here.
 */
export function settled(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        // e2e files compile without DOM types; these run in the page.
        const w = globalThis as unknown as {
          requestAnimationFrame(callback: () => void): void
          requestIdleCallback(callback: () => void, options: { timeout: number }): void
        }
        w.requestAnimationFrame(() => w.requestIdleCallback(() => resolve(performance.now()), { timeout: 5_000 }))
      }),
  )
}

/**
 * Rules that measure wall-clock main-thread time. Their result depends on the machine: a 60ms
 * frame on a shared CI runner is 20ms on a laptop. "Creates nothing" checks tolerate them at
 * low / medium severity (< 200ms) and still fail on high / critical ones; every other rule
 * (renders, wasted renders, network, keystrokes, thrashing, slow components) stays strict.
 */
const MACHINE_TIMED = new Set(['long-task', 'interaction-render-latency', 'slow-interaction'])

/** Insights that indicate a real problem whatever the machine speed. */
export function problems(insights: InsightSummary[]): InsightSummary[] {
  return insights.filter((insight) => !MACHINE_TIMED.has(insight.issueType) || insight.severity === 'high' || insight.severity === 'critical')
}

/** Insights whose window ends at or after `since`; budget insights (no window) always count. */
export function since(insights: InsightSummary[], start: number): InsightSummary[] {
  return insights.filter((insight) => insight.windowEnd === null || insight.windowEnd >= start)
}

/** Collects console errors and uncaught exceptions; `allow` filters expected ones. */
export function watchConsole(page: Page): { errors: string[] } {
  const errors: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  page.on('pageerror', (error) => errors.push(String(error)))
  return { errors }
}

/**
 * E2E_CPU_THROTTLE=4 slows the page's CPU (Chrome DevTools Protocol) to reproduce slow CI
 * runners locally. Unset or 1 = no throttling.
 */
const CPU_THROTTLE = Number(process.env.E2E_CPU_THROTTLE ?? 1)

async function throttle(page: Page): Promise<void> {
  if (!(CPU_THROTTLE > 1)) return
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_THROTTLE })
}

/** Opens a tab by hash and waits until React has committed it. */
export async function openTab(page: Page, tab: 'workspace' | 'lab' | 'about'): Promise<void> {
  await throttle(page)
  await page.goto(`./#${tab}`)
  await expect(page.locator(`#app-panel-${tab}`)).toBeVisible()
}

/** The card's status badge (cards may contain other live regions, e.g. an <output>). */
export function badge(scenario: Locator): Locator {
  return scenario.locator('.status-badge')
}

export function card(page: Page, id: string): Locator {
  return page.locator(`article[data-scenario="${id}"]`)
}

export async function setFixed(scenario: Locator): Promise<void> {
  const toggle = scenario.getByRole('button', { name: 'Fixed version' })
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
}

/** Clicks the card's Run button and checks the run actually started. */
export async function run(scenario: Locator, startTimeoutMs = 2_000): Promise<void> {
  await scenario.locator('[data-scenario-run]').click()
  await expect(scenario).not.toHaveAttribute('data-status', 'idle', { timeout: startTimeoutMs })
}
