import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { query, useRead, type Page } from './api'
import { money, short, title, when } from './format'
import {
  Head,
  Card,
  State,
  Table,
  Badge,
  Filters,
  Fields,
  Dialog,
  Next,
  Alert,
} from './ui'

type Amounts = { debitPaise: string; creditPaise: string }
type Balance = Amounts & {
  balanced: boolean
  asOf: string
  driftPaise: string
  accounts: (Amounts & { id: string; balancePaise: string })[]
}
type Control = {
  complete: boolean
  expected: { netPaise: string }
  posted: { netPaise: string }
  differences: number
  unresolvedDeliveries: string
  examples: { paymentId: string; code: string }[]
}
type Journal = Amounts & {
  id: string
  businessKey: string
  kind: string
  paymentId: string | null
  effectiveAt: string
  recordedAt: string
  sourceId: string
  postings: { accountId: string; side: string; amountPaise: string }[]
}
export function Ledger() {
  const [p, set] = useSearchParams()
  const [journal, open] = useState<Journal | null>(null)
  const date = p.get('asOf') ?? '',
    time = Date.parse(date + '+05:30'),
    asOf = Number.isFinite(time) ? new Date(time).toISOString() : undefined
  const paymentId = p.get('paymentId') ?? '',
    account = p.get('account') ?? ''
  const balance = useRead<Balance>(query('/ledger/trial-balance', { asOf }))
  const controls = useRead<Control>(
    query('/ledger/controls', { asOf, paymentId }),
  )
  const entries = useRead<Page<Journal>>(
    query('/ledger/journals', {
      paymentId,
      account,
      asOf,
      cursor: p.get('cursor') ?? '',
    }),
  )
  const b = balance.data,
    c = controls.data
  return (
    <>
      <Head
        name="Ledger"
        hint="Review the trial balance and compare posted amounts with payment evidence."
      />
      {date && !asOf && (
        <Alert text="Invalid cutoff. Showing the latest available data." />
      )}
      <Card name="Account activity">
        <Filters>
          <label>
            As of · IST
            <input name="asOf" type="datetime-local" defaultValue={date} />
          </label>
          <label>
            Account
            <select
              name="account"
              defaultValue={account}
              key={b?.accounts.length}
            >
              <option value="">All accounts</option>
              {b?.accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.id}
                </option>
              ))}
            </select>
          </label>
          <label className="grow">
            Payment ID
            <input
              name="paymentId"
              defaultValue={paymentId}
              placeholder="All payments"
            />
          </label>
        </Filters>
        <State q={entries}>
          {entries.data && (
            <>
              <Table
                columns={[
                  'Journal',
                  'Payment',
                  'Effective · IST',
                  'Debit',
                  'Credit',
                ]}
                rows={entries.data.items.map((j) => [
                  <button className="link" onClick={() => open(j)}>
                    {title(j.kind)} · {short(j.id)}
                  </button>,
                  j.paymentId ? (
                    <Link to={'/payments/' + j.paymentId}>
                      {short(j.paymentId)}
                    </Link>
                  ) : null,
                  when(j.effectiveAt),
                  money(j.debitPaise),
                  money(j.creditPaise),
                ])}
              />
              <Next cursor={entries.data.nextCursor} />
            </>
          )}
        </State>
      </Card>
      <Card
        name={'Posting completeness' + (paymentId ? ' · selected payment' : '')}
        action={c && <Badge value={c.complete ? 'COMPLETE' : 'REVIEW'} />}
      >
        <State q={controls}>
          {c && (
            <>
              <div className="pad summary">
                {Object.entries({
                  'Expected net': money(c.expected.netPaise),
                  'Posted net': money(c.posted.netPaise),
                  Differences: c.differences,
                  'Unresolved deliveries': c.unresolvedDeliveries,
                }).map(([k, v]) => (
                  <div key={k}>
                    <small>{k}</small>
                    <strong>{v}</strong>
                  </div>
                ))}
              </div>
              {c.examples.length > 0 && (
                <Table
                  columns={['Payment', 'Issue']}
                  rows={c.examples.map((x) => [
                    <Link to={'/payments/' + x.paymentId}>{x.paymentId}</Link>,
                    title(x.code),
                  ])}
                />
              )}
            </>
          )}
        </State>
      </Card>
      <Card
        name="Trial balance · all accounts"
        action={b && <Badge value={b.balanced ? 'BALANCED' : 'DRIFT'} />}
      >
        <State q={balance}>
          {b && (
            <>
              <div className="pad">
                <p>
                  {when(b.asOf)} IST · Drift {money(b.driftPaise)}
                </p>
              </div>
              <Table
                columns={['Account', 'Debits', 'Credits', 'Balance']}
                rows={[
                  ...b.accounts.map((a) => [
                    <button
                      className="link"
                      onClick={() => {
                        const next = new URLSearchParams(p)
                        next.delete('cursor')
                        next.delete('paymentId')
                        next.set('account', a.id)
                        set(next)
                        window.scrollTo(0, 0)
                      }}
                    >
                      {a.id}
                    </button>,
                    money(a.debitPaise),
                    money(a.creditPaise),
                    money(a.balancePaise),
                  ]),
                  [
                    <strong>Total</strong>,
                    money(b.debitPaise),
                    money(b.creditPaise),
                    money(b.driftPaise),
                  ],
                ]}
              />
            </>
          )}
        </State>
      </Card>
      {journal && (
        <Dialog
          name={title(journal.kind) + ' journal'}
          close={() => open(null)}
        >
          <Fields
            rows={{
              'Business key': journal.businessKey,
              Journal: journal.id,
              Source: journal.sourceId,
              'Recorded · IST': when(journal.recordedAt),
              Debit: money(journal.debitPaise),
              Credit: money(journal.creditPaise),
            }}
          />
          <Table
            columns={['Account', 'Side', 'Amount']}
            rows={journal.postings.map((a) => [
              a.accountId,
              title(a.side),
              money(a.amountPaise),
            ])}
          />
        </Dialog>
      )}
    </>
  )
}
