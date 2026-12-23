import { z } from 'zod'

// The supervisor supplies the fixed, bounded baseline for one disposable generation.
export const sandboxScope = z
  .string()
  .max(1250)
  .refine((value) => {
    const [kind, ...ids] = value.split(',')
    return (
      ['preloaded', 'mine', 'simulator'].includes(kind) &&
      ids.length > 0 &&
      ids.length <= 32 &&
      ids.every((id) => z.uuid().safeParse(id).success)
    )
  })
  .optional()

// Persist the sandbox policy in the immutable, server-issued order reference.
// Only isolated services opt in. Payment retries and refunds never change it.
export const confirmation = z.enum(['AL', 'RL', 'AD', 'RD'])
/** @param {string} orderRef @param {boolean} enabled */
export function recoveryPolicy(orderRef, enabled) {
  if (enabled && guideDate(orderRef, true))
    return { lookupMs: 8000, delivery: { dropBps: 10000 } }
  const code =
    enabled &&
    /^PRESS-(A[LD]|R[LD])-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.exec(
      orderRef,
    )?.[1]
  if (!code) return null
  const accelerated = code[0] === 'A'
  return {
    lookupMs: accelerated ? 8000 : 60000,
    delivery:
      code[1] === 'L'
        ? { dropBps: 10000 }
        : { delayMs: accelerated ? 20000 : 85000 },
  }
}

// Guided checkout reserves one synthetic UPI settlement day. Event times stay real.
export const guidePattern =
  '^GUIDE-([0-9]{4}-[0-9]{2}-[0-9]{2})-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
/** @param {string} orderRef @param {boolean} enabled */
export function guideDate(orderRef, enabled) {
  return enabled ? (new RegExp(guidePattern).exec(orderRef)?.[1] ?? null) : null
}
