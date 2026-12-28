import { useJourney } from './journey'
import { VisitStatus } from './visit'
import { activeRole, RolePicker } from './roles'
import {
  useSyncExternalStore,
  useState,
  useRef,
  useEffect,
  type ReactNode,
} from 'react'
import { useLive } from './live'
import {
  ArrowRight,
  Route as RouteIcon,
  ChartNoAxesCombined,
  ChevronRight,
  ShoppingBag,
  CreditCard,
  BookOpen,
  GitCompareArrows,
  TriangleAlert,
  Layers,
  FlaskConical,
  History,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  LogOut,
  RefreshCw,
  LayoutGrid,
  Eye,
  EyeOff,
  Building2,
  Check,
} from 'lucide-react'
import { Link, NavLink, useLocation } from 'react-router-dom'
import { useIsFetching, useQuery } from '@tanstack/react-query'
import {
  api,
  cache,
  message,
  retryNotice,
  SessionContext,
  useSession,
  useRights,
  type Session,
} from './api'
import { money, title } from './format'
import { Alert, Button, Dialog, State } from './ui'
declare global {
  interface Window {
    reconTheme: {
      current: () => string
      subscribe: (notify: () => void) => () => void
      choose: (value: string) => void
    }
  }
}

function ThemePicker() {
  const theme = window.reconTheme
  const preference = useSyncExternalStore(theme.subscribe, theme.current)
  return (
    <label className="theme-picker">
      Theme
      <select
        name="theme"
        value={preference}
        onChange={(event) => theme.choose(event.target.value)}
      >
        <option value="system">System</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </select>
    </label>
  )
}

