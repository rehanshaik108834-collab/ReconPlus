import {
  useRef,
  useLayoutEffect,
  useId,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from 'react'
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
export function Button({
  busy = false,
  pending = 'Submitting…',
  type = 'button',
  disabled,
  children,
  ...props
}: ComponentPropsWithoutRef<'button'> & { busy?: boolean; pending?: string }) {
  return (
    <button
      {...props}
      type={type}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
    >
      {busy && <LoaderCircle aria-hidden="true" className="animate-spin" />}
      {busy ? pending : children}
    </button>
  )
}

export function Alert({ text, id }: { text?: string; id?: string }) {
  return text ? (
    <div id={id} role="alert" className="alert">
      <AlertCircle aria-hidden="true" size={17} />
      {text}
    </div>
  ) : null
}
function Placeholder({
  loading = false,
  children,
}: {
  loading?: boolean
  children: ReactNode
}) {
  return (
    <div
      className="empty"
      role={loading ? 'status' : undefined}
      aria-live="polite"
    >
      {loading ? (
        <LoaderCircle aria-hidden="true" className="animate-spin" />
      ) : (
        <Inbox aria-hidden="true" />
      )}
      <span>{children}</span>
    </div>
  )
}
export function State({
  q,
  children,
}: {
  q: {
    isPending: boolean
    isFetching?: boolean
    error: Error | null
    refetch: () => unknown
    data: unknown
  }
  children?: ReactNode
}) {
  if (q.isPending) return <Placeholder loading>Loading…</Placeholder>
  return (
    <>
      {q.error && (
        <div className="row request-error">
          <Alert
            text={
              (q.data != null ? 'Showing saved results. ' : '') +
              q.error.message
            }
          />
          <Button
            busy={q.isFetching}
            pending="Retrying…"
            onClick={() => q.refetch()}
          >
            Retry
          </Button>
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
          {title(back.split('/')[1].split(/[?#]/)[0])}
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
export function Figures({ rows }: { rows: Record<string, ReactNode> }) {
  return (
    <dl className="figures">
      {Object.entries(rows).map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{value ?? '—'}</dd>
        </div>
      ))}
    </dl>
  )
}
export function StatusLinks({ values }: { values: Record<string, string> }) {
  const [params] = useSearchParams()
  return (
    <div className="status-links" role="group" aria-label="Quick filters">
      {Object.entries(values).map(([value, label]) => {
        const next = new URLSearchParams(params)
        next.delete('cursor')
        if (value) next.set('status', value)
        else next.delete('status')
        return (
          <Link
            key={value}
            to={{ search: next.toString() }}
            aria-current={
              (params.get('status') ?? '') === value ? 'page' : undefined
            }
          >
            {label}
          </Link>
        )
      })}
    </div>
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
  rowKeys,
  numeric = [],
  empty = 'No records to display',
}: {
  columns: string[]
  rowKeys?: readonly (string | number)[]
  numeric?: readonly string[]
  rows: ReactNode[][]
  empty?: string
}) {
  if (!rows.length) return <Placeholder>{empty}</Placeholder>
  return (
    <div className="tablebox">
      <table>
        <thead>
          <tr>
            {columns.map((c) => (
              <th
                key={c}
                scope="col"
                className={numeric.includes(c) ? 'numeric' : undefined}
              >
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={rowKeys?.[i] ?? i}>
              {r.map((cell, j) => (
                <td
                  key={j}
                  data-label={columns[j]}
                  className={
                    numeric.includes(columns[j]) ? 'numeric' : undefined
                  }
                >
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
  useLayoutEffect(() => {
    const el = ref.current!
    const trigger = document.activeElement
    el.showModal()
    return () => {
      el.close()
      if (trigger instanceof HTMLElement && trigger.isConnected)
        trigger.focus({ preventScroll: true })
    }
  }, [])
  useLayoutEffect(() => {
    // Review steps replace the previously focused form control.
    const el = ref.current!
    const field = el.querySelector<HTMLElement>(
      'form:not([hidden]) input:not([type="hidden"]):not(:disabled), form:not([hidden]) textarea:not(:disabled), form:not([hidden]) select:not(:disabled)',
    )
    const target = field ?? el.querySelector('h2')
    target?.focus()
  }, [name])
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
        <h2 id={id} tabIndex={-1}>
          {name}
        </h2>
        <Button
          className="icon"
          disabled={busy}
          aria-label="Close"
          onClick={close}
        >
          <X aria-hidden="true" size={17} />
        </Button>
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
      <Button disabled={!p.has(field)} onClick={() => go()}>
        <ChevronLeft size={15} />
        First page
      </Button>
      <Button disabled={!cursor} onClick={() => go(cursor)}>
        Next <ChevronRight size={15} />
      </Button>
    </div>
  )
}
export function Filters({ children }: { children: ReactNode }) {
  const [p, set] = useSearchParams()
  return (
    <form
      autoComplete="off"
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
      <Button type="submit" className="primary">
        Apply
      </Button>
      <Button onClick={() => set({})}>Clear</Button>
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
      <Button type="submit" className="primary" busy={busy}>
        {label}
      </Button>
      <span className="sr-only" aria-live="polite">
        {busy ? 'Submitting…' : ''}
      </span>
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
        placeholder="Describe why this action is needed…"
      />
    </label>
  )
}
