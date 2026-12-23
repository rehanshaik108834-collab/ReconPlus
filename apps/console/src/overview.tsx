import { ResetVisit } from './reset-visit'
import { SourceFilter, useSource } from './sources'
import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { CalendarDays, ArrowUpRight, ArrowRight } from 'lucide-react'
import { useRead, useRights, query, type Page } from './api'
import { day, money, start, when } from './format'
import { Alert, Head, Card, State, Fields, Badge } from './ui'
import { PaymentRows, type Payment } from './payments'
type Daily = {
  day: string
  captured: number
  failed: number
  pending: number
  amountPaise: string
}
type Overview = {
  asOf: string
  partial: boolean
  payments: null | {
    activity: Daily[]
    capturedPaise: string
    refundedPaise: string
    netExpectedPaise: string
    pending: string
    oldestPendingAt: string | null
    recoveries: string
  }
  unexplainedPaise: string | null
  ledger: null | {
    balanced: boolean
    bankReceivedPaise: string
    outstandingPaise: string
    unallocatedPaise: string
    driftPaise: string
  }
  intake: null | { duplicates: string; conflicts: string }
}
const count = (d: Daily) => d.captured + d.pending + d.failed
const dateLabel = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
})
const label = (value: string) => dateLabel.format(new Date(value))
const statuses = [
  ['captured', 'Captured', 'CAPTURED'],
  ['pending', 'Open', 'OPEN'],
  ['failed', 'Failed', 'FAILED'],
] as const

