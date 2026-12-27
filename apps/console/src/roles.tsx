import { useState, useRef } from 'react'
import { ChevronDown } from 'lucide-react'
import {
  api,
  cache,
  message,
  useSession,
  type Session,
  type DemoRole,
} from './api'
import { Alert, Button, Dialog } from './ui'

const choices = {
  guided: [
    'Guided',
    'Follow the page automatically. The journey moves from Customer to Engineering and Finance.',
  ],
  viewer: [
    'Viewer',
    'Explore the dashboard and inspect records without making changes.',
  ],
  operations: [
    'Operations',
    'Create test payments, start the journey and run experiments.',
  ],
  finance: [
    'Finance',
    'Refund eligible payments and review or correct the guided settlement.',
  ],
} as const

export function activeRole(mode: DemoRole, section: string, detail?: string) {
  if (mode !== 'guided') return choices[mode][0]
  if (section === 'store') return 'Customer'
  if (section === 'payments') return detail ? 'Finance' : 'Operations'
  if (section === 'failures' || section === 'experiments') return 'Operations'
  if (section === 'reconciliation' || section === 'exceptions') return 'Finance'
  return 'Viewer'
}
export function RolePicker({
  mode,
  active,
}: {
  mode: DemoRole
  active: string
}) {
  const { csrfToken } = useSession()
  const [open, setOpen] = useState(false)
  const [choice, choose] = useState(mode)
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const lock = useRef(false)
  async function apply() {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    fail('')
    try {
      const result = await api<Session>('/guest/role/' + choice, {
        method: 'POST',
        headers: { 'X-CSRF-Token': csrfToken },
      })
      if (!result) return
      await cache.cancelQueries({ queryKey: ['session'] })
      const current = cache.getQueryData<Session>(['session'])
      if (current?.csrfToken === csrfToken) {
        cache.setQueryData(['session'], result)
        void cache.invalidateQueries({ queryKey: ['data'] })
      }
      setOpen(false)
    } catch (e) {
      fail(message(e))
      void cache.invalidateQueries({ queryKey: ['session'] })
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  return (
    <>
      <button
        className="demo-role"
        aria-haspopup="dialog"
        aria-label={
          'Switch demo role, ' + (mode === 'guided' ? 'Guided · ' : '') + active
        }
        onClick={() => {
          choose(mode)
          fail('')
          setOpen(true)
        }}
      >
        <span aria-live="polite">
          {mode === 'guided' && <span>Guided · </span>}
          {active}
        </span>
        <ChevronDown aria-hidden="true" size={15} />
      </button>
      {open && (
        <Dialog
          name="Switch demo role"
          close={() => setOpen(false)}
          busy={busy}
        >
          <form
            className="pad stack"
            onSubmit={(e) => {
              e.preventDefault()
              void apply()
            }}
          >
            <fieldset disabled={busy} className="role-options">
              <legend>
                Your payments and remaining attempts stay with this visit.
              </legend>
              {(Object.keys(choices) as DemoRole[]).map((key) => (
                <label key={key}>
                  <input
                    type="radio"
                    name="mode"
                    value={key}
                    checked={choice === key}
                    onChange={() => choose(key)}
                  />
                  <span>
                    <strong>{choices[key][0]}</strong>
                    <small>{choices[key][1]}</small>
                  </span>
                </label>
              ))}
            </fieldset>
            <Alert text={error} />
            <Button
              type="submit"
              className="primary"
              busy={busy}
              pending="Switching…"
              disabled={choice === mode}
            >
              Apply role
            </Button>
          </form>
        </Dialog>
      )}
    </>
  )
}
