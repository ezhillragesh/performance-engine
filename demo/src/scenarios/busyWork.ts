/**
 * INTENTIONAL PERFORMANCE PROBLEMS live here and in the scenario components.
 * Nothing outside `src/scenarios/` may import from this file.
 */

let sink = 0

/**
 * Blocks the main thread for `ms` milliseconds with real CPU work.
 * Uses `performance.now()` so the cost is the same on every device.
 */
export function busyWait(ms: number): number {
  const end = performance.now() + ms
  let acc = sink
  while (performance.now() < end) {
    for (let i = 0; i < 200; i += 1) acc = (acc + Math.sqrt(i * acc + 1)) % 1_000_003
  }
  sink = acc
  return acc
}

/** Yields to the event loop so input and paint can run between chunks. */
export function yieldToMain(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler
  if (scheduler?.yield) return scheduler.yield()
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** Performs `totalMs` of CPU work in `chunkMs` slices, yielding between slices. */
export async function chunkedWork(totalMs: number, chunkMs = 8): Promise<void> {
  let remaining = totalMs
  while (remaining > 0) {
    const slice = Math.min(chunkMs, remaining)
    busyWait(slice)
    remaining -= slice
    await yieldToMain()
  }
}
