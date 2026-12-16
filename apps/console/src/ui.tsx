import { useRef, useEffect, useId, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import {
  AlertCircle,
  ChevronRight,
  Inbox,
  LoaderCircle,
  X,
  ArrowLeft,
  ChevronLeft,
} from 'lucide-react'
import { title } from './format'
export function Alert({ text }: { text?: string }) {
  return text ? (
    <div role="alert" className="alert">
      <AlertCircle size={17} />
      {text}
    </div>
  ) : null
}
export function State({
  q,
  children,
}: {
  q: {
    isPending: boolean
    error: Error | null
    refetch: () => unknown
    data: unknown
  }
  children?: ReactNode
}) {
  if (q.isPending)
    return (
      <div className="empty" role="status">
        <LoaderCircle className="animate-spin" />
        Loading…
      </div>
    )
  return (
    <>
      {q.error && (
        <div className="row">
          <Alert
            text={(q.data ? 'Showing saved results. ' : '') + q.error.message}
          />
          <button onClick={() => q.refetch()}>Retry</button>
        </div>
      )}
      {q.data != null && children}
    </>
  )
}
export function Head({
  name,
  hint,
  children,
  back,
}: {
  name: string
  hint: string
  children?: ReactNode
  back?: string
}) {
  return (
    <>
      {back && (
        <Link className="back" to={back}>
          <ArrowLeft size={15} /> Back to{' '}
          {title(back.split('/')[1].split('?')[0])}
        </Link>
      )}
      <div className="head">
        <div>
          <h1>{name}</h1>
          <p>{hint}</p>
        </div>
        <div className="row">{children}</div>
      </div>
    </>
  )
}
export function Card({
  name,
  children,
  action,
}: {
  name: string
  children: ReactNode
  action?: ReactNode
}) {
  return (
    <section className="card">
      <div className="bar">
        <h2>{name}</h2>
        {action}
      </div>
      {children}
    </section>
  )
}
export function Badge({ value }: { value: string }) {
  const kind =
    /^(CAPTURED|SUCCEEDED|COMPLETED|CONFIRMED|RESOLVED|READY|RECONCILED|LINE_MATCHED|BALANCED|COMPLETE|SUCCESS|APPLIED)$/.test(
      value,
    )
      ? 'good'
      : /FAILED|INVALID|REJECTED|CONFLICT|DENIED|DRIFT|REVERSED|FORBIDDEN/.test(
            value,
          )
        ? 'bad'
        : /OPEN|HELD|PENDING|QUARANTINED|WAITING|REVIEW|UNALLOCATED|RISK/.test(
              value,
            )
          ? 'warn'
          : 'neutral'
  return <span className={'badge ' + kind}>{title(value)}</span>
}
export function Table({
  columns,
  rows,
  empty = 'No records to display',
}: {
  columns: string[]
  rows: ReactNode[][]
  empty?: string
}) {
  if (!rows.length)
    return (
      <div className="empty">
        <Inbox />
        {empty}
      </div>
    )
  return (
    <div className="tablebox">
      <table>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c} scope="col">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {r.map((cell, j) => (
                <td key={j} data-label={columns[j]}>
                  <div>{cell ?? '—'}</div>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
export function Fields({ rows }: { rows: Record<string, ReactNode> }) {
  return (
    <dl>
      {Object.entries(rows).map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v ?? '—'}</dd>
        </div>
      ))}
    </dl>
  )
}
export function Evidence({
  value,
  label = 'View evidence',
}: {
  value: unknown
  label?: string
}) {
  return (
    <details>
      <summary>{label}</summary>
      <pre>{JSON.stringify(value, null, 2)}</pre>
    </details>
  )
}
export function Dialog({
  name,
  close,
  children,
  busy = false,
}: {
  name: string
  close: () => void
  children: ReactNode
  busy?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null),
    id = useId()
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) close()
      }}
    >
      <div className="bar">
        <h2 id={id}>{name}</h2>
        <button disabled={busy} aria-label="Close" onClick={close}>
          <X size={17} />
        </button>
      </div>
      <div className="pad">{children}</div>
    </dialog>
  )
}
export function Next({
  cursor,
  field = 'cursor',
}: {
  cursor?: string | null
  field?: string
}) {
  const [p, set] = useSearchParams()
  if (!cursor && !p.has(field)) return null
  function go(v?: string | null) {
    const q = new URLSearchParams(p)
    if (v) q.set(field, v)
    else q.delete(field)
    set(q)
  }
  return (
    <div className="pager">
      <button disabled={!p.has(field)} onClick={() => go()}>
        <ChevronLeft size={15} />
        First page
      </button>
      <button disabled={!cursor} onClick={() => go(cursor)}>
        Next <ChevronRight size={15} />
      </button>
    </div>
  )
}
export function Filters({ children }: { children: ReactNode }) {
  const [p, set] = useSearchParams()
  return (
    <form
      className="filters"
      key={p.toString()}
      onSubmit={(e) => {
        e.preventDefault()
        const data = new FormData(e.currentTarget),
          params = new URLSearchParams()
        data.forEach((v, k) => {
          if (String(v).trim()) params.set(k, String(v).trim())
        })
        set(params)
      }}
    >
      {children}
      <button className="primary">Apply</button>
      <button type="button" onClick={() => set({})}>
        Clear
      </button>
    </form>
  )
}
export function Select({
  name = 'status',
  values,
  label = 'All statuses',
}: {
  name?: string
  values: string[]
  label?: string
}) {
  const [p] = useSearchParams()
  return (
    <select aria-label={label} name={name} defaultValue={p.get(name) ?? ''}>
      <option value="">{label}</option>
      {values.map((v) => (
        <option key={v} value={v}>
          {title(v)}
        </option>
      ))}
    </select>
  )
}
export function Provider({ required = false }: { required?: boolean }) {
  const [p] = useSearchParams()
  return (
    <select
      aria-label="Gateway"
      name="gateway"
      required={required}
      defaultValue={p.get('gateway') ?? ''}
    >
      <option value="">{required ? 'Choose gateway' : 'All gateways'}</option>
      <option value="MOCK_RAZORPAY">Razorpay</option>
      <option value="MOCK_STRIPE">Stripe</option>
    </select>
  )
}
export function Confirm({
  busy,
  error,
  label,
}: {
  busy: boolean
  error: string
  label: string
}) {
  return (
    <>
      <Alert text={error} />
      <button className="primary" disabled={busy}>
        {busy ? 'Submitting…' : label}
      </button>
    </>
  )
}
export function Note() {
  return (
    <label>
      Reason
      <textarea
        required
        name="reason"
        maxLength={256}
        minLength={3}
        placeholder="Describe why this action is needed"
      />
    </label>
  )
}
