/**
 * In-page transport for the mock API. MUST be imported before ./perf: the engine
 * instruments `window.fetch` when the session starts, and it has to wrap this one so
 * that its network tracker sees these requests like any other.
 *
 * The production build normally answers `api/*` from a Service Worker. Until that worker
 * controls the page (first visit), and wherever workers are blocked (embedded browsers,
 * some private modes), the same handler answers here: same data, status codes and latency,
 * through an ordinary asynchronous `fetch()` call. The dev server answers over HTTP, so
 * nothing is wrapped there.
 */
import { apiRoute, MOCK_HEADERS, resolveMockRequest } from '../../mock/api'

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
}

function respondInPage(method: string, route: string, signal: AbortSignal | null): Promise<Response> {
  const { status, body, delayMs } = resolveMockRequest(method, route)
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal))
      return
    }
    const onAbort = () => {
      window.clearTimeout(timer)
      if (signal) reject(abortReason(signal))
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(new Response(JSON.stringify(body), { status, headers: MOCK_HEADERS }))
    }, delayMs)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

if (!import.meta.env.DEV) {
  const nativeFetch = window.fetch.bind(window)
  window.fetch = (input, init) => {
    if (navigator.serviceWorker?.controller) return nativeFetch(input, init)
    const request = input instanceof Request ? input : null
    const url = new URL(request ? request.url : String(input), document.baseURI)
    const route = url.origin === window.location.origin ? apiRoute(url.pathname, import.meta.env.BASE_URL) : null
    if (!route) return nativeFetch(input, init)
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase()
    return respondInPage(method, route, init?.signal ?? request?.signal ?? null)
  }
}
