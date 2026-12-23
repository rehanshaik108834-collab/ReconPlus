// Loaded before CSS. Bump the filename when changing this immutable asset.
;(() => {
  const key = 'reconplus.theme'
  const system = globalThis.matchMedia('(prefers-color-scheme: dark)')
  const root = globalThis.document.documentElement
  const chrome = globalThis.document.querySelector('meta[name="theme-color"]')
  const subscribers = new Set()
  let preference = 'system'

  /** @param {string | null} value */
  function apply(value) {
    preference = value === 'dark' || value === 'light' ? value : 'system'
    const dark =
      preference === 'system' ? system.matches : preference === 'dark'
    root.dataset.theme = dark ? 'dark' : 'light'
    chrome?.setAttribute('content', dark ? '#151614' : '#f3f1eb')
    for (const notify of subscribers) notify()
  }

  function restore() {
    try {
      apply(globalThis.localStorage.getItem(key))
    } catch {
      apply('system')
    }
  }
  restore()
  system.addEventListener('change', () => {
    if (preference === 'system') apply(preference)
  })
  globalThis.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) restore()
  })
  const reconTheme = {
    current: () => preference,
    /** @param {() => void} notify */
    subscribe(notify) {
      subscribers.add(notify)
      return () => subscribers.delete(notify)
    },
    /** @param {string} value */
    choose(value) {
      apply(value)
      try {
        globalThis.localStorage.setItem(key, preference)
      } catch {
        // Browser storage can be disabled. Keep the current tab usable.
      }
    },
  }
  Object.assign(globalThis, { reconTheme })
})()
