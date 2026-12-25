/**
 * Where the mock API lives and how it is reached.
 *
 *   dev server        Vite middleware (server/mockApi.ts), real HTTP
 *   production build  Service Worker built from mock/sw.ts, once it controls the page
 *   no worker (yet)   ./mockFetch answers inside the page
 *
 * In every case the page calls `fetch()` and waits for a real asynchronous response,
 * so the engine's network tracker measures it the same way.
 */
const BASE = import.meta.env.BASE_URL
/** Injected by server/mockApi.ts (`define`). */
const MOCK_SW_FILE = __MOCK_SW_FILE__

/** Absolute path of an API endpoint below the app's base URL, e.g. `apiUrl('invoices')`. */
export function apiUrl(endpoint: string): string {
  return `${BASE}api/${endpoint}`
}

/** Registers the worker in the background. Rendering never waits for it, and it never rejects. */
export async function startMockApi(): Promise<void> {
  if (!('serviceWorker' in navigator)) return
  const container = navigator.serviceWorker
  try {
    if (import.meta.env.DEV) {
      // The dev middleware answers; drop a worker left over from `vite preview` on this origin.
      const registrations = await container.getRegistrations()
      await Promise.all(
        registrations.filter((r) => r.active?.scriptURL.endsWith(`/${MOCK_SW_FILE}`)).map((r) => r.unregister()),
      )
      return
    }
    const registration = await container.register(`${BASE}${MOCK_SW_FILE}`, { scope: BASE })
    // First visit: the worker claims the page on activation. Hard reload: the page
    // bypassed an already-active worker, so ask it to claim us.
    if (!container.controller) registration.active?.postMessage('claim')
  } catch {
    // Unsupported or blocked: ./mockFetch keeps answering.
  }
}
