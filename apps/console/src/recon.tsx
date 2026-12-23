import { useState } from 'react'
import {
  Link,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router-dom'
import { Play, Upload } from 'lucide-react'
import { useRead, useCommand, useRights, query, type Page } from './api'
import {
  money,
  day,
  ids,
  when,
  gateway,
  title,
  short,
  resource,
} from './format'
import {
  Head,
  Figures,
  StatusLinks,
  Card,
  Alert,
  Confirm,
  Table,
  Fields,
  Dialog,
  Badge,
  State,
  Filters,
  Select,
  Next,
  Provider,
  Evidence,
} from './ui'
type Scope = { gateway: string; businessDate: string }
type Proof = {
  payoutId: string
  payoutRef: string
  declaredPaise: string
  bankPaise: string | null
  cleared: number
  residualPaise: string | null
  status: string
}
type Result = {
  outcome: string
  status?: string
  paymentId?: string
  key?: string
  expected?: unknown
  observed?: unknown
  payoutId?: string
  difference?: string
}
type Run = Scope & {
  runId: string
  status: string
  createdAt: string
  reason: string | null
  priorRunId: string | null
  inputs: string[] | null
  selected: string[]
  summary: null | {
    expected: number
    matched: number
    cleared: number
    held: number
    cases: number
    receivedPaise: string
    clearedPaise: string
    outstandingPaise: string
    payouts: Proof[]
  }
  results: Result[]
  nextCursor: string | null
}
type FileInfo = Scope & {
  status: string
  kind: string
  externalRef: string
  count: number
  totalPaise: string
  hash: string
  errors: { row: number; code: string }[]
}
type Payout = {
  id: string
  manifest: { payoutRef: string; netPaise: string }
  status: string
  residualPaise: string | null
  runId: string | null
  booking: { signedAmountPaise: string } | null
  lines: {
    rowNo: number
    detail: {
      movementRef: string
      grossPaise: string
      netPaise: string
      feePaise: string
      taxPaise: string
    }
    status: string | null
  }[]
  nextCursor: string | null
}

export function ScopeFields({ scope }: { scope?: Scope }) {
  return (
    <div className="pair">
      <label>
        Gateway
        {scope ? (
          <input name="gateway" readOnly value={scope.gateway} />
        ) : (
          <Provider required />
        )}
      </label>
      <label>
        Business date
        <input
          name="businessDate"
          required
          type="date"
          readOnly={!!scope}
          defaultValue={scope?.businessDate ?? day()}
        />
      </label>
    </div>
  )
}
export function RunForm({
  prior,
  scope,
  close,
}: {
  prior?: Scope & { runId: string }
  scope?: Scope
  close: () => void
}) {
  const cmd = useCommand(),
    nav = useNavigate()
  return (
    <Dialog
      name={prior ? 'Rerun reconciliation' : 'New reconciliation run'}
      busy={cmd.busy}
      close={close}
    >
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault()
          const data = new FormData(e.currentTarget)
          void cmd.submit<{ runId: string }>(
            '/reconciliation/runs',
            {
              gateway: data.get('gateway'),
              businessDate: data.get('businessDate'),
              priorRunId: prior?.runId,
              providerImportIds: ids(data.get('provider')),
              bankImportIds: ids(data.get('bank')),
            },
            (r) => {
              close()
              nav('/reconciliation/runs/' + r.runId)
            },
          )
        }}
      >
        <ScopeFields scope={prior ?? scope} />
        <p>
          Uses the active files for this gateway and date. Enter optional import
          IDs to require specific evidence. Separate IDs with commas.
        </p>
        <label>
          Provider import IDs
          <textarea name="provider" />
        </label>
        <label>
          Bank import IDs
          <textarea name="bank" />
        </label>
        <Confirm {...cmd} label="Start reconciliation" />
      </form>
    </Dialog>
  )
}
function UploadForm({ close }: { close: () => void }) {
  const cmd = useCommand(),
    nav = useNavigate()
  const [file, set] = useState<File | null>(null)
  return (
    <Dialog name="Import evidence" close={close} busy={cmd.busy}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault()
          const form = new FormData(e.currentTarget)
          form.set(
            'source',
            form.get('kind') === 'BANK'
              ? 'DEMO_BANK'
              : String(form.get('gateway')),
          )
          void cmd.submit<{ importId: string }>('/imports', form, (r) => {
            close()
            nav('/reconciliation/imports/' + r.importId)
          })
        }}
      >
        <ScopeFields />
        <div className="pair">
          <label>
            File type
            <select name="kind">
              <option value="PROVIDER">Provider report</option>
              <option value="BANK">Bank statement</option>
            </select>
          </label>
          <label>
            Format
            <select name="format">
              <option>JSON</option>
              <option>CSV</option>
            </select>
          </label>
        </div>
        <label>
          External reference
          <input
            required
            name="externalRef"
            maxLength={128}
            placeholder="Payout reference or statement ID"
          />
        </label>
        <label>
          Revision
          <input
            type="number"
            name="revision"
            min="1"
            max="999999999"
            defaultValue="1"
            required
          />
        </label>
        <label>
          Evidence file
          <input
            required
            type="file"
            name="file"
            accept=".json,.csv"
            onChange={(e) => set(e.target.files?.[0] ?? null)}
          />
        </label>
        {file && (
          <p>
            {file.name} · {file.size.toLocaleString('en-IN')} bytes
          </p>
        )}
        {file && file.size > 10485760 ? (
          <Alert text="Choose a file up to 10 MiB." />
        ) : (
          <Confirm {...cmd} label="Upload and validate" />
        )}
      </form>
    </Dialog>
  )
}
export function Imports() {
  const id = resource(useParams().id),
    { manage } = useRights()
  const q = useRead<FileInfo>('/imports/' + id, 5000),
    f = q.data
  const [run, set] = useState(false)
  return (
    <State q={q}>
      {f && (
        <>
          <Head
            name={f.externalRef}
            hint={gateway(f.gateway) + ' · ' + f.businessDate}
            back="/reconciliation"
          >
            <Badge value={f.status} />
            {manage && f.status === 'READY' && (
              <button className="primary" onClick={() => set(true)}>
                New run
              </button>
            )}
          </Head>
          <Card
            name="Validation report"
            action={
              f.kind === 'PROVIDER' &&
              f.status === 'READY' && (
                <Link to={'/reconciliation/payouts/' + id}>View payout →</Link>
              )
            }
          >
            <div className="pad">
              <Fields
                rows={{
                  'Import ID': id,
                  Type: title(f.kind),
                  Rows: f.count,
                  Total: money(f.totalPaise),
                  'SHA-256': f.hash,
                }}
              />
            </div>
            {!!f.errors?.length && (
              <Table
                columns={['Row', 'Validation issue']}
                rows={f.errors.map((r) => [r.row, title(r.code)])}
              />
            )}
          </Card>
          {run && <RunForm scope={f} close={() => set(false)} />}
        </>
      )}
    </State>
  )
}
export function Reconciliation() {
  const [p] = useSearchParams(),
    { manage } = useRights(),
    nav = useNavigate()
  const [modal, set] = useState('')
  const q = useRead<Page<Run>>(
    query('/reconciliation/runs', Object.fromEntries(p)),
    15000,
  )
  return (
    <>
      <Head
        name="Reconciliation"
        hint="Compare payments with provider reports and bank credits."
      >
        {manage && (
          <>
            <button onClick={() => set('import')}>
              <Upload />
              Import file
            </button>
            <button className="primary" onClick={() => set('run')}>
              <Play />
              New run
            </button>
          </>
        )}
      </Head>
      <Card name="Run history">
        <StatusLinks
          values={{
            '': 'All runs',
            RUNNING: 'Running',
            WAITING: 'Waiting',
            COMPLETED: 'Completed',
            FAILED: 'Failed',
          }}
        />
        <Filters>
          <Provider />
          <Select
            values={['QUEUED', 'RUNNING', 'WAITING', 'COMPLETED', 'FAILED']}
          />
          <input
            name="businessDate"
            aria-label="Business date"
            type="date"
            defaultValue={p.get('businessDate') ?? ''}
          />
        </Filters>
        <State q={q}>
          {q.data && (
            <>
              <Table
                rowKeys={q.data.items.map((r) => r.runId)}
                numeric={['Matched', 'Cleared', 'Cases']}
                columns={[
                  'Run',
                  'Business date',
                  'Gateway',
                  'Status',
                  'Matched',
                  'Cleared',
                  'Cases',
                  'Started · IST',
                ]}
                rows={q.data.items.map((r) => [
                  <Link
                    state={{ back: '/reconciliation?' + p.toString() }}
                    to={'/reconciliation/runs/' + r.runId}
                  >
                    {short(r.runId)}
                  </Link>,
                  r.businessDate,
                  gateway(r.gateway),
                  <Badge value={r.status} />,
                  r.summary?.matched,
                  r.summary?.cleared,
                  r.summary?.cases,
                  when(r.createdAt),
                ])}
                empty="No runs found for this selection"
              />
              <Next cursor={q.data.nextCursor} />
            </>
          )}
        </State>
      </Card>
      <Card name="Find evidence">
        <form
          className="filters"
          onSubmit={(e) => {
            e.preventDefault()
            const f = new FormData(e.currentTarget)
            nav(
              '/reconciliation/' +
                f.get('kind') +
                '/' +
                resource(String(f.get('id')).trim()),
            )
          }}
        >
          <select name="kind" aria-label="Evidence type">
            <option value="imports">Import</option>
            <option value="payouts">Payout</option>
          </select>
          <input
            className="grow"
            name="id"
            placeholder="Enter evidence ID"
            required
            aria-label="Evidence ID"
          />
          <button>Open evidence</button>
        </form>
      </Card>
      {modal === 'import' && <UploadForm close={() => set('')} />}
      {modal === 'run' && <RunForm close={() => set('')} />}
    </>
  )
}
export function RunDetail() {
  const location = useLocation()
  const id = resource(useParams().id),
    [p] = useSearchParams(),
    { manage } = useRights()
  const q = useRead<Run>(
      query('/reconciliation/runs/' + id, { cursor: p.get('cursor') ?? '' }),
      10000,
    ),
    r = q.data,
    s = r?.summary
  const [run, set] = useState(false)
  return (
    <State q={q}>
      {r && (
        <>
          <Head
            name={'Run ' + short(id)}
            hint={gateway(r.gateway) + ' · ' + r.businessDate}
            back={location.state?.back ?? '/reconciliation'}
          >
            <Badge value={r.status} />
            {manage && ['COMPLETED', 'FAILED'].includes(r.status) && (
              <button onClick={() => set(true)}>Rerun</button>
            )}
          </Head>
          {r.reason && <Alert text={title(r.reason)} />}
          <Card
            name="Run summary"
            action={
              <Link to={'/exceptions?runId=' + id}>View exceptions →</Link>
            }
          >
            <div className="pad stack">
              {s && (
                <>
                  <Figures
                    rows={{
                      Expected: s.expected,
                      Matched: s.matched,
                      Cleared: s.cleared,
                      Held: s.held,
                      Cases: s.cases,
                    }}
                  />
                  <Figures
                    rows={{
                      Received: money(s.receivedPaise),
                      'Cleared value': money(s.clearedPaise),
                      Outstanding: money(s.outstandingPaise),
                    }}
                  />
                </>
              )}
              <Fields
                rows={{
                  'Run ID': id,
                  'Prior run': r.priorRunId && (
                    <Link to={'/reconciliation/runs/' + r.priorRunId}>
                      {short(r.priorRunId)}
                    </Link>
                  ),
                  Evidence: (r.inputs ?? r.selected).map((v) => (
                    <Link
                      className="block"
                      key={v}
                      to={'/reconciliation/imports/' + v}
                    >
                      {short(v)}
                    </Link>
                  )),
                }}
              />
            </div>
          </Card>
          {s && (
            <Card name="Payout proof">
              <Table
                rowKeys={s.payouts.map((v) => v.payoutId)}
                numeric={['Provider net', 'Bank credit', 'Residual']}
                columns={[
                  'Payout',
                  'Provider net',
                  'Bank credit',
                  'Residual',
                  'Status',
                ]}
                rows={s.payouts.map((v) => [
                  <Link
                    state={{ back: location.pathname + location.search }}
                    to={'/reconciliation/payouts/' + v.payoutId}
                  >
                    {v.payoutRef}
                  </Link>,
                  money(v.declaredPaise),
                  money(v.bankPaise),
                  money(v.residualPaise),
                  <Badge value={v.status} />,
                ])}
              />
            </Card>
          )}
          <Card name="Movement comparison">
            <Table
              numeric={['Expected', 'Observed', 'Difference']}
              columns={[
                'Movement',
                'Result',
                'Expected',
                'Observed',
                'Difference',
              ]}
              rows={r.results.map((v) => [
                v.paymentId ? (
                  <Link to={'/payments/' + v.paymentId}>
                    {short(v.paymentId)}
                  </Link>
                ) : (
                  v.key
                ),
                <Badge value={v.status ?? v.outcome} />,
                <Evidence label="Expected" value={v.expected} />,
                <Evidence label="Observed" value={v.observed} />,
                money(v.difference),
              ])}
            />
            <Next cursor={r.nextCursor} />
          </Card>
          {run && <RunForm prior={r} close={() => set(false)} />}
        </>
      )}
    </State>
  )
}
export function PayoutDetail() {
  const location = useLocation()
  const [p] = useSearchParams(),
    id = resource(useParams().id)
  const q = useRead<Payout>(
      query('/payouts/' + id, { cursor: p.get('cursor') ?? '' }),
    ),
    d = q.data
  return (
    <State q={q}>
      {d && (
        <>
          <Head
            name={d.manifest.payoutRef}
            hint="Provider payout and bank evidence"
            back={location.state?.back ?? '/reconciliation'}
          >
            <Badge value={d.status} />
          </Head>
          <Card
            name="Payout breakdown"
            action={
              d.runId && (
                <Link to={'/reconciliation/runs/' + d.runId}>View run →</Link>
              )
            }
          >
            <div className="pad stack">
              {!d.booking && (
                <Alert text="No bank booking is linked to this payout." />
              )}
              <Figures
                rows={{
                  'Provider net': money(d.manifest.netPaise),
                  'Bank credit': money(d.booking?.signedAmountPaise),
                  Residual: money(d.residualPaise),
                }}
              />
              <Evidence
                label="Provider report and bank evidence"
                value={{ manifest: d.manifest, booking: d.booking }}
              />
            </div>
            <Table
              rowKeys={d.lines.map((v) => v.rowNo)}
              numeric={['Gross', 'Fees', 'Tax', 'Net']}
              columns={[
                'Row',
                'Reference',
                'Gross',
                'Fees',
                'Tax',
                'Net',
                'Allocation',
              ]}
              rows={d.lines.map(({ rowNo, detail: l, status }) => [
                rowNo,
                l.movementRef,
                money(l.grossPaise),
                money(l.feePaise),
                money(l.taxPaise),
                money(l.netPaise),
                <Badge value={status ?? 'UNALLOCATED'} />,
              ])}
            />
            <Next cursor={d.nextCursor} />
          </Card>
        </>
      )}
    </State>
  )
}
