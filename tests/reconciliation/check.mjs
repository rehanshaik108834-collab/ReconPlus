import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pool, transaction } from '@reconplus/messaging/database.js'
import { apply } from '../../apps/ledger/src/clearing.js'
import { pay, request, until, api, merchant } from '../ledger/flow.mjs'

const root = 'http://recon:4004/api/v1',
  chaos = 'http://chaos-gateway:4005'
const secret = (name) => readFileSync('/run/secrets/' + name, 'utf8')
const connect = (user) =>
  pool(
    { host: 'postgres', user, database: user + '_db', password: secret(user) },
    (e) => assert.fail(e),
  )
const ledger = connect('ledger'),
  recon = connect('recon')
const day = new Date(Date.now() + 19800000).toISOString().slice(0, 10)
const batch = process.argv[2] === 'batch'
const gateway = batch ? 'MOCK_STRIPE' : 'MOCK_RAZORPAY',
  scope = { gateway, businessDate: day }
const headers = (key = randomUUID()) => ({ 'idempotency-key': key })
const get = (path) => request(root + path, 'recon_reader')
const providers = [],
  statements = []
async function generate(payoutRef, movementRefs, flags = {}) {
  const body = { ...scope, payoutRef, movementRefs, ...flags }
  const key = headers(),
    url = chaos + '/api/v1/chaos/payouts'
  const job = await request(url, 'gateway_admin', 202, body, key)
  assert.deepEqual(await request(url, 'gateway_admin', 202, body, key), job)
  return {
    provider: await request(chaos + job.providerUrl, 'gateway_admin'),
    bank: await request(chaos + job.bankUrl, 'gateway_admin'),
  }
}
async function upload(
  doc,
  externalRef,
  revision = 1,
  status = 202,
  key = randomUUID(),
  kind = doc.manifest ? 'PROVIDER' : 'BANK',
) {
  const form = new FormData()
  const csv = typeof doc === 'string'
  const fields = {
    ...scope,
    kind,
    source: kind === 'BANK' ? 'DEMO_BANK' : gateway,
    externalRef,
    revision,
    format: csv ? 'CSV' : 'JSON',
  }
  for (const [name, value] of Object.entries(fields))
    form.set(name, String(value))
  form.set('file', new Blob([csv ? doc : JSON.stringify(doc)]), 'evidence')
  const res = await fetch(root + '/imports', {
    method: 'POST',
    body: form,
    headers: {
      authorization: 'Bearer ' + secret('recon_finance'),
      ...headers(key),
    },
  })
  const result = await res.json()
  assert.equal(res.status, status, JSON.stringify(result))
  if (status !== 202) return result
  return until(async () => {
    const f = await get('/imports/' + result.importId)
    return ['READY', 'REJECTED'].includes(f.status) && f
  }, 'Import stalled')
}
async function ready(doc, ref, revision = 1) {
  const f = await upload(doc, ref, revision)
  assert.equal(f.status, 'READY', JSON.stringify(f))
  const ids = f.kind === 'BANK' ? statements : providers
  if (revision > 1) ids.splice(ids.indexOf(f.supersedes), 1)
  ids.push(f.importId)
  return f
}
async function run(priorRunId) {
  const body = {
    ...scope,
    providerImportIds: providers,
    bankImportIds: statements,
    priorRunId,
  }
  const path = root + '/reconciliation/runs',
    key = headers()
  const r = await request(path, 'recon_finance', 202, body, key)
  assert.deepEqual(await request(path, 'recon_finance', 202, body, key), r)
  return r.runId
}
async function finish(id) {
  let current
  try {
    return await until(
      async () => {
        current = await get('/reconciliation/runs/' + id + '?limit=100')
        assert.notEqual(current.status, 'FAILED', JSON.stringify(current))
        return current.status === 'COMPLETED' && current
      },
      'Run not complete',
      150000,
    )
  } catch (error) {
    console.log('Run failed', JSON.stringify(current)?.slice(0, 1500))
    throw error
  }
}
const counts = async () =>
  Object.fromEntries(
    (
      await ledger.query(
        "SELECT kind,count(*)::int AS total FROM app.journals WHERE kind IN ('ALLOCATION','RECEIPT') GROUP BY kind",
      )
    ).rows.map((r) => [r.kind, r.total]),
  )
