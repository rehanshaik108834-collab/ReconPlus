import { expect, test } from 'vitest'
import { clearing } from '@reconplus/contracts/settlement.js'
import { clearingJournal } from '../src/clearing.js'

const id = () => crypto.randomUUID()
const bankId = id(),
  paymentId = id()
const base = {
  eventId: id(),
  aggregateId: bankId,
  aggregateType: 'bank',
  producer: 'recon',
  schemaVersion: 1,
  occurredAt: new Date().toISOString(),
  correlationId: id(),
  causationId: id(),
  traceparent: null,
}
const credit = {
  ...base,
  type: 'BankCreditObserved',
  sequence: 1,
  data: {
    bankId,
    importId: id(),
    bankTxRef: 'booking',
    accountRef: 'DEMO_INR',
    currency: 'INR',
    transferRef: 'transfer',
    bookedAt: base.occurredAt,
    signedAmountPaise: '107168',
  },
}
const approval = {
  ...base,
  type: 'AllocationApproved',
  sequence: 2,
  data: {
    bankId,
    importId: id(),
    paymentId,
    movementId: paymentId,
    providerId: 'pay_1',
    payoutId: id(),
    payoutRef: 'batch',
    rowNo: 1,
    kind: 'CAPTURE',
    allocationId: id(),
    gateway: 'MOCK_STRIPE',
    currency: 'INR',
    transferRef: 'transfer',
    signedNetPaise: '117168',
    declaredPaise: '107168',
  },
}

test('business identity is independent of JSON property order and event ID', () => {
  for (const input of [credit, approval]) {
    const original = clearingJournal(clearing.parse(input))
    const event = clearing.parse({ ...input, eventId: id() })
    Object.assign(event, {
      data: Object.fromEntries(Object.entries(event.data).reverse()),
    })
    expect(clearingJournal(event)).toEqual(original)
    const changed = clearing.parse({
      ...input,
      data: { ...input.data, transferRef: 'other' },
    })
    expect(clearingJournal(changed).fingerprint).not.toEqual(
      original.fingerprint,
    )
  }
})
test('refund allocations restore the receivable and reduce the next available payout', () => {
  const event = clearing.parse({
    ...approval,
    data: {
      ...approval.data,
      kind: 'REFUND',
      movementId: id(),
      signedNetPaise: '-10000',
    },
  })
  expect(clearingJournal(event).lines).toEqual([
    { accountId: 'UNALLOCATED', amountPaise: '10000', side: 'CREDIT' },
    {
      accountId: 'RECEIVABLE:MOCK_STRIPE',
      amountPaise: '10000',
      side: 'DEBIT',
    },
  ])
})
test('clearing cannot invent a credit from a debit or use an inconsistent payment identity', () => {
  for (const change of [
    { accountRef: 'different' },
    { bankId: id() },
    { signedAmountPaise: '-1' },
    { currency: 'USD' },
  ])
    expect(
      clearing.safeParse({ ...credit, data: { ...credit.data, ...change } })
        .success,
    ).toBe(false)
  for (const change of [
    { movementId: id() },
    { signedNetPaise: '0' },
    { kind: 'REFUND' },
    { bankId: id() },
  ])
    expect(
      clearing.safeParse({ ...approval, data: { ...approval.data, ...change } })
        .success,
    ).toBe(false)
})
