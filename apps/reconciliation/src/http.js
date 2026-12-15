import express from 'express'
import { timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import {
  ApiError,
  requestContext,
  problemHandler,
} from '@reconplus/observability/index.js'
import { ref, gateway } from '@reconplus/contracts/provider.js'
import { recoveryRouter } from './events.js'
import { limit, upload } from './files.js'
import { receive, hash, command } from './store.js'
import { queue, request } from './runs.js'
import { act, action } from './cases.js'

/** @template T @param {z.ZodType<T>} schema @param {unknown} value */
function parse(schema, value) {
  const result = schema.safeParse(value)
  if (!result.success) throw new ApiError('INVALID')
  return result.data
}
const idFilter = z.strictObject({
  cursor: ref.optional(),
  limit: z
    .string()
    .regex(/^(?:[1-9]\d?|100)$/)
    .default('25'),
  gateway: gateway.optional(),
  businessDate: z.iso.date().optional(),
  status: z.string().max(32).optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
})
const cases = idFilter.extend({
  owner: z.string().max(128).optional(),
  runId: ref.optional(),
  type: z.string().max(64).optional(),
})
const page = z.strictObject({
  cursor: z
    .string()
    .regex(/^\d{1,9}$/)
    .default('0'),
  limit: idFilter.shape.limit,
})
const runFields = `id AS "runId",gateway,business_date::text AS "businessDate",prior_id AS "priorRunId",status,cutoff,selected,inputs,checkpoint,
 rules_version AS "rulesVersion",created_at AS "createdAt",finished_at AS "finishedAt",reason,summary,automatic`
const caseFields = `id AS "caseId",gateway,business_date::text AS "businessDate",type,state AS status,owner,version,run_id AS "runId",evidence`

/** @param {{db:import('pg').Pool,log:import('pino').Logger,life:ReturnType<typeof import('@reconplus/observability/lifecycle.js').lifecycle>,tokens:Record<string,string>,recovery:string}} deps */
export function createApp({ db, log, life, tokens, recovery }) {
  const app = express().disable('x-powered-by')
  app.use(requestContext(log))
  life.mount(app)
  app.use('/internal/v1/failures', recoveryRouter(db, recovery, life.accepting))
  const api = express.Router()
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store')
    const auth = Buffer.from(req.get('authorization') ?? '')
    const role = Object.keys(tokens).find(
      (k) =>
        auth.length === 71 &&
        timingSafeEqual(auth, Buffer.from('Bearer ' + tokens[k])),
    )
    if (!role) throw new ApiError('UNAUTHORIZED')
    if (!life.accepting()) throw new ApiError('UNAVAILABLE')
    if (
      req.method === 'POST' &&
      (role === 'reader' ||
        (role !== 'finance' && !req.path.startsWith('/exceptions/')))
    )
      throw new ApiError('FORBIDDEN')
    res.locals.role = role
    next()
  })
  api.post(
    '/imports',
    express.raw({
      type: 'multipart/form-data',
      limit: limit + 16384,
      inflate: false,
    }),
    async (req, res) => {
      const { meta, bytes } = await upload(
        req.body,
        req.get('content-type') ?? '',
      )
      const digest = hash(bytes)
      const result = await command(
        db,
        'finance:import',
        req.get('idempotency-key'),
        { ...meta, digest },
        (c) => receive(c, meta, digest, bytes),
      )
      res.status(202).json(result)
    },
  )
  api.use(express.json({ limit: '128kb', inflate: false }))
  api.get('/settlements/:id', async (req, res) => {
    const { rows } = await db.query(
      `SELECT m.id AS "movementId",m.kind,m.occurred_at AS "occurredAt",
    m.business_date::text AS "businessDate",a.payout_id AS "payoutId",a.id AS "allocationId",
    a.signed_net::text AS "netPaise",coalesce(a.status,'UNALLOCATED') AS status,
    p.bank_id AS "bankId",j.journal_id AS "journalId"
    FROM app.movements m LEFT JOIN app.allocations a ON a.movement_id=m.id
    LEFT JOIN app.payout_matches p ON p.payout_id=a.payout_id
    LEFT JOIN app.journal_facts j ON j.source_id=a.event_id
    WHERE m.payment_id=$1 ORDER BY m.occurred_at DESC,m.id DESC LIMIT 101`,
      [parse(ref, req.params.id)],
    )
    res.json({
      items: rows.slice(0, 100),
      truncated: rows.length > 100,
      asOf: new Date().toISOString(),
    })
  })
  api.get('/imports/:id', async (req, res) => {
    const {
      rows: [file],
    } = await db.query(
      `SELECT id AS "importId",gateway,business_date::text AS "businessDate",source,kind,external_ref AS "externalRef",
 revision,hash,status,supersedes,format,parser_version AS "parserVersion",errors,row_count AS count,total AS "totalPaise" FROM app.imports WHERE id=$1`,
      [parse(ref, req.params.id)],
    )
    if (!file) throw new ApiError('NOT_FOUND')
    res.json(file)
  })
  api.post('/reconciliation/runs', async (req, res) => {
    const input = parse(request, req.body)
    const result = await command(
      db,
      'finance:run',
      req.get('idempotency-key'),
      input,
      async (c) => {
        const r = await queue(c, input)
        if (!r) throw new ApiError('CONFLICT')
        return r
      },
    )
    res.status(202).location(result.statusUrl).json(result)
  })
  for (const isCase of [true, false]) {
    const path = isCase ? '/exceptions' : '/reconciliation/runs'
    api.get(path, async (req, res) => {
      const filters = isCase
        ? parse(cases, req.query)
        : {
            ...parse(idFilter, req.query),
            type: null,
            owner: null,
            runId: null,
          }
      const {
        cursor,
        limit,
        gateway,
        businessDate,
        status,
        type,
        owner,
        runId,
        from,
        to,
      } = filters
      const params = [
        cursor,
        gateway,
        businessDate,
        status,
        from,
        to,
        Number(limit) + 1,
        ...(isCase ? [type, owner, runId] : []),
      ]
      const { rows } = await db.query(
        `SELECT ${isCase ? caseFields : runFields} FROM app.${isCase ? 'cases' : 'runs'} t
 WHERE ($1::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM app.${isCase ? 'cases' : 'runs'} WHERE id=$1))
 AND ($2::text IS NULL OR gateway=$2) AND ($3::date IS NULL OR business_date=$3)
 AND ($4::text IS NULL OR ${isCase ? 'state' : 'status'}=$4)
 AND ($5::timestamptz IS NULL OR created_at>=$5) AND ($6::timestamptz IS NULL OR created_at<$6)
 ${isCase ? 'AND ($8::text IS NULL OR type=$8) AND ($9::text IS NULL OR owner=$9) AND ($10::uuid IS NULL OR run_id=$10)' : ''}
 ORDER BY created_at DESC,id DESC LIMIT $7`,
        params,
      )
      const items = rows.slice(0, Number(limit))
      res.json({
        items,
        nextCursor:
          rows.length > items.length
            ? items.at(-1)[isCase ? 'caseId' : 'runId']
            : null,
      })
    })
  }
  api.get('/reconciliation/runs/:id', async (req, res) => {
    const id = parse(ref, req.params.id)
    const { cursor, limit } = parse(page, req.query)
    const {
      rows: [row],
    } = await db.query('SELECT ' + runFields + ' FROM app.runs WHERE id=$1', [
      id,
    ])
    if (!row) throw new ApiError('NOT_FOUND')
    const { rows } = await db.query(
      'SELECT result,ordinal FROM app.results WHERE run_id=$1 AND ordinal>$2 ORDER BY ordinal LIMIT $3',
      [id, cursor, Number(limit) + 1],
    )
    res.json({
      ...row,
      results: rows.slice(0, Number(limit)).map((r) => r.result),
      nextCursor:
        rows.length > Number(limit)
          ? String(rows[Number(limit) - 1].ordinal)
          : null,
    })
  })
  api.get('/payouts/:id', async (req, res) => {
    const id = parse(ref, req.params.id)
    const { cursor, limit } = parse(page, req.query)
    const {
      rows: [payout],
    } = await db.query(
      `SELECT p.id,p.manifest,coalesce(latest.proof->>'status',m.status,'REPORTED') AS status,latest.run_id AS "runId",
 b.booking,b.id AS "bankId",j.journal_id AS "receiptJournalId",
 CASE WHEN latest.proof IS NOT NULL THEN latest.proof->>'residualPaise'
 ELSE ((p.manifest->>'netPaise')::numeric-coalesce((SELECT sum(signed_net) FROM app.allocations WHERE payout_id=p.id AND status='CONFIRMED'),0))::text END AS "residualPaise"
 FROM app.payouts p LEFT JOIN app.payout_matches m ON m.payout_id=p.id
 LEFT JOIN LATERAL (SELECT r.id AS run_id,proof FROM app.runs r
 CROSS JOIN LATERAL jsonb_array_elements(r.summary->'payouts') AS s(proof)
 WHERE p.id=ANY(r.inputs) AND proof->>'payoutId'=p.id::text AND r.status<>'FAILED'
 ORDER BY r.created_at DESC LIMIT 1) latest ON true
 LEFT JOIN app.bank_transactions b ON b.id=coalesce((latest.proof->>'bankId')::uuid,m.bank_id)
 LEFT JOIN app.journal_facts j ON j.business_key='RECEIPT:'||b.id::text WHERE p.id=$1`,
      [id],
    )
    if (!payout) throw new ApiError('NOT_FOUND')
    const { rows } = await db.query(
      `SELECT l.row_no AS "rowNo",l.detail,a.movement_id AS "movementId",a.status,j.journal_id AS "journalId"
 FROM app.payout_lines l LEFT JOIN app.allocations a USING(payout_id,row_no)
 LEFT JOIN app.journal_facts j ON j.business_key='ALLOCATION:'||a.movement_id::text
 WHERE l.payout_id=$1 AND l.row_no>$2 ORDER BY l.row_no LIMIT $3`,
      [id, cursor, Number(limit) + 1],
    )
    res.json({
      ...payout,
      lines: rows.slice(0, Number(limit)),
      nextCursor:
        rows.length > Number(limit)
          ? String(rows[Number(limit) - 1].rowNo)
          : null,
    })
  })
  api.get('/exceptions/:id', async (req, res) => {
    const {
      rows: [row],
    } = await db.query(
      `SELECT ${caseFields},(SELECT jsonb_agg(e ORDER BY e.version) FROM app.case_events e WHERE e.case_id=t.id) AS history FROM app.cases t WHERE id=$1`,
      [parse(ref, req.params.id)],
    )
    if (!row) throw new ApiError('NOT_FOUND')
    res.set('ETag', '"' + row.version + '"').json(row)
  })
  api.post('/exceptions/:id/actions', async (req, res) => {
    const id = parse(ref, req.params.id),
      input = parse(action, req.body),
      tag = req.get('if-match')
    const role = res.locals.role
    res.json(
      await command(
        db,
        role + ':action:' + id,
        req.get('idempotency-key'),
        { input, tag },
        (c) => act(c, id, role, tag, input),
      ),
    )
  })
  app.use('/api/v1', api)
  app.use(() => {
    throw new ApiError('NOT_FOUND')
  })
  /** @type {import('express').ErrorRequestHandler} */
  const errors = (err, req, res, next) => {
    if (
      [
        '55P03',
        '40001',
        '40P01',
        'ECONNREFUSED',
        'ECONNRESET',
        '57P01',
        '57014',
      ].includes(err?.code)
    ) {
      res.set('Retry-After', '1')
      return next(new ApiError('UNAVAILABLE'))
    }
    if (err?.code === '23505') return next(new ApiError('CONFLICT'))
    if (err?.status === 415) return next(new ApiError('INVALID'))
    return next(err)
  }
  app.use(errors, problemHandler)
  return app
}
