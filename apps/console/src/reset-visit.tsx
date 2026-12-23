import { useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, cache, message, useSession, type Session } from './api'
import { Alert, Button, Dialog } from './ui'

export function ResetVisit() {
  const { csrfToken, resetUsed } = useSession()
  const navigate = useNavigate()
  const lock = useRef(false)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  async function reset() {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    fail('')
    try {
      await cache.cancelQueries()
      const next = await api<Session>('/guest/reset', {
        method: 'POST',
        headers: { 'X-CSRF-Token': csrfToken },
      })
      if (!next) return
      await cache.cancelQueries()
      cache.setQueryData(['session'], next)
      navigate('/overview', { replace: true })
    } catch (e) {
      fail(message(e))
      void cache.invalidateQueries({ queryKey: ['session'] })
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  if (resetUsed) return <small role="status">Reset used for this visit</small>
  return (
    <>
      <Button
        onClick={() => {
          fail('')
          setOpen(true)
        }}
        aria-haspopup="dialog"
      >
        Reset sandbox
      </Button>
      {open && (
        <Dialog
          name="Reset this sandbox?"
          close={() => setOpen(false)}
          busy={busy}
        >
          <div className="pad stack">
            <p>
              This permanently removes your test payments, refunds and simulator
              activity from this workspace and restores the sample data.
            </p>
            <p>
              You can reset once per visit. Your role, remaining payment and
              experiment allowances and time limit stay the same.
            </p>
            <Alert text={error} />
            <div className="row">
              <Button disabled={busy} onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button
                className="primary"
                busy={busy}
                pending="Resetting…"
                onClick={reset}
              >
                Reset and restore samples
              </Button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  )
}
