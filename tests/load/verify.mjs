import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { databases, close, counts } from './data.mjs'

// This test-side comparison runs only after all queues have drained. No owner
// service gets a second database credential or writes to a peer's tables.
export async function verify(db) {
  const result = await counts(db)
  const total = result.total
  assert.ok(total > 0)
  for (const field of ['captured', 'movements'])
    assert.equal(result[field], total, field)
  for (const field of ['journals', 'facts'])
    assert.equal(result[field], total * 2, field)
  const rows = async (owner, sql) => (await db[owner].query(sql)).rows
  const payments = await rows(
    'payments',
    `SELECT a.id,a.provider_id,a.gateway,o.order_ref,o.amount_paise,a.expected_fee,a.expected_tax,h.event_id
 FROM app.attempts a JOIN app.orders o ON o.id=a.order_id JOIN app.state_history h ON h.payment_id=a.id AND h.to_state='CAPTURED'
 WHERE o.status='PAID' AND a.review_reason IS NULL ORDER BY a.id`,
  )
  assert.equal(payments.length, total)
  assert.equal(new Set(payments.map((p) => p.order_ref)).size, total)
  const operations = await rows(
    'simulator',
    `SELECT request_ref AS id,provider_id,gateway,order_ref,amount_paise FROM app.provider_operations WHERE status='CAPTURED' ORDER BY request_ref`,
  )
  assert.equal(operations.length, total)
  const deliveries = await rows(
    'simulator',
    `SELECT event_id,request_ref AS id,state FROM app.deliveries ORDER BY event_id`,
  )
  const receipts = await rows(
    'intake',
    `SELECT provider_event_id AS event_id,normalized->>'requestRef' AS id FROM app.receipts ORDER BY provider_event_id`,
  )
  assert.equal(deliveries.length, total)
  assert.equal(new Set(deliveries.map((d) => d.id)).size, total)
  const acknowledged = deliveries.filter((d) => d.state === 'SENT')
  const dropped = deliveries.filter((d) => d.state === 'DROPPED')
  const exhausted = deliveries.filter((d) => d.state === 'EXHAUSTED')
  assert.equal(acknowledged.length + dropped.length + exhausted.length, total)
  const archived = new Map(receipts.map((r) => [r.event_id, r.id]))
  for (const d of acknowledged) assert.equal(archived.get(d.event_id), d.id)
  const possible = new Map(
    [...acknowledged, ...exhausted].map((d) => [d.event_id, d.id]),
  )
  for (const r of receipts) assert.equal(possible.get(r.event_id), r.id)
  const recoveries = await rows(
    'payments',
    "SELECT payment_id AS id FROM app.lookup_history WHERE outcome='APPLIED'",
  )
  const lookedUp = new Set(recoveries.map((r) => r.id))
  assert.equal(lookedUp.size, recoveries.length)
  for (const d of deliveries)
    if (!archived.has(d.event_id)) assert.ok(lookedUp.has(d.id))
  assert.deepEqual(
    deliveries.map((d) => d.id).sort(),
    payments.map((p) => p.id),
  )
  assert.equal(archived.size, acknowledged.length + exhausted.length)
  const recoveredDrops = dropped.filter((d) => lookedUp.has(d.id)).length
  assert.equal(recoveredDrops, dropped.length)
  const paymentIds = new Set(payments.map((p) => p.id))
  for (const id of lookedUp) assert.ok(paymentIds.has(id))
  const projections = await rows(
    'recon',
    "SELECT payment_id AS id,provider_ref AS provider_id,event_id,fact->>'amountPaise' AS amount_paise FROM app.movements WHERE kind='CAPTURE' ORDER BY payment_id",
  )
  const books = await rows(
    'ledger',
    `SELECT j.payment_id AS id,j.provider_id,j.source_id,j.kind,j.id AS journal_id,j.business_key,
 sum(p.amount) FILTER (WHERE side='DEBIT') AS debit,sum(p.amount) FILTER (WHERE side='CREDIT') AS credit,
 jsonb_object_agg(p.account_id, (CASE WHEN p.side='DEBIT' THEN p.amount ELSE -p.amount END)::text) AS lines
 FROM app.journals j JOIN app.postings p ON p.journal_id=j.id WHERE j.sealed GROUP BY j.id ORDER BY j.payment_id,j.kind`,
  )
  const facts = await rows(
    'recon',
    'SELECT journal_id,source_id,business_key FROM app.journal_facts',
  )
  const byId = new Map(facts.map((f) => [f.journal_id, f]))
  assert.equal(books.length, total * 2)
  let gross = 0n,
    debit = 0n,
    credit = 0n
  const hash = createHash('sha256')
  for (const [i, payment] of payments.entries()) {
    const { id, provider_id, gateway, amount_paise, order_ref, event_id } =
      payment
    assert.deepEqual(operations[i], {
      id,
      provider_id,
      gateway,
      amount_paise,
      order_ref,
    })
    assert.deepEqual(projections[i], {
      id,
      provider_id,
      event_id,
      amount_paise,
    })
    const amount = BigInt(amount_paise),
      fee = (amount * 2n + 50n) / 100n,
      tax = (fee * 18n + 50n) / 100n
    assert.equal(payment.expected_fee, String(fee))
    assert.equal(payment.expected_tax, String(tax))
    gross += amount
    const account = 'RECEIVABLE:' + gateway
    for (const [offset, kind] of ['CAPTURE', 'CHARGES'].entries()) {
      const journal = books[i * 2 + offset]
      assert.equal(journal.id, id)
      assert.equal(journal.provider_id, provider_id)
      assert.equal(journal.source_id, event_id)
      assert.equal(journal.kind, kind)
      assert.equal(journal.debit, journal.credit)
      assert.deepEqual(
        journal.lines,
        offset === 0
          ? { [account]: amount_paise, SALES: String(-amount) }
          : {
              PROCESSING_FEE: String(fee),
              FEE_TAX: String(tax),
              [account]: String(-fee - tax),
            },
      )
      assert.deepEqual(byId.get(journal.journal_id), {
        journal_id: journal.journal_id,
        source_id: event_id,
        business_key: kind + ':' + id,
      })
      hash.update(JSON.stringify(journal))
      debit += BigInt(journal.debit)
      credit += BigInt(journal.credit)
    }
  }
  for (const owner of ['intake', 'payments', 'ledger', 'recon', 'ops']) {
    assert.equal(
      (
        await rows(
          owner,
          'SELECT 1 FROM app.outbox WHERE published_at IS NULL LIMIT 1',
        )
      ).length,
      0,
      owner + ' unpublished',
    )
    if (owner !== 'intake')
      assert.equal(
        (
          await rows(
            owner,
            "SELECT 1 FROM app.failed_deliveries WHERE status<>'RESOLVED' LIMIT 1",
          )
        ).length,
        0,
        owner + ' quarantine',
      )
  }
  const [{ duplicates }] = await rows(
    'intake',
    'SELECT coalesce(sum(duplicates),0)::text AS duplicates FROM app.receipt_replays',
  )
  const [{ imports }] = await rows(
    'recon',
    "SELECT coalesce(sum(row_count),0)::int AS imports FROM app.imports WHERE status='READY'",
  )
  const files = await rows(
    'recon',
    "SELECT hash,encode(sha256(original),'hex') AS actual FROM app.imports WHERE status='READY' ORDER BY id",
  )
  for (const file of files) assert.equal(file.actual, file.hash)
  const lines = await rows(
    'recon',
    'SELECT payout_id,row_no,detail FROM app.payout_lines ORDER BY payout_id,row_no',
  )
  assert.equal(lines.length, imports)
  const audit = await rows('ops', 'SELECT * FROM app.audit_events ORDER BY id')
  const digest = (data) =>
    createHash('sha256').update(JSON.stringify(data)).digest('hex')
  const [{ conflicts }] = await rows(
    'intake',
    'SELECT count(*)::int AS conflicts FROM app.delivery_conflicts',
  )
  assert.equal(conflicts, 0)
  assert.equal(debit, credit)
  return {
    payments: total,
    receipts: receipts.length,
    dropped: dropped.length,
    exhausted: exhausted.length,
    acknowledged: acknowledged.length,
    recovered: recoveries.length,
    recoveredDrops,
    recoveredWithReceipt: recoveries.length - recoveredDrops,
    duplicates,
    conflicts,
    imports,
    importDigest: digest([files, lines]),
    auditEvents: audit.length,
    auditDigest: digest(audit),
    journals: books.length,
    grossPaise: String(gross),
    debitPaise: String(debit),
    creditPaise: String(credit),
    driftPaise: String(debit - credit),
    journalDigest: hash.digest('hex'),
  }
}
if (['source', 'checkpoint', 'diagnose'].includes(process.argv[2])) {
  const db = databases()
  try {
    console.log('RESULT ' + JSON.stringify(await verify(db)))
  } finally {
    await close(db)
  }
}
