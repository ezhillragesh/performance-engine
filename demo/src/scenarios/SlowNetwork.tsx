import { useCallback, useState } from 'react'
import { beginRun } from '../diagnosis/store'
import { fetchInvoices, getCachedInvoices, PAGE_SIZE, prefetchInvoices, type Invoice } from './invoiceData'
import { InvoicePager, InvoiceSummary, InvoiceTable } from './InvoiceTable'
import { ScenarioCard } from './ScenarioCard'

type LoadState = { kind: 'empty' } | { kind: 'loading' } | { kind: 'ready'; invoices: Invoice[] } | { kind: 'error'; message: string }

export function InvoicePage() {
  const [fixed, setFixed] = useState(false)
  const [state, setState] = useState<LoadState>({ kind: 'empty' })
  const [page, setPage] = useState(0)

  const showRows = (invoices: Invoice[]) => {
    setPage(0)
    setState({ kind: 'ready', invoices })
  }

  const onRun = (fixed: boolean) => {
    beginRun('slow-network', { expectation: { issueTypes: ['network-blocking-render'] }, fixed })
    if (fixed) {
      // Fix: data was prefetched on hover or focus; render from cache without waiting.
      const cached = getCachedInvoices()
      if (cached) {
        showRows(cached)
        return
      }
      setState({ kind: 'loading' })
      prefetchInvoices().then(showRows, (error: unknown) => setState({ kind: 'error', message: String(error) }))
      return
    }

    // INTENTIONAL PROBLEM: the table cannot render anything until a 900ms
    // request started by the click resolves; then it renders all at once.
    setState({ kind: 'loading' })
    fetchInvoices().then(showRows, (error: unknown) => setState({ kind: 'error', message: String(error) }))
  }

  const prefetch = useCallback(() => void prefetchInvoices().catch(() => undefined), [])

  return (
    <ScenarioCard
      id="slow-network"
      title="A table waits for one slow request"
      problem="Nothing is drawn until a 900 ms request finishes."
      fix="The request starts when the pointer reaches the button, so the click draws from cache."
      runLabel="Load invoices"
      onRun={onRun}
      busy={state.kind === 'loading'}
      fixed={fixed}
      onFixedChange={setFixed}
      onFixIntent={prefetch}
    >
      {state.kind === 'empty' ? <p className="stage-caption">No invoices loaded yet.</p> : null}
      {state.kind === 'loading' ? (
        <div className="invoice-loading" aria-busy="true">
          <p className="stage-caption">Loading invoices…</p>
        </div>
      ) : null}
      {state.kind === 'error' ? <p className="stage-caption text-bad">Request failed: {state.message}</p> : null}
      {state.kind === 'ready' ? (
        <>
          <InvoiceSummary invoices={state.invoices} />
          <InvoiceTable invoices={state.invoices} page={page} />
          <InvoicePager page={page} pageCount={Math.ceil(state.invoices.length / PAGE_SIZE)} onPageChange={setPage} />
        </>
      ) : null}
    </ScenarioCard>
  )
}
