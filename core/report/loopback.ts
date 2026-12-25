/** What counts as "this machine" for agent reports. Shared by the page client and the hub. */

export const DEFAULT_AGENT_PORT = 4777;

const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\]|(?:[a-z0-9_-]+\.)+localhost)$/i;

export function isLoopbackHost(hostname: unknown): boolean {
  return typeof hostname === "string" && LOOPBACK_HOST.test(hostname);
}

/** True for a serialized http(s) origin on this machine, e.g. `http://localhost:5173`. */
export function isLoopbackOrigin(origin: unknown): boolean {
  if (typeof origin !== "string") return false;
  try {
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === origin && isLoopbackHost(url.hostname);
  } catch {
    return false;
  }
}
