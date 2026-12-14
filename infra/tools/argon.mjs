import crypto from 'node:crypto'

const prefix = '$argon2id$v=19$m=19456,t=2,p=1$'
/** @param {string} message @param {Buffer} nonce @returns {Promise<Buffer>} */
function derive(message, nonce) {
  // The Node 26 container provides Argon2id. Fail closed on older runtimes.
  const argon = Reflect.get(crypto, 'argon2')
  if (typeof argon !== 'function')
    throw new Error('Argon2id requires the service runtime')
  return new Promise((resolve, reject) =>
    argon(
      'argon2id',
      {
        message,
        nonce,
        memory: 19456,
        passes: 2,
        parallelism: 1,
        tagLength: 32,
      },
      /** @param {Error|null} err @param {Buffer} key */ (err, key) =>
        err ? reject(err) : resolve(key),
    ),
  )
}
/** @param {string} password */
export async function encodePassword(password) {
  const salt = crypto.randomBytes(16)
  const key = await derive(password, salt)
  return (
    prefix +
    salt.toString('base64').replace(/=+$/, '') +
    '$' +
    key.toString('base64').replace(/=+$/, '')
  )
}
/** @param {string} password @param {string|undefined} stored */
export async function verifyPassword(password, stored) {
  const fields = stored?.startsWith(prefix)
    ? stored.slice(prefix.length).split('$')
    : []
  const salt = Buffer.from(fields[0] ?? '', 'base64'),
    expected = Buffer.from(fields[1] ?? '', 'base64')
  const actual = await derive(
    password,
    salt.length === 16 ? salt : Buffer.alloc(16),
  )
  return (
    fields.length === 2 &&
    salt.length === 16 &&
    expected.length === 32 &&
    crypto.timingSafeEqual(actual, expected)
  )
}
