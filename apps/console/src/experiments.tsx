import { useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api, cache, message, useRead, useSession } from './api'
import { Head, State, Alert, Button } from './ui'
import { gateway, title } from './format'
import './experiments.css'

const base = {
  count: 3,
  gateway: 'MOCK_RAZORPAY',
  seed: 42,
  decline: 0,
  drop: 0,
  copies: 0,
  delay: 0,
  reorder: false,
}
type Settings = typeof base
const presets: Record<string, Partial<Settings>> = {
  'Normal processing': {},
  'Decline all': { decline: 100 },
  'Duplicate callbacks': { copies: 2 },
  'Lost callbacks': { drop: 100 },
  'Delayed callbacks': { delay: 12 },
  'Out of order': { reorder: true },
  'Mixed failures': { decline: 35, drop: 25, reorder: true, copies: 1 },
}
type Run = {
  id: string
  input: Settings
  state: string
  complete: boolean
  posted: number
  stale: boolean
  items: { paymentId: string; status: string; recovered: boolean }[]
}
type History = { remaining: number; canRun: boolean; runs: Run[] }
type Submission = { id: string; input: Settings }
const path = '/guest/experiments'
const numbers = [
  ['decline', 'Decline (%)', 100],
  ['drop', 'Lost callbacks (%)', 100],
  ['delay', 'Delay (seconds)', 90],
  ['copies', 'Extra copies', 3],
  ['seed', 'Random seed', 4294967295],
] as const
function name(input: Settings) {
  return (
    Object.keys(presets).find((p) => {
      const values = { ...base, ...presets[p] }
      return (
        values.reorder === input.reorder &&
        numbers.every(([key]) => key === 'seed' || values[key] === input[key])
      )
    }) ?? 'Custom'
  )
}
function metrics(run: Run) {
  const captured = run.items.filter((i) => i.status === 'CAPTURED').length
  const declined = run.items.filter((i) => i.status === 'FAILED').length
  return {
    captured,
    declined,
    done: captured + declined,
    recovered: run.items.filter((i) => i.recovered).length,
  }
}
function accounting(run: Run) {
  const { captured } = metrics(run)
  if (run.stale) return 'Update unavailable'
  if (!captured)
    return run.complete ? 'No capture required' : 'Awaiting captures'
  return run.posted + ' of ' + captured + ' posted'
}
function Compare({
  left,
  right,
  index,
}: {
  left: Run
  right: Run
  index: (r: Run) => number
}) {
  const rows = (r: Run) => {
    const m = metrics(r),
      i = r.input
    return {
      Provider: gateway(i.gateway),
      Payments: i.count,
      Seed: i.seed,
      'Decline chance': i.decline + '%',
      'Loss chance': i.drop + '%',
      Delay: i.delay + ' s',
      'Extra copies': i.copies,
      Reordering: i.reorder ? 'On' : 'Off',
      Captured: m.captured,
      Declined: m.declined,
      Unfinished: i.count - m.done,
      Recovered: m.recovered,
      Ledger: accounting(r),
    }
  }
  const a = rows(left),
    b = rows(right)
  return (
    <table className="lab-compare">
      <caption>Settings & outcomes</caption>
      <thead>
        <tr>
          <th scope="col">Measure</th>
          <th scope="col">Run {index(left)}</th>
          <th scope="col">Run {index(right)}</th>
        </tr>
      </thead>
      <tbody>
        {(Object.keys(a) as (keyof typeof a)[]).map((k) => (
          <tr key={k} className={a[k] !== b[k] ? 'diff' : ''}>
            <th scope="row">{k}</th>
            <td>{a[k]}</td>
            <td>{b[k]}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
function Results({ run, back }: { run: Run; back: string }) {
  const m = metrics(run)
  return (
    <div className="lab-results stack">
      <div role="status" className="stack">
        <div className="lab-line">
          <strong>
            {run.state !== 'Finished' && run.state + ' · '}
            {m.done} of {run.input.count} finished
          </strong>
          <span>{accounting(run)}</span>
        </div>
        <progress
          aria-label="Finished payments"
          max={run.input.count}
          value={m.done}
        />
        {run.stale ? (
          <p>Showing the last available results. Retrying automatically…</p>
        ) : run.state === 'Finished' && !run.complete ? (
          <p>Payments finished. The ledger is still posting captures.</p>
        ) : !run.complete && run.input.drop > 0 ? (
          <p>
            Missing confirmations become eligible for lookup after 60 seconds.
          </p>
        ) : null}
      </div>
      <div className="lab-totals">
        {Object.entries({
          Captured: m.captured,
          Declined: m.declined,
          Unfinished: run.input.count - m.done,
          Recovered: m.recovered,
        }).map(([label, value]) => (
          <div key={label}>
            {label}
            <strong>{value}</strong>
          </div>
        ))}
      </div>
      {run.items.length > 0 && (
        <ol>
          {run.items.map((i, n) => (
            <li key={i.paymentId}>
              <Link
                className="lab-line"
                to={'/payments/' + i.paymentId}
                state={{ back }}
              >
                <span>
                  Payment {n + 1} · {i.paymentId.slice(0, 8)}
                </span>
                <strong>
                  {title(i.status)}
                  {i.recovered ? ' · Recovered' : ''} ↗
                </strong>
              </Link>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}
export function Experiments() {
  const { csrfToken, user } = useSession()
  const [params, set] = useSearchParams()
  const q = useRead<History>(path, (data) =>
    data?.runs.some((r) => !r.complete && r.state !== 'Retry required')
      ? 2500
      : false,
  )
  const [input, update] = useState(base)
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const historyRef = useRef<HTMLElement>(null)
  function showHistory() {
    historyRef.current?.focus({ preventScroll: true })
    historyRef.current?.scrollIntoView()
  }
  const lock = useRef(false)
  const pending = useRef<Submission | null>(null)
  const data = q.data,
    runs = data?.runs ?? []
  const index = (run: Run) => runs.indexOf(run) + 1
  const active = runs.find((r) => r.id === params.get('run')) ?? runs.at(-1)
  const other = runs.find((r) => r.id === params.get('compare') && r !== active)
  const back = '/experiments?' + params.toString()
  function edit(patch: Partial<Settings>) {
    update({ ...input, ...patch })
    pending.current = null
    fail('')
  }
  async function start(retry?: Submission) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    fail('')
    const attempt = retry ??
      pending.current ?? { id: crypto.randomUUID(), input }
    if (retry) update(retry.input)
    pending.current = attempt
    try {
      const result = await api<{ id: string }>(path, {
        method: 'POST',
        headers: {
          'Idempotency-Key': attempt.id,
          'X-CSRF-Token': csrfToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(attempt.input),
      })
      if (!result) return
      pending.current = null
      set({ run: result.id })
    } catch (e) {
      fail(message(e))
    } finally {
      await cache.invalidateQueries({ queryKey: ['data', user.id] })
      lock.current = false
      setBusy(false)
      if (!pending.current && window.matchMedia('(max-width:70rem)').matches) {
        showHistory()
      }
    }
  }
  return (
    <section className="lab stack">
      <Head
        name="Chaos simulator"
        hint="Run synthetic payments and check what reaches the ledger."
      >
        <Link to="/overview?source=simulator">Simulator overview</Link>
        <Link to="/payments?source=simulator">All simulator payments</Link>
      </Head>
      <State q={q}>
        {data && (
          <div className="lab-layout">
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault()
                void start()
              }}
            >
              <div className="lab-line">
                <h2>New experiment</h2>
                <span>{data.remaining} of 5 left</span>
              </div>
              {active && (
                <button
                  type="button"
                  className="lab-jump"
                  onClick={showHistory}
                >
                  View run history
                </button>
              )}
              <fieldset className="stack" disabled={busy || !data.canRun}>
                <label>
                  Preset
                  <select
                    name="preset"
                    value={name(input)}
                    onChange={(e) =>
                      edit({
                        ...base,
                        ...presets[e.target.value],
                        gateway: input.gateway,
                        count: input.count,
                        seed: input.seed,
                      })
                    }
                  >
                    {Object.keys(presets).map((p) => (
                      <option key={p}>{p}</option>
                    ))}
                    <option disabled>Custom</option>
                  </select>
                </label>
                <div className="lab-pair">
                  <label>
                    Provider
                    <select
                      name="gateway"
                      value={input.gateway}
                      onChange={(e) => edit({ gateway: e.target.value })}
                    >
                      <option value="MOCK_RAZORPAY">Razorpay</option>
                      <option value="MOCK_STRIPE">Stripe</option>
                    </select>
                  </label>
                  <label>
                    Payments
                    <select
                      name="count"
                      value={input.count}
                      onChange={(e) => edit({ count: Number(e.target.value) })}
                    >
                      {[1, 2, 3].map((n) => (
                        <option key={n}>{n}</option>
                      ))}
                    </select>
                  </label>
                </div>
                <div className="lab-numbers">
                  {numbers.map(([key, label, max]) => (
                    <label key={key}>
                      {label}
                      <input
                        required
                        name={key}
                        type="number"
                        inputMode="numeric"
                        min="0"
                        max={max}
                        step="1"
                        value={Number.isNaN(input[key]) ? '' : input[key]}
                        onChange={(e) =>
                          edit({ [key]: e.target.valueAsNumber })
                        }
                      />
                    </label>
                  ))}
                </div>
                <label className="lab-check">
                  <input
                    type="checkbox"
                    name="reorder"
                    checked={input.reorder}
                    onChange={(e) => edit({ reorder: e.target.checked })}
                  />{' '}
                  Send a late pending event
                </label>
              </fieldset>
              <p>
                Percentages apply to each payment. Reuse a seed and provider to
                repeat the same random draws.
              </p>
              <Alert text={error} />
              {!data.canRun ? (
                <p>Choose Guided or Operations to run experiments.</p>
              ) : data.remaining || pending.current ? (
                <Button
                  className="primary"
                  type="submit"
                  busy={busy}
                  pending="Starting…"
                >
                  {pending.current && error
                    ? 'Retry experiment'
                    : 'Run experiment'}
                </Button>
              ) : (
                <p>All five experiments used for this visit.</p>
              )}
            </form>
            <section
              className="lab-history stack"
              tabIndex={-1}
              ref={historyRef}
              aria-label="Run history"
            >
              <h2>Run history</h2>
              {!active ? (
                <div className="lab-empty">
                  <h3>No experiments yet</h3>
                  <p>
                    Start with normal processing. Then try lost callbacks and
                    compare how the same payments recover.
                  </p>
                </div>
              ) : (
                <>
                  <nav aria-label="Experiment history">
                    {runs.map((r) => (
                      <Link
                        key={r.id}
                        to={'?run=' + r.id}
                        aria-current={r === active ? 'page' : undefined}
                      >
                        <strong>Run {index(r)}</strong>
                        <span>{name(r.input)}</span>
                        <span>{r.stale ? 'Check pending' : r.state}</span>
                      </Link>
                    ))}
                  </nav>
                  <div className="lab-line">
                    <h2>
                      Run {index(active)} · {gateway(active.input.gateway)}
                    </h2>
                    {runs.length > 1 && (
                      <label>
                        Compare with
                        <select
                          name="compare"
                          value={other?.id ?? ''}
                          onChange={(e) =>
                            set({
                              run: active.id,
                              ...(e.target.value
                                ? { compare: e.target.value }
                                : {}),
                            })
                          }
                        >
                          <option value="">Single run</option>
                          {runs
                            .filter((r) => r !== active)
                            .map((r) => (
                              <option key={r.id} value={r.id}>
                                Run {index(r)} · {name(r.input)}
                              </option>
                            ))}
                        </select>
                      </label>
                    )}
                  </div>
                  <Results run={active} back={back} />
                  {active.state === 'Retry required' && data.canRun && (
                    <Button busy={busy} onClick={() => void start(active)}>
                      Resume run {index(active)}
                    </Button>
                  )}
                  {other ? (
                    <Compare left={active} right={other} index={index} />
                  ) : (
                    <div className="lab-line">
                      <p>
                        Seed {active.input.seed} · {active.input.decline}%
                        declines · {active.input.drop}% lost ·{' '}
                        {active.input.delay} s delay · {active.input.copies}{' '}
                        extra copies · Reordering{' '}
                        {active.input.reorder ? 'on' : 'off'}
                      </p>
                      {data.canRun && data.remaining > 0 && (
                        <Button
                          disabled={busy}
                          onClick={() => {
                            edit(active.input)
                            document
                              .querySelector<HTMLSelectElement>(
                                '.lab select[name=preset]',
                              )
                              ?.focus()
                          }}
                        >
                          Use these settings
                        </Button>
                      )}
                    </div>
                  )}
                </>
              )}
            </section>
          </div>
        )}
      </State>
    </section>
  )
}
