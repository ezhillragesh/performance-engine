import { currency, PAGE_SIZE, type Invoice } from './invoiceData'

export function InvoiceSummary({ invoices }: { invoices: Invoice[] }) {
  let total = 0
  let overdue = 0
  for (const invoice of invoices) {
    total += invoice.amount
    if (invoice.status === 'Overdue') overdue += 1
  }
  return (
    <ul className="invoice-summary">
      <li>
        <span>Invoices</span>
        <strong className="tabular">{invoices.length}</strong>
      </li>
      <li>
        <span>Total</span>
        <strong className="tabular">{currency.format(total)}</strong>
      </li>
      <li>
        <span>Overdue</span>
        <strong className="tabular">{overdue}</strong>
      </li>
    </ul>
  )
}

export function InvoiceTable({ invoices, page }: { invoices: Invoice[]; page: number }) {
  const rows = invoices.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE)
  return (
    <table className="table">
      <caption className="visually-hidden">Invoices</caption>
      <thead>
        <tr>
          <th scope="col">Invoice</th>
          <th scope="col" className="num">
            Amount
          </th>
          <th scope="col">Status</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((invoice) => (
          <tr key={invoice.id}>
            <td>{invoice.id}</td>
            <td className="num tabular">{currency.format(invoice.amount)}</td>
            <td>
              <span className={invoice.status === 'Overdue' ? 'text-bad' : undefined}>{invoice.status}</span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export function InvoicePager({
  page,
  pageCount,
  onPageChange,
}: {
  page: number
  pageCount: number
  onPageChange: (page: number) => void
}) {
  return (
    <nav className="pager" aria-label="Invoice pages">
      <button type="button" className="button button--secondary button--sm" disabled={page === 0} onClick={() => onPageChange(page - 1)}>
        Previous
      </button>
      <span className="pager__label tabular">
        {page + 1} / {pageCount}
      </span>
      <button
        type="button"
        className="button button--secondary button--sm"
        disabled={page >= pageCount - 1}
        onClick={() => onPageChange(page + 1)}
      >
        Next
      </button>
    </nav>
  )
}
