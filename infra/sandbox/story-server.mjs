import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import express from 'express'

// No connection to the slot, session store or operations API.
export function storyServer(dist = resolve('apps/console/dist')) {
  const assets = express.static(resolve(dist, 'assets'), {
    index: false,
    redirect: false,
    dotfiles: 'deny',
  })
  const app = express().disable('x-powered-by')
  app.use((_req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Strict-Transport-Security': 'max-age=86400',
      'Content-Security-Policy':
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
    })
    next()
  })
  app.get('/', (_req, res) =>
    res.type('html').send(readFileSync(resolve(dist, 'index.html'))),
  )
  app.use('/assets', assets)
  app.use((_req, res) => res.sendStatus(404))
  app.use((err, req, res, next) => {
    void next
    return res.headersSent ? res.destroy() : res.sendStatus(503)
  })
  return app
}