function Brand() {
  return (
    <div className="brand">
      <svg viewBox="0 0 36 36" width="34" height="34" aria-hidden="true">
        <path
          d="M0 6h29l-5 7H0zm0 10h35l-5 7H0zm0 10h20l-5 7H0z"
          fill="currentColor"
        />
      </svg>
      <span>ReconPlus</span>
    </div>
  )
}
function SamplePayout() {
  const captured = 120000n,
    fees = 2400n,
    tax = 432n,
    credit = 117167n
  const expected = captured - fees - tax
  return (
    <figure className="sample-payout">
      <figcaption>
        One paisa <em>short.</em>
      </figcaption>
      <div className="receipt">
        <div className="receipt-title">
          <span>Sample payout</span>
          <span>INR</span>
        </div>
        <dl>
          <div>
            <dt>Payment captured</dt>
            <dd>{money(String(captured))}</dd>
          </div>
          <div>
            <dt>Fees and tax</dt>
            <dd>{money(String(-fees - tax))}</dd>
          </div>
          <div className="receipt-total">
            <dt>Expected deposit</dt>
            <dd>{money(String(expected))}</dd>
          </div>
          <div>
            <dt>Bank credit</dt>
            <dd>{money(String(credit))}</dd>
          </div>
          <div className="receipt-difference">
            <dt>Difference</dt>
            <dd>{money(String(credit - expected))}</dd>
          </div>
        </dl>
      </div>
      <p>
        ReconPlus compares each payout with the bank deposit and flags even a
        one-paisa difference for review.
      </p>
    </figure>
  )
}
function LoginForm() {
  const [visible, show] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const [invalid, setInvalid] = useState<'username' | 'password' | null>(null)
  const active = useRef(false)
  const username = useRef<HTMLInputElement>(null)
  const password = useRef<HTMLInputElement>(null)
  function clearError() {
    fail('')
    setInvalid(null)
  }
  return (
    <form
      className="login"
      noValidate
      onInput={clearError}
      onSubmit={async (e) => {
        e.preventDefault()
        if (active.current) return
        const account = username.current!,
          pass = password.current!
        if (!/^[a-z0-9_.-]{1,64}$/.test(account.value)) {
          fail(
            account.value
              ? 'Use up to 64 lowercase letters, numbers, dots, underscores or hyphens.'
              : 'Enter your username.',
          )
          setInvalid('username')
          account.focus()
          return
        }
        if (!pass.value || pass.value.length > 256) {
          fail(
            pass.value
              ? 'Use a password of up to 256 characters.'
              : 'Enter your password.',
          )
          setInvalid('password')
          pass.focus()
          return
        }
        active.current = true
        clearError()
        show(false)
        setBusy(true)
        try {
          const user = await api<Session>('/sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              username: account.value,
              password: pass.value,
            }),
          })
          cache.removeQueries({ queryKey: ['data'] })
          cache.setQueryData(['session'], user)
        } catch (err) {
          fail(message(err))
          pass.focus()
        } finally {
          active.current = false
          setBusy(false)
        }
      }}
    >
      <div>
        <h1>Sign in</h1>
        <p>Use your sandbox credentials to open the workspace.</p>
      </div>
      <label>
        Username
        <input
          name="username"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          ref={username}
          required
          readOnly={busy}
          aria-invalid={invalid === 'username'}
          aria-describedby={invalid === 'username' ? 'login-error' : undefined}
        />
      </label>
      <div className="password-field">
        <label htmlFor="password">Password</label>
        <div className="inside">
          <input
            name="password"
            id="password"
            autoComplete="current-password"
            autoCapitalize="none"
            spellCheck={false}
            ref={password}
            required
            readOnly={busy}
            type={visible ? 'text' : 'password'}
            aria-invalid={invalid === 'password'}
            aria-describedby={
              error && invalid !== 'username' ? 'login-error' : undefined
            }
          />
          <Button
            className="icon"
            aria-label={visible ? 'Hide password' : 'Show password'}
            disabled={busy}
            onClick={() => show(!visible)}
          >
            {visible ? (
              <EyeOff aria-hidden="true" />
            ) : (
              <Eye aria-hidden="true" />
            )}
          </Button>
        </div>
      </div>
      <Alert text={error} id="login-error" />
      <Button
        className="primary"
        type="submit"
        busy={busy}
        pending="Signing in…"
      >
        Sign in <ArrowRight aria-hidden="true" />
      </Button>
      <span className="sr-only" role="status">
        {busy ? 'Signing in…' : ''}
      </span>
      <small>
        <FlaskConical aria-hidden="true" size={16} />
        Synthetic data only. No real money moves.
      </small>
    </form>
  )
}
function GuestEntry({ ended }: { ended: boolean }) {
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const active = useRef(false)
  const [waiting, setWaiting] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  async function enter(leave = false) {
    if (active.current) return
    window.clearTimeout(timer.current)
    if (leave) timer.current = undefined
    active.current = true
    setBusy(true)
    if (!waiting && !timer.current) setNotice('Opening your private workspace…')
    try {
      const result = await fetch('/api/v1/guest', {
        method: 'POST',
        headers: {
          'X-ReconPlus-Guest': 'enter',
          'X-ReconPlus-Queue': leave ? 'leave' : 'join',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(20000),
      })
      if (leave) {
        setWaiting(false)
        setNotice(
          result.ok
            ? 'You left the queue.'
            : 'Automatic checks stopped. Your place will expire within a minute.',
        )
        return
      }
      if (result.status === 202) {
        const { position } = await result.json()
        if (!Number.isInteger(position) || position < 1 || position > 3)
          throw Error()
        setWaiting(true)
        setNotice(
          'Queue position ' +
            position +
            '. We’ll check again in 20 seconds. Keep this page open.',
        )
        timer.current = window.setTimeout(() => void enter(), 20000)
        return
      }
      timer.current = undefined
      setWaiting(false)
      if (result.status === 429) {
        setNotice(retryNotice(result))
        return
      }
      if (result.status === 409) {
        setNotice(
          'Another visitor is exploring the sandbox. Follow the payment story while you wait, then try again.',
        )
        return
      }
      if (result.status !== 204) throw Error()
      const session = await api<Session>('/sessions/current')
      if (!session) {
        setNotice('Allow cookies for this site and try again.')
        return
      }
      cache.setQueryData(['session'], session)
    } catch {
      setWaiting(false)
      setNotice(
        'The sandbox isn’t ready yet. Try again shortly or explore the payment story.',
      )
    } finally {
      active.current = false
      setBusy(false)
    }
  }
  return (
    <section className="login">
      <div>
        <h1>Explore as a guest</h1>
        <p>
          Follow order #10482 from a ₹1,200 payment to a deposit that came up
          one paisa short.
        </p>
      </div>
      <div>
        <button
          type="button"
          className="primary"
          aria-disabled={busy}
          onClick={() => void enter(waiting)}
        >
          {waiting
            ? 'Leave queue'
            : busy
              ? 'Opening…'
              : notice
                ? 'Try again'
                : 'Enter sandbox'}
          <ArrowRight aria-hidden="true" />
        </button>
        <p role="status">
          {notice ||
            (ended
              ? 'Your previous visit has ended. Enter again for a fresh workspace.'
              : '')}
        </p>
      </div>
      <small>
        <FlaskConical aria-hidden="true" size={16} />
        Five simulated payments · Five experiments · 10 minutes idle · 20
        minutes maximum
      </small>
      <a href="/">← Back to the payment story</a>
    </section>
  )
}
function Login({ ended }: { ended: boolean }) {
  const guest = document.documentElement.dataset.guest === 'true'
  useEffect(() => {
    document.title = guest ? 'Guest sandbox · ReconPlus' : 'Sign in · ReconPlus'
  }, [])
  return (
    <main className="signin">
      <div className="entry">
        <div className="entry-bar">
          <Brand />
          <ThemePicker />
        </div>
        {guest ? <GuestEntry ended={ended} /> : <LoginForm />}
      </div>
      <SamplePayout />
    </main>
  )
}
const groups = [
  {
    name: 'Workspace',
    links: [
      ['Overview', 'overview', LayoutGrid],
      ['Guided journey', 'journey', RouteIcon, 'store'],
      ['Store', 'store', ShoppingBag, 'store'],
      ['Payments', 'payments', CreditCard],
      ['Ledger', 'ledger', BookOpen, 'finance'],
    ],
  },
  {
    name: 'Operations',
    links: [
      ['Chaos simulator', 'experiments', FlaskConical, 'store'],
      ['Reconciliation', 'reconciliation', GitCompareArrows],
      ['Exceptions', 'exceptions', TriangleAlert],
      ['Failed deliveries', 'failures', Layers],
    ],
  },
  {
    name: 'Administration',
    links: [
      ['Audit log', 'audit', History, 'admin'],
      ['Simulator', 'chaos', FlaskConical, 'admin'],
    ],
  },
] as const
const details: Record<string, string> = {
  payments: 'Payment details',
  exceptions: 'Case details',
  failures: 'Delivery details',
  runs: 'Run details',
  imports: 'Evidence imports',
  payouts: 'Payout details',
}
const sidebarKey = 'reconplus.compact'
function readCompact() {
  try {
    return localStorage.getItem(sidebarKey) === 'true'
  } catch {
    return false
  }
}
function Layout({ children }: { children: ReactNode }) {
  const { user, csrfToken, demoRole } = useSession(),
    rights = useRights()
  const main = useRef<HTMLElement>(null)
  const [compact, setCompact] = useState(readCompact)
  const sidebarAction = compact ? 'Expand sidebar' : 'Collapse sidebar'
  function changeSidebar() {
    setCompact(!compact)
    try {
      localStorage.setItem(sidebarKey, String(!compact))
    } catch {
      // Keep the preference in this tab when storage is unavailable.
    }
  }
  const [open, toggle] = useState(false),
    [error, fail] = useState(''),
    [updated, set] = useState(false)
  const working = useIsFetching() > 0
  const live = useLive()
  // Polling refreshes server last_seen. Count only actual interaction for the browser timeout.
  useEffect(() => {
    if (demoRole) return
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
  }, [csrfToken, demoRole])
  const { pathname, search } = useLocation()
  const [, segment, child] = pathname.split('/')
  const guide = useJourney(!!demoRole && segment === 'journey', false)
  const persona =
    demoRole === 'guided' && segment === 'journey'
      ? new URLSearchParams(search).get('view') === 'trace' ||
        (guide.data?.step === 'checkout' && guide.data?.busy)
        ? 'Engineering'
        : guide.data?.step === 'checkout'
          ? 'Customer'
          : 'Finance'
      : demoRole === 'guided' &&
          segment === 'store' &&
          new URLSearchParams(search).get('view') === 'trace'
        ? 'Engineering'
        : demoRole && activeRole(demoRole, segment, child)
  const sections = groups
    .map((group) => ({
      name: group.name,
      links: group.links.filter((link) => link.length === 3 || rights[link[3]]),
    }))
    .filter((group) => group.links.length && user.roles.length)
  const current =
    sections
      .flatMap((group) => group.links)
      .find(([, path]) => path === segment)?.[0] ?? 'Restricted access'
  const detail = child
    ? details[segment === 'reconciliation' ? child : segment]
    : undefined
  const previous = useRef(pathname)
  useEffect(() => {
    document.title = (detail ?? current) + ' · ReconPlus'
    if (previous.current !== pathname) {
      previous.current = pathname
      window.scrollTo(0, 0)
      main.current?.focus({ preventScroll: true })
      toggle(false)
    }
  }, [current, detail, pathname])
  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 901px)')
    function closeMenu() {
      if (desktop.matches) toggle(false)
    }
    desktop.addEventListener('change', closeMenu)
    return () => desktop.removeEventListener('change', closeMenu)
  }, [])
  const nav = (
    <nav aria-label="Primary">
      {sections.map((group) => (
        <div key={group.name} className="nav-group">
          <span className="nav-heading">{group.name}</span>
          {group.links.map(([label, path, Icon]) => (
            <NavLink
              key={path}
              title={label}
              aria-label={label}
              onClick={() => toggle(false)}
              to={'/' + path}
            >
              <Icon aria-hidden="true" />
              <span>{label}</span>
            </NavLink>
          ))}
        </div>
      ))}
    </nav>
  )
  const profile = (
    <div className="profile">
      <b>{user.username[0].toUpperCase()}</b>
      <div>
        <strong>{title(user.username)}</strong>
        <small>
          {persona || user.roles.map(title).join(', ') || 'No access'}
        </small>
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
    <div className={compact ? 'workspace compact' : 'workspace'}>
      <a
        className="skip"
        href="#content"
        onClick={(e) => {
          e.preventDefault()
          main.current?.focus()
          window.scrollTo(0, 0)
        }}
      >
        Skip to content
      </a>
      <aside id="sidebar">
        <Brand />
        {nav}
        <ThemePicker />
        {profile}
      </aside>
      {open && (
        <Dialog name="ReconPlus" close={() => toggle(false)}>
          {nav}
          <ThemePicker />
          {profile}
          <Alert text={error} />
        </Dialog>
      )}
      <div className="page">
        <header>
          <button
            aria-label="Open menu"
            aria-haspopup="dialog"
            aria-expanded={open}
            className="mobile icon"
            onClick={() => toggle(true)}
          >
            <Menu aria-hidden="true" />
          </button>
          <button
            className="desktop-toggle icon"
            aria-label={sidebarAction}
            title={sidebarAction}
            aria-controls="sidebar"
            aria-expanded={!compact}
            onClick={changeSidebar}
          >
            {compact ? (
              <PanelLeftOpen aria-hidden="true" />
            ) : (
              <PanelLeftClose aria-hidden="true" />
            )}
          </button>
          <div className="crumb">
            <Building2 aria-hidden="true" size={16} /> Demo merchant{' '}
            <ChevronRight aria-hidden="true" size={15} />
            {detail && (
              <>
                <Link to={'/' + segment}>{current}</Link>
                <ChevronRight aria-hidden="true" size={15} />
              </>
            )}
          </div>
          <strong>{detail ?? current}</strong>
          <div className="spacer" />
          {demoRole && persona && (
            <RolePicker mode={demoRole} active={persona} />
          )}
          <span
            role="status"
            aria-label={
              live
                ? 'Live updates connected'
                : 'Connection lost. Polling every five seconds.'
            }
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
        <main
          id="content"
          ref={main}
          tabIndex={-1}
          aria-label={detail ?? current}
        >
          {demoRole && <VisitStatus />}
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
    refetchInterval: (q) => (q.state.data?.demoRole ? 5000 : 60000),
    refetchOnWindowFocus: 'always',
  })
  const visited = useRef(false)
  useEffect(() => {
    if (q.data?.demoRole) visited.current = true
    if (
      (q.data === null || q.data?.resetting) &&
      document.documentElement.dataset.guest === 'true'
    )
      cache.removeQueries({ queryKey: ['data'] })
  }, [q.data])
  if (q.isPending || q.error)
    return (
      <main className="session-state">
        <Brand />
        <State q={q} />
        {document.documentElement.dataset.guest === 'true' && (
          <a href="/">Back to the payment story</a>
        )}
      </main>
    )
  if (q.data?.resetting)
    return (
      <main className="session-state">
        <Brand />
        <p role="status">Restoring the sample payments and ledger…</p>
        <p>Your visit is reserved. This can take a minute.</p>
      </main>
    )
  if (!q.data) return <Login ended={visited.current} />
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
