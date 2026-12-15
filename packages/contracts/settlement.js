import { z } from 'zod'
import { envelope } from './index.js'
import { charge, gateway, ref } from './provider.js'
import { MAX_PAISE } from '@reconplus/money/index.js'

export const clearingTopic = 'reconplus.clearing.v1'
export const progressTopic = 'reconplus.reconciliation.v1'
export const identifier = z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/)
export const signed = z
  .string()
  .regex(/^(0|-?[1-9]\d{0,18})$/)
  .refine(
    (v) =>
      v.replace(/^-/, '').length < 19 ||
      v.replace(/^-/, '') <= String(MAX_PAISE),
  )
export const positive = charge.shape.amountPaise
export const scope = z.strictObject({ gateway, businessDate: z.iso.date() })
export const parts = z.strictObject({
  grossPaise: signed,
  feePaise: signed,
  taxPaise: signed,
  netPaise: signed,
})
export const detail = parts.extend({
  movementRef: identifier,
  kind: identifier,
})
export const manifest = scope.extend({
  payoutRef: identifier,
  transferRef: identifier,
  currency: z.literal('INR'),
  count: z.int().min(0).max(50000),
  netPaise: signed,
})
export const booking = z.strictObject({
  accountRef: identifier,
  bankTxRef: identifier,
  transferRef: identifier,
  bookedAt: z.iso.datetime(),
  currency: z.literal('INR'),
  signedAmountPaise: signed,
})
export const account = 'DEMO_INR'
export const receipt = booking.extend({
  accountRef: z.literal(account),
  bankId: ref,
  importId: ref,
  signedAmountPaise: positive,
})
export const allocation = z.strictObject({
  bankId: ref,
  payoutId: ref,
  payoutRef: identifier,
  importId: ref,
  rowNo: z.int().positive(),
  allocationId: ref,
  movementId: ref,
  kind: z.enum(['CAPTURE', 'REFUND']),
  paymentId: ref,
  gateway,
  providerId: identifier,
  currency: z.literal('INR'),
  signedNetPaise: signed,
  transferRef: identifier,
  declaredPaise: positive,
})
const base = envelope.extend({
  aggregateType: z.literal('bank'),
  aggregateId: ref,
  producer: z.literal('recon'),
})
export const clearing = z
  .discriminatedUnion('type', [
    base.extend({ type: z.literal('BankCreditObserved'), data: receipt }),
    base.extend({ type: z.literal('AllocationApproved'), data: allocation }),
  ])
  .refine(
    (e) =>
      e.data.bankId === e.aggregateId &&
      (e.type === 'BankCreditObserved'
        ? e.sequence === 1
        : e.sequence > 1 &&
          (e.data.kind === 'CAPTURE'
            ? e.data.signedNetPaise !== '0' &&
              !e.data.signedNetPaise.startsWith('-') &&
              e.data.movementId === e.data.paymentId
            : e.data.signedNetPaise.startsWith('-'))),
  )
export const journalFact = envelope
  .extend({
    type: z.literal('JournalPosted'),
    aggregateType: z.literal('journal'),
    producer: z.literal('ledger'),
    sequence: z.literal(1),
    data: z
      .object({
        journalId: ref,
        businessKey: z.string().min(1).max(200),
        kind: z.enum(['CAPTURE', 'CHARGES', 'REFUND', 'RECEIPT', 'ALLOCATION']),
        sourceId: ref,
        currency: z.literal('INR'),
        effectiveAt: z.iso.datetime(),
        recordedAt: z.iso.datetime(),
        debitPaise: positive,
        creditPaise: positive,
        lines: z
          .array(
            z.strictObject({
              accountId: z.string(),
              side: z.enum(['DEBIT', 'CREDIT']),
              amountPaise: positive,
            }),
          )
          .min(2)
          .max(3),
      })
      .catchall(z.json()),
  })
  .refine(
    (e) =>
      e.aggregateId === e.data.journalId && e.causationId === e.data.sourceId,
  )
/** @typedef {z.infer<typeof clearing>} Clearing */
/** @typedef {z.infer<typeof journalFact>} JournalFact */
/** @typedef {z.infer<typeof detail>} Detail */
/** @typedef {z.infer<typeof booking>} Booking */
/** @typedef {z.infer<typeof manifest>} Manifest */
