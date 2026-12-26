import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useCommand, useRead } from './api'
import { resource, ids, gateway, title } from './format'
import { Head, Card, Fields, Figures, Confirm, Badge, State } from './ui'
import { ScopeFields } from './recon'
type Progress = {
  gateway: string
  count: number
  pending: number
  recovered: number
  captured: number
  failed: number
  items: Array<{
    paymentId: string
    orderRef: string
    status: string
    recovered: boolean
    failureId: string | null
    reviewReason: string | null
  }>
}
type Job = {
  jobId: string
  status: string
  scenarioId?: string
  offsetMs?: number
  providerUrl?: string
  bankUrl?: string
} & (Progress | { items?: never; pending?: never })
function BurstResult({ job }: { job: Progress }) {
  const [filter, filterBy] = useState('all')
  const matches = job.items
    .map((item, index) => ({ item, index }))
    .filter(
      ({ item }) =>
        filter === 'all' ||
        (filter === 'recovered'
          ? item.recovered
          : filter === 'held'
            ? !!item.failureId
            : item.status.toLowerCase() === filter),
    )
  const settled = job.count - job.pending
  return (
    <div className="burst stack">
      <div className="row" aria-live="polite">
        <strong>
          {gateway(job.gateway)} · {settled} of {job.count} finished
        </strong>
        <div className="spacer" />
        <span>{job.recovered} recovered by lookup</span>
      </div>
      <progress aria-label="Burst progress" value={settled} max={job.count} />
      <Figures
        rows={{
          Captured: job.captured,
          Failed: job.failed,
          Pending: job.pending,
          Recovered: job.recovered,
        }}
      />
      {job.items.some((i) => i.failureId) && (
        <p>
          Review held callbacks before replay.{' '}
          {job.items.map((item, i) =>
            item.failureId ? (
              <Link key={item.failureId} to={'/failures/' + item.failureId}>
                Review payment {i + 1}{' '}
              </Link>
            ) : null,
          )}
        </p>
      )}
      {job.pending > 0 && !job.items.some((i) => i.failureId) && (
        <p>
          Missing callbacks trigger a provider lookup after one minute. You can
          leave this page and return using this job URL.
        </p>
      )}
      <details>
        <summary>Inspect burst payments</summary>
        <label>
          Burst results
          <select
            aria-label="Burst results"
            value={filter}
            onChange={(e) => filterBy(e.target.value)}
          >
            <option value="all">All payments</option>
            <option value="failed">Failed</option>
            <option value="recovered">Recovered by lookup</option>
            <option value="held">Held for replay</option>
            <option value="captured">Captured</option>
          </select>
        </label>
        <div className="burst-items">
          {!matches.length && <p>No payments match this filter.</p>}
          {matches.map(({ item, index: i }) => (
            <div className="row" key={item.paymentId}>
              <Link
                className="mono"
                to={'/payments/' + item.paymentId}
                title={item.orderRef}
              >
                Payment {i + 1}
              </Link>
              <div className="spacer" />
              {item.reviewReason
                ? title(item.reviewReason)
                : item.recovered
                  ? 'Recovered'
                  : ''}
              <Badge value={item.status} />
            </div>
          ))}
        </div>
      </details>
    </div>
  )
}
const presets = {
  normal: {},
  decline: { failureBps: 10000 },
  duplicate: { duplicateCount: 3 },
  dropped: { dropBps: 10000 },
  late: { delayMs: 60000 },
  reordered: { outOfOrder: true },
  mixed: {
    failureBps: 2000,
    dropBps: 2500,
    duplicateCount: 1,
    outOfOrder: true,
  },
}
const descriptions: Record<keyof typeof presets, string> = {
  normal: 'Payments follow the normal gateway flow.',
  decline: 'Every payment is declined. Check the failed attempts in Payments.',
  duplicate:
    'Three duplicate callbacks test whether each payment is recorded once.',
  dropped: 'Callbacks are withheld. Watch for recovery by provider lookup.',
  late: 'Callbacks arrive one minute late. Watch the pending state.',
  reordered: 'Callbacks arrive out of order. Inspect the payment timeline.',
  mixed:
    'Declines and missing callbacks are combined with duplicates and out-of-order delivery.',
}
export function Simulator() {
  const [p, set] = useSearchParams()
  const job = p.get('job')
  const q = useRead<Job>(job ? '/jobs/' + resource(job) : '', (data) =>
      data?.pending ? 5000 : false,
    ),
    r = q.data
  const scenario = useCommand(),
    burst = useCommand(),
    clock = useCommand(),
    payout = useCommand()
  const [preset, choose] = useState<keyof typeof presets>('normal')
  function done(j: Job) {
    set({ job: j.jobId })
    window.scrollTo(0, 0)
  }
  return (
    <>
      <Head
        name="Simulator"
        hint="Generate synthetic evidence and configure isolated gateway scenarios."
      />
      <div
        className="status-links tools"
        role="group"
        aria-label="Jump to simulator controls"
      >
        {Object.entries({
          seed: 'Scenario',
          burstScenario: 'Burst',
          scenarioId: 'Clock',
          payoutRef: 'Payout',
        }).map(([name, label]) => (
          <button
            key={name}
            type="button"
            className="link"
            onClick={() => {
              const target = document.querySelector<HTMLInputElement>(
                'main input[name="' + name + '"]',
              )
              target?.focus({ preventScroll: true })
              target?.scrollIntoView({ block: 'center' })
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {job && (
        <State q={q}>
          {r && (
            <Card name="Job result" action={<Badge value={r.status} />}>
              <div className="pad stack">
                <Fields
                  rows={{
                    'Job ID': r.jobId,
                    ...(r.scenarioId
                      ? {
                          'Scenario ID': r.scenarioId,
                          ...(r.offsetMs != null
                            ? { 'Clock offset': r.offsetMs + ' ms' }
                            : {}),
                        }
                      : {}),
                  }}
                />
                {r.items && <BurstResult key={r.jobId} job={r} />}
                {r.providerUrl && r.bankUrl && (
                  <div className="row">
                    <a
                      className="btn"
                      href={r.providerUrl}
                      download="provider.json"
                    >
                      Download provider report
                    </a>
                    <a className="btn" href={r.bankUrl} download="bank.json">
                      Download bank statement
                    </a>
                  </div>
                )}
              </div>
            </Card>
          )}
        </State>
      )}
      <div className="pair">
        <div className="stack">
          <Card name="Gateway scenario">
            <form
              className="pad stack"
              onSubmit={(e) => {
                e.preventDefault()
                const seed = Number(new FormData(e.currentTarget).get('seed'))
                void scenario.submit<Job>(
                  '/chaos/scenarios',
                  { seed, ...presets[preset] },
                  done,
                )
              }}
            >
              <p>
                Settings apply to requests that explicitly use the new scenario
                ID. Existing payments stay unchanged.
              </p>
              <label>
                Seed
                <input
                  type="number"
                  name="seed"
                  min="0"
                  max="4294967295"
                  required
                  defaultValue={42}
                />
              </label>
              <label>
                Preset
                <select
                  aria-label="Preset"
                  value={preset}
                  onChange={(e) =>
                    choose(e.target.value as keyof typeof presets)
                  }
                >
                  <option value="normal">Normal processing</option>
                  <option value="decline">Decline all</option>
                  <option value="duplicate">Three duplicate callbacks</option>
                  <option value="dropped">Drop callbacks</option>
                  <option value="late">Delay by one minute</option>
                  <option value="reordered">Out of order</option>
                  <option value="mixed">
                    Mixed · 20% declines, 25% drops, duplicates and reordering
                  </option>
                </select>
              </label>
              <p className="preset-note" aria-live="polite">
                {descriptions[preset]}
              </p>
              <button type="reset" onClick={() => choose('normal')}>
                Reset settings
              </button>
              <Confirm {...scenario} label="Create scenario" />
            </form>
          </Card>
          <Card name="Payment burst">
            <form
              className="pad stack"
              onSubmit={(e) => {
                e.preventDefault()
                const data = new FormData(e.currentTarget)
                void burst.submit<Job>(
                  '/chaos/bursts',
                  {
                    scenarioId: data.get('burstScenario'),
                    gateway: data.get('burstGateway'),
                    count: Number(data.get('count')),
                    holdFirst: data.has('holdFirst'),
                  },
                  done,
                )
              }}
            >
              <p>
                Create a scenario above or enter an existing ID. Each run
                creates new synthetic orders and ledger entries for successful
                payments.
              </p>
              <label>
                Burst scenario ID
                <input
                  required
                  key={r?.scenarioId}
                  defaultValue={r?.scenarioId}
                  name="burstScenario"
                  placeholder="Create a scenario first"
                />
              </label>
              <label>
                Payment provider
                <select name="burstGateway">
                  <option value="MOCK_RAZORPAY">Razorpay · UPI</option>
                  <option value="MOCK_STRIPE">Stripe · Card</option>
                </select>
              </label>
              <label>
                Payments per burst
                <input
                  type="number"
                  required
                  min="1"
                  max="100"
                  name="count"
                  defaultValue={10}
                />
              </label>
              <label className="flex-row items-center">
                <input type="checkbox" name="holdFirst" />
                Hold the first payment’s callback for replay
              </label>
              <p>
                Use normal processing for a replay exercise. A dropped callback
                has no delivery to hold.
              </p>
              <Confirm {...burst} label="Start burst" />
            </form>
          </Card>
          <Card name="Virtual clock">
            <form
              className="pad stack"
              onSubmit={(e) => {
                e.preventDefault()
                const data = new FormData(e.currentTarget)
                void clock.submit<Job>(
                  '/chaos/clock',
                  {
                    scenarioId: data.get('scenarioId'),
                    advanceMs: Number(data.get('minutes')) * 60000,
                  },
                  done,
                )
              }}
            >
              <label>
                Scenario ID
                <input
                  key={r?.scenarioId}
                  name="scenarioId"
                  defaultValue={r?.scenarioId}
                  required
                />
              </label>
              <label>
                Advance by minutes
                <input
                  type="number"
                  min="1"
                  max="10080"
                  name="minutes"
                  required
                />
              </label>
              <Confirm {...clock} label="Advance clock" />
            </form>
          </Card>
        </div>
        <Card name="Payout evidence">
          <form
            className="pad stack"
            onSubmit={(e) => {
              e.preventDefault()
              const f = new FormData(e.currentTarget),
                refs = ids(f.get('refs'))
              void payout.submit<Job>(
                '/chaos/payouts',
                {
                  gateway: f.get('gateway'),
                  businessDate: f.get('businessDate'),
                  payoutRef: f.get('payoutRef'),
                  movementRefs: refs.length ? refs : undefined,
                  bankFault: f.get('bankFault'),
                  omit: f.get('omit') || undefined,
                  feeError: f.get('feeError') || undefined,
                  orphan: f.has('orphan'),
                },
                done,
              )
            }}
          >
            <p>
              Create separate provider and bank files from successful operations
              on the chosen date.
            </p>
            <ScopeFields />
            <label>
              Payout reference
              <input name="payoutRef" required maxLength={128} />
            </label>
            <label>
              Provider movement references
              <textarea
                name="refs"
                placeholder="All movements by default, or comma-separated IDs"
              />
            </label>
            <label>
              Omit movement
              <input name="omit" placeholder="Optional provider reference" />
            </label>
            <label>
              Change fee by one paisa
              <input
                name="feeError"
                placeholder="Optional provider reference"
              />
            </label>
            <label className="flex-row items-center">
              <input name="orphan" type="checkbox" />
              Add unmatched provider line
            </label>
            <label>
              Bank fault
              <select name="bankFault">
                <option value="NONE">No fault</option>
                <option value="MISSING">Missing credit</option>
                <option value="SHORT">One paisa short</option>
                <option value="EXTRA">Extra credit</option>
                <option value="REVERSED">Reversal</option>
              </select>
            </label>
            <Confirm {...payout} label="Generate payout" />
          </form>
        </Card>
      </div>
    </>
  )
}
