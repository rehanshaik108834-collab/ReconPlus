import { sample } from './story-data'
type Pen = CanvasRenderingContext2D
const ink = '#22231f',
  orange = '#c73610'
function tile(width: number, height: number, draw: (g: Pen) => void) {
  const sheet = document.createElement('canvas')
  sheet.width = width * 2
  sheet.height = height * 2
  const g = sheet.getContext('2d')!
  g.scale(2, 2)
  draw(g)
  return sheet
}
function block(
  g: Pen,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  color: string | CanvasGradient,
) {
  g.fillStyle = color
  g.beginPath()
  g.roundRect(x, y, w, h, r)
  g.fill()
}
function printer(g: Pen) {
  function surface(top: number, bottom: number, ...colors: string[]) {
    const paint = g.createLinearGradient(0, top, 0, bottom)
    colors.forEach((color, i) =>
      paint.addColorStop(i / (colors.length - 1), color),
    )
    return paint
  }
  g.shadowBlur = 40
  g.shadowColor = '#291f1655'
  g.shadowOffsetY = 24
  block(g, 48, 44, 524, 224, 38, '#161614')
  g.shadowColor = 'transparent'
  const edge = g.createLinearGradient(48, 0, 572, 0)
  ;['#111', '#393733', '#141412', '#232321', '#111'].forEach((c, i) =>
    edge.addColorStop(i / 4, c),
  )
  block(g, 48, 60, 524, 206, 38, edge)
  block(
    g,
    48,
    36,
    524,
    180,
    36,
    surface(36, 216, '#716f68', '#282826', '#10100f'),
  )
  block(
    g,
    52,
    40,
    516,
    167,
    32,
    surface(40, 200, '#41413e', '#252523', '#31302e'),
  )
  for (let i = 0; i < 34; i++) {
    block(g, 86 + i * 6, 66, 4, 24, 2, '#6a6963')
    block(g, 86 + i * 6, 65, 3, 24, 1, '#101010')
  }
  g.fillStyle = '#dedad0'
  g.font = '14px monospace'
  g.fillText('RP  /  01', 373, 84)
  block(g, 475, 60, 52, 32, 9, '#111')
  block(g, 478, 62, 46, 25, 7, surface(62, 87, '#ff9060', '#ff4c1f', '#bc2609'))
  block(g, 84, 122, 452, 65, 14, '#585750')
  block(g, 84, 120, 452, 65, 14, '#121210')
  block(g, 90, 128, 440, 41, 10, '#030303')
  block(g, 110, 164, 400, 7, 3, '#83817b')
  for (let i = 0; i < 13; i++) block(g, 73 + i * 4, 224, 2, 20, 1, '#101010')
}
function receipt(kind: 'payment' | 'ledger' | 'bank') {
  const payment = kind === 'payment',
    bank = kind === 'bank'
  return tile(360, 500, (g) => {
    g.beginPath()
    for (let i = 0; i <= 72; i++) g.lineTo(i * 5, (i % 2) * 5)
    for (let i = 72; i >= 0; i--) g.lineTo(i * 5, 500 - (i % 2) * 5)
    g.closePath()
    g.clip()
    block(g, 0, 0, 360, 500, 0, '#fffdf6')
    const text = (
      value: string,
      x: number,
      y: number,
      align: CanvasTextAlign = 'left',
      font = '16px monospace',
    ) => {
      g.font = font
      g.textAlign = align
      g.fillStyle = ink
      g.fillText(value, x, y)
    }
    g.fillStyle = '#f44921'
    g.translate(24, 21)
    g.fill(new Path2D('M0 6h29l-5 7H0zm0 10h35l-5 7H0zm0 10h20l-5 7H0z'))
    g.translate(-24, -21)
    text(
      payment ? 'ReconPlus' : bank ? 'Bank credit' : 'Ledger',
      70,
      52,
      'left',
      '600 27px Arial',
    )
    text('#10482', 336, 50, 'right')
    for (const y of [76, 204, 364]) {
      g.setLineDash([5, 4])
      g.strokeStyle = '#69685e'
      g.beginPath()
      g.moveTo(20, y)
      g.lineTo(340, y)
      g.stroke()
    }
    text(
      payment ? 'PAYMENT RECEIPT' : bank ? 'BANK CREDIT' : 'EXPECTED PAYOUT',
      180,
      112,
      'center',
      'bold 16px monospace',
    )
    text(
      payment ? sample.paid : bank ? sample.bank : sample.expected,
      180,
      173,
      'center',
      'bold 51px Arial',
    )
    const rows = payment
      ? [
          ['Merchant', 'Northwind'],
          ['Method', 'UPI'],
          ['Payment ID', 'RP-10482'],
          ['Captured', '12:42:03 IST'],
        ]
      : [
          ['Captured', sample.paid],
          ['Processing fee', sample.fee],
          ['Tax on fee', sample.tax],
          bank ? ['Difference', sample.difference] : ['Net', sample.expected],
        ]
    rows.forEach(([label, value], i) => {
      text(label, 22, 239 + i * 34)
      text(value, 338, 239 + i * 34, 'right')
    })
    for (let x = 36; x < 322;) {
      const width = 1 + ((x * 17) % 5)
      block(g, x, 387, width, 52, 0, ink)
      x += width + 1 + (x % 3)
    }
    text('R P   /   1 0 4 8 2   /   0 1', 180, 470, 'center', '13px monospace')
  })
}
function smooth(x: number) {
  const v = Math.max(0, Math.min(1, x))
  return v * v * (3 - 2 * v)
}
export function makeScene(canvas: HTMLCanvasElement) {
  const g = canvas.getContext('2d')
  if (!g) return () => {}
  const machine = tile(620, 330, printer)
  const paper = receipt('payment'),
    book = receipt('ledger'),
    credit = receipt('bank')
  const shadow = tile(480, 620, (c) => {
    c.filter = 'blur(29px)'
    block(c, 76, 86, 328, 484, 12, '#271b124a')
  })
  return (progress: number, tilt: number) => {
    const lift = smooth(progress),
      recover = smooth(progress - 2),
      compare = smooth(progress - 3),
      review = smooth(progress - 4)
    const separation = smooth(progress - 1) * (1 - smooth((progress - 2) * 2.4))
    const scan = smooth((progress - 2.32) * 1.65)
    const pair = compare - review
    const angle = 0.22 + tilt * 0.07
    g.setTransform(canvas.width / 720, 0, 0, canvas.height / 720, 0, 0)
    g.clearRect(0, 0, 720, 720)
    g.translate(360, 360)
    if (lift < 1) {
      g.save()
      g.translate(32, -168 - 445 * lift)
      g.rotate(angle)
      g.drawImage(machine, -310, -165, 620, 330)
      g.restore()
    }
    if (pair > 0) {
      g.save()
      g.globalAlpha = pair
      g.translate(158 + 330 * (1 - pair), 32)
      g.rotate(0.13 + tilt * 0.04)
      g.scale(0.77, 0.77)
      g.drawImage(shadow, -240, -310, 480, 620)
      g.drawImage(credit, -180, -250, 360, 500)
      g.strokeStyle = orange
      g.lineWidth = 4
      g.beginPath()
      g.ellipse(
        0,
        -100,
        144,
        42,
        -0.045,
        0,
        Math.PI * 2 * smooth((pair - 0.6) * 2.5),
      )
      g.stroke()
      g.restore()
    }
    g.translate(32 * (1 - lift) - 164 * pair, -174 - 76 * lift + 43 * pair)
    g.rotate(angle - 0.31 * lift + 0.16 * recover - 0.19 * pair)
    const scale = 1 - 0.23 * pair
    g.scale(scale, scale)
    const curl = 1 - 0.86 * lift - 0.14 * recover
    // Project the curled sheet in short strips. Each edge shares the next strip’s origin.
    const offset = (y: number) =>
      curl * (32 * Math.sin(y / 73) + 15 * Math.sin(y / 49))
    const depth = (y: number) => y + curl * (14 * Math.sin(y / 67) - y * 0.083)
    for (const [start, end] of [
      [0, 204],
      [204, 500],
    ]) {
      g.save()
      g.translate(
        start ? 28 * separation : 0,
        (start ? 1 : -1) * 48 * separation,
      )
      if (start) g.rotate(0.08 * separation)
      const height = depth(end) - depth(start)
      g.drawImage(
        shadow,
        -240,
        depth(start) - height * 0.12,
        480,
        height * 1.24,
      )
      for (let y = start; y < end; y += 4) {
        const h = depth(y + 4) - depth(y)
        g.save()
        g.translate(offset(y) - 180, depth(y))
        g.transform(1, 0, (offset(y + 4) - offset(y)) / h, 1, 0, 0)
        g.drawImage(
          y < 500 * scan ? book : paper,
          0,
          y * 2,
          720,
          8,
          0,
          0,
          360,
          h + 0.75,
        )
        if (curl > 0) {
          g.fillStyle =
            'rgba(41,30,15,' +
            curl *
              (0.03 +
                0.25 * Math.exp(-y / 28) +
                0.18 * Math.pow(Math.cos(y / 83), 6)) +
            ')'
          g.fillRect(0, 0, 360, h + 0.2)
        }
        g.restore()
      }
      g.restore()
    }
    if (scan > 0 && scan < 1) block(g, -194, 500 * scan, 388, 3, 1, orange)
    const stamp = (word: string, y: number, opacity: number) => {
      if (opacity <= 0) return
      g.save()
      g.globalAlpha = opacity
      g.translate(0, y)
      g.rotate(-0.16)
      block(g, -125, -30, 250, 60, 4, '#fffaf0ed')
      g.strokeStyle = g.fillStyle = orange
      g.lineWidth = 4
      g.strokeRect(-122, -27, 244, 54)
      g.textAlign = 'center'
      g.font = 'bold 32px monospace'
      g.fillText(word, 0, 11)
      g.restore()
    }
    stamp('NO CALLBACK', 204, smooth((separation - 0.55) * 2.3))
    stamp(
      'VERIFIED',
      408,
      smooth((scan - 0.82) * 6) * (1 - smooth(compare * 3)),
    )
    stamp('ON HOLD', 408, smooth((review - 0.5) * 2))
  }
}
