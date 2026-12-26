import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { seedClient } from './seed.mjs'

const percent = z.int().min(0).max(100)
const settings = z.strictObject({
  gateway: z.enum(['MOCK_RAZORPAY', 'MOCK_STRIPE']),
  count: z.int().min(1).max(3),
  seed: z.int().min(0).max(4294967295),
  decline: percent,
  drop: percent,
  delay: z.int().min(0).max(90),
  copies: z.int().min(0).max(3),
  reorder: z.boolean(),
})

// The supervisor authenticates privately once per generation. No guest paths,
// credentials, scenario IDs or arbitrary commands pass through to operations.
export function experimentClient(environment, signal) {
  const client = seedClient(environment, signal)
  let login
  function session() {
    return (login ??= client.login('admin').catch((e) => {
      login = undefined
      throw e
    }))
  }
  return {
    async start(input, key) {
      const admin = await session()
      const { scenarioId } = await admin.post(
        '/chaos/scenarios',
        'lab-' + key,
        {
          seed: input.seed,
          failureBps: input.decline * 100,
          dropBps: input.drop * 100,
          delayMs: input.delay * 1000,
          duplicateCount: input.copies,
          outOfOrder: input.reorder,
        },
      )
      const { jobId } = await admin.post('/chaos/bursts', 'lab-' + key, {
        scenarioId,
        gateway: input.gateway,
        count: input.count,
      })
      return z.uuid().parse(jobId)
    },
    async progress(id) {
      return (await session()).get('/jobs/' + id)
    },
    async posted(id) {
      const result = await (
        await session()
      ).get('/payments/' + id + '/timeline')
      if (!result.journals || result.journalsTruncated)
        throw Error('Incomplete journal evidence')
      return result.journals.some((j) => j.kind === 'CAPTURE')
    },
  }
}

export function experiments(client, used = new Set()) {
  const runs = new Map()
  const remaining = () => 5 - used.size
  const reply = (status, body = {}) => ({ status, body })
  async function submit(id, raw) {
    const parsed = settings.safeParse(raw)
    if (!z.uuid().safeParse(id).success || !parsed.success) return reply(400)
    let run = runs.get(id)
    if (run && JSON.stringify(run.input) !== JSON.stringify(parsed.data))
      return reply(409)
    if (!run) {
      if (used.has(id)) return reply(409)
      if (!remaining()) return reply(429)
      // Reserve before either upstream request. A lost reply never buys another run.
      used.add(id)
      run = {
        id,
        input: Object.freeze(parsed.data),
        key: randomUUID(),
        posted: new Set(),
        state: 'Submitting',
      }
      runs.set(id, run)
    }
    if (run.job) return reply(202, { id })
    if (!run.starting) {
      run.state = 'Submitting'
      run.starting = client
        .start(run.input, run.key)
        .then((job) => {
          run.job = job
          run.state = 'Running'
          return reply(202, { id })
        })
        .catch(() => {
          run.state = 'Retry required'
          return reply(503)
        })
        .finally(() => {
          run.starting = null
        })
    }
    return run.starting
  }
  async function measure(run) {
    if (!run.finished) {
      const job = await client.progress(run.job)
      if (
        job.jobId !== run.job ||
        job.gateway !== run.input.gateway ||
        job.items.length !== run.input.count
      )
        throw Error('Mismatched job')
      const items = job.items.map(({ paymentId, status, recovered }) =>
        Object.freeze({
          paymentId: z.uuid().parse(paymentId),
          status,
          recovered,
        }),
      )
      run.items = Object.freeze(items)
      run.finished =
        job.status === 'COMPLETED' &&
        items.every((i) => ['CAPTURED', 'FAILED'].includes(i.status))
      run.state = run.finished
        ? 'Finished'
        : job.status === 'REVIEW'
          ? 'Review'
          : 'Running'
    }
    // Payment results freeze independently of the asynchronous journal checks.
    for (const item of run.items) {
      if (
        item.status === 'CAPTURED' &&
        !run.posted.has(item.paymentId) &&
        (await client.posted(item.paymentId))
      )
        run.posted.add(item.paymentId)
    }
    run.complete =
      run.finished &&
      run.posted.size ===
        run.items.filter((i) => i.status === 'CAPTURED').length
  }
  async function refresh(run) {
    if (!run.job || run.complete) return
    if (run.checking) return run.checking
    if (Date.now() < run.next) return
    run.checking = measure(run)
      .then(
        () => {
          run.stale = false
        },
        () => {
          run.stale = true
        },
      )
      .finally(() => {
        run.checking = null
        run.next = Date.now() + 1500
      })
    return run.checking
  }
  async function history() {
    const rows = [...runs.values()]
    await Promise.all(rows.map(refresh))
    return {
      remaining: remaining(),
      runs: rows.map(
        ({ id, input, state, items, posted, complete, stale }) => ({
          id,
          input,
          state,
          items: items ?? [],
          posted: posted.size,
          complete: !!complete,
          stale: !!stale,
        }),
      ),
    }
  }
  return { submit, history }
}