const sale = async (name, amount = '120000') => {
  const id = await pay(name, gateway, amount)
  return request(merchant + '/' + id, 'merchant_token')
}
async function main() {
  await request(root + '/reconciliation/runs', 'merchant_token', 401)
  await request(root + '/reconciliation/runs', 'recon_reader', 403, {})
  const a = await sale('clean'),
    b = await sale('fee'),
    d = await sale('late')
  const clean = await generate('clean', [a.providerId])
  const fee = await generate('fee', [b.providerId], { feeError: b.providerId })
  const late = await generate('late', [d.providerId], { bankFault: 'MISSING' })
  assert.equal(fee.provider.manifest.netPaise, '117167')
  assert.equal(fee.bank.rows[0].signedAmountPaise, '117168')
  const invalid = await upload({ ...clean.provider, lines: [] }, 'clean')
  assert.equal(invalid.status, 'REJECTED')
  assert.equal(invalid.errors[0].code, 'MANIFEST_SCOPE_OR_COUNT')
  assert.equal(
    (
      await recon.query('SELECT FROM app.payouts WHERE id=$1', [
        invalid.importId,
      ])
    ).rowCount,
    0,
  )
  const bank = { rows: [...clean.bank.rows, ...fee.bank.rows] }
  const early = await ready(bank, 'statement')
  assert.equal((await upload(bank, 'statement')).importId, early.importId)
  await upload({ rows: [] }, 'statement', 1, 409)
  const changed = await upload(
    { rows: [{ ...bank.rows[0], signedAmountPaise: '1' }] },
    'identity',
  )
  assert.equal(changed.status, 'REJECTED')
  const csv =
    'accountRef,bankTxRef,transferRef,bookedAt,currency,signedAmountPaise\n' +
    bank.rows
      .map((r) =>
        [
          r.accountRef,
          r.bankTxRef,
          r.transferRef,
          r.bookedAt,
          r.currency,
          r.signedAmountPaise,
        ].join(','),
      )
      .join('\n')
  await ready(csv, 'overlap')
  await until(async () => (await counts()).RECEIPT === 2, 'No early receipts')
  const first = await run()
  await until(
    async () =>
      (await get('/reconciliation/runs/' + first)).reason === 'FEED_PROVIDER',
    'Missing feed did not wait',
  )
  assert.equal((await get('/exceptions')).items.length, 0)
  console.log(
    'PASS authentication, invalid manifest rollback, statement overlap, early bank receipts, conflict detection, missing provider feed',
  )
  const p = await ready(clean.provider, 'clean', 2)
  await ready(fee.provider, 'fee')
  await ready(late.provider, 'late')
  const initial = await finish(first)
  assert.equal(initial.summary.cleared, 1, JSON.stringify(initial.summary))
  assert.equal(initial.summary.held, 2)
  assert.equal(initial.summary.unclearedCreditsPaise, '117168')
  assert.equal(initial.summary.outstandingPaise, '234336')
  assert.equal((await get('/payouts/' + providers[1])).status, 'PAYOUT_HELD')
  await assert.rejects(
    recon.query("UPDATE app.runs SET status='QUEUED' WHERE id=$1", [first]),
    { code: '23514' },
  )
  assert.deepEqual(await counts(), { RECEIPT: 2, ALLOCATION: 1 })
  const payout = await get('/payouts/' + p.importId)
  assert.equal(payout.status, 'RECONCILED')
  assert.equal(payout.residualPaise, '0')
  assert.ok(payout.lines[0].journalId)
  const issues = (await get('/exceptions')).items
  const fault = issues.find((i) => i.type === 'FEE_DIFFERENCE')
  assert.equal(fault.evidence.difference, '1')
  assert.ok(issues.some((i) => i.type === 'BANK_MISSING'))
  const path = root + '/exceptions/' + fault.caseId + '/actions'
  const args = { action: 'investigate', reason: 'Review statement' }
  const tags = { ...headers(), 'if-match': '"1"' }
  const investigated = await request(path, 'recon_operator', 200, args, tags)
  assert.deepEqual(
    await request(path, 'recon_operator', 200, args, tags),
    investigated,
  )
  await request(path, 'recon_operator', 412, args, {
    ...headers(),
    'if-match': '"1"',
  })
  await request(
    path,
    'recon_operator',
    403,
    { ...args, action: 'acceptRisk' },
    { ...headers(), 'if-match': '"2"' },
  )
  console.log(
    'PASS exact fee difference, bank missing, full payout holds, isolated clean clearance, versioned case history',
  )
  fee.provider.lines[0].feePaise = '2400'
  fee.provider.lines[0].netPaise = '117168'
  fee.provider.manifest.netPaise = '117168'
  await ready(fee.provider, 'fee', 2)
  const credit = {
    ...bank.rows[0],
    bankTxRef: 'late_tx',
    transferRef: late.provider.manifest.transferRef,
  }
  const corrected = { rows: [...bank.rows, credit] }
  await ready(corrected, 'statement', 2)
  const fixed = await finish(await run(first))
  assert.equal(fixed.summary.cleared, 3, JSON.stringify(fixed.summary))
  assert.equal(fixed.summary.cases, 0)
  assert.equal(fixed.summary.outstandingPaise, '0')
  assert.equal(fixed.summary.postedReceiptPaise, fixed.summary.receivedPaise)
  assert.deepEqual(await counts(), { RECEIPT: 3, ALLOCATION: 3 })
  const closed = await get('/exceptions/' + fault.caseId)
  assert.equal(closed.status, 'RESOLVED')
  assert.equal(closed.history.length, 3)
  const rerun = await finish(await run(fixed.runId))
  assert.equal(rerun.summary.cleared, 3)
  assert.deepEqual(await counts(), { RECEIPT: 3, ALLOCATION: 3 })
  assert.equal((await get('/reconciliation/runs/' + first)).summary.held, 2)
  const trial = await request(api + 'trial-balance')
  assert.equal(trial.balanced, true)
  assert.equal(
    trial.accounts.find((i) => i.id === 'UNALLOCATED').balancePaise,
    '0',
  )
  assert.equal(
    trial.accounts.find((i) => i.id === 'RECEIVABLE:' + gateway).balancePaise,
    '0',
  )
  assert.equal((await request(api + 'controls')).complete, true)
  console.log(
    'PASS correction revisions, immutable rerun, exactly once receipt and allocation, independent controls and zero residual',
  )
  const refund = await request(
    merchant + '/' + a.paymentId + '/refunds',
    'merchant_token',
    202,
    { refundRef: 'returned', reason: 'Returned', amountPaise: '10000' },
    headers(),
  )
  const returned = await until(async () => {
    const r = await request(
      'http://payments:4001' + refund.statusUrl,
      'merchant_token',
    )
    return r.status === 'SUCCEEDED' && r
  }, 'No refund')
  const fresh = await sale('next')
  const mixed = await generate('mixed', [returned.providerId, fresh.providerId])
  assert.equal(mixed.provider.manifest.netPaise, '107168')
  await ready(mixed.provider, 'mixed')
  await ready(mixed.bank, 'statement-next')
  const mixedRun = await finish(await run())
  assert.equal(mixedRun.summary.cleared, 5, JSON.stringify(mixedRun.summary))
  assert.deepEqual(await counts(), { RECEIPT: 4, ALLOCATION: 5 })
  const balance = await request(api + 'trial-balance')
  assert.equal(
    balance.accounts.find((i) => i.id === 'UNALLOCATED').balancePaise,
    '0',
  )
  assert.equal(
    balance.accounts.find((i) => i.id === 'RECEIVABLE:' + gateway).balancePaise,
    '0',
  )
  const {
    rows: [{ payload }],
  } = await ledger.query(
    "SELECT payload FROM app.inbox WHERE payload->>'type'='AllocationApproved' LIMIT 1",
  )
  assert.equal(
    await transaction(ledger, (c) =>
      apply(c, { ...payload, eventId: randomUUID() }),
    ),
    'ALREADY_APPLIED',
  )
  await assert.rejects(
    transaction(ledger, (c) =>
      apply(c, {
        ...payload,
        eventId: randomUUID(),
        data: { ...payload.data, signedNetPaise: '1' },
      }),
    ),
  )
  console.log(
    'PASS post-payout refund, signed negative allocation, clearing replay and altered business key rejection',
  )
  const short = await sale('short')
  const mismatch = await generate('short', [short.providerId], {
    bankFault: 'SHORT',
  })
  await ready(mismatch.provider, 'short')
  await ready(mismatch.bank, 'statement-short')
  const shortRun = await finish(await run())
  assert.equal(shortRun.summary.held, 1)
  assert.equal(shortRun.summary.cleared, 5)
  assert.ok(
    shortRun.results.some(
      (r) => r.type === 'BANK_AMOUNT' && r.difference === '-1',
    ),
  )
  await until(
    async () => (await counts()).RECEIPT === 5,
    'Missing unallocated shortfall',
  )
  assert.deepEqual(await counts(), { RECEIPT: 5, ALLOCATION: 5 })
  clean.provider.lines[0].feePaise = '2401'
  clean.provider.lines[0].netPaise = '117167'
  clean.provider.manifest.netPaise = '117167'
  await ready(clean.provider, 'clean', 3)
  const reviewed = await finish(await run())
  assert.ok(reviewed.results.some((r) => r.type === 'CORRECTION_REVIEW'))
  await ready({ rows: [...bank.rows].reverse() }, 'statement', 3)
  const withdrawn = await finish(await run())
  assert.ok(withdrawn.results.some((r) => r.type === 'BANK_OUTSIDE_INPUT'))
  assert.equal(withdrawn.summary.cleared, 3)
  assert.deepEqual(await counts(), { RECEIPT: 5, ALLOCATION: 5 })
  console.log(
    'PASS bank-only one-paisa shortfall, posted payout revision goes to review without reposting',
  )
}
async function oracle() {
  const refs = []
  for (let i = 0; i < 100; i += 5) {
    const attempts = await Promise.all(
      Array.from({ length: 5 }, (_, j) => sale('batch-' + (i + j))),
    )
    refs.push(...attempts.map((a) => a.providerId))
  }
  const clean = await generate('batch-clean', refs.slice(0, 97))
  const disputed = await generate('batch-fee', [refs[97]], {
    feeError: refs[97],
  })
  const extra = await generate('batch-extra', [refs[98]], { orphan: true })
  for (const item of [clean, disputed, extra])
    await ready(item.provider, item.provider.manifest.payoutRef)
  await ready(
    { rows: [...clean.bank.rows, ...disputed.bank.rows, ...extra.bank.rows] },
    'batch-bank',
  )
  const result = await finish(await run())
  const { expected, matched, cleared, held, primaryFaults } = result.summary
  assert.deepEqual(
    { expected, matched, cleared, held, primaryFaults },
    { expected: 100, matched: 98, cleared: 97, held: 2, primaryFaults: 3 },
  )
  const before = await counts()
  const replay = await finish(await run(result.runId))
  assert.deepEqual(replay.summary, result.summary)
  assert.deepEqual(await counts(), before)
  assert.equal((await request(api + 'trial-balance')).balanced, true)
  console.log(
    'PASS 100 card captures, 98 matched lines, 97 cleared, two held payouts, three primary faults, no extra postings on replay',
  )
}
try {
  if (batch) await oracle()
  else await main()
} finally {
  await Promise.all([ledger.end(), recon.end()])
}
