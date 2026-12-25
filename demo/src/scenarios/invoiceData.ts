import type { ApiInvoice } from '../../mock/api'
import { apiUrl } from '../lib/api'

export type Invoice = ApiInvoice

export const PAGE_SIZE = 5

/** Answers after 900 ms (mock/api.ts). */
export async function fetchInvoices(): Promise<Invoice[]> {
  const response = await fetch(apiUrl('invoices'))
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return (await response.json()) as Invoice[]
}

/* Cache used only by the fixed variant of the network scenario. */
let cached: Invoice[] | null = null
let inflight: Promise<Invoice[]> | null = null

export function getCachedInvoices(): Invoice[] | null {
  return cached
}

/** Starts (or reuses) a background fetch. Safe to call repeatedly, e.g. on hover. */
export function prefetchInvoices(): Promise<Invoice[]> {
  if (cached) return Promise.resolve(cached)
  if (!inflight) {
    inflight = fetchInvoices()
      .then((rows) => {
        cached = rows
        return rows
      })
      .finally(() => {
        inflight = null
      })
  }
  return inflight
}

export const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
