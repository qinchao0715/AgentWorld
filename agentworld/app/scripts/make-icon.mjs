// 应用图标生成器：深色底「隔离沙箱里的编码智能体」。
// 设计要点：
// 1) 纯矢量自绘 + 超采样光栅化，不依赖任何图形库/第三方素材，也不需要联网；
// 2) 每个尺寸单独渲染（不是把 256 缩小），16px 时自动省略沙箱环与二进制位块，只留提示符与节点；
// 3) 输出 build/icon.png（256）与 build/icon.ico（16/24/32/48/64/128/256），
//    这两个文件必须入库——.gitignore 已用 !app/build/ 放行，否则别人重打包会退回 Electron 默认图标。
//
// 用法：
//   cd agentworld\app
//   npm run icon                      # 重新生成 build/icon.png 与 build/icon.ico
//   node scripts/make-icon.mjs --preview %TEMP%   # 额外导出各尺寸 PNG，方便逐级目检
import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = join(HERE, '..', 'build')
const SIZES = [256, 128, 64, 48, 32, 24, 16]

// 预览目录（可选）：node scripts/make-icon.mjs --preview <目录>
const previewIdx = process.argv.indexOf('--preview')
const PREVIEW = previewIdx > 0 ? process.argv[previewIdx + 1] : null

const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]
const BG = hex('#0B1117') // 深色底
const BORDER = hex('#22303F') // 内描边
const ACCENT = hex('#34D399') // 终端提示符与光标
const RING = hex('#60A5FA') // 沙箱边界与节点
const DIM = hex('#2B3B4E') // 二进制位块（低对比）

/** 圆角矩形的有符号距离（归一化坐标 0..1） */
function roundRect(x, y, cx, cy, hw, hh, r) {
  const qx = Math.abs(x - cx) - (hw - r)
  const qy = Math.abs(y - cy) - (hh - r)
  const ax = Math.max(qx, 0)
  const ay = Math.max(qy, 0)
  return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - r
}

/** 点到线段的距离 */
function segDist(x, y, x1, y1, x2, y2) {
  const dx = x2 - x1
  const dy = y2 - y1
  const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)))
  return Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy))
}

/** 圆环的有符号距离 */
function ringDist(x, y, cx, cy, rad) {
  return Math.abs(Math.hypot(x - cx, y - cy) - rad)
}

