import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { ApiError } from '@reconplus/observability/index.js'
import { transaction } from '@reconplus/messaging/database.js'
import { ref } from '@reconplus/contracts/provider.js'
import { scope } from '@reconplus/contracts/settlement.js'
import { validateNext, bookCredits, hash, lock, emit } from './store.js'
import { dueAt, match, expected, journalProblem } from './match.js'
import { settle } from './allocate.js'
import { synchronize } from './cases.js'

/** @typedef {import('pg').PoolClient} Client */
/** @typedef {import('pg').Pool} Pool */
/** @typedef {import('pg').QueryResultRow} Row */
export const request = scope.extend({
  providerImportIds: z.array(ref).max(1000),
  bankImportIds: z.array(ref).max(1000),
  priorRunId: ref.optional(),
})
/** @param {Client} c @param {z.infer<typeof request>} input @param {boolean} [automatic] */
export async function queue(c, input, automatic = false) {
  const { gateway, businessDate, providerImportIds, bankImportIds } = input
  await lock(c, gateway + businessDate)
  const selected = [...providerImportIds, ...bankImportIds]
  const {
    rows: [last],
  } = await c.query(
    `SELECT id,status FROM app.runs WHERE gateway=$1 AND business_date=$2 ORDER BY created_at DESC LIMIT 1`,
    [gateway, businessDate],
  )
  if (last && !['COMPLETED', 'FAILED'].includes(last.status)) {
    if (automatic) return
    throw new ApiError('CONFLICT')
  }
  if (input.priorRunId && last?.id !== input.priorRunId)
    throw new ApiError('CONFLICT')
  const accepted = await c.query(
    `SELECT id FROM app.imports WHERE gateway=$1 AND business_date=$2 AND status='READY'
 AND ((kind='PROVIDER' AND id=ANY($3)) OR (kind='BANK' AND id=ANY($4)))`,
    [gateway, businessDate, providerImportIds, bankImportIds],
  )
  if (accepted.rowCount !== selected.length) throw new ApiError('INVALID')
  const id = randomUUID()
  await c.query(
    'INSERT INTO app.runs(id,gateway,business_date,cutoff,prior_id,selected,automatic) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [
      id,
      gateway,
      businessDate,
      new Date(dueAt(businessDate)),
      last?.id,
      selected,
      automatic,
    ],
  )
  await emit(c, 'RunProgress', id, 1, id, { status: 'QUEUED' })
  return {
    runId: id,
    status: 'QUEUED',
    statusUrl: '/api/v1/reconciliation/runs/' + id,
  }
}
/** @param {Client} c @param {Row} run @param {string} reason @param {number} [delay] */
async function wait(c, run, reason, delay = 1) {
  await c.query(
    "UPDATE app.runs SET status='WAITING',reason=$2,next_at=now()+$3*interval '1 second' WHERE id=$1",
    [run.id, reason, delay],
  )
}
/** @param {Client} c @param {Row} run @param {{count:string,digest:string}|null} control @param {number} now */
async function evaluate(c, run, control, now) {
  const { gateway, day, id } = run
  await lock(c, gateway + day)
  await c.query("UPDATE app.runs SET status='RUNNING' WHERE id=$1", [id])
  const { rows: active } = await c.query(
    `SELECT DISTINCT ON(source,external_ref) id,kind FROM app.imports
 WHERE gateway=$1 AND business_date=$2 AND status='READY' ORDER BY source,external_ref,revision DESC`,
    [gateway, day],
  )
  const ids = active.map((r) => r.id)
  const pinned = run.inputs ?? run.selected
  if (
    pinned.some((/** @type {string} */ x) => !ids.includes(x)) ||
    (run.inputs && ids.length !== pinned.length)
  ) {
    await c.query(
      "UPDATE app.runs SET status='FAILED',reason='SUPERSEDED_INPUT',finished_at=now() WHERE id=$1",
      [id],
    )
    return
  }
  /** @type {{rows:import('./match.js').Movement[]}} */
  const { rows: movements } = await c.query(
    `SELECT m.*,j.fact AS journal,f.fact AS charges,orig.journal_id AS original_id FROM app.movements m
 LEFT JOIN app.journal_facts j ON j.business_key=m.kind||':'||m.id::text
 LEFT JOIN app.journal_facts f ON m.kind='CAPTURE' AND f.business_key='CHARGES:'||m.id::text
 LEFT JOIN app.journal_facts orig ON orig.business_key='CAPTURE:'||m.payment_id::text
 WHERE m.gateway=$1 AND m.business_date=$2 ORDER BY m.event_id`,
    [gateway, day],
  )
  const digest = hash(movements.map((m) => m.event_id).join(','))
  const missing = ['PROVIDER', 'BANK'].filter(
    (k) => !active.some((r) => r.kind === k),
  )
  const quarantined = await c.query(
    "SELECT FROM app.failed_deliveries WHERE status<>'RESOLVED' LIMIT 1",
  )
  if (
    !control ||
    control.count !== String(movements.length) ||
    digest !== control.digest ||
    quarantined.rowCount
  )
    missing.push('PROJECTION')
  if (missing.length) {
    if (now >= run.cutoff.getTime())
      await synchronize(
        c,
        run,
        missing.map((key) => ({
          type: 'FEED_OVERDUE',
          key,
          payoutId: null,
          expected: key,
          observed: null,
        })),
        false,
      )
    return wait(c, run, 'FEED_' + missing.join('_'), 5)
  }
  if (run.checkpoint && run.checkpoint.digest !== digest) {
    await c.query(
      "UPDATE app.runs SET status='FAILED',reason='POPULATION_CHANGED',finished_at=now() WHERE id=$1",
      [id],
    )
    return
  }
  await c.query('UPDATE app.runs SET inputs=$2,checkpoint=$3 WHERE id=$1', [
    id,
    ids,
    control,
  ])
  const overdue = now - run.created_at.getTime() > 120000
  if (!overdue && movements.some((m) => journalProblem(m) === 'LEDGER_GAP'))
    return wait(c, run, 'LEDGER')
  /** @type {{rows:import('./match.js').Payout[]}} */
  const { rows: payouts } = await c.query(
    `SELECT p.id,p.manifest,coalesce(jsonb_agg(l.detail ORDER BY l.row_no) FILTER (WHERE l.row_no IS NOT NULL),'[]') AS lines
 FROM app.payouts p LEFT JOIN app.payout_lines l ON l.payout_id=p.id WHERE p.id=ANY($1) GROUP BY p.id ORDER BY p.id`,
    [ids],
  )
  /** @type {{rows:import('./match.js').Bank[]}} */
  const { rows: banks } = await c.query(
    `SELECT b.*,j.fact AS journal, b.id IN(SELECT bank_id FROM app.bank_rows WHERE import_id=ANY($1)) AS active
 FROM app.bank_transactions b
 LEFT JOIN app.journal_facts j ON j.business_key='RECEIPT:'||b.id::text
 WHERE b.id IN(SELECT r.bank_id FROM app.bank_rows r JOIN app.imports i ON r.import_id=i.id WHERE i.gateway=$2 AND i.business_date=$3)
 OR b.transfer_ref IN(SELECT transfer_ref FROM app.payouts WHERE id=ANY($1)) ORDER BY b.id`,
    [ids, gateway, day],
  )
  const { groups, independent } = match(movements, payouts, banks)
  /** @type {Awaited<ReturnType<typeof settle>>[]} */
  const proofs = []
  for (const group of groups) proofs.push(await settle(c, id, group, overdue))
  const issues = independent.concat(groups.flatMap((g) => g.issues))
  const missingReceipts = banks.filter(
    (b) =>
      b.booking.accountRef === 'DEMO_INR' &&
      BigInt(b.booking.signedAmountPaise) > 0n &&
      !b.journal,
  )
  if (overdue)
    for (const b of missingReceipts) {
      if (
        !groups.some(
          (g) =>
            g.bank?.id === b.id &&
            g.issues.some((i) => i.type === 'RECEIPT_GAP'),
        )
      )
        issues.push({
          type: 'RECEIPT_GAP',
          key: b.id,
          payoutId: null,
          expected: b.booking,
          observed: null,
        })
    }
  const pending =
    (!overdue && missingReceipts.length > 0) ||
    proofs.some((p) => ['POSTING', 'REPORTED'].includes(p.status))
  const lines = groups.flatMap((g, i) =>
    g.clean.map(({ movement, line, rowNo }) => ({
      outcome: 'LINE_MATCHED',
      status: proofs[i].status,
      payoutId: g.payout.id,
      rowNo,
      movementId: movement.id,
      paymentId: movement.payment_id,
      expected: expected(movement),
      observed: line,
      journalId: movement.journal?.journalId,
      chargesId: movement.charges?.journalId,
    })),
  )
  const matched = lines.length,
    cleared = proofs.reduce((n, p) => n + p.cleared, 0)
  const received = banks.filter(
    (b) =>
      b.active &&
      b.booking.accountRef === 'DEMO_INR' &&
      BigInt(b.booking.signedAmountPaise) > 0n,
  )
  const receivedPaise = received.reduce(
    (n, b) => n + BigInt(b.booking.signedAmountPaise),
    0n,
  )
  const postedPaise = received.reduce(
    (n, b) => n + BigInt(b.journal?.debitPaise ?? 0),
    0n,
  )
  const clearedPaise = proofs.reduce(
    (n, p) => n + (p.status === 'RECONCILED' ? BigInt(p.declaredPaise) : 0n),
    0n,
  )
  const expectedPaise = movements.reduce(
    (n, m) => n + BigInt(expected(m).netPaise),
    0n,
  )
  const summary = {
    receivedPaise: String(receivedPaise),
    postedReceiptPaise: String(postedPaise),
    clearedPaise: String(clearedPaise),
    outstandingPaise: String(expectedPaise - clearedPaise),
    unclearedCreditsPaise: String(receivedPaise - clearedPaise),
    expected: movements.length,
    matched,
    cleared,
    held: proofs.filter((p) => p.status === 'PAYOUT_HELD').length,
    cases: issues.length,
    primaryFaults: new Set(
      issues
        .filter(
          (i) =>
            ![
              'BANK_AMOUNT',
              'BANK_AMBIGUOUS',
              'BANK_ACCOUNT',
              'BANK_REVERSED',
              'BANK_MISSING',
              'BANK_EXTRA',
              'CORRECTION_REVIEW',
              'ALLOCATION_GAP',
              'RECEIPT_GAP',
            ].includes(i.type),
        )
        .map((i) => i.key),
    ).size,
    clearedPayments: new Set(
      lines
        .filter(
          (l) => l.status === 'RECONCILED' && l.expected.kind === 'CAPTURE',
        )
        .map((l) => l.paymentId),
    ).size,
    expectedPaise: String(expectedPaise),
    bankPaise: String(
      banks
        .filter((b) => b.active)
        .reduce((n, b) => n + BigInt(b.booking.signedAmountPaise), 0n),
    ),
    payouts: proofs,
  }
  await c.query('UPDATE app.runs SET summary=$2 WHERE id=$1', [id, summary])
  if (pending) return wait(c, run, 'POSTING')
  await synchronize(c, run, issues)
  const results = [
    ...lines,
    ...issues.map((issue) => ({ ...issue, outcome: issue.type })),
  ]
  for (let offset = 0; offset < results.length; offset += 1000)
    await c.query(
      'INSERT INTO app.results SELECT $1,n+$3::int,item FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY t(item,n)',
      [id, JSON.stringify(results.slice(offset, offset + 1000)), offset],
    )
  await c.query(
    "UPDATE app.runs SET status='COMPLETED',reason=NULL,finished_at=clock_timestamp() WHERE id=$1",
    [id],
  )
}
/** @param {Pool} db @param {string} token @param {number} now */
async function processRun(db, token, now) {
  const {
    rows: [next],
  } = await db.query(
    `SELECT id,gateway,business_date::text AS day FROM app.runs WHERE status IN ('QUEUED','WAITING') AND next_at<=now() ORDER BY next_at LIMIT 1`,
  )
  if (!next) return false
  let control = null
  try {
    const res = await fetch(
      'http://payments:4001/internal/v1/movement-controls?' +
        new URLSearchParams({ gateway: next.gateway, businessDate: next.day }),
      {
        headers: { authorization: 'Bearer ' + token },
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      },
    )
    if (res.ok)
      control = z
        .strictObject({ count: z.string(), digest: z.string() })
        .parse(await res.json())
    else await res.body?.cancel()
  } catch {
    control = null
  }
  try {
    await transaction(db, async (c) => {
      const {
        rows: [run],
      } = await c.query(
        `SELECT *,business_date::text AS day FROM app.runs WHERE id=$1 AND status IN ('QUEUED','WAITING') AND next_at<=now() FOR UPDATE SKIP LOCKED`,
        [next.id],
      )
      if (run) {
        await evaluate(c, run, control, now)
        const {
          rows: [after],
        } = await c.query('SELECT status FROM app.runs WHERE id=$1', [run.id])
        if (after.status !== run.status)
          await emit(
            c,
            'RunProgress',
            run.id,
            after.status === 'WAITING' ? 2 : 3,
            run.id,
            { status: after.status },
          )
      }
    })
  } catch (error) {
    await transaction(db, async (c) => {
      const {
        rows: [failed],
      } = await c.query(
        `UPDATE app.runs SET attempts=attempts+1,next_at=now()+interval '3 seconds',
 status=CASE WHEN attempts>=4 THEN 'FAILED' ELSE 'WAITING' END,reason='PROCESSING_ERROR'
 WHERE id=$1 AND status IN ('QUEUED','WAITING') RETURNING status`,
        [next.id],
      )
      if (failed?.status === 'FAILED')
        await emit(c, 'RunProgress', next.id, 3, next.id, { status: 'FAILED' })
    })
    throw error
  }
  return true
}
/** @param {Pool} db @param {Date} now */
async function schedule(db, now) {
  const { rows } = await db.query(
    `WITH scopes AS (SELECT gateway,business_date FROM app.movements UNION SELECT gateway,business_date FROM app.imports WHERE status='READY')
 SELECT gateway,business_date::text AS day FROM scopes s
 WHERE (($1::timestamptz AT TIME ZONE 'Asia/Kolkata')>=s.business_date+interval '37 hours')
 AND NOT EXISTS(SELECT FROM app.runs r WHERE r.gateway=s.gateway AND r.business_date=s.business_date)
 LIMIT 10`,
    [now],
  )
  for (const row of rows)
    await transaction(db, (c) =>
      queue(
        c,
        {
          gateway: row.gateway,
          businessDate: row.day,
          providerImportIds: [],
          bankImportIds: [],
        },
        true,
      ),
    )
}
/** @param {Pool} db @param {string} token @param {import('pino').Logger} log @param {()=>boolean} accepting @param {()=>number} [clock] */
export async function worker(db, token, log, accepting, clock = Date.now) {
  let next = 0
  while (accepting()) {
    try {
      const now = clock()
      if (now >= next) {
        await schedule(db, new Date(now))
        next = now + 15000
      }
      const validation = await transaction(db, validateNext)
      const booked = await transaction(db, bookCredits)
      const worked = await processRun(db, token, now)
      if (!worked && !booked && !validation) await sleep(300)
    } catch (error) {
      log.error(
        { code: /** @type {{code?:string}} */ (error)?.code ?? 'WORKER_ERROR' },
        'reconciliation deferred',
      )
      await sleep(1000)
    }
  }
}
