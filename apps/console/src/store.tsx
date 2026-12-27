import { TraceView } from './trace'
import { useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ShoppingBag, ArrowUpRight } from 'lucide-react'
import { api, cache, useRead, useSession, message } from './api'
import { money } from './format'
import { Alert, Button, Dialog, State } from './ui'
import type { Payment } from './payments'
import './store.css'

type Product = { sku: string; name: string; detail: string; price: number }
type Line = { sku: string; quantity: number }
type Receipt = {
  confirmation?: string
  paymentId: string
  orderRef: string
  amountPaise: string
  items: Line[]
  method: string
  retriedAs?: string
  retryStarted: boolean
}
type Shop = {
  catalog: Product[]
  receipts: Receipt[]
  remaining: number
  canPay: boolean
}
type Cart = {
  confirmation?: string
  counts: Record<string, number>
  method: string
  key: string
  submitted?: boolean
}
const methods = [
  ['upi', 'UPI'],
  ['card', 'Card'],
  ['decline', 'Declined card'],
]
function empty(): Cart {
  return { counts: {}, method: 'upi', key: crypto.randomUUID() }
}
function restore(storage: string, catalog: Product[]): Cart {
  try {
    const saved: Cart = JSON.parse(sessionStorage.getItem(storage) ?? 'null')
    if (
      saved &&
      (!saved.confirmation || /^(AL|AD|RL|RD)$/.test(saved.confirmation)) &&
      typeof saved.key === 'string' &&
      methods.some(([method]) => method === saved.method) &&
      Object.entries(saved.counts).every(
        ([sku, n]) =>
          catalog.some((p) => p.sku === sku) &&
          Number.isInteger(n) &&
          n >= 0 &&
          n <= 3,
      )
    )
      return saved
  } catch {
    /* Storage may be unavailable in private browsing. */
  }
  return empty()
}

export function Print({ sku }: { sku: string }) {
  return (
    <svg viewBox="0 0 200 260" aria-hidden="true">
      <rect width="200" height="260" fill="#faf2dd" />
      {sku === 'dawn' ? (
        <>
          <circle cx="108" cy="100" r="68" fill="#e95027" />
          <path
            d="M0 135 49 87 105 153 155 113 200 147V260H0Z"
            fill="#bc3a1b"
          />
          <path d="M0 183 84 137 128 164 200 94V260H0Z" fill="#193e39" />
          {Array.from({ length: 13 }, (_, i) => (
            <path
              key={i}
              d={
                'M-8 ' +
                (182 + i * 6) +
                ' Q65 ' +
                (125 + i * 6) +
                ' 122 ' +
                (175 + i * 6) +
                ' T212 ' +
                (161 + i * 6)
              }
              stroke="#efba74"
              fill="none"
            />
          ))}
        </>
      ) : sku === 'tide' ? (
        <>
          <rect width="200" height="260" fill="#153c88" />
          <circle cx="130" cy="64" r="27" fill="#f6ba55" />
          {Array.from({ length: 19 }, (_, i) => (
            <path
              key={i}
              d={
                'M-20 ' +
                (62 + i * 10) +
                ' C54 ' +
                (12 + i * 12) +
                ' 53 ' +
                (190 + i * 5) +
                ' 225 ' +
                (93 + i * 9)
              }
              stroke="#f9eac7"
              strokeWidth={i % 5 === 0 ? 5 : 1.6}
              fill="none"
            />
          ))}
        </>
      ) : (
        <>
          <rect width="200" height="260" fill="#e99a65" />
          <path d="M24 260V105a76 76 0 0 1 152 0V260" fill="#fae7bd" />
          <path d="M51 260V119a49 49 0 0 1 98 0V260" fill="#175047" />
          <circle cx="118" cy="123" r="17" fill="#efd083" />
          {Array.from({ length: 8 }, (_, i) => (
            <path
              key={i}
              d={'M0 ' + (152 + i * 14) + 'h' + (60 + 14 * i) + 'v14H0Z'}
              fill="#b84220"
              stroke="#fab380"
            />
          ))}
        </>
      )}
    </svg>
  )
}

