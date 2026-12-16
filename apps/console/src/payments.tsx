import { useState } from 'react'
import { Link, useParams, useSearchParams, useLocation } from 'react-router-dom'
import { ArrowUpRight, Undo2, Search } from 'lucide-react'
import { query, useRead, useCommand, useRights, type Page } from './api'
import {
  money,
  paise,
  short,
  start,
  title,
  when,
  gateway,
  resource,
} from './format'
import {
  Head,
  Card,
  Table,
  Fields,
  Badge,
  Next,
  Filters,
  Select,
  Provider,
  Dialog,
  Note,
  State,
  Confirm,
  Alert,
} from './ui'

export type Payment = {
  paymentId: string
  orderRef: string
  providerId: string | null
  gateway: string
  status: string
  createdAt: string
  amountPaise: string
  reviewReason: string | null
}
type Refund = {
  refundId: string
  refundRef: string
  status: string
  amountPaise: string
  providerId: string | null
}
type Settlement = {
  movementId: string
  kind: string
  payoutId: string | null
  status: string
  netPaise: string | null
  bankId: string | null
}
type Detail = Payment & {
  refundablePaise: string
  refunds: Refund[]
  settlements: { items: Settlement[]; truncated: boolean } | null
  etag: string
}
type Timeline = Page<{
  kind: string
  outcome: string
  occurredAt: string
  id: string
  subject: string
}> & {
  journals: { journalId: string; kind: string; effectiveAt: string }[] | null
  journalsTruncated: boolean
}
export function PaymentRows({ items }: { items: Payment[] }) {
  const here = useLocation()
  return (
    <Table
      columns={[
        'Order reference',
        'Gateway',
        'Amount',
        'Status',
        'Created · IST',
        'Details',
      ]}
      empty="No payments in this selection"
      rows={items.map((i) => {
        const to = '/payments/' + i.paymentId,
          state = { back: here.pathname + here.search }
        return [
          <Link to={to} state={state}>
            {i.orderRef}
          </Link>,
          <span className="channel">
            <b className={i.gateway}>{gateway(i.gateway)[0]}</b>
            {gateway(i.gateway)}
          </span>,
          <strong>{money(i.amountPaise)}</strong>,
          <>
            <Badge value={i.status} />
            {i.reviewReason && <Badge value="REVIEW" />}
          </>,
          when(i.createdAt),
          <Link
            className="icon"
            state={state}
            aria-label={'Inspect ' + i.orderRef}
            to={to}
          >
            <ArrowUpRight />
          </Link>,
        ]
      })}
    />
  )
}
export function Payments() {
  const [p] = useSearchParams()
  const q = useRead<Page<Payment>>(
    query('/payments', {
      search: p.get('search') ?? '',
      gateway: p.get('gateway') ?? '',
      status: p.get('status') ?? '',
      cursor: p.get('cursor') ?? '',
      from: start(p.get('from') ?? ''),
      to: start(p.get('to') ?? '', 1),
    }),
  )
  return (
    <>
      <Head
        name="Payments"
        hint="Search payment attempts and review provider confirmations."
      />
      <Card name="Payment activity">
        <Filters>
          <span className="inside grow">
            <Search />
            <input
              name="search"
              aria-label="Exact order, payment or provider ID"
              placeholder="Order, payment or provider ID"
              defaultValue={p.get('search') ?? ''}
            />
          </span>
          <Provider />
          <Select
            values={['CAPTURED', 'PENDING', 'FAILED', 'CREATED', 'OPEN']}
          />
          <input
            type="date"
            aria-label="From date"
            name="from"
            defaultValue={p.get('from') ?? ''}
          />
          <input
            type="date"
            aria-label="Through date"
            name="to"
            defaultValue={p.get('to') ?? ''}
          />
        </Filters>
        <State q={q}>
          {q.data && (
            <>
              <PaymentRows items={q.data.items} />
              <Next cursor={q.data.nextCursor} />
            </>
          )}
        </State>
      </Card>
    </>
  )
}
function RefundForm({
  payment,
  close,
  finish,
}: {
  payment: Detail
  close: () => void
  finish: (id: string) => void
}) {
  const [amount, set] = useState(''),
    [review, preview] = useState<{
      refundRef: string
      amountPaise: string
      reason: string
    } | null>(null)
  const cmd = useCommand(),
    value = paise(amount),
    valid = value > 0n && value <= BigInt(payment.refundablePaise)
  return (
    <Dialog
      name={review ? 'Confirm refund' : 'Issue refund'}
      close={close}
      busy={cmd.busy}
    >
      <div className="stack">
        <Fields
          rows={{
            Order: payment.orderRef,
            'Available to refund': money(payment.refundablePaise),
          }}
        />
        <form
          className="stack"
          hidden={!!review}
          onSubmit={(e) => {
            e.preventDefault()
            const f = new FormData(e.currentTarget)
            if (valid)
              preview({
                refundRef: String(f.get('reference')),
                amountPaise: String(value),
                reason: String(f.get('reason')).trim(),
              })
          }}
        >
          <label>
            Amount in rupees
            <input
              inputMode="decimal"
              placeholder="0.00"
              required
              value={amount}
              onChange={(e) => set(e.target.value)}
            />
          </label>
          {amount && !valid && (
            <Alert text="Enter a positive amount within the available balance, with at most two decimal places." />
          )}
          <label>
            Refund reference
            <input
              required
              name="reference"
              maxLength={64}
              pattern={'[A-Za-z0-9._:\\-]+'}
              defaultValue={'RF-' + crypto.randomUUID().slice(0, 12)}
            />
          </label>
          <Note />
          <button className="primary" disabled={!valid}>
            Review refund
          </button>
        </form>
        {review && (
          <>
            <Fields
              rows={{
                Reference: review.refundRef,
                Reason: review.reason,
                Refund: money(review.amountPaise),
                'Remaining after reservation': money(
                  String(
                    BigInt(payment.refundablePaise) -
                      BigInt(review.amountPaise),
                  ),
                ),
              }}
            />
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault()
                void cmd.submit<{ refundId: string }>(
                  '/payments/' + payment.paymentId + '/refunds',
                  review,
                  (d) => finish(d.refundId),
                  payment.etag,
                )
              }}
            >
              <Confirm
                {...cmd}
                label={'Confirm refund of ' + money(review.amountPaise)}
              />
              <button
                type="button"
                disabled={cmd.busy}
                onClick={() => preview(null)}
              >
                Edit
              </button>
            </form>
          </>
        )}
      </div>
    </Dialog>
  )
}
function RefundHistory({ id, close }: { id: string; close: () => void }) {
  const q = useRead<
      Refund & { reason: string; history: { to: string; occurredAt: string }[] }
    >('/refunds/' + resource(id), 5000),
    r = q.data
  return (
    <Dialog name="Refund history" close={close}>
      <State q={q}>
        {r && (
          <>
            <Fields
              rows={{
                Reference: r.refundRef,
                Amount: money(r.amountPaise),
                Status: <Badge value={r.status} />,
                Reason: r.reason,
                Provider: r.providerId,
              }}
            />
            <Table
              columns={['State', 'Time · IST']}
              rows={r.history.map((i) => [title(i.to), when(i.occurredAt)])}
            />
          </>
        )}
      </State>
    </Dialog>
  )
}
export function PaymentDetail() {
  const id = resource(useParams().id),
    [p] = useSearchParams(),
    { finance } = useRights(),
    location = useLocation()
  const path = '/payments/' + id
  const q = useRead<Detail>(path, 15000),
    d = q.data
  const events = useRead<Timeline>(
    query(path + '/timeline', { cursor: p.get('cursor') ?? '' }),
    15000,
  )
  const [refund, set] = useState<Detail | null>(null),
    [receipt, view] = useState(''),
    [evidence, inspect] = useState<unknown>(null)
  return (
    <State q={q}>
      {d && (
        <>
          <Head
            name={d.orderRef}
            hint={gateway(d.gateway) + ' · ' + when(d.createdAt) + ' IST'}
            back={location.state?.back ?? '/payments'}
          >
            <Badge value={d.status} />
            {finance && BigInt(d.refundablePaise) > 0n && (
              <button className="primary" onClick={() => set(d)}>
                <Undo2 />
                Issue refund
              </button>
            )}
          </Head>
          {d.reviewReason && <Alert text={title(d.reviewReason)} />}
          <div className="pair">
            <Card name="Payment details">
              <div className="pad">
                <Fields
                  rows={{
                    Amount: money(d.amountPaise),
                    Refundable: money(d.refundablePaise),
                    'Payment ID': id,
                    'Provider ID': d.providerId,
                  }}
                />
              </div>
            </Card>
            <Card name="Settlement">
              {d.settlements ? (
                <>
                  <Table
                    columns={['Movement', 'Net', 'State', 'Proof']}
                    rows={d.settlements.items.map((i) => [
                      title(i.kind),
                      money(i.netPaise),
                      <Badge value={i.status} />,
                      i.payoutId ? (
                        <Link to={'/reconciliation/payouts/' + i.payoutId}>
                          Payout
                        </Link>
                      ) : null,
                    ])}
                  />
                  {d.settlements.truncated && (
                    <p>Showing 100 latest movements</p>
                  )}
                </>
              ) : (
                <Alert text="Settlement service unavailable" />
              )}
            </Card>
          </div>
          <Card name="Refunds">
            <Table
              columns={['Reference', 'Amount', 'Status', 'Provider ID']}
              rows={d.refunds.map((r) => [
                <button className="link" onClick={() => view(r.refundId)}>
                  {r.refundRef}
                </button>,
                money(r.amountPaise),
                <Badge value={r.status} />,
                r.providerId,
              ])}
              empty="No refunds requested"
            />
          </Card>
          <div className="pair">
            <Card name="Timeline">
              <State q={events}>
                {events.data && (
                  <>
                    <ol className="timeline">
                      {events.data.items.map((i) => (
                        <li key={i.kind + i.id}>
                          <div>
                            <strong>
                              {title(i.kind)} · {title(i.outcome)}
                            </strong>
                            <p>{when(i.occurredAt)} IST</p>
                          </div>
                          <button className="link" onClick={() => inspect(i)}>
                            Evidence
                          </button>
                        </li>
                      ))}
                    </ol>
                    <Next cursor={events.data.nextCursor} />
                  </>
                )}
              </State>
            </Card>
            <Card
              name="Journal references"
              action={
                finance && (
                  <Link to={'/ledger?paymentId=' + id}>Account activity →</Link>
                )
              }
            >
              <State q={events}>
                {events.data?.journals ? (
                  <>
                    <Table
                      columns={['Kind', 'Journal ID', 'Effective · IST']}
                      rows={events.data.journals.map((j) => [
                        title(j.kind),
                        <button className="link" onClick={() => inspect(j)}>
                          {short(j.journalId)}
                        </button>,
                        when(j.effectiveAt),
                      ])}
                    />
                    {events.data.journalsTruncated && (
                      <p>Showing the latest 100 journals</p>
                    )}
                  </>
                ) : (
                  <Alert text="Ledger unavailable" />
                )}
              </State>
            </Card>
          </div>
          {refund && (
            <RefundForm
              payment={refund}
              close={() => set(null)}
              finish={(v) => {
                set(null)
                view(v)
              }}
            />
          )}
          {receipt && <RefundHistory id={receipt} close={() => view('')} />}
          {!!evidence && (
            <Dialog name="Evidence" close={() => inspect(null)}>
              <pre>{JSON.stringify(evidence, null, 2)}</pre>
            </Dialog>
          )}
        </>
      )}
    </State>
  )
}
