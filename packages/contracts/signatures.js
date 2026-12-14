import { createHmac, timingSafeEqual } from 'node:crypto'

/** @param {Buffer} body @param {number} timestamp Unix seconds @param {Buffer} key */
export function sign(body, timestamp, key) {
  if (
    !Buffer.isBuffer(body) ||
    !Buffer.isBuffer(key) ||
    key.length < 32 ||
    !Number.isSafeInteger(timestamp) ||
    timestamp < 0
  )
    throw new TypeError('Invalid signing inputs')
  return createHmac('sha256', key)
    .update(String(timestamp) + '.')
    .update(body)
    .digest('hex')
}

/** @param {Buffer} body @param {{timestamp:string,signature:string,keyId:string}} headers @param {ReadonlyMap<string,Buffer>} keys */
export function verify(
  body,
  { timestamp, signature, keyId },
  keys,
  now = Date.now(),
) {
  const key = keys.get(keyId)
  if (
    !key ||
    typeof signature !== 'string' ||
    !/^[a-f0-9]{64}$/.test(signature) ||
    typeof timestamp !== 'string' ||
    !/^\d{10}$/.test(timestamp) ||
    !Number.isFinite(now) ||
    Math.abs(Math.floor(now / 1000) - Number(timestamp)) > 300
  )
    return false
  return timingSafeEqual(
    Buffer.from(signature, 'hex'),
    Buffer.from(sign(body, Number(timestamp), key), 'hex'),
  )
}
