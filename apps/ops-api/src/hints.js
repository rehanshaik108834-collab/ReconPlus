import { z } from 'zod'
import { envelope } from '@reconplus/contracts/index.js'
import { movementEvent, ledgerTopic } from '@reconplus/contracts/payments.js'
import { paymentTopic } from '@reconplus/contracts/webhooks.js'
import { journalFact, progressTopic } from '@reconplus/contracts/settlement.js'

const progress = envelope.extend({
  producer: z.literal('recon'),
  aggregateId: z.uuid(),
  aggregateType: z.enum(['case', 'payout', 'run']),
  type: z.enum([
    'CaseOpened',
    'CaseUpdated',
    'PayoutPosting',
    'PayoutReconciled',
    'RunProgress',
  ]),
})
export const hintSchema = z.strictObject({
  kind: z.enum(['payment', 'ledger', 'case', 'payout', 'run', 'failure']),
  id: z.uuid(),
  version: z.int().positive(),
  time: z.iso.datetime(),
})
/** Only validated identifiers cross the operations boundary.
 * @param {string} topic @param {Buffer|null|undefined} bytes */
export function hintFor(topic, bytes) {
  try {
    const payload = JSON.parse(bytes?.toString() ?? '')
    const event =
      topic === paymentTopic
        ? movementEvent.parse(payload)
        : topic === ledgerTopic
          ? journalFact.parse(payload)
          : topic === progressTopic
            ? progress.parse(payload)
            : null
    if (!event) return null
    return hintSchema.parse({
      kind:
        topic === paymentTopic
          ? 'payment'
          : topic === ledgerTopic
            ? 'ledger'
            : event.aggregateType,
      id: event.aggregateId,
      version: event.sequence,
      time: event.occurredAt,
    })
  } catch {
    return null
  }
}