function Activity({ data, dates }: { data: Daily[]; dates: string[] }) {
  const [params, setParams] = useSearchParams()
  const amount = params.get('view') === 'amount'
  const [preview, setPreview] = useState<string | null>(null)
  const days = dates.map(
    (day) =>
      data.find((item) => item.day === day) ?? {
        day,
        captured: 0,
        pending: 0,
        failed: 0,
        amountPaise: '0',
      },
  )
  const selected = days.find((d) => d.day === params.get('date'))
  const range = selected ? [selected] : days
  const from = range[0].day,
    to = range[range.length - 1].day
  const { source } = useSource()
  const records = query('/payments', { from, to, source })
  const total = range.reduce((sum, d) => sum + count(d), 0)
  const gross = range.reduce((sum, d) => sum + BigInt(d.amountPaise), 0n)
  const stats = statuses.map(([key, name, status]) => ({
    key,
    name,
    status,
    value: range.reduce((sum, d) => sum + d[key], 0),
  }))
  const values = days.map((d) =>
    amount ? Number(d.amountPaise) / 100 : count(d),
  )
  const peak = Math.max(...values)
  const ceiling = Math.max(
    amount ? 0.01 : 2,
    amount ? peak : Math.ceil(peak / 2) * 2,
  )
  const hovered = days.find((d) => d.day === preview)
  function update(key: string, value: string) {
    const next = new URLSearchParams(params)
    if (value) next.set(key, value)
    else next.delete(key)
    setParams(next, { replace: true })
  }
  const display = (d: Daily) =>
    amount
      ? money(d.amountPaise)
      : count(d).toLocaleString('en-IN') +
        (count(d) === 1 ? ' attempt' : ' attempts')
  return (
    <section className="card activity" aria-label="Payment activity">
      <div className="activity-main">
        <div className="activity-heading">
          <h2>Payment activity</h2>
          <div className="tabs" role="group" aria-label="Chart measure">
            {['Count', 'Amount'].map((name, i) => (
              <button
                key={name}
                type="button"
                aria-pressed={amount === !!i}
                onClick={() => update('view', i ? 'amount' : '')}
              >
                {name}
              </button>
            ))}
          </div>
        </div>
        <div className="activity-readout">
          <strong>
            {hovered
              ? display(hovered)
              : amount
                ? money(gross.toString())
                : total.toLocaleString('en-IN') +
                  (total === 1 ? ' attempt' : ' attempts')}
          </strong>
          <span>
            {hovered
              ? label(hovered.day)
              : selected
                ? label(selected.day)
                : label(from) + ' – ' + label(to)}{' '}
            · IST{amount ? ' · Captured' : ''}
          </span>
        </div>
        <div className="plot">
          <div className="axis" aria-hidden="true">
            {[1, 0.5, 0].map((ratio) => (
              <span key={ratio}>
                {(ceiling * ratio).toLocaleString('en-IN', {
                  notation: 'compact',
                  maximumFractionDigits: 3,
                })}
              </span>
            ))}
          </div>
          <div className="day-bars">
            {days.map((d, i) => (
              <button
                key={d.day}
                type="button"
                aria-pressed={selected?.day === d.day}
                aria-label={label(d.day) + ', ' + display(d)}
                onMouseEnter={() => setPreview(d.day)}
                onMouseLeave={() => setPreview(null)}
                onFocus={() => setPreview(d.day)}
                onBlur={() => setPreview(null)}
                onClick={() => {
                  setPreview(null)
                  update('date', selected === d ? '' : d.day)
                }}
              >
                <span
                  className="column"
                  style={{ height: (values[i] / ceiling) * 100 + '%' }}
                >
                  {amount
                    ? null
                    : statuses.map(
                        ([key]) =>
                          d[key] > 0 && (
                            <i
                              key={key}
                              style={{
                                flex: d[key],
                                background: 'var(--color-' + key + ')',
                              }}
                            />
                          ),
                      )}
                </span>
              </button>
            ))}
            {!peak && (
              <span className="quiet-plot">
                {amount
                  ? 'No captured value in this period'
                  : 'No attempts in this period'}
              </span>
            )}
          </div>
          <div className="date-scale" aria-hidden="true">
            {[
              dates[0],
              dates[Math.floor(dates.length / 2)],
              dates[dates.length - 1],
            ].map((d) => (
              <span key={d}>{label(d)}</span>
            ))}
          </div>
        </div>
        <small>Choose a day to inspect attempts created on that date.</small>
      </div>
      <div className="status-detail">
        <div className="activity-heading">
          <h2>Payment status</h2>
          <select
            aria-label="Inspect day"
            value={selected?.day ?? ''}
            onChange={(e) => update('date', e.target.value)}
          >
            <option value="">All days</option>
            {days.map((d) => (
              <option key={d.day} value={d.day}>
                {label(d.day)}
              </option>
            ))}
          </select>
        </div>
        <div className="status-track" aria-hidden="true">
          {stats.map(
            (s) =>
              s.value > 0 && (
                <i
                  key={s.key}
                  style={{
                    flex: s.value,
                    background: 'var(--color-' + s.key + ')',
                  }}
                />
              ),
          )}
        </div>
        <div className="breakdown">
          {stats.map(({ key, name, status, value }) => (
            <Link key={key} to={records + '&status=' + status}>
              <i style={{ background: 'var(--color-' + key + ')' }} />
              <span>{name}</span>
              <strong>{value.toLocaleString('en-IN')}</strong>
              <small>
                {total ? ((value / total) * 100).toFixed(1) + '%' : '—'}
              </small>
              <ArrowUpRight aria-hidden="true" />
            </Link>
          ))}
        </div>
        <small>Open includes created and pending payments.</small>
        <Link className="activity-link" to={records} aria-live="polite">
          View {total.toLocaleString('en-IN')}{' '}
          {total === 1 ? 'attempt' : 'attempts'}{' '}
          <ArrowRight aria-hidden="true" />
        </Link>
      </div>
    </section>
  )
}

