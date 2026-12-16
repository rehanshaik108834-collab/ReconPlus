import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import {
  CalendarDays,
  ArrowUpRight,
  Wallet,
  Landmark,
  Clock3,
  Scale,
  ArrowRight,
} from 'lucide-react'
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
function Charts({ data, dates }: { data: Daily[]; dates: string[] }) {
  const [volume, switchMode] = useState(false)
  const days = dates.map(
    (day) =>
      data.find((r) => r.day === day) ?? {
        day,
        captured: 0,
        pending: 0,
        failed: 0,
        amountPaise: '0',
      },
  )
  const values = days.map((d) =>
    volume ? Number(d.amountPaise) / 100 : count(d),
  )
  const max = Math.max(1, ...values),
    step = 10 ** Math.floor(Math.log10(max)),
    top = Math.max(4, (Math.ceil((max / step) * 2) * step) / 2)
  const ceiling = volume ? top : Math.ceil(top / 4) * 4
  const total = data.reduce((sum, d) => sum + count(d), 0)
  const stats = (['captured', 'pending', 'failed'] as const).map((key, i) => ({
    key,
    color: ['#365ee9', '#f5aa39', '#eb6275'][i],
    value: data.reduce((n, d) => n + d[key], 0),
  }))
  const label = (date: string) =>
    new Date(date).toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'short',
      timeZone: 'UTC',
    })
  return (
    <div className="charts">
      <Card
        name="Payment activity"
        action={
          <div className="tabs">
            {['Count', 'Amount'].map((t, i) => (
              <button
                key={t}
                aria-pressed={Boolean(i) === volume}
                onClick={() => switchMode(!!i)}
              >
                {t}
              </button>
            ))}
          </div>
        }
      >
        <div className="legend">
          <i />
          {volume ? 'Captured value (₹)' : 'Payment attempts'} · IST
        </div>
        <div className="plot">
          {Array.from({ length: 5 }, (_, i) => (
            <div className="gridline" key={i}>
              <span>
                {((ceiling * (4 - i)) / 4).toLocaleString('en-IN', {
                  notation: 'compact',
                  maximumFractionDigits: 2,
                })}
              </span>
            </div>
          ))}
          <div className="bars">
            {days.map((d, i) => (
              <Link
                to={
                  '/payments?from=' +
                  d.day +
                  '&to=' +
                  d.day +
                  (volume ? '&status=CAPTURED' : '')
                }
                key={d.day}
                aria-label={
                  label(d.day) +
                  ' ' +
                  (volume ? money(d.amountPaise) : count(d) + ' attempts')
                }
              >
                <b style={{ height: (values[i] / ceiling) * 100 + '%' }} />
                <span>
                  {i % Math.ceil(days.length / 7) === 0 ? label(d.day) : ''}
                </span>
                <em>
                  {label(d.day)} ·{' '}
                  {volume ? money(d.amountPaise) : count(d) + ' attempts'}
                </em>
              </Link>
            ))}
          </div>
          {!total && <div className="zero">No attempts in this period</div>}
        </div>
      </Card>
      <Card name="Payment status">
        <div className="donut">
          <svg viewBox="0 0 120 120" aria-hidden="true">
            <circle
              cx="60"
              cy="60"
              r="51"
              fill="none"
              stroke="#edf1f8"
              strokeWidth="13"
            />
            {!!total &&
              stats.map(({ key, value, color }, i) => (
                <circle
                  key={key}
                  cx="60"
                  cy="60"
                  r="51"
                  fill="none"
                  stroke={color}
                  strokeWidth="13"
                  pathLength="100"
                  strokeDasharray={
                    Math.max(
                      0,
                      (value / total) * 100 - (value === total ? 0 : 0.55),
                    ) + ' 100'
                  }
                  strokeDashoffset={
                    (-stats.slice(0, i).reduce((n, s) => n + s.value, 0) /
                      total) *
                    100
                  }
                  transform="rotate(-90 60 60)"
                />
              ))}
          </svg>
          <strong>{total.toLocaleString('en-IN')}</strong>
          <small>Attempts</small>
        </div>
        <div className="breakdown">
          {stats.map((s) => (
            <Link
              key={s.key}
              to={
                '/payments?from=' +
                dates[0] +
                '&to=' +
                dates.at(-1) +
                '&status=' +
                (s.key === 'pending' ? 'OPEN' : s.key.toUpperCase())
              }
            >
              <i style={{ background: s.color }} />
              {s.key}
              <strong>{s.value}</strong>
              <span>
                {total ? ((s.value / total) * 100).toFixed(1) + '%' : '—'}
              </span>
            </Link>
          ))}
        </div>
      </Card>
    </div>
  )
}
export function OverviewPage() {
  const [p, set] = useSearchParams(),
    { finance } = useRights()
  const n = [7, 14, 30].includes(Number(p.get('days')))
    ? Number(p.get('days'))
    : 7
  const dates = Array.from({ length: n }, (_, i) =>
    day(Date.now() - (n - 1 - i) * 86400000),
  )
  const q = useRead<Overview>(query('/overview', { from: start(dates[0]) })),
    d = q.data
  const recent = useRead<Page<Payment>>('/payments?limit=5')
  const payments = d?.payments,
    ledger = d?.ledger
  const cards = [
    [
      'Captured gross',
      payments?.capturedPaise,
      Wallet,
      'blueish',
      '/payments?status=CAPTURED&from=' + dates[0],
      'Last ' + n + ' days',
    ],
    [
      'Bank received',
      ledger?.bankReceivedPaise,
      Landmark,
      'turquoise',
      finance ? '/ledger?account=BANK' : '/reconciliation',
      'All bank credits',
    ],
    [
      'Outstanding',
      ledger?.outstandingPaise,
      Clock3,
      'amber',
      '/reconciliation',
      'Open receivables',
    ],
    [
      'Unexplained',
      d?.unexplainedPaise,
      Scale,
      'purple',
      '/exceptions',
      'Review exceptions',
    ],
  ] as const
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
        <span className="inside period">
          <CalendarDays />
          <select
            aria-label="Activity period"
            value={n}
            onChange={(e) => set({ days: e.target.value })}
          >
            {[7, 14, 30].map((v) => (
              <option key={v} value={v}>
                Last {v} days
              </option>
            ))}
          </select>
        </span>
      </Head>
      <State q={q}>
        {d && (
          <>
            {d.partial && (
              <Alert text="Some services are unavailable. Missing figures are shown as dashes." />
            )}
            <div className="metrics">
              {cards.map(([name, value, Icon, color, url, caption]) => (
                <Link className="card metric" key={name} to={url}>
                  <div className="row">
                    <b className={color}>
                      <Icon />
                    </b>
                    {name}
                    <ArrowUpRight className="end" />
                  </div>
                  <strong>{money(value)}</strong>
                  <small>{value == null ? 'Unavailable' : caption}</small>
                </Link>
              ))}
            </div>
            {payments && <Charts data={payments.activity} dates={dates} />}
          </>
        )}
      </State>
      <Card
        name="Recent payments"
        action={
          <Link className="row" to="/payments">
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
            name="Settlement controls"
            action={finance && <Link to="/ledger">View ledger →</Link>}
          >
            <div className="pad">
              <Fields
                rows={{
                  'Expected net': money(payments?.netExpectedPaise),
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
            name="Processing health"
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
                  ['Refunded · ' + n + ' days']: money(payments?.refundedPaise),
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
