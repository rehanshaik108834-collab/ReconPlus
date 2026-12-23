import { useState } from 'react'
import { Link, useLocation, useParams, useSearchParams } from 'react-router-dom'
import { useCommand, useRead, useRights, query, type Page } from './api'
import { money, gateway, short, title, when, ids, resource } from './format'
import {
  Alert,
  Badge,
  Card,
  Confirm,
  Dialog,
  Evidence,
  Fields,
  Figures,
  StatusLinks,
  Filters,
  Head,
  Next,
  Note,
  Provider,
  Select,
  State,
  Table,
} from './ui'
import { RunForm } from './recon'
type Event = {
  actor: string
  action: string
  reason: string
  at: string
  evidence: unknown
  version: number
}
type Case = {
  caseId: string
  gateway: string
  businessDate: string
  type: string
  runId: string
  status: string
  owner: string | null
  version: number
  etag: string
  history: Event[]
  evidence: {
    payoutId?: string
    difference?: string
    expected: unknown
    observed: unknown
    key: string
  }
}
type Failure = {
  id: string
  consumer: string
  topic: string
  partition: number
  offset: string
  status: string
  createdAt: string
  code: string
  etag: string
  history: { at: string; code: string }[]
}
type Audit = {
  id: string
  at: string
  action: string
  actor: string | null
  target: string
  reason: string | null
  result: string
  correlationId: string
  requestId: string
}
export function Exceptions() {
  const [p] = useSearchParams(),
    q = useRead<Page<Case>>(query('/exceptions', Object.fromEntries(p)))
  return (
    <>
      <Head
        name="Exceptions"
        hint="Investigate differences, assign ownership and record decisions."
      />
      <Card name="Case queue">
        <StatusLinks
          values={{
            '': 'All cases',
            OPEN: 'Open',
            INVESTIGATING: 'Investigating',
            ACCEPTED_RISK: 'Accepted risk',
            RESOLVED: 'Resolved',
          }}
        />
        <Filters>
          <Provider />
          <Select
            values={['OPEN', 'INVESTIGATING', 'ACCEPTED_RISK', 'RESOLVED']}
          />
          {['owner', 'type', 'runId'].map((name) => (
            <input
              className="grow"
              key={name}
              name={name}
              aria-label={title(name)}
              placeholder={title(name)}
              defaultValue={p.get(name) ?? ''}
            />
          ))}
        </Filters>
        <State q={q}>
          {q.data && (
            <>
              <Table
                rowKeys={q.data.items.map((i) => i.caseId)}
                numeric={['Difference']}
                columns={[
                  'Issue',
                  'Gateway',
                  'Business date',
                  'Difference',
                  'Owner',
                  'Status',
                ]}
                rows={q.data.items.map((i) => [
                  <Link
                    state={{ back: '/exceptions?' + p.toString() }}
                    to={'/exceptions/' + i.caseId}
                  >
                    {title(i.type)}
                  </Link>,
                  gateway(i.gateway),
                  i.businessDate,
                  money(i.evidence.difference),
                  i.owner ?? 'Unassigned',
                  <Badge value={i.status} />,
                ])}
                empty="No matching exceptions"
              />
              <Next cursor={q.data.nextCursor} />
            </>
          )}
        </State>
      </Card>
    </>
  )
}
function CaseForm({ item, close }: { item: Case; close: () => void }) {
  const { finance } = useRights(),
    cmd = useCommand()
  const choices = ['ACCEPTED_RISK', 'RESOLVED'].includes(item.status)
    ? ['reopen']
    : ['assign', 'investigate', 'resolve', ...(finance ? ['acceptRisk'] : [])]
  const [action, set] = useState(choices[0])
  return (
    <Dialog name="Update case" close={close} busy={cmd.busy}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault()
          const f = new FormData(e.currentTarget)
          void cmd.submit(
            '/exceptions/' + item.caseId + '/actions',
            {
              action,
              owner: f.get('owner') ?? undefined,
              reason: f.get('reason'),
              evidenceIds: ids(f.get('evidence')),
            },
            close,
            item.etag,
          )
        }}
      >
        <p>
          {title(item.type)} · Version {item.version}
        </p>
        <label>
          Action
          <select value={action} onChange={(e) => set(e.target.value)}>
            {choices.map((v) => (
              <option key={v} value={v}>
                {title(v)}
              </option>
            ))}
          </select>
        </label>
        {action === 'assign' && (
          <label>
            New owner
            <input name="owner" required maxLength={128} />
          </label>
        )}
        {action === 'acceptRisk' && (
          <Alert text="This closes the case as accepted risk. Unexplained amounts remain in the totals." />
        )}
        <label>
          Evidence import IDs
          <input
            name="evidence"
            required={action === 'resolve'}
            placeholder={
              action === 'resolve'
                ? 'Ready import ID required'
                : 'Optional, comma separated'
            }
          />
        </label>
        <Note />
        <Confirm {...cmd} label={'Confirm ' + title(action).toLowerCase()} />
      </form>
    </Dialog>
  )
}
function evidenceAmount(value: unknown, key: string) {
  if (!value || typeof value !== 'object') return null
  const raw = (value as Record<string, unknown>)[key]
  return typeof raw === 'string' && /^-?\d+$/.test(raw) ? money(raw) : null
}
export function CaseDetail() {
  const location = useLocation()
  const id = resource(useParams().id),
    q = useRead<Case>('/exceptions/' + id),
    d = q.data,
    { manage } = useRights()
  const [edit, set] = useState<Case | null>(null),
    [rerun, show] = useState(false)
  return (
    <State q={q}>
      {d && (
        <>
          <Head
            back={location.state?.back ?? '/exceptions'}
            name={title(d.type)}
            hint={gateway(d.gateway) + ' · ' + d.businessDate}
          >
            <Badge value={d.status} />
            {manage && (
              <>
                <button onClick={() => show(true)}>Rerun</button>
                <button className="primary" onClick={() => set(d)}>
                  Update case
                </button>
              </>
            )}
          </Head>
          <Card
            name="Discrepancy"
            action={
              <Link to={'/reconciliation/runs/' + d.runId}>View run →</Link>
            }
          >
            <div className="pad stack">
              <Figures
                rows={{
                  ...(d.type === 'BANK_AMOUNT'
                    ? {
                        'Provider net': evidenceAmount(
                          d.evidence.expected,
                          'netPaise',
                        ),
                        'Bank credit': evidenceAmount(
                          d.evidence.observed,
                          'signedAmountPaise',
                        ),
                      }
                    : { Owner: d.owner ?? 'Unassigned', Version: d.version }),
                  Difference: money(d.evidence.difference),
                }}
              />
              {d.type === 'BANK_AMOUNT' && (
                <p>
                  Difference is the bank credit less the provider net. A
                  negative amount indicates a shortfall.
                </p>
              )}
              <Fields
                rows={{
                  ...(d.type === 'BANK_AMOUNT'
                    ? { Owner: d.owner ?? 'Unassigned', Version: d.version }
                    : {}),
                  'Case ID': id,
                  Reference: d.evidence.key,

                  Payout: d.evidence.payoutId && (
                    <Link
                      state={{ back: location.pathname + location.search }}
                      to={'/reconciliation/payouts/' + d.evidence.payoutId}
                    >
                      {short(d.evidence.payoutId)}
                    </Link>
                  ),
                }}
              />
              <div className="pair">
                {(['expected', 'observed'] as const).map((k) => (
                  <Evidence
                    key={k}
                    label={title(k) + ' evidence'}
                    value={d.evidence[k] ?? null}
                  />
                ))}
              </div>
            </div>
          </Card>
          <Card name="Case history">
            <Table
              columns={[
                'Version',
                'Action',
                'Actor',
                'Reason',
                'Evidence',
                'Time · IST',
              ]}
              rows={d.history.map((e) => [
                e.version,
                title(e.action),
                e.actor,
                e.reason,
                <Evidence value={e.evidence} />,
                when(e.at),
              ])}
            />
          </Card>
          {edit && <CaseForm item={edit} close={() => set(null)} />}
          {rerun && <RunForm prior={d} close={() => show(false)} />}
        </>
      )}
    </State>
  )
}
export function Failures() {
  const [p] = useSearchParams(),
    q = useRead<Page<Failure>>(query('/failures', Object.fromEntries(p)))
  return (
    <>
      <Head
        name="Failed deliveries"
        hint="Review quarantined events and recovery attempts."
      />
      <Card name="Delivery queue">
        <StatusLinks
          values={{
            '': 'All deliveries',
            QUARANTINED: 'Quarantined',
            RESOLVED: 'Resolved',
          }}
        />
        <Filters>
          <Select
            label="All consumers"
            name="group"
            values={[
              'ledger.payments.v1',
              'ledger.clearing.v1',
              'recon.facts.v1',
              'payments.webhooks.v1',
            ]}
          />
          <Select values={['QUARANTINED', 'RESOLVED']} />
        </Filters>
        <State q={q}>
          {q.data && (
            <>
              <Table
                rowKeys={q.data.items.map((i) => i.id)}
                columns={[
                  'Cause',
                  'Consumer',
                  'Partition',
                  'Offset',
                  'Status',
                  'Created · IST',
                ]}
                rows={q.data.items.map((i) => [
                  <Link
                    state={{ back: '/failures?' + p.toString() }}
                    to={'/failures/' + i.id}
                  >
                    {title(i.code)}
                  </Link>,
                  i.consumer,
                  i.partition,
                  i.offset,
                  <Badge value={i.status} />,
                  when(i.createdAt),
                ])}
                empty="No failed deliveries in this selection"
              />
              <Next cursor={q.data.nextCursor} />
            </>
          )}
        </State>
      </Card>
    </>
  )
}
export function FailureDetail() {
  const location = useLocation()
  const q = useRead<Failure>('/failures/' + resource(useParams().id)),
    d = q.data,
    { admin } = useRights(),
    cmd = useCommand()
  const [review, set] = useState<Failure | null>(null),
    [result, show] = useState<{ auditId: string; result: string } | null>(null)
  return (
    <State q={q}>
      {d && (
        <>
          <Head
            name={title(d.code)}
            hint={d.consumer}
            back={location.state?.back ?? '/failures'}
          >
            <Badge value={d.status} />
            {admin && d.status === 'QUARANTINED' && (
              <button className="primary" onClick={() => set(d)}>
                Replay event
              </button>
            )}
          </Head>
          <Figures
            rows={{
              'First seen · IST': when(d.createdAt),
              Partition: d.partition,
              Offset: d.offset,
              'History entries': d.history.length,
            }}
          />
          {result && (
            <Card name="Replay result">
              <div className="pad">
                <Fields
                  rows={{
                    Outcome: title(result.result),
                    'Audit reference': result.auditId,
                  }}
                />
              </div>
            </Card>
          )}
          <Card name="Delivery details">
            <div className="pad">
              <Fields
                rows={{
                  'Failure ID': d.id,
                  Topic: d.topic,
                  Consumer: d.consumer,
                }}
              />
            </div>
          </Card>
          <Card name="Attempt history">
            <Table
              columns={['Outcome', 'Time · IST']}
              rows={d.history.map((i) => [title(i.code), when(i.at)])}
            />
          </Card>
          {review && (
            <Dialog
              name="Confirm replay"
              close={() => set(null)}
              busy={cmd.busy}
            >
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault()
                  void cmd.submit<{ result: string; auditId: string }>(
                    '/failures/' + review.id + '/replays',
                    {
                      expectedConsumer: review.consumer,
                      reason: new FormData(e.currentTarget).get('reason'),
                    },
                    (r) => {
                      set(null)
                      show(r)
                    },
                    review.etag,
                  )
                }}
              >
                <p>
                  Retry this delivery only for {review.consumer} at offset{' '}
                  {review.offset}. The original evidence stays with the
                  consumer.
                </p>
                <Figures
                  rows={{
                    Topic: review.topic,
                    Partition: review.partition,
                    Offset: review.offset,
                  }}
                />
                <Note />
                <Confirm {...cmd} label="Confirm replay" />
              </form>
            </Dialog>
          )}
        </>
      )}
    </State>
  )
}
export function AuditLog() {
  const [p] = useSearchParams(),
    q = useRead<Page<Audit>>(query('/audit', Object.fromEntries(p)))
  return (
    <>
      <Head
        name="Audit log"
        hint="Review sign-ins, denied requests and command outcomes."
      />
      <Card name="Recorded events">
        <Filters>
          {['actor', 'correlationId'].map((k) => (
            <input
              key={k}
              className="grow"
              aria-label={title(k)}
              placeholder={k === 'actor' ? 'Actor ID' : 'Correlation ID'}
              name={k}
              defaultValue={p.get(k) ?? ''}
            />
          ))}
        </Filters>
        <State q={q}>
          {q.data && (
            <>
              <Table
                rowKeys={q.data.items.map((i) => i.id)}
                columns={[
                  'ID',
                  'Time · IST',
                  'Action',
                  'Target',
                  'Result',
                  'Trace',
                ]}
                rows={q.data.items.map((i) => [
                  i.id,
                  when(i.at),
                  title(i.action),
                  short(i.target),
                  <Badge value={i.result} />,
                  <details className="audit-trace">
                    <summary>View trace</summary>
                    <Fields
                      rows={{
                        Actor: i.actor ?? 'No actor recorded',
                        Reason: i.reason,
                        Target: i.target,
                        Request: i.requestId,
                        Correlation: i.correlationId,
                      }}
                    />
                    <div className="row">
                      {resource(i.correlationId) !== 'invalid' && (
                        <Link to={'/audit?correlationId=' + i.correlationId}>
                          Related events
                        </Link>
                      )}
                      {i.actor && resource(i.actor) !== 'invalid' && (
                        <Link to={'/audit?actor=' + i.actor}>
                          Actor history
                        </Link>
                      )}
                    </div>
                    <pre>{JSON.stringify(i, null, 2)}</pre>
                  </details>,
                ])}
              />
              <Next cursor={q.data.nextCursor} />
            </>
          )}
        </State>
      </Card>
    </>
  )
}
