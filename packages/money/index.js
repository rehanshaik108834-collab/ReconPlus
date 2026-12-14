export const MAX_PAISE = 9223372036854775807n

/** @param {bigint} value */
function checked(value) {
  if (typeof value !== 'bigint' || value < -MAX_PAISE || value > MAX_PAISE)
    throw new RangeError('Invalid INR paise')
  return value
}

/** @param {unknown} value */
export function parsePaise(value, { signed = false, allowZero = false } = {}) {
  if (typeof value !== 'string' || !/^(0|-?[1-9]\d{0,18})$/.test(value))
    throw new TypeError('Expected canonical paise string')
  const amount = checked(BigInt(value))
  if ((amount < 0n && !signed) || (amount === 0n && !allowZero))
    throw new RangeError('Invalid amount for movement')
  return amount
}

/** @param {bigint} amount @param {number} basisPoints */
export function feePaise(amount, basisPoints) {
  if (
    checked(amount) < 0n ||
    !Number.isInteger(basisPoints) ||
    basisPoints < 0 ||
    basisPoints > 10000
  )
    throw new RangeError('Invalid fee inputs')
  return (amount * BigInt(basisPoints) + 5000n) / 10000n
}

/** @param {bigint} amount */
export function formatINR(amount) {
  const abs = checked(amount) < 0n ? -amount : amount
  return (
    (amount < 0n ? '-' : '') +
    '₹' +
    (abs / 100n).toLocaleString('en-IN') +
    '.' +
    String(abs % 100n).padStart(2, '0')
  )
}