export function Store() {
  const q = useRead<Shop>('/guest/store')
  return <State q={q}>{q.data && <Market shop={q.data} />}</State>
}
function Market({ shop }: { shop: Shop }) {
  const { user, csrfToken } = useSession()
  const storage = 'press:' + user.id
  const [cart, setCart] = useState(() => restore(storage, shop.catalog))
  const [product, view] = useState<Product>()
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const lock = useRef(false)
  const [params, setParams] = useSearchParams()
  const id = params.get('receipt')
  const receipt = shop.receipts.find((r) => r.paymentId === id)
  const status = useRead<Payment & { refunds: { status: string }[] }>(
    receipt ? '/payments/' + receipt.paymentId : '',
    (d) => (d && ['CAPTURED', 'FAILED'].includes(d.status) ? false : 1500),
  )
  const lines = shop.catalog.filter((p) => cart.counts[p.sku] > 0)
  const count = lines.reduce((sum, p) => sum + cart.counts[p.sku], 0)
  const total = lines.reduce((sum, p) => sum + p.price * cart.counts[p.sku], 0)
  function save(next: Cart) {
    setCart(next)
    try {
      sessionStorage.setItem(storage, JSON.stringify(next))
    } catch {
      /* The cart remains usable in memory. */
    }
  }
  function change(sku: string, delta: number) {
    fail('')
    save({
      ...empty(),
      method: cart.method,
      confirmation: cart.confirmation,
      counts: { ...cart.counts, [sku]: (cart.counts[sku] ?? 0) + delta },
    })
  }
  function show(paymentId?: string) {
    fail('')
    setParams(paymentId ? { receipt: paymentId } : {})
    window.scrollTo(0, 0)
  }
  async function pay(retry?: string) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    fail('')
    if (!retry) save({ ...cart, submitted: true })
    try {
      const result = await api<{ paymentId: string }>('/guest/checkout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          'Idempotency-Key': retry ?? cart.key,
        },
        body: JSON.stringify(
          retry
            ? { retry }
            : {
                method: cart.method,
                confirmation: cart.confirmation,
                items: lines.map((p) => ({
                  sku: p.sku,
                  quantity: cart.counts[p.sku],
                })),
              },
        ),
      })
      if (!result) return
      if (!retry) save(empty())
      await cache.invalidateQueries({
        queryKey: ['data', user.id, user.roles, '/guest/store'],
      })
      show(result.paymentId)
    } catch (e) {
      fail(message(e))
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  if (receipt && params.get('view') === 'trace')
    return (
      <State q={status}>
        {status.data && (
          <TraceView payment={status.data} mode={receipt.confirmation} />
        )}
      </State>
    )
  const gate = !shop.canPay
    ? 'Choose Guided or Operations to pay.'
    : !shop.remaining
      ? 'All five payment attempts used.'
      : ''
  return (
    <section className="press">
      <div className="press-title">
        <h1>Fold & Field</h1>
        <span>Print shop · Simulated checkout</span>
        {id ? (
          <Button disabled={busy} onClick={() => show()}>
            Back to shop
          </Button>
        ) : (
          <a className="btn" href="#basket">
            <ShoppingBag size={16} aria-hidden="true" />
            Cart ({count})
          </a>
        )}
      </div>
      {id ? (
        receipt ? (
          <div className="press-slip stack">
            <small>Order {receipt.orderRef}</small>
            <State q={status}>
              {status.data && (
                <>
                  <h2 role="status">
                    {status.data.refunds.some((r) => r.status === 'SUCCEEDED')
                      ? 'Payment refunded'
                      : status.data.status === 'CAPTURED'
                        ? 'Payment received'
                        : status.data.status === 'FAILED'
                          ? 'Payment declined'
                          : 'Confirming payment…'}
                  </h2>
                  {receipt.items.map((item) => (
                    <div className="press-line" key={item.sku}>
                      <span>
                        {shop.catalog.find((p) => p.sku === item.sku)?.name}
                      </span>
                      <span>× {item.quantity}</span>
                    </div>
                  ))}
                  <div className="press-line">
                    <strong>
                      {methods.find(([v]) => v === receipt.method)?.[1]}
                    </strong>
                    <strong>{money(receipt.amountPaise)}</strong>
                  </div>
                  {receipt.retriedAs ? (
                    <Button onClick={() => show(receipt.retriedAs)}>
                      View next attempt
                    </Button>
                  ) : (
                    status.data.status === 'FAILED' &&
                    receipt.method === 'decline' && (
                      <>
                        <p>
                          No funds moved. Retry the same order using simulated
                          UPI.
                        </p>
                        {gate && !(shop.canPay && receipt.retryStarted) ? (
                          <p>{gate}</p>
                        ) : (
                          <Button
                            className="primary"
                            busy={busy}
                            onClick={() => void pay(receipt.paymentId)}
                          >
                            Retry with UPI
                          </Button>
                        )}
                      </>
                    )
                  )}
                  <Alert text={error} />
                  <Link className="btn" to={'?receipt=' + id + '&view=trace'}>
                    Engineering view
                  </Link>
                  <Link
                    className="row"
                    to={'/payments/' + id}
                    state={{ back: '/store?receipt=' + id }}
                  >
                    View in Payments <ArrowUpRight size={16} />
                  </Link>
                  <Link to="/overview?source=mine">My payment activity</Link>
                </>
              )}
            </State>
          </div>
        ) : (
          <p>This receipt is unavailable for this visit.</p>
        )
      ) : (
        <>
          <div className="press-grid">
            <div>
              <h2>Landscape series</h2>
              <div className="press-prints">
                {shop.catalog.map((p) => (
                  <article key={p.sku}>
                    <button
                      className="press-art"
                      aria-label={'Details for ' + p.name}
                      onClick={() => view(p)}
                    >
                      <Print sku={p.sku} />
                    </button>
                    <h3>{p.name}</h3>
                    <span>{money(String(p.price))}</span>
                    <Button
                      disabled={busy || cart.counts[p.sku] >= 3}
                      aria-label={'Add to cart, ' + p.name}
                      onClick={() => change(p.sku, 1)}
                    >
                      Add to cart
                    </Button>
                  </article>
                ))}
              </div>
            </div>
            <section id="basket" tabIndex={-1} className="stack">
              <h2>Order summary</h2>
              {!count && <p>Choose a print to start your order.</p>}
              {lines.map((p) => (
                <div key={p.sku} className="press-line">
                  <span>
                    {p.name}
                    <br />
                    {money(String(p.price * cart.counts[p.sku]))}
                  </span>
                  <div className="row">
                    <Button
                      disabled={busy}
                      aria-label={'Remove one ' + p.name}
                      onClick={() => change(p.sku, -1)}
                    >
                      −
                    </Button>
                    {cart.counts[p.sku]}
                    <Button
                      aria-label={'Add one ' + p.name}
                      disabled={busy || cart.counts[p.sku] >= 3}
                      onClick={() => change(p.sku, 1)}
                    >
                      +
                    </Button>
                  </div>
                </div>
              ))}
              <div className="press-line" aria-live="polite">
                <strong>Total</strong>
                <strong>{money(String(total))}</strong>
              </div>
              <label>
                Test payment method
                <select
                  name="method"
                  value={cart.method}
                  disabled={busy}
                  onChange={(e) => {
                    fail('')
                    save({
                      ...empty(),
                      counts: cart.counts,
                      method: e.target.value,
                      confirmation:
                        e.target.value === 'decline'
                          ? undefined
                          : cart.confirmation,
                    })
                  }}
                >
                  {methods.map(([v, label]) => (
                    <option key={v} value={v}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              {cart.method !== 'decline' && (
                <label>
                  Provider confirmation
                  <select
                    name="confirmation"
                    disabled={busy}
                    value={cart.confirmation ?? ''}
                    onChange={(e) => {
                      fail('')
                      save({
                        ...empty(),
                        counts: cart.counts,
                        method: cart.method,
                        confirmation: e.target.value || undefined,
                      })
                    }}
                  >
                    <option value="">Normal</option>
                    <option value="AL">Lost · accelerated (8 s)</option>
                    <option value="RL">Lost · real time (60 s)</option>
                    <option value="AD">Delayed · accelerated (8 s)</option>
                    <option value="RD">Delayed · real time (60 s)</option>
                  </select>
                </label>
              )}
              {cart.confirmation && (
                <small>
                  Lookup starts after{' '}
                  {cart.confirmation.startsWith('A') ? '8' : '60'} seconds.{' '}
                  {cart.confirmation.endsWith('D')
                    ? 'The original callback arrives later.'
                    : 'The provider skips the callback.'}
                </small>
              )}
              <small>
                No real money moves. {shop.remaining} of 5 attempts left.
              </small>
              {gate && !(shop.canPay && cart.submitted) ? (
                <p>{gate}</p>
              ) : (
                <Button
                  className="primary"
                  disabled={!count}
                  busy={busy}
                  onClick={() => void pay()}
                >
                  {cart.submitted
                    ? 'Retry payment'
                    : 'Pay ' + money(String(total))}
                </Button>
              )}
              <Alert text={error} />
            </section>
          </div>
          {shop.receipts.length > 0 && (
            <section className="press-history">
              <h2>Order history</h2>
              {shop.receipts
                .slice()
                .reverse()
                .map((r) => (
                  <Link
                    key={r.paymentId}
                    className="press-line"
                    to={'?receipt=' + r.paymentId}
                  >
                    <span>
                      {r.orderRef} ·{' '}
                      {methods.find(([v]) => v === r.method)?.[1]}
                    </span>
                    <strong>{money(r.amountPaise)}</strong>
                  </Link>
                ))}
            </section>
          )}
        </>
      )}
      {product && (
        <Dialog name={product.name} close={() => view(undefined)}>
          <div className="pad stack">
            <div className="press-preview">
              <Print sku={product.sku} />
            </div>
            <p>{product.detail}</p>
            <Button
              className="primary"
              disabled={busy || cart.counts[product.sku] >= 3}
              onClick={() => {
                change(product.sku, 1)
                view(undefined)
              }}
            >
              Add to cart · {money(String(product.price))}
            </Button>
          </div>
        </Dialog>
      )}
    </section>
  )
}
