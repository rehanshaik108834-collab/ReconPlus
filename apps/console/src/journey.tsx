import { useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api, cache, message, useRead, useSession } from './api'
import { Alert, Button, Head, State } from './ui'
import { money, short, title } from './format'
import { Print } from './store'
import { TraceView } from './trace'
import type { Payment } from './payments'
import './journey.css'

const actions = {
  checkout: [
    'Checkout',
    'Pay ₹1,200.00 with test UPI',
    'Dispatching the order…',
  ],
  refund: ['Refund', 'Refund ₹0.01', 'Waiting for the refund journal…'],
  settle: [
    'Settlement',
    'Compare statements',
    'Matching the provider report with the bank credit…',
  ],
  correct: [
    'Investigation',
    'Apply corrected report',
    'Checking revision 2 and posting allocations…',
  ],
  verify: [
    'Verification',
    'Rerun reconciliation',
    'Comparing journal references…',
  ],
  done: ['Complete', '', ''],
}
type Step = keyof typeof actions
type Guide = {
  step: Step
  busy?: boolean
  error?: boolean
  expires: boolean
  notice?: string
  paymentId?: string
  orderRef?: string
  day?: string
  elapsed?: number
  amount: string
  journals: {
    id: string
    kind: string
    amount: string
    postings: { accountId: string; side: string; amountPaise: string }[]
  }[]
  held?: {
    caseId: string
    runId: string
    receipt: string
    payoutId: string
    expected: string
    received: string
  }
  corrected?: { runId: string; payoutId: string; net: string; residual: string }
  replay?: string
}
export function useJourney(enabled = true, poll = true) {
  return useRead<Guide>(
    enabled ? '/guest/journey' : '',
    !poll ? false : (d) => (d?.busy ? 1200 : d?.step === 'done' ? false : 6000),
  )
}
export function Journey() {
  const q = useJourney()
  return <State q={q}>{q.data && <Walkthrough guide={q.data} />}</State>
}
function Walkthrough({ guide: g }: { guide: Guide }) {
  const { user, demoRole, csrfToken } = useSession()
  const [params] = useSearchParams()
  const [failure, fail] = useState<{ step: Step; text: string }>()
  const error = failure?.step === g.step && !g.busy ? failure.text : ''
  const [sending, setSending] = useState(false)
  const lock = useRef(false)
  const trace = params.get('view') === 'trace' && !!g.paymentId
  const payment = useRead<Payment>(
    trace ? '/payments/' + g.paymentId : '',
    (d) => (d?.status === 'CAPTURED' ? false : 1500),
  )
  const [label, command, waiting] = actions[g.step]
  const checkout = g.step === 'checkout'
  const allowed =
    demoRole === 'guided' || demoRole === (checkout ? 'operations' : 'finance')
  const position = Object.keys(actions).indexOf(g.step)
  const back = { back: '/journey' }
  const { held, corrected } = g
  async function advance() {
    if (lock.current || g.busy) return
    lock.current = true
    setSending(true)
    fail(undefined)
    try {
      await api('/guest/journey/' + g.step, {
        method: 'POST',
        headers: { 'X-CSRF-Token': csrfToken },
      })
    } catch (e) {
      fail({ step: g.step, text: message(e) })
    } finally {
      await cache.invalidateQueries({ queryKey: ['data', user.id] })
      setSending(false)
      lock.current = false
    }
  }
  if (trace)
    return (
      <State q={payment}>
        {payment.data && <TraceView payment={payment.data} mode="AL" guided />}
      </State>
    )
  return (
    <section className="journey stack">
      <Head name="Follow one payment" hint="Fold & Field · Guided sandbox">
        <Link to="/overview">Leave guide</Link>
      </Head>
      <ol className="journey-track" aria-label="Journey progress">
        {Object.entries(actions).map(([key, [name]], i) => (
          <li
            key={key}
            aria-current={key === g.step ? 'step' : undefined}
            className={i < position ? 'passed' : ''}
          >
            {i < position ? '✓' : i + 1} {name}
          </li>
        ))}
      </ol>
      <div className="journey-layout">
        <section className="journey-task stack">
          <div role="status" className="stack">
            <small>
              {label} · {position + 1} of 6
            </small>
            <h2>
              {checkout
                ? g.busy
                  ? 'Confirming payment…'
                  : 'First Light'
                : g.step === 'refund'
                  ? 'Payment recovered'
                  : g.step === 'settle'
                    ? 'One paisa returned'
                    : g.step === 'correct'
                      ? 'Payout held'
                      : g.step === 'verify'
                        ? 'Payout reconciled'
                        : 'No extra postings'}
            </h2>
            {checkout && (
              <div className="journey-item">
                <Print sku="dawn" />
                <div>
                  <strong>First Light · A3</strong>
                  <p>One print · {money(g.amount)}</p>
                </div>
              </div>
            )}
            <p>
              {checkout
                ? 'The mock provider will skip its confirmation. After 8 seconds, ReconPlus can check the original charge. No real money moves.'
                : g.step === 'refund'
                  ? 'The provider lookup confirmed the original charge. Return one paisa as a price adjustment and follow it into the ledger.'
                  : g.step === 'settle'
                    ? 'The bank has included the refund. Compare its credit with a simulated provider report that omits the refund.'
                    : g.step === 'correct'
                      ? 'The provider reported one paisa more than the bank paid. Inspect the case, then submit a second report that includes the refund. The bank credit stays unchanged.'
                      : g.step === 'verify'
                        ? 'The corrected report matches the bank credit. Both the sale and refund have cleared. Run the same comparison again to check for duplicate postings.'
                        : 'The same receipt and allocation journals survived the rerun. The original discrepancy remains visible in the first run.'}
            </p>
            {g.elapsed != null && (
              <p>
                Lookup recorded {(g.elapsed / 1000).toFixed(2)} s after dispatch
                · Accelerated
              </p>
            )}
            {g.busy && <p>{g.notice || waiting}</p>}
          </div>
          <Alert
            text={
              error ||
              (g.error
                ? 'This step could not finish. Retry the same step to resume safely.'
                : '')
            }
          />
          {g.step === 'done' ? (
            <Link className="btn primary" to="/overview?source=mine">
              View my activity
            </Link>
          ) : checkout && g.expires && !g.orderRef ? (
            <p>Too little time remains. Start a new visit to try the guide.</p>
          ) : !allowed ? (
            <p>
              Choose Guided or {checkout ? 'Operations' : 'Finance'} in the role
              menu to continue.
            </p>
          ) : (
            <Button
              className="primary"
              busy={sending || g.busy}
              pending="Working…"
              onClick={() => void advance()}
            >
              {g.error ? 'Retry step' : command}
            </Button>
          )}
          {g.paymentId && (
            <div className="row">
              <Link to="?view=trace">Engineering view</Link>
              <Link state={back} to={'/payments/' + g.paymentId}>
                View payment
              </Link>
            </div>
          )}
          {g.orderRef && <small>Order {g.orderRef}</small>}
        </section>
        <div className="stack">
          {held && (
            <section className="journey-proof stack">
              <h2>Settlement evidence</h2>
              <small>Reserved demo date · {g.day} · UPI</small>
              <div className="press-line">
                <span>Provider · revision 1</span>
                <strong>{money(held.expected)}</strong>
              </div>
              <div className="press-line">
                <span>Bank credit</span>
                <strong>{money(held.received)}</strong>
              </div>
              <div className="press-line">
                <span>Original difference</span>
                <strong>
                  {money(String(BigInt(held.received) - BigInt(held.expected)))}
                </strong>
              </div>
              {corrected && (
                <>
                  <div className="press-line">
                    <span>Provider · revision 2</span>
                    <strong>{money(corrected.net)}</strong>
                  </div>
                  <div className="press-line">
                    <span>Remaining difference</span>
                    <strong>{money(corrected.residual)}</strong>
                  </div>
                </>
              )}
              <div className="row">
                <Link state={back} to={'/exceptions/' + held.caseId}>
                  {corrected ? 'Resolved case' : 'Inspect case'}
                </Link>
                <Link state={back} to={'/reconciliation/runs/' + held.runId}>
                  Held run
                </Link>
                <Link
                  state={back}
                  to={'/reconciliation/payouts/' + (corrected ?? held).payoutId}
                >
                  Inspect payout
                </Link>
                {corrected && (
                  <Link
                    state={back}
                    to={'/reconciliation/runs/' + corrected.runId}
                  >
                    Corrected run
                  </Link>
                )}
                {g.replay && (
                  <Link state={back} to={'/reconciliation/runs/' + g.replay}>
                    Verified rerun
                  </Link>
                )}
              </div>
              <small>Bank receipt {held.receipt}</small>
            </section>
          )}
          <section className="journey-books stack">
            <h2>Order ledger</h2>
            {!g.journals.length ? (
              <p>
                Capture, fee and refund entries will appear here as they post.
                Expand a journal to compare debits and credits.
              </p>
            ) : (
              <p>
                Each amount is the value on one side of a balanced journal. Bank
                receipts are recorded separately.
              </p>
            )}
            {g.journals.map((j) => (
              <details key={j.id}>
                <summary>
                  {title(j.kind)} · {money(j.amount)} · {short(j.id)}
                </summary>
                <small>{j.id}</small>
                {j.postings.map((p, i) => (
                  <div className="press-line" key={i}>
                    <span>
                      {title(p.accountId)} · {title(p.side)}
                    </span>
                    <strong>{money(p.amountPaise)}</strong>
                  </div>
                ))}
              </details>
            ))}
          </section>
          <p>
            Explore any page and return to the guide during this visit.
            Resetting the sandbox clears this order and its evidence.
          </p>
        </div>
      </div>
    </section>
  )
}