function Settlement({ data }: { data: Overview }) {
  const { finance } = useRights()
  const { guest } = useSource()
  const { payments, ledger, unexplainedPaise } = data
  const items = [
    ['Expected net', payments?.netExpectedPaise, '/payments', ''],
    [
      'Bank received',
      ledger?.bankReceivedPaise,
      finance ? '/ledger?account=BANK' : '/reconciliation',
      '−',
    ],
    ['Outstanding', ledger?.outstandingPaise, '/reconciliation', '−'],
    ['Unexplained', unexplainedPaise, '/exceptions', '='],
  ] as const
  return (
    <section className="settlement" aria-label="Settlement position">
      <div className="activity-heading">
        <h2>Settlement position</h2>
        <small>{guest ? 'All sources · All time' : 'All time'}</small>
      </div>
      <div className="metrics">
        {items.map(([name, value, url, sign]) => (
          <Link key={name} className="metric" to={url}>
            {sign && (
              <span aria-hidden="true" className="operator">
                {sign}
              </span>
            )}
            <span>
              {name} <ArrowUpRight aria-hidden="true" />
            </span>
            <strong
              className={
                name === 'Unexplained' && value != null && value !== '0'
                  ? 'discrepancy'
                  : ''
              }
            >
              {money(value)}
            </strong>
            {value == null && <small>Unavailable</small>}
          </Link>
        ))}
      </div>
      <details>
        <summary>How the balance is calculated</summary>
        <p>
          Expected net is captured payments less fees, tax and successful
          refunds. Subtract bank receipts and open receivables to get the
          unexplained amount. A negative value means the bank and receivables
          together exceed expectations.
        </p>
        <Link to="/exceptions">Review exceptions →</Link>
      </details>
    </section>
  )
}
export function OverviewPage() {
  const { guest, source } = useSource()
  const [p, set] = useSearchParams(),
    { finance } = useRights()
  const n = [7, 14, 30].includes(Number(p.get('days')))
    ? Number(p.get('days'))
    : 7
  const dates = Array.from({ length: n }, (_, i) =>
    day(Date.now() - (n - 1 - i) * 86400000),
  )
  const q = useRead<Overview>(
      query('/overview', { from: start(dates[0]), source }),
    ),
    d = q.data
  const recent = useRead<Page<Payment>>(
    query('/payments', { limit: '5', source }),
  )
  const payments = d?.payments,
    ledger = d?.ledger
  return (
    <>
      <Head
        name="Overview"
        hint={
          d
            ? 'Last updated ' + when(d.asOf) + ' IST'
            : 'Payment and settlement activity'
        }
      >
        {guest && (
          <>
            <Link className="btn primary" to="/store">
              Visit store
            </Link>
            <Link className="btn" to="/journey">
              Guided journey
            </Link>
            <ResetVisit />
          </>
        )}
      </Head>
      <State q={q}>
        {d && (
          <>
            {d.partial && (
              <Alert text="Some services are unavailable. Missing figures are shown as dashes." />
            )}
            <Settlement data={d} />
          </>
        )}
      </State>
      <div className="activity-heading">
        <div className="period-totals">
          <span>
            Captured gross <b>{money(payments?.capturedPaise)}</b>
          </span>
          <span>
            Refunded <b>{money(payments?.refundedPaise)}</b>
          </span>
        </div>
        <div className="activity-heading">
          <SourceFilter />
          <span className="inside period">
            <CalendarDays aria-hidden="true" />
            <select
              aria-label="Activity period"
              value={n}
              onChange={(e) => {
                const next = new URLSearchParams(p)
                next.set('days', e.target.value)
                next.delete('date')
                set(next)
              }}
            >
              {[7, 14, 30].map((v) => (
                <option key={v} value={v}>
                  Last {v} days
                </option>
              ))}
            </select>
          </span>
        </div>
      </div>
      {payments ? (
        <Activity data={payments.activity} dates={dates} />
      ) : (
        d && <p>Payment activity is unavailable.</p>
      )}
      <Card
        name="Recent payments"
        action={
          <Link className="row" to={query('/payments', { source })}>
            View all <ArrowRight />
          </Link>
        }
      >
        <State q={recent}>
          {recent.data && <PaymentRows items={recent.data.items} />}
        </State>
      </Card>
      {d && (
        <div className="pair">
          <Card
            name={
              guest
                ? 'Settlement controls · All sources'
                : 'Settlement controls'
            }
            action={finance && <Link to="/ledger">View ledger →</Link>}
          >
            <div className="pad">
              <Fields
                rows={{
                  'Bank reconciliation': (
                    <Link to="/reconciliation">View reconciliation →</Link>
                  ),
                  'Unallocated credits': money(ledger?.unallocatedPaise),
                  'Trial balance': ledger ? (
                    <Badge value={ledger.balanced ? 'BALANCED' : 'DRIFT'} />
                  ) : null,
                  'Ledger drift': money(ledger?.driftPaise),
                }}
              />
            </div>
          </Card>
          <Card
            name={
              guest ? 'Processing health · All sources' : 'Processing health'
            }
            action={
              <Link to="/payments?status=PENDING">Pending payments →</Link>
            }
          >
            <div className="pad">
              <Fields
                rows={{
                  'Pending now': payments?.pending,
                  'Oldest pending · IST': when(payments?.oldestPendingAt),
                  ['Recovered · ' + n + ' days']: payments?.recoveries,
                  'Duplicate callbacks': d.intake?.duplicates,
                  'Conflicting callbacks': d.intake?.conflicts,
                }}
              />
            </div>
          </Card>
        </div>
      )}
    </>
  )
}
