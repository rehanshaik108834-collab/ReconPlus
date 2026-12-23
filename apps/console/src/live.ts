import { useEffect, useState } from 'react'
import { io } from 'socket.io-client'
import { cache, useSession } from './api'
type Hint = {
  kind: 'payment' | 'ledger' | 'case' | 'payout' | 'run' | 'failure'
  id: string
  version: number
  time: string
}
const routes = {
  payment: ['payments', 'refunds', 'ledger', 'jobs'],
  ledger: ['ledger', 'payments', 'reconciliation', 'payouts'],
  case: ['exceptions', 'reconciliation', 'payouts', 'payments'],
  payout: ['payouts', 'reconciliation', 'payments', 'exceptions'],
  run: ['reconciliation', 'payouts', 'exceptions'],
  failure: ['failures', 'payments', 'jobs'],
}
export function changes() {
  const versions = new Map<string, number>()
  return (batch: Hint[]) => {
    const dirty = new Set<string>()
    for (const { id, version, kind } of batch) {
      const key = kind + id
      if ((versions.get(key) ?? 0) >= version) continue
      if (versions.size >= 2048) versions.delete(versions.keys().next().value!)
      versions.set(key, version)
      dirty.add('overview')
      for (const route of routes[kind]) dirty.add(route)
    }
    return dirty
  }
}
export function useLive() {
  const { csrfToken, user } = useSession()
  const [live, set] = useState(false)
  useEffect(() => {
    if (!user.roles.length) return
    if (document.documentElement.dataset.guest === 'true') {
      const poll = setInterval(() => {
        if (!document.hidden)
          void cache.invalidateQueries({ queryKey: ['data'] })
      }, 5000)
      return () => clearInterval(poll)
    }
    const socket = io({
      transports: ['websocket'],
      auth: { csrfToken },
      reconnectionDelayMax: 5000,
    })
    const update = changes()
    let last = 0,
      polling = 0,
      connected = false
    // A notification can arrive while the previous HTTP snapshot is still in flight.
    // Preserve one trailing refresh without cancelling or starving slow responses.
    let fetching = false,
      stopped = false
    const queued = new Set<string>()
    async function refresh(routes = new Set(['*'])) {
      for (const route of routes) queued.add(route)
      if (fetching) return
      fetching = true
      try {
        while (queued.size && !stopped) {
          const dirty = new Set(queued)
          queued.clear()
          await cache.invalidateQueries(
            {
              queryKey: ['data'],
              predicate: (q) =>
                dirty.has('*') ||
                dirty.has(String(q.queryKey[3]).split(/[/?]/)[1]),
            },
            { cancelRefetch: false },
          )
        }
      } finally {
        fetching = false
      }
    }
    function offline() {
      connected = false
      set(false)
    }
    socket.on('pulse', () => {
      last = Date.now()
      if (!connected) {
        connected = true
        set(true)
        refresh()
      }
    })
    socket.on(
      'sessionChanged',
      () => void cache.invalidateQueries({ queryKey: ['session'] }),
    )
    socket.on('refresh', () => void refresh())
    socket.on('changes', (batch: Hint[]) => {
      const dirty = update(batch)
      if (dirty.size) void refresh(dirty)
    })
    socket.on('disconnect', offline)
    socket.on('connect_error', offline)
    const timer = setInterval(() => {
      if (connected && Date.now() - last > 10000) offline()
      if (!connected && Date.now() - polling >= 5000) {
        polling = Date.now()
        if (!socket.active) socket.connect()
        if (!document.hidden) refresh()
      }
    }, 1000)
    return () => {
      stopped = true
      clearInterval(timer)
      socket.removeAllListeners()
      socket.disconnect()
    }
  }, [csrfToken, user.roles.length])
  return live
}
