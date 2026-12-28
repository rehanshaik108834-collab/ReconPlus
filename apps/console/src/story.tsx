import { createRoot } from 'react-dom/client'
import { useEffect, useRef, useState } from 'react'
import { chapters, sample } from './story-data'
import { makeScene } from './receipt-scene'
import brand from './brand.svg'
import '@fontsource-variable/inter'
import './story.css'

const last = chapters.length - 1
const preference = matchMedia('(prefers-reduced-motion: reduce)')
function DashboardLink() {
  return new URLSearchParams(location.search).get('sandbox') === 'offline' ? (
    <span role="status">Sandbox offline</span>
  ) : (
    <a className="action" href="/overview">
      Open dashboard ↗
    </a>
  )
}
function Story() {
  const [current, select] = useState(0)
  const [still, reduce] = useState(preference.matches)
  const [reading, setReading] = useState(false)
  const [playing, play] = useState(false)
  const canvas = useRef<HTMLCanvasElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const journey = useRef<HTMLDivElement>(null)
  const progress = useRef(0)
  const go = useRef<(index: number) => void>(() => {})
  useEffect(() => {
    const probe = stage.current!.querySelector('.measure')!
    const update = () => {
      const compact =
        probe.clientWidth > 18 ||
        innerHeight < 375 ||
        innerWidth < 320 ||
        (innerWidth <= 760 && innerHeight < 520)
      setReading(compact)
      if (compact) play(false)
    }
    const watcher = new ResizeObserver(update)
    watcher.observe(probe)
    window.addEventListener('resize', update)
    update()
    const change = () => {
      reduce(preference.matches)
      play(false)
    }
    preference.addEventListener('change', change)
    return () => {
      preference.removeEventListener('change', change)
      watcher.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [])
  useEffect(() => {
    const surface = canvas.current!
    const screen = stage.current!
    const track = journey.current!
    const paint = makeScene(surface)
    if (reading) {
      paint(0, 0)
      go.current = (i) => {
        const section = screen.querySelectorAll('article')[i]
        section.focus({ preventScroll: true })
        section.scrollIntoView()
      }
      return
    }
    const meter = screen.querySelector<HTMLElement>('.meter')!
    let frame = 0,
      previous = 0,
      tilt = 0,
      pointer = 0,
      step = 1,
      needsLayout = true
    let destination: number | null = null
    function queue() {
      if (!frame) frame = requestAnimationFrame(render)
    }
    function render(time: number) {
      frame = 0
      if (needsLayout) {
        if (step !== 1 && destination === null) destination = progress.current
        const size = Math.min(
          1400,
          Math.round(surface.clientWidth * Math.min(2, devicePixelRatio)),
        )
        if (size !== surface.width) surface.width = surface.height = size
        step = Math.max(1, (track.offsetHeight - screen.offsetHeight) / last)
        needsLayout = false
      }
      const target = destination ?? Math.max(0, Math.min(last, scrollY / step))
      const factor = still
        ? 1
        : 1 -
          Math.exp(
            -Math.min(50, time - previous || 16) /
              (destination === null ? 85 : 165),
          )
      previous = time
      const approach = (a: number, b: number) =>
        Math.abs(a - b) < 0.001 ? b : a + (b - a) * factor
      const p = (progress.current = approach(progress.current, target))
      tilt = approach(tilt, still ? 0 : pointer)
      if (destination !== null) {
        window.scrollTo(0, Math.round(p * step))
        if (p === target) destination = null
      }
      const index = Math.round(p)
      if (
        document.activeElement?.closest('article') &&
        !screen
          .querySelectorAll('article')
          [index].contains(document.activeElement)
      )
        screen
          .querySelector<HTMLElement>('main')
          ?.focus({ preventScroll: true })
      select(index)
      meter.style.transform = 'scaleX(' + p / last + ')'
      paint(p, tilt)
      if (p !== target || tilt !== (still ? 0 : pointer)) queue()
    }
    go.current = (index) => {
      destination = index
      queue()
    }
    function resize() {
      needsLayout = true
      queue()
    }
    function interrupt() {
      destination = null
      play(false)
      queue()
    }
    function move(e: PointerEvent) {
      if (still || e.pointerType !== 'mouse') return
      pointer = (e.clientX / innerWidth) * 2 - 1
      queue()
    }
    function key(e: KeyboardEvent) {
      if (
        dialog.current?.open ||
        (e.key === ' ' && e.target instanceof HTMLButtonElement)
      )
        return
      if (
        [
          'Tab',
          'Escape',
          'PageUp',
          'PageDown',
          'Home',
          'End',
          'ArrowUp',
          'ArrowDown',
          ' ',
        ].includes(e.key)
      )
        interrupt()
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        interrupt()
        go.current(
          Math.min(
            last,
            Math.max(
              0,
              Math.round(progress.current) + (e.key === 'ArrowRight' ? 1 : -1),
            ),
          ),
        )
      }
    }
    const observer = new ResizeObserver(resize)
    observer.observe(screen)
    observer.observe(surface)
    const controller = new AbortController()
    const options = { signal: controller.signal, passive: true }
    window.addEventListener('scroll', queue, options)
    window.addEventListener('resize', resize, options)
    window.addEventListener('pointermove', move, options)
    window.addEventListener('wheel', interrupt, options)
    window.addEventListener('touchmove', interrupt, options)
    window.addEventListener('keydown', key, options)
    document.addEventListener('visibilitychange', interrupt, options)
    queue()
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      controller.abort()
    }
  }, [still, reading])
  useEffect(() => {
    if (!playing) return
    const id = setTimeout(() => {
      if (current === last) play(false)
      else go.current(current + 1)
    }, 6400)
    return () => clearTimeout(id)
  }, [playing, current])
  function jump(i: number) {
    play(false)
    go.current(i)
  }
  function inspect() {
    play(false)
    dialog.current?.showModal()
  }
  return (
    <div
      className={
        reading ? 'journey reading' : still ? 'journey still' : 'journey'
      }
      ref={journey}
    >
      <div className="screen" ref={stage}>
        <a className="skip" href="#story">
          Skip to story
        </a>
        <div className="measure" aria-hidden="true" />
        <header>
          <button className="identity" onClick={() => jump(0)}>
            <img alt="" src={brand} width="32" height="32" />
            ReconPlus
          </button>
          <button
            className="motion"
            aria-pressed={still}
            onClick={() => {
              play(false)
              reduce(!still)
            }}
          >
            {still ? 'Enable motion' : 'Reduce motion'}
          </button>
          {!still && (
            <button
              className="play"
              onClick={() => {
                if (!playing && current === last) go.current(0)
                if (playing) go.current(Math.round(progress.current))
                play(!playing)
              }}
            >
              <span aria-hidden="true">{playing ? 'Ⅱ' : '▶'}</span>
              {playing ? 'Pause' : 'Play story'}
            </button>
          )}
          <DashboardLink />
        </header>
        <main id="story" tabIndex={-1}>
          <div className="stack">
            {chapters.map((c, i) => {
              const Heading = i === 0 ? 'h1' : 'h2'
              return (
                <article
                  key={c.name}
                  tabIndex={-1}
                  aria-hidden={!reading && current !== i}
                  inert={!reading && current !== i}
                >
                  <div className="caption">{c.label}</div>
                  <Heading>
                    {c.title}
                    <em>{c.accent}</em>
                  </Heading>
                  <p>{c.copy}</p>
                  <div className="actions">
                    {i === last && (
                      <button className="action" onClick={inspect}>
                        Open case #10482 ↗
                      </button>
                    )}
                    <button
                      className={i === last ? '' : 'action'}
                      onClick={() => jump(i === last ? 0 : i + 1)}
                    >
                      {c.action} {i === last ? '↺' : '↓'}
                    </button>
                    {(i === 0 || i === 4) && (
                      <button onClick={inspect}>
                        {i === 0 ? 'Open case' : 'Inspect amounts'} ↗
                      </button>
                    )}
                  </div>
                </article>
              )
            })}
          </div>
          <canvas aria-hidden="true" ref={canvas} width="900" height="900" />
        </main>
        <nav aria-label="Story chapters">
          <div className="meter" />
          <span className="demo">Demo / #10482</span>
          {chapters.map((c, i) => (
            <button
              key={c.name}
              aria-label={'0' + (i + 1) + ' ' + c.name}
              aria-current={current === i ? 'step' : undefined}
              onClick={() => jump(i)}
            >
              <span>0{i + 1}</span> <b>{c.name}</b>
            </button>
          ))}
          <button
            className="next"
            aria-label={current === last ? 'Restart' : 'Next chapter'}
            onClick={() => jump((current + 1) % chapters.length)}
          >
            {current === last ? '↺' : '↓'}
          </button>
        </nav>
        <div className="sr" aria-live="polite">
          {chapters[current].name}. {chapters[current].copy}
        </div>
      </div>
      <dialog ref={dialog} aria-labelledby="case-title">
        <form method="dialog">
          <button>Close ×</button>
        </form>
        <div className="caption">Simulated order #10482</div>
        <h2 id="case-title">One paisa short</h2>
        <dl>
          {Object.entries({
            'Customer paid': sample.paid,
            'Processing fee': sample.fee,
            'Tax on fee': sample.tax,
            'Expected payout': sample.expected,
            'Bank credit': sample.bank,
            Difference: sample.difference,
          }).map(([key, value]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <p>
          ReconPlus verified the charge once. The payout stays on hold while the
          merchant investigates the shortfall.
        </p>
        <details>
          <summary>Simulated recovery timeline</summary>
          {chapters.slice(1, 5).map((c) => (
            <p key={c.name}>
              <strong>{c.label}</strong>
              <br />
              {c.copy}
            </p>
          ))}
        </details>
        <DashboardLink />
      </dialog>
    </div>
  )
}
createRoot(document.getElementById('root')!).render(<Story />)
