import { createContext, useContext, useRef, useState } from 'react'
import { QueryClient, useQuery } from '@tanstack/react-query'
export type DemoRole = 'guided' | 'viewer' | 'operations' | 'finance'
export type Session = {
  resetting?: boolean
  resetUsed?: boolean
  demoRole?: DemoRole
  warning?: 'idle' | 'absolute' | null
  user: { id: string; username: string; roles: string[] }
  csrfToken: string
}
export type Page<T> = { items: T[]; nextCursor: string | null }
export const SessionContext = createContext<Session | null>(null)
export const useSession = () => useContext(SessionContext)!
export function useRights() {
  const {
    user: { roles },
    demoRole,
  } = useSession()
  const finance = roles.includes('finance')
  return {
    store: !!demoRole,
    finance,
    manage: finance || roles.includes('operator'),
    admin: roles.includes('admin'),
  }
}
export const cache = new QueryClient({
  defaultOptions: {
    queries: { retry: false, staleTime: 10000, refetchOnWindowFocus: true },
  },
})
export const message = (e: unknown) =>
  e instanceof Error ? e.message : 'Request failed.'
export function query(
  path: string,
  values: Record<string, string | undefined>,
) {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(values)) if (v) q.set(k, v)
  return path + (q.size ? '?' + q : '')
}
export function retryNotice(response: Response) {
  const seconds = Number(response.headers.get('Retry-After'))
  return Number.isSafeInteger(seconds) && seconds > 0
    ? 'Too many requests. Try again in ' +
        seconds +
        (seconds === 1 ? ' second.' : ' seconds.')
    : 'Too many requests. Wait a minute before retrying.'
}
export async function api<T>(path: string, init: RequestInit = {}) {
  const owner = cache.getQueryData<Session>(['session'])?.user.id
  let response
  try {
    response = await fetch('/api/v1' + path, {
      redirect: 'error',
      ...init,
      signal: AbortSignal.any([
        AbortSignal.timeout(35000),
        ...(init.signal ? [init.signal] : []),
      ]),
    })
  } catch {
    throw Error(
      'Connection interrupted. Check the service and retry the same request.',
    )
  }
  if (response.status === 401 && path !== '/sessions') {
    if (
      (path !== '/sessions/current' || init.method) &&
      owner === cache.getQueryData<Session>(['session'])?.user.id
    )
      cache.setQueryData(['session'], null)
    return null
  }
  if (!response.ok) {
    const reasons: Record<number, string> = {
      400: 'Check the request details and try again.',
      401: 'Incorrect username or password.',
      403: 'Access denied. Check your role or sign in again.',
      404: 'Record not found.',
      409: 'Request conflicts with an existing record. Refresh and check the details.',
      412: 'This record changed. Close this form and refresh before continuing.',
      413: 'File too large. Choose a file up to 10 MiB.',
      422: 'Invalid input. Check the fields and references.',
      429: retryNotice(response),
      503: 'Service unavailable. Please retry.',
    }
    throw Error(
      reasons[response.status] || 'Request failed (' + response.status + ').',
    )
  }
  if (response.status === 204) return null
  const data = await response.json()
  return { ...data, etag: response.headers.get('etag') || '' } as T & {
    etag: string
  }
}
export function useRead<T>(
  path: string,
  interval:
    number | false | ((data: T | null | undefined) => number | false) = false,
) {
  const { user, demoRole } = useSession()
  return useQuery({
    queryKey: ['data', user.id, user.roles, path, demoRole],
    queryFn: ({ signal }) => api<T>(path, { signal }),
    enabled: !!path,
    refetchInterval:
      typeof interval === 'function' ? (q) => interval(q.state.data) : interval,
  })
}
export function useCommand() {
  const { csrfToken } = useSession()
  const previous = useRef({ input: '', key: '' })
  const lock = useRef(false)
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  async function submit<T>(
    path: string,
    body: object,
    done: (value: T) => void,
    etag?: string,
  ) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError('')
    try {
      const file = body instanceof FormData
      const input = JSON.stringify([
        path,
        etag,
        file
          ? Array.from(body.entries()).map(([k, v]) => [
              k,
              typeof v === 'string' ? v : [v.name, v.size, v.lastModified],
            ])
          : body,
      ])
      if (input !== previous.current.input)
        previous.current = { input, key: crypto.randomUUID() }
      const data = await api<T>(path, {
        method: 'POST',
        headers: {
          'X-CSRF-Token': csrfToken,
          'Idempotency-Key': previous.current.key,
          ...(etag ? { 'If-Match': etag } : {}),
          ...(file ? {} : { 'Content-Type': 'application/json' }),
        },
        body: file ? body : JSON.stringify(body),
      })
      if (!data) return
      previous.current.input = ''
      void cache.invalidateQueries({ queryKey: ['data'] })
      done(data)
    } catch (e) {
      // An accepted guest payment can consume the last attempt even when the response is lost.
      if (path === '/guest/payments')
        void cache.invalidateQueries({ queryKey: ['data'] })
      setError(message(e))
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  return { busy, error, submit }
}
