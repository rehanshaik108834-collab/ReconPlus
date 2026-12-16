import { useState, useEffect, type ReactNode } from 'react'
import { useLive } from './live'
import {
  ArrowRight,
  ChartNoAxesCombined,
  ChevronRight,
  CreditCard,
  BookOpen,
  GitCompareArrows,
  TriangleAlert,
  Layers,
  FlaskConical,
  History,
  Menu,
  LogOut,
  RefreshCw,
  LayoutGrid,
  Eye,
  EyeOff,
  LockKeyhole,
  UserRound,
  Building2,
  Check,
} from 'lucide-react'
import { NavLink, useLocation } from 'react-router-dom'
import { useIsFetching, useQuery } from '@tanstack/react-query'
import {
  api,
  cache,
  message,
  SessionContext,
  useSession,
  useRights,
  type Session,
} from './api'
import { title } from './format'
import { Alert, Dialog, State } from './ui'
function Brand() {
  return (
    <div className="brand">
      <svg viewBox="0 0 36 36" width="34" height="34" aria-hidden="true">
        <rect width="36" height="36" rx="10" fill="currentColor" />
        <path
          d="M8 13l10-5 10 5-10 5zM8 18l10 5 10-5M8 23l10 5 10-5"
          stroke="var(--mark,white)"
          strokeWidth="2.35"
          fill="none"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      </svg>
      ReconPlus
    </div>
  )
}
function Illustration() {
  return (
    <svg className="art" viewBox="0 0 620 410" aria-hidden="true">
      <defs>
        <linearGradient id="slab" x2="1" y2="1">
          <stop stopColor="#ffffff" />
          <stop offset="1" stopColor="#b3d1ff" />
        </linearGradient>
        <pattern id="dots" width="20" height="20" patternUnits="userSpaceOnUse">
          <circle cx="4" cy="4" r="1" fill="#fff" opacity=".23" />
        </pattern>
      </defs>
      <rect width="620" height="410" fill="url(#dots)" />
      {[0, 1, 2, 3].map((i) => (
        <ellipse
          key={i}
          cx="310"
          cy="255"
          rx={192 + i * 58}
          ry={82 + i * 26}
          fill="none"
          stroke="#b3dcff"
          opacity={0.4 - i * 0.075}
          strokeDasharray={i === 1 ? '5 5' : ''}
        />
      ))}
      {[2, 1, 0].map((i) => (
        <g
          transform={
            'translate(310 ' + (128 + i * 62) + ') matrix(1 .46 -1 .46 0 0)'
          }
          key={i}
        >
          <rect
            x="-112"
            y="-85"
            width="224"
            height="170"
            rx="21"
            fill={i ? '#759dff' : 'url(#slab)'}
            fillOpacity={i ? 0.45 : 1}
            stroke="white"
            strokeWidth="1.8"
          />
          {[0, 1, 2].map((n) => (
            <rect
              key={n}
              x="-86"
              y={-12 + n * 28}
              width={125 - n * 23}
              height="10"
              rx="5"
              fill={i ? '#daeaff' : '#688bf2'}
            />
          ))}
          <rect x="-86" y="-54" width="45" height="19" rx="5" fill="#395edf" />
        </g>
      ))}
      <circle
        cx="425"
        cy="175"
        r="47"
        stroke="white"
        strokeWidth="4"
        fill="#15b699"
      />
      <path
        d="M405 175l14 14 26-29"
        fill="none"
        stroke="white"
        strokeWidth="8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {[
        [73, 231],
        [525, 312],
        [209, 357],
        [538, 112],
      ].map(([x, y]) => (
        <circle
          key={x}
          cx={x}
          cy={y}
          r="5"
          fill="#8ef2de"
          stroke="white"
          strokeWidth="2"
        />
      ))}
    </svg>
  )
}
function Login() {
  const [visible, show] = useState(false),
    [busy, set] = useState(false),
    [error, fail] = useState('')
  return (
    <main className="signin">
      <div className="blue">
        <Brand />
        <div className="pitch">
          <h1>
            Every payment,
            <br />
            accounted for.
          </h1>
          <p>
            Track transactions, reconcile payouts and resolve exceptions in one
            workspace.
          </p>
          <Illustration />
        </div>
        <span className="eyebrow">Payment operations</span>
      </div>
      <div className="login">
        <form
          className="stack"
          onSubmit={async (e) => {
            e.preventDefault()
            set(true)
            fail('')
            try {
              const user = await api<Session>('/sessions', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(
                  Object.fromEntries(new FormData(e.currentTarget)),
                ),
              })
              cache.removeQueries({ queryKey: ['data'] })
              cache.setQueryData(['session'], user)
            } catch (err) {
              fail(message(err))
            } finally {
              set(false)
            }
          }}
        >
          <Brand />
          <div>
            <h1>Welcome back</h1>
            <p>Sign in to your ReconPlus workspace.</p>
          </div>
          <label>
            Username
            <span className="inside">
              <UserRound />
              <input
                required
                autoComplete="username"
                name="username"
                placeholder="Enter your username"
              />
            </span>
          </label>
          <label>
            Password
            <span className="inside">
              <LockKeyhole />
              <input
                required
                name="password"
                autoComplete="current-password"
                placeholder="Enter your password"
                type={visible ? 'text' : 'password'}
              />
              <button
                type="button"
                aria-label={visible ? 'Hide password' : 'Show password'}
                onClick={() => show(!visible)}
              >
                {visible ? <EyeOff /> : <Eye />}
              </button>
            </span>
          </label>
          <Alert text={error} />
          <button className="primary" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
            <ArrowRight size={18} />
          </button>
          <small>
            <FlaskConical size={15} /> Sandbox environment · Synthetic data only
          </small>
        </form>
      </div>
    </main>
  )
}
const links = [
  ['Overview', 'overview', LayoutGrid],
  ['Payments', 'payments', CreditCard],
  ['Ledger', 'ledger', BookOpen],
  ['Reconciliation', 'reconciliation', GitCompareArrows],
  ['Exceptions', 'exceptions', TriangleAlert],
  ['Failed deliveries', 'failures', Layers],
  ['Audit log', 'audit', History],
  ['Simulator', 'chaos', FlaskConical],
] as const
function Layout({ children }: { children: ReactNode }) {
  const { user, csrfToken } = useSession(),
    rights = useRights()
  const [open, toggle] = useState(false),
    [error, fail] = useState(''),
    [updated, set] = useState(false)
  const working = useIsFetching() > 0
  const live = useLive()
  // Polling refreshes server last_seen. Count only actual interaction for the browser timeout.
  useEffect(() => {
    let last = Date.now(),
      expired = false
    const timeout = 30 * 60 * 1000
    function check() {
      if (expired || Date.now() - last < timeout) return
      expired = true
      void cache.cancelQueries()
      cache.setQueryData(['session'], null)
      cache.removeQueries({ queryKey: ['data'] })
      void api('/sessions/current', {
        method: 'DELETE',
        headers: { 'X-CSRF-Token': csrfToken },
      }).catch(() => {})
    }
    function touch() {
      check()
      if (!expired) last = Date.now()
    }
    const events = ['pointerdown', 'keydown', 'scroll', 'pointermove']
    events.forEach((e) => window.addEventListener(e, touch, { passive: true }))
    window.addEventListener('focus', check)
    const interval = setInterval(check, 5000)
    return () => {
      events.forEach((e) => window.removeEventListener(e, touch))
      window.removeEventListener('focus', check)
      clearInterval(interval)
    }
  }, [csrfToken])
  const { pathname } = useLocation(),
    segment = pathname.split('/')[1]
  const current = links.find(([, path]) => path === segment)?.[0] ?? 'Overview'
  useEffect(() => {
    document.title = current + ' · ReconPlus'
    window.scrollTo(0, 0)
    toggle(false)
  }, [current, pathname])
  const nav = (
    <nav>
      {links.map(([label, path, Icon], i) => {
        if ((i >= 6 && !rights.admin) || (i === 2 && !rights.finance))
          return null
        return (
          <div key={path}>
            {[0, 3, 6].includes(i) && (
              <span className="eyebrow">
                {i === 0
                  ? 'Workspace'
                  : i === 3
                    ? 'Operations'
                    : 'Administration'}
              </span>
            )}
            <NavLink onClick={() => toggle(false)} to={'/' + path}>
              <Icon />
              {label}
            </NavLink>
          </div>
        )
      })}
    </nav>
  )
  const profile = (
    <div className="profile">
      <b>{user.username[0].toUpperCase()}</b>
      <div>
        <strong>{title(user.username)}</strong>
        <small>{user.roles.map(title).join(', ') || 'No access'}</small>
      </div>
      <button
        className="icon"
        aria-label="Sign out"
        title="Sign out"
        onClick={async () => {
          try {
            await cache.cancelQueries()
            await api('/sessions/current', {
              method: 'DELETE',
              headers: { 'X-CSRF-Token': csrfToken },
            })
            cache.setQueryData(['session'], null)
            cache.removeQueries({ queryKey: ['data'] })
          } catch (e) {
            fail(message(e))
          }
        }}
      >
        <LogOut />
      </button>
    </div>
  )
  return (
    <div className="workspace">
      <aside>
        <Brand />
        {nav}
        {profile}
      </aside>
      {open && (
        <Dialog name="ReconPlus" close={() => toggle(false)}>
          {nav}
          {profile}
        </Dialog>
      )}
      <div className="page">
        <header>
          <button
            aria-label="Open menu"
            className="mobile icon"
            onClick={() => toggle(true)}
          >
            <Menu />
          </button>
          <div className="crumb">
            <Building2 size={16} /> Demo merchant <ChevronRight size={15} />
          </div>
          <strong>{current}</strong>
          <div className="spacer" />
          <span
            className={live ? 'sandbox' : 'sandbox polling'}
            title={
              live
                ? 'Connected to live updates'
                : 'Live updates disconnected. Refreshing every 5 seconds.'
            }
          >
            <span />
            <b>Sandbox · </b>
            {live ? 'Live' : 'Polling'}
          </span>
          <button
            className="icon"
            disabled={working}
            aria-label="Refresh data"
            title="Refresh data"
            onClick={async () => {
              await cache.invalidateQueries()
              set(true)
              setTimeout(() => set(false), 1600)
            }}
          >
            {updated ? (
              <Check />
            ) : (
              <RefreshCw className={working ? 'animate-spin' : ''} />
            )}
          </button>
        </header>
        <main>
          <Alert text={error} />
          {user.roles.length ? (
            children
          ) : (
            <p>No permissions assigned. Contact an administrator.</p>
          )}
        </main>
      </div>
    </div>
  )
}
export function Access({ children }: { children: ReactNode }) {
  const q = useQuery({
    queryKey: ['session'],
    queryFn: ({ signal }) => api<Session>('/sessions/current', { signal }),
    refetchInterval: 60000,
    refetchOnWindowFocus: 'always',
  })
  if (q.isPending || q.error) return <State q={q} />
  if (!q.data) return <Login />
  return (
    <SessionContext.Provider value={q.data}>
      <Layout key={q.data.user.id + q.data.user.roles.join(',')}>
        {children}
      </Layout>
    </SessionContext.Provider>
  )
}
export function Restricted() {
  return (
    <div className="empty">
      <ChartNoAxesCombined />
      Your role does not have access to this page.
      <NavLink to="/overview">Return to overview</NavLink>
    </div>
  )
}
