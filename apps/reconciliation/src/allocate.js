import { randomUUID } from 'node:crypto'
import { agrees } from './match.js'
import { emit, hash } from './store.js'

/** @typedef {import('pg').PoolClient} Client */
/** @typedef {ReturnType<typeof import('./match.js').match>['groups'][number]} Group */
/** @param {Client} c @param {string} runId @param {Group} group @param {boolean} overdue */
export async function settle(
  c,
  runId,
  { payout, issues, clean, bank },
  overdue,
) {
  const { manifest: m, id } = payout
  const digest = hash(JSON.stringify([m, payout.lines]))
  const { rows: existing } = await c.query(
    `SELECT * FROM app.payout_matches WHERE (gateway=$1 AND payout_ref=$2)
 OR bank_id=$3 OR payout_id IN (SELECT payout_id FROM app.allocations WHERE movement_id=ANY($4::uuid[]))`,
    [m.gateway, m.payoutRef, bank?.id, clean.map((l) => l.movement.id)],
  )
  const previous = existing[0]
  /** @param {string} type @param {unknown} observed */
  function flag(type, observed) {
    issues.push({ type, key: m.payoutRef, payoutId: id, expected: m, observed })
  }
  if (
    previous &&
    (existing.length > 1 ||
      previous.digest !== digest ||
      previous.bank_id !== bank?.id ||
      issues.length)
  )
    flag(
      'CORRECTION_REVIEW',
      existing.map((r) => r.payout_id),
    )
  const proof = {
    payoutId: id,
    payoutRef: m.payoutRef,
    bankId: bank?.id ?? null,
    receiptId: bank?.journal?.journalId ?? null,
    declaredPaise: m.netPaise,
    bankPaise: bank?.booking.signedAmountPaise ?? null,
    matched: clean.length,
  }
  if (!bank || issues.length || !bank.journal) {
    if (!issues.length && overdue) flag('RECEIPT_GAP', bank?.booking)
    return {
      ...proof,
      status: issues.length ? 'PAYOUT_HELD' : 'REPORTED',
      residualPaise: bank?.booking.signedAmountPaise ?? null,
      cleared: 0,
    }
  }
  const payoutId = previous?.payout_id ?? id
  if (!previous) {
    await c.query(
      'INSERT INTO app.payout_matches(payout_id,gateway,payout_ref,bank_id,digest) VALUES($1,$2,$3,$4,$5)',
      [id, m.gateway, m.payoutRef, bank.id, digest],
    )
    await emit(c, 'PayoutPosting', id, 1, runId, {
      payoutId: id,
      bankId: bank.id,
    })
  }
  // Reserve in bounded chunks. Refund debits to receivables must precede positive allocations.
  const { rows } = await c.query(
    `SELECT a.*,j.fact FROM app.allocations a
 LEFT JOIN app.journal_facts j ON j.business_key='ALLOCATION:'||a.movement_id::text WHERE a.payout_id=$1`,
    [payoutId],
  )
  const reserved = new Map(rows.map((r) => [r.movement_id, r]))
  const sorted = clean
    .slice()
    .sort(
      (a, b) =>
        Number(b.line.kind === 'REFUND') - Number(a.line.kind === 'REFUND'),
    )
  let residual = BigInt(m.netPaise),
    sent = 0
  const confirmed = []
  for (const [n, { movement, rowNo, line }] of sorted.entries()) {
    const item = reserved.get(movement.id)
    if (!item) {
      if (sent >= 100) continue
      const allocationId = randomUUID()
      const event = await emit(c, 'AllocationApproved', bank.id, n + 2, runId, {
        allocationId,
        bankId: bank.id,
        payoutId,
        payoutRef: m.payoutRef,
        importId: id,
        rowNo,
        kind: movement.kind,
        movementId: movement.id,
        paymentId: movement.payment_id,
        gateway: m.gateway,
        providerId: movement.provider_ref,
        currency: m.currency,
        transferRef: m.transferRef,
        signedNetPaise: line.netPaise,
        declaredPaise: m.netPaise,
      })
      await c.query(
        'INSERT INTO app.allocations(id,movement_id,payout_id,row_no,signed_net,event_id) VALUES($1,$2,$3,$4,$5,$6)',
        [allocationId, movement.id, payoutId, rowNo, line.netPaise, event],
      )
      sent++
      continue
    }
    const j = item.fact
    if (!j) continue
    const amount = BigInt(line.netPaise)
    if (
      j.kind !== 'ALLOCATION' ||
      j.sourceId !== item.event_id ||
      j.paymentId !== movement.payment_id ||
      j.payoutId !== payoutId ||
      j.bankId !== bank.id ||
      j.allocationId !== item.id ||
      j.movementId !== movement.id ||
      j.providerId !== movement.provider_ref ||
      j.gateway !== m.gateway ||
      j.transferRef !== m.transferRef ||
      j.signedNetPaise !== line.netPaise ||
      j.rowNo !== rowNo ||
      !agrees(j, { UNALLOCATED: amount, ['RECEIVABLE:' + m.gateway]: -amount })
    ) {
      flag('ALLOCATION_MISMATCH', item.id)
      break
    }
    residual -= amount
    confirmed.push(item.id)
  }
  if (confirmed.length)
    await c.query(
      "UPDATE app.allocations SET status='CONFIRMED' WHERE id=ANY($1) AND status='POSTING'",
      [confirmed],
    )
  if (
    overdue &&
    confirmed.length !== clean.length &&
    reserved.size === clean.length
  )
    flag('ALLOCATION_GAP', confirmed.length)
  const done =
    !issues.length && confirmed.length === clean.length && residual === 0n
  if (done && previous?.status !== 'RECONCILED') {
    await c.query(
      "UPDATE app.payout_matches SET status='RECONCILED' WHERE payout_id=$1",
      [payoutId],
    )
    await emit(c, 'PayoutReconciled', payoutId, 2, runId, {
      payoutId,
      bankId: bank.id,
      netPaise: m.netPaise,
      count: clean.length,
    })
  }
  return {
    ...proof,
    allocationPayoutId: payoutId,
    status: issues.length ? 'PAYOUT_HELD' : done ? 'RECONCILED' : 'POSTING',
    residualPaise: String(residual),
    cleared: done ? confirmed.length : 0,
  }
}
