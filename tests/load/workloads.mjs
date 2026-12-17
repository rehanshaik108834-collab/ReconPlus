import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { sign } from '@reconplus/contracts/signatures.js'
import { databases, counts, close, drain, secret, until } from './data.mjs'
import { summary, round } from './stats.mjs'

const db = databases()
const bearer = (name) => 'Bearer ' + secret(name)
const raw = async (url, init, status = 200) => {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) })
  const data = await res.json()
  assert.equal(res.status, status, url + ' HTTP ' + res.status)
  return data
}

async function duplicates() {
  const before = await counts(db)
  const {
    rows: [original],
  } = await db.intake.query(
    "SELECT id,raw_bytes,coalesce((SELECT duplicates FROM app.receipt_replays WHERE receipt_id=r.id),0) AS prior FROM app.receipts r WHERE gateway='MOCK_RAZORPAY' ORDER BY received_at LIMIT 1",
  )
  const body = original.raw_bytes,
    key = Buffer.from(secret('gateway_upi'), 'hex')
  const n = 1000,
    workers = 20,
    times = []
  const start = performance.now()
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (let i = 0; i < n / workers; i++) {
        const timestamp = Math.floor(Date.now() / 1000),
          t = performance.now()
        const result = await raw(
          'http://ops-api:4000/api/v1/webhooks/MOCK_RAZORPAY',
          {
            method: 'POST',
            body,
            headers: {
              'content-type': 'application/json',
              'x-timestamp': String(timestamp),
              'x-key-id': 'gateway_upi',
              'x-signature': sign(body, timestamp, key),
            },
          },
        )
        times.push(performance.now() - t)
        assert.equal(result.receiptId, original.id)
      }
    }),
  )
  const ms = round(performance.now() - start)
  const after = await counts(db)
  assert.equal(before.receipts, after.receipts)
  assert.equal(before.journals, after.journals)
  const {
    rows: [row],
  } = await db.intake.query(
    'SELECT duplicates FROM app.receipt_replays WHERE receipt_id=$1',
    [original.id],
  )
  assert.equal(Number(row.duplicates) - Number(original.prior), n)
  return {
    workers,
    requests: n,
    ms,
    ackMs: summary(times),
    extraReceipts: after.receipts - before.receipts,
    extraJournals: after.journals - before.journals,
  }
}
async function upload() {
  const gateway = 'MOCK_RAZORPAY',
    externalRef = 'LOAD-' + randomUUID()
  const { rows } = await db.simulator.query(
    `SELECT provider_id,(observed_at AT TIME ZONE 'Asia/Kolkata')::date::text AS day
 FROM app.provider_operations WHERE gateway=$1 AND status='CAPTURED' ORDER BY observed_at,request_ref LIMIT 10000`,
    [gateway],
  )
  assert.equal(rows.length, 10000)
  const businessDate = rows[0].day
  assert.ok(
    rows.every((r) => r.day === businessDate),
    'Run the dated load profile within one IST business day',
  )
  const chaos = 'http://chaos-gateway:4005'
  const job = await raw(
    chaos + '/api/v1/chaos/payouts',
    {
      method: 'POST',
      headers: {
        authorization: bearer('gateway_admin'),
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({
        gateway,
        businessDate,
        payoutRef: externalRef,
        movementRefs: rows.map((r) => r.provider_id),
      }),
    },
    202,
  )
  const doc = await raw(chaos + job.providerUrl, {
    headers: { authorization: bearer('gateway_admin') },
  })
  assert.equal(doc.lines.length, 10000)
  const form = new FormData()
  const fields = {
    gateway,
    businessDate,
    externalRef,
    source: gateway,
    kind: 'PROVIDER',
    revision: '1',
    format: 'JSON',
  }
  for (const [k, v] of Object.entries(fields)) form.set(k, v)
  const file = new Blob([JSON.stringify(doc)])
  form.set('file', file, 'evidence.json')
  const url = 'http://recon:4004/api/v1/imports'
  const headers = {
    authorization: bearer('recon_finance'),
    'idempotency-key': randomUUID(),
  }
  const submit = () => raw(url, { method: 'POST', body: form, headers }, 202)
  const start = performance.now()
  const accepted = await submit()
  const admissionMs = round(performance.now() - start)
  const ready = await until(async () => {
    const data = await raw(url + '/' + accepted.importId, {
      headers: { authorization: bearer('recon_reader') },
    })
    assert.notEqual(data.status, 'REJECTED', JSON.stringify(data.errors))
    return data.status === 'READY' && data
  })
  const readyMs = round(performance.now() - start)
  assert.equal(ready.count, 10000)
  assert.equal(ready.totalPaise, doc.manifest.netPaise)
  assert.deepEqual(await submit(), accepted)
  const {
    rows: [verified],
  } = await db.recon.query(
    'SELECT count(*)::int AS lines FROM app.payout_lines WHERE payout_id=$1',
    [accepted.importId],
  )
  assert.equal(verified.lines, 10000)
  return {
    admissionMs,
    readyMs,
    bytes: file.size,
    lines: ready.count,
    totalPaise: ready.totalPaise,
    retrySameImport: true,
  }
}
function admin(path, body, session = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: 'ops-api',
        port: 4000,
        path: '/api/v1/' + path,
        method: 'POST',
        signal: AbortSignal.timeout(30000),
        headers: {
          host: '127.0.0.1:4000',
          origin: 'http://127.0.0.1:4000',
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
          ...session,
        },
      },
      async (res) => {
        try {
          const chunks = []
          for await (const chunk of res) chunks.push(chunk)
          assert.equal(res.statusCode, path === 'sessions' ? 200 : 202)
          const result = JSON.parse(Buffer.concat(chunks).toString())
          resolve(
            path === 'sessions'
              ? {
                  cookie: res.headers['set-cookie'][0].split(';')[0],
                  'x-csrf-token': result.csrfToken,
                }
              : result,
          )
        } catch (e) {
          reject(e)
        }
      },
    )
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}
async function recover() {
  const base = await counts(db)
  const session = await admin('sessions', {
    username: 'admin',
    password: secret('ops_admin'),
  })
  const { scenarioId } = await admin(
    'chaos/scenarios',
    { seed: 14042, dropBps: 10000 },
    session,
  )
  const count = 20
  const { jobId } = await admin(
    'chaos/bursts',
    { gateway: 'MOCK_STRIPE', count, scenarioId },
    session,
  )
  const final = await drain(db, base.total + count, count)
  const { rows } = await db.payments.query(
    `SELECT extract(epoch from (h.occurred_at-d.pending_since))::float AS age
 FROM app.attempts a JOIN app.dispatch_jobs d ON d.payment_id=a.id JOIN app.state_history h ON h.payment_id=a.id
 JOIN app.lookup_history l ON l.payment_id=a.id WHERE a.burst_id=$1 AND h.to_state='CAPTURED' AND l.outcome='APPLIED' AND d.runs=1`,
    [jobId],
  )
  assert.equal(rows.length, count)
  const recoverySeconds = summary(rows.map((r) => r.age))
  return { recoverySeconds, final }
}
try {
  const stage = process.argv[2]
  const action = { duplicates, import: upload, recovery: recover }[stage]
  console.log('RESULT ' + JSON.stringify({ stage, ...(await action()) }))
} finally {
  await close(db)
}
