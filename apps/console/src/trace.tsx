import { useRef, type MouseEvent } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useRead, type Page } from './api'
import { gateway, money, title } from './format'
import { Fields, Head, State } from './ui'
import type { Payment } from './payments'
import './trace.css'

type Entry = {
  id: string
  kind: string
  outcome: string
  occurredAt: string
  subject: string
}
type Trace = Page<Entry> & {
  journals:
    | {
        journalId: string
        kind: string
        recordedAt: string
        sourceId: string
      }[]
    | null
  journalsTruncated: boolean
}
const clock = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  fractionalSecondDigits: 3,
  hour12: false,
})
const names: Record<string, string> = {
  PAYMENT: 'Payment',
  WEBHOOK: 'Signed callback',
  LOOKUP: 'Provider lookup',
  REFUND: 'Refund',
  JOURNAL: 'Ledger',
}
function describe(e: Entry) {
  switch (e.kind) {
    case 'LOOKUP':
      return e.outcome === 'APPLIED'
        ? 'The payment worker verified the original charge by asking the provider for its status. No new charge was requested.'
        : 'The worker checked the original charge. An unavailable provider leaves the payment pending for a later check.'
    case 'WEBHOOK':
      return e.outcome === 'ALREADY_APPLIED'
        ? 'The signed callback arrived after confirmation. The original result stands.'
        : 'Webhook intake verified the signature. The payment service recorded this verdict.'
    case 'JOURNAL':
      return 'The ledger recorded this journal against the payment. Its source links the posting to the financial event.'
    case 'REFUND':
      return 'This is a separate return of funds against the captured payment.'
    default:
      return e.outcome === 'PENDING'
        ? 'Dispatch started. Wait for verified evidence before assuming the payment succeeded.'
        : e.outcome === 'CAPTURED'
          ? 'The payment service confirmed the charge. Ledger posting follows asynchronously.'
          : e.outcome === 'FAILED'
            ? 'The attempt was declined. The customer can retry from the receipt.'
            : 'Checkout created a payment attempt for this order.'
  }
}
export function TraceView({
  payment,
  mode,
  guided = false,
}: {
  guided?: boolean
  payment: Payment
  mode?: string
}) {
  const panel = useRef<HTMLElement>(null)
  function inspect(event: MouseEvent<HTMLAnchorElement>) {
    if (
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey ||
      event.button !== 0 ||
      !window.matchMedia('(max-width:68rem)').matches
    )
      return
    panel.current?.focus({ preventScroll: true })
    panel.current?.scrollIntoView({ block: 'start' })
  }
  const id = payment.paymentId
  const [params] = useSearchParams()
  const receipt = guided ? '/journey' : '/store?receipt=' + id
  const q = useRead<Trace>('/payments/' + id + '/timeline', 2500)
  const data = q.data
  const stamp = (value: string) => value.replace(/Z$/, '').padEnd(26, '0')
  const entries: Entry[] = [
    ...(data?.items ?? []),
    ...(data?.journals ?? []).map((j) => ({
      kind: 'JOURNAL',
      id: j.journalId,
      subject: j.sourceId,
      occurredAt: j.recordedAt,
      outcome: j.kind,
    })),
  ].sort((a, b) => stamp(a.occurredAt).localeCompare(stamp(b.occurredAt)))
  const selected =
    entries.find((e) => e.id === params.get('event')) ?? entries.at(-1)
  const href = (e: Entry) =>
    receipt + (guided ? '?' : '&') + 'view=trace&event=' + e.id
  const latest = (kind: string, outcome?: string) =>
    entries
      .filter(
        (e) =>
          e.kind === kind &&
          (!outcome || e.outcome === outcome) &&
          (kind !== 'WEBHOOK' || e.subject === id),
      )
      .at(-1)
  const callback = latest('WEBHOOK'),
    lookup = latest('LOOKUP'),
    posted = latest('JOURNAL', 'CAPTURE')
  const lost = mode?.endsWith('L')

  const status = latest('PAYMENT')?.outcome ?? payment.status
  const failed = status === 'FAILED'
  const pending = !failed && status !== 'CAPTURED'
  function node(label: string, event?: Entry, empty = 'Waiting') {
    const content = (
      <>
        <strong>{label}</strong>
        <small>
          {event
            ? label === 'Dispatch'
              ? 'Started'
              : title(event.outcome)
            : empty}
        </small>
      </>
    )
    return event ? (
      <Link
        to={href(event)}
        preventScrollReset
        onClick={inspect}
        aria-current={selected === event ? 'true' : undefined}
      >
        {content}
      </Link>
    ) : (
      <div>{content}</div>
    )
  }
  return (
    <section className="trace stack">
      <Head back={receipt} name="Engineering view" hint={payment.orderRef}>
        <Link
          state={guided ? { back: '/journey?view=trace' } : undefined}
          to={'/payments/' + id}
        >
          View in Payments
        </Link>
      </Head>
      <div className="press-line">
        <strong>
          {gateway(payment.gateway)} · {money(payment.amountPaise)}
        </strong>
        <span role="status">
          {title(status)} ·{' '}
          {mode
            ? mode.startsWith('A')
              ? 'Accelerated · lookup after 8 s'
              : 'Real time · lookup after 60 s'
            : 'Standard delivery'}
        </span>
      </div>
      <State q={q}>
        {data && (
          <>
            <p>
              {mode
                ? (lost
                    ? 'This test drops the provider callback.'
                    : 'This test delays the provider callback by ' +
                      (mode.startsWith('A') ? '20' : '85') +
                      ' seconds.') +
                  ' The worker checks the original charge if it is still pending.'
                : 'The provider sends a signed confirmation to webhook intake.'}{' '}
              {pending
                ? 'Wait for confirmation before paying again.'
                : lookup?.outcome === 'APPLIED'
                  ? 'The provider lookup confirmed this payment.'
                  : ''}
            </p>
            <div
              className="route-map"
              role="group"
              aria-label="Payment service diagram"
            >
              {node('Checkout', latest('PAYMENT', 'CREATED'))}
              {node('Dispatch', latest('PAYMENT', 'PENDING'))}
              <div className="route-fork">
                {node(
                  'Webhook intake',
                  callback,
                  lost
                    ? 'Dropped by test'
                    : mode
                      ? 'Delayed'
                      : 'Awaiting callback',
                )}
                {node(
                  'Provider lookup',
                  lookup,
                  pending ? 'On standby' : 'Unused',
                )}
              </div>
              {node(
                'Payments',
                latest('PAYMENT', 'CAPTURED') ?? latest('PAYMENT', 'FAILED'),
                'Awaiting result',
              )}
              {node(
                'Ledger',
                posted,
                !data.journals
                  ? 'Unavailable'
                  : failed
                    ? 'No capture'
                    : 'Awaiting posting',
              )}
            </div>
            {(!data.journals || data.journalsTruncated || data.nextCursor) && (
              <p role="status">
                Partial history. Open Payments for more records or refresh to
                retry missing evidence.
              </p>
            )}
            <div className="trace-body">
              <div>
                <h2>Event timeline · IST</h2>
                {!entries.length && (
                  <p>Waiting for the first recorded event…</p>
                )}
                <ol>
                  {entries.map((e) => (
                    <li key={e.id}>
                      <Link
                        preventScrollReset
                        onClick={inspect}
                        to={href(e)}
                        aria-current={e === selected ? 'true' : undefined}
                      >
                        <time dateTime={e.occurredAt}>
                          {clock.format(new Date(e.occurredAt))}
                        </time>
                        <span>{names[e.kind]}</span>
                        <strong>{title(e.outcome)}</strong>
                      </Link>
                    </li>
                  ))}
                </ol>
              </div>
              <section
                ref={panel}
                tabIndex={-1}
                aria-label="Selected event"
                className="inspector"
                aria-live="polite"
              >
                <h2>Event inspector</h2>
                {selected && (
                  <>
                    <p>{describe(selected)}</p>
                    <Fields
                      rows={{
                        Source: names[selected.kind],
                        Result: title(selected.outcome),
                        Recorded:
                          new Date(selected.occurredAt).toLocaleDateString(
                            'en-IN',
                            { timeZone: 'Asia/Kolkata', dateStyle: 'medium' },
                          ) +
                          ' · ' +
                          clock.format(new Date(selected.occurredAt)) +
                          ' IST',
                        [selected.kind === 'JOURNAL'
                          ? 'Journal ID'
                          : 'Event ID']: selected.id,
                        ...(selected.subject === id
                          ? {}
                          : {
                              [selected.kind === 'JOURNAL'
                                ? 'Source ID'
                                : 'Subject ID']: selected.subject,
                            }),
                        'Payment ID': id,
                      }}
                    />
                  </>
                )}
              </section>
            </div>
          </>
        )}
      </State>
    </section>
  )
}
