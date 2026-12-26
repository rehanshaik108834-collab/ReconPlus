import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { businessDate, upi } from './business.mjs'
import { seedClient, upload, until } from './seed.mjs'
import { purchase } from './catalog.mjs'

export function reports(provider, bank, charge, refund) {
  const capture = provider.lines.find((l) => l.kind === 'CAPTURE')
  const returned = provider.lines.find((l) => l.kind === 'REFUND')
  assert.equal(provider.lines.length, 2)
  assert.equal(capture.movementRef, charge)
  assert.equal(returned.movementRef, refund)
  assert.equal(returned.netPaise, '-1')
  assert.equal(bank.rows.length, 1)
  assert.equal(provider.manifest.transferRef, bank.rows[0].transferRef)
  assert.equal(provider.manifest.netPaise, bank.rows[0].signedAmountPaise)
  assert.equal(
    BigInt(capture.netPaise) - BigInt(provider.manifest.netPaise),
    1n,
  )
  // Simulate an incomplete first provider statement. Keep the bank booking immutable.
  return {
    manifest: { ...provider.manifest, count: 1, netPaise: capture.netPaise },
    lines: [capture],
  }
}

export function journey(environment, signal, merchant) {
  const client = seedClient(environment, signal)
  const key = randomUUID()
  const product = purchase({
    method: 'upi',
    items: [{ sku: 'dawn', quantity: 1 }],
  })
  const view = { step: 'checkout', amount: product.amountPaise, journals: [] }
  let finance,
    admin,
    scope,
    etag,
    charge,
    refund,
    bankId,
    provider,
    first,
    second,
    original
  const ref = 'GUIDE-' + key
  async function books() {
    const page = await finance.get(
      '/ledger/journals?paymentId=' + view.paymentId,
    )
    assert.ok(!page.nextCursor)
    return page.items.map(
      ({ id, paymentId, kind, debitPaise, creditPaise, postings }) => {
        assert.equal(paymentId, view.paymentId)
        assert.equal(debitPaise, creditPaise)
        return {
          id,
          kind,
          amount: debitPaise,
          postings: postings.map(({ accountId, side, amountPaise }) => ({
            accountId,
            side,
            amountPaise,
          })),
        }
      },
    )
  }
  async function checkout() {
    scope ??= {
      gateway: upi,
      businessDate: businessDate(new Date(Date.now() + 2 * 86400000)),
    }
    view.day = scope.businessDate
    view.orderRef = 'GUIDE-' + view.day + '-' + key
    const result = await merchant(
      '/payments',
      {
        orderRef: view.orderRef,
        gateway: upi,
        currency: 'INR',
        amountPaise: view.amount,
      },
      key,
    )
    assert.equal(result.status, 202)
    view.paymentId = result.body.paymentId
    finance ??= await client.login('finance')
    view.notice =
      'Waiting for the payment worker to recover the missing confirmation…'
    const path = '/payments/' + view.paymentId
    const payment = await until(
      'guide capture',
      () => finance.get(path),
      (p) => p.status === 'CAPTURED',
      90000,
    )
    assert.equal(payment.orderRef, view.orderRef)
    charge = payment.providerId
    const { items } = await finance.get(path + '/timeline')
    const start = items.find(
      (e) => e.kind === 'PAYMENT' && e.outcome === 'PENDING',
    )
    const lookup = items.find(
      (e) => e.kind === 'LOOKUP' && e.outcome === 'APPLIED',
    )
    assert.ok(lookup && start)
    view.elapsed = Date.parse(lookup.occurredAt) - Date.parse(start.occurredAt)
    view.journals = await until(
      'capture postings',
      books,
      (rows) =>
        rows.some((j) => j.kind === 'CAPTURE') &&
        rows.some((j) => j.kind === 'CHARGES'),
    )
  }
  async function issueRefund() {
    const path = '/payments/' + view.paymentId
    if (!etag) {
      const detail = await finance.read(path)
      etag = detail.headers.get('etag')
      assert.ok(etag)
    }
    const { refundId } = await finance.post(
      path + '/refunds',
      ref,
      {
        refundRef: ref,
        amountPaise: '1',
        reason: 'Guided one-paisa price adjustment',
      },
      { 'if-match': etag },
    )
    const r = await until(
      'guide refund',
      () => finance.get('/refunds/' + refundId),
      (r) => r.status === 'SUCCEEDED',
    )
    assert.equal(r.paymentId, view.paymentId)
    assert.equal(r.amountPaise, '1')
    refund = r.providerId
    view.journals = await until('refund posting', books, (rows) =>
      rows.some((j) => j.kind === 'REFUND'),
    )
  }
  async function run(stage, providerId) {
    const { runId } = await finance.post(
      '/reconciliation/runs',
      stage + '-' + key,
      { ...scope, providerImportIds: [providerId], bankImportIds: [bankId] },
    )
    const result = await until(
      'guide reconciliation',
      () => finance.get('/reconciliation/runs/' + runId),
      (r) => {
        assert.notEqual(r.status, 'FAILED')
        return r.status === 'COMPLETED'
      },
      150000,
    )
    assert.equal(result.summary.expected, 2)
    assert.equal(result.summary.payouts.length, 1)
    const proof = result.summary.payouts[0]
    assert.equal(proof.payoutId, providerId)
    assert.ok(proof.receiptId)
    return { proof, runId }
  }
  async function hold() {
    admin ??= await client.login('admin')
    const job = await admin.post('/chaos/payouts', ref, {
      ...scope,
      payoutRef: ref,
    })
    const path = '/chaos/payouts/' + job.jobId
    provider = await admin.get(path + '/provider')
    const bank = await admin.get(path + '/bank')
    const incomplete = reports(provider, bank, charge, refund)
    first ??= await upload(finance, scope, 'PROVIDER', ref, incomplete)
    bankId ??= await upload(finance, scope, 'BANK', ref, bank)
    const { proof, runId } = await run('held', first)
    assert.equal(proof.status, 'PAYOUT_HELD')
    assert.equal(proof.cleared, 0)
    const cases = await finance.get(
      '/exceptions?runId=' + runId + '&type=BANK_AMOUNT',
    )
    const issue = cases.items.find(
      (i) => i.evidence.payoutId === first && i.evidence.difference === '-1',
    )
    assert.ok(issue)
    assert.equal(issue.status, 'OPEN')
    view.held = {
      runId,
      caseId: issue.caseId,
      receipt: proof.receiptId,
      payoutId: first,
      expected: proof.declaredPaise,
      received: proof.bankPaise,
    }
  }
  async function clear(replay) {
    second ??= await upload(finance, scope, 'PROVIDER', ref, provider, 2)
    const { proof, runId } = await run(replay ? 'verify' : 'correct', second)
    assert.equal(proof.status, 'RECONCILED')
    assert.equal(proof.receiptId, view.held.receipt)
    assert.equal(proof.cleared, 2)
    assert.equal(proof.residualPaise, '0')
    const issue = await finance.get('/exceptions/' + view.held.caseId)
    assert.equal(issue.status, 'RESOLVED')
    const rows = await books()
    assert.equal(rows.filter((j) => j.kind === 'ALLOCATION').length, 2)
    const ids = rows.map((j) => j.id).sort()
    if (replay) {
      assert.deepEqual(ids, original)
      view.replay = runId
    } else {
      original = ids
      view.journals = rows
      view.corrected = {
        runId,
        payoutId: second,
        net: proof.declaredPaise,
        residual: proof.residualPaise,
      }
    }
  }
  const steps = {
    checkout: [checkout, 'refund'],
    refund: [issueRefund, 'settle'],
    settle: [hold, 'correct'],
    correct: [() => clear(false), 'verify'],
    verify: [() => clear(true), 'done'],
  }
  return {
    read: () => ({ ...view }),
    start(step) {
      if (!Object.hasOwn(steps, step)) return 400
      if (step !== view.step)
        return Object.keys(steps).indexOf(step) <
          (view.step === 'done' ? 5 : Object.keys(steps).indexOf(view.step))
          ? 202
          : 409
      if (view.busy) return 202
      view.busy = true
      view.error = false
      view.notice = null
      const [work, next] = steps[step]
      void work()
        .then(
          () => {
            view.step = next
          },
          (error) => {
            if (!signal.aborted) {
              console.error(
                'Guide failed',
                step,
                error.code ?? error.name,
                error.stack
                  ?.split('\n')
                  .find((line) => line.includes('journey.mjs')),
              )
              view.error = true
            }
          },
        )
        .finally(() => {
          view.busy = false
          view.notice = null
        })
      return 202
    },
  }
}
