import { timingSafeEqual } from 'node:crypto'
import { ApiError } from './index.js'

/** @param {string} token @param {()=>boolean} accepting @returns {import('express').RequestHandler} */
export function serviceAuth(token, accepting) {
  if (!/^[0-9a-f]{64}$/.test(token))
    throw new Error('Invalid service credential')
  const expected = Buffer.from('Bearer ' + token)
  return (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    const actual = Buffer.from(req.get('authorization') ?? '')
    if (actual.length !== expected.length || !timingSafeEqual(expected, actual))
      throw new ApiError('UNAUTHORIZED')
    if (!accepting()) throw new ApiError('UNAVAILABLE')
    next()
  }
}