/** 单尺寸渲染：超采样后箱式下采样，返回 RGBA */
function render(size) {
  const SS = size <= 32 ? 8 : 4
  const W = size * SS
  const acc = new Float32Array(size * size * 4)

  const stroke = Math.max(1.6, 0.058 * size) / size // 提示符半宽（小尺寸按像素保底）
  const ringW = Math.max(1.2, 0.017 * size) / size
  const cr = 0.055 // 圆角底半径（归一化）
  const curR = Math.max(0.6, 0.014 * size) / size

  const chev = [
    [0.235, 0.355],
    [0.405, 0.5],
    [0.235, 0.645]
  ]
  const cursor = { x0: 0.455, x1: 0.615, y0: 0.432, y1: 0.552 }
  const ringC = { x: 0.745, y: 0.288, r: 0.098 }
  const nodeC = {
    x: ringC.x + ringC.r * Math.SQRT1_2,
    y: ringC.y - ringC.r * Math.SQRT1_2,
    r: Math.max(0.026, 7 / size)
  }

  // 二进制位块：≥48px 才画，用「亮/暗」小方块暗示二进制
  const bits = []
  if (size >= 48) {
    const rows = [0.585, 0.665, 0.745]
    const pattern = [
      [1, 0, 1, 1],
      [0, 1, 1, 0],
      [1, 1, 0, 1]
    ]
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 4; c++) {
        bits.push({ x: 0.675 + c * 0.055, y: rows[r], s: 0.026, on: pattern[r][c] === 1 })
      }
    }
  }

  for (let sy = 0; sy < W; sy++) {
    const y = (sy + 0.5) / W
    for (let sx = 0; sx < W; sx++) {
      const x = (sx + 0.5) / W

      // 圆角底之外一律透明
      if (roundRect(x, y, 0.5, 0.5, 0.5, 0.5, cr) > 0) continue

      let r = BG[0]
      let g = BG[1]
      let b = BG[2]

      // 内描边（小尺寸省略，避免糊成一圈）
      if (size >= 32 && Math.abs(roundRect(x, y, 0.5, 0.5, 0.5, 0.5, cr) + 0.012) <= 0.008) {
        r = BORDER[0]
        g = BORDER[1]
        b = BORDER[2]
      }

      // 终端提示符 >
      const dChev = Math.min(
        segDist(x, y, chev[0][0], chev[0][1], chev[1][0], chev[1][1]),
        segDist(x, y, chev[1][0], chev[1][1], chev[2][0], chev[2][1])
      )
      if (dChev <= stroke) {
        r = ACCENT[0]
        g = ACCENT[1]
        b = ACCENT[2]
      }

      // 光标块
      const dCur = roundRect(
        x,
        y,
        (cursor.x0 + cursor.x1) / 2,
        (cursor.y0 + cursor.y1) / 2,
        (cursor.x1 - cursor.x0) / 2,
        (cursor.y1 - cursor.y0) / 2,
        curR
      )
      if (dCur <= 0) {
        r = ACCENT[0]
        g = ACCENT[1]
        b = ACCENT[2]
      }

      // 沙箱边界环 + 智能体节点（<64px 退化为一个亮点）
      if (size >= 64) {
        if (ringDist(x, y, ringC.x, ringC.y, ringC.r) <= ringW) {
          r = RING[0]
          g = RING[1]
          b = RING[2]
        }
        if (Math.hypot(x - nodeC.x, y - nodeC.y) <= nodeC.r) {
          r = RING[0]
          g = RING[1]
          b = RING[2]
        }
      } else if (Math.hypot(x - 0.8, y - 0.2) <= 0.085) {
        r = RING[0]
        g = RING[1]
        b = RING[2]
      }

      // 二进制位块
      for (const bit of bits) {
        if (!bit.on) continue
        if (roundRect(x, y, bit.x, bit.y, bit.s / 2, bit.s / 2, bit.s * 0.25) <= 0) {
          r = DIM[0]
          g = DIM[1]
          b = DIM[2]
        }
      }

      const di = (Math.floor(sy / SS) * size + Math.floor(sx / SS)) * 4
      acc[di] += r
      acc[di + 1] += g
      acc[di + 2] += b
      acc[di + 3] += 255
    }
  }

  const n = SS * SS
  const rgba = Buffer.alloc(size * size * 4)
  for (let i = 0; i < size * size; i++) {
    rgba[i * 4] = Math.round(acc[i * 4] / n)
    rgba[i * 4 + 1] = Math.round(acc[i * 4 + 1] / n)
    rgba[i * 4 + 2] = Math.round(acc[i * 4 + 2] / n)
    rgba[i * 4 + 3] = Math.round(acc[i * 4 + 3] / n)
  }
  return rgba
}

// ---- 最小 PNG 编码（zlib + CRC32，无需第三方库）----
const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(typed))
  return Buffer.concat([len, typed, crc])
}

function encodePng(rgba, size) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size)
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0 // filter: none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

/** ICO 容器：每个尺寸一条 PNG 帧（Vista 起支持，资源管理器/任务栏都能读） */
function buildIco(frames) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2) // type = icon
  header.writeUInt16LE(frames.length, 4)

  const entries = Buffer.alloc(16 * frames.length)
  let offset = 6 + 16 * frames.length
  frames.forEach((frame, i) => {
    const base = 16 * i
    entries[base] = frame.size >= 256 ? 0 : frame.size // 0 表示 256
    entries[base + 1] = frame.size >= 256 ? 0 : frame.size
    entries.writeUInt16LE(1, base + 4) // planes
    entries.writeUInt16LE(32, base + 6) // bpp
    entries.writeUInt32LE(frame.data.length, base + 8)
    entries.writeUInt32LE(offset, base + 12)
    offset += frame.data.length
  })

  return Buffer.concat([header, entries, ...frames.map((f) => f.data)])
}

mkdirSync(OUT, { recursive: true })
if (PREVIEW) mkdirSync(PREVIEW, { recursive: true })

const frames = SIZES.map((size) => {
  const data = encodePng(render(size), size)
  if (PREVIEW) writeFileSync(join(PREVIEW, `aw-icon-${size}.png`), data)
  return { size, data }
})

writeFileSync(join(OUT, 'icon.png'), frames[0].data)
writeFileSync(join(OUT, 'icon.ico'), buildIco(frames))

console.log(`icon.png ${frames[0].data.length} B / icon.ico ${SIZES.length} 个尺寸 → ${OUT}`)
if (PREVIEW) console.log(`预览已导出到 ${PREVIEW}`)
