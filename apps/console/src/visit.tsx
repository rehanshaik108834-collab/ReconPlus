import { useEffect } from 'react'
import { api, cache, useSession } from './api'

const spacing = 5000
export function VisitStatus() {
  const { csrfToken, warning } = useSession()
  useEffect(() => {
    const controller = new AbortController()
    let sent = -Infinity,
      lastInput = 0,
      timer: number | undefined
    function send() {
      timer = undefined
      const now = Date.now()
      // A suspended tab must not report old input when the machine wakes.
      if (document.hidden || now - lastInput > spacing) return
      sent = now
      void api('/guest/activity', {
        method: 'POST',
        headers: { 'X-CSRF-Token': csrfToken },
        signal: controller.signal,
      }).catch(() => {
        if (!controller.signal.aborted)
          void cache.invalidateQueries({ queryKey: ['session'] })
      })
    }
    function interact(event: Event) {
      if (!event.isTrusted || document.hidden) return
      lastInput = Date.now()
      if (timer !== undefined) return
      const wait = spacing - (lastInput - sent)
      if (wait <= 0) send()
      else timer = window.setTimeout(send, wait)
    }
    for (const type of ['keydown', 'pointerdown', 'wheel']) {
      window.addEventListener(type, interact, {
        passive: true,
        capture: true,
        signal: controller.signal,
      })
    }
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [csrfToken])
  if (!warning) return null
  return (
    <div role="status" className="alert">
      {warning === 'idle'
        ? 'Your visit ends in under a minute due to inactivity. Tap or press a key to stay.'
        : 'Your 20-minute visit ends in under a minute. This workspace will be cleared.'}
    </div>
  )
}
