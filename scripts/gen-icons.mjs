/**
 * 纯 Node 生成应用图标（无第三方图像库依赖）。
 * 产物:
 *   resources/icons/icon.png      512x512 应用图标
 *   resources/icons/tray.png      32x32  托盘图标
 *   resources/icons/tray@2x.png   64x64  托盘图标(高分屏)
 *
 * 设计：蓝→青渐变圆角方块 + 白色"下载箭头 + 底座"。
 * 渲染使用 3x 超采样抗锯齿。
 */
import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const outDir = resolve(dirname(fileURLToPath(import.meta.url)), '../resources/icons')
mkdirSync(outDir, { recursive: true })

/* ---------------- PNG 编码 ---------------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0 // filter: none
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4)
  }
  const idat = deflateSync(raw, { level: 9 })
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))])
}

/* ---------------- 绘制 ---------------- */
function lerp(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t)
  ]
}
const C_TOP = [79, 124, 255] // #4F7CFF
const C_BOT = [34, 211, 238] // #22D3EE

function roundedRectMask(x, y, size, S, rect, radius) {
  // 坐标按 S=size/256 缩放
  const [rx, ry, rw, rh] = rect.map((v) => v * S)
  const r = radius * S
  if (x < rx || x >= rx + rw || y < ry || y >= ry + rh) return false
  const dx = x < rx + r ? rx + r - x : x >= rx + rw - r ? x - (rx + rw - r - 1) : 0
  const dy = y < ry + r ? ry + r - y : y >= ry + rh - r ? y - (ry + rh - r - 1) : 0
  return dx * dx + dy * dy <= r * r
}

function inPolygon(px, py, poly) {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]
    const [xj, yj] = poly[j]
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

function renderIcon(size) {
  const S = size / 256
  const SS = 3 // 超采样
  const W = size * SS
  const buf = Buffer.alloc(W * W * 4)

  // 多边形（256 坐标系）
  const shaft = [
    [106, 58], [150, 58], [150, 132], [106, 132]
  ]
  const head = [
    [74, 128], [182, 128], [128, 190]
  ]
  const base = null // 底座用圆角矩形

  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      const fx = x / SS
      const fy = y / SS
      let r = 0, g = 0, b = 0, a = 0
      // 背景
      if (roundedRectMask(fx, fy, size, S, [10, 10, 236, 236], 56)) {
        const t = (fx + fy) / (2 * size)
        ;[r, g, b] = lerp(C_TOP, C_BOT, t)
        a = 255
      }
      // 白色箭头
      const inArrow = inPolygon(fx, fy, shaft) || inPolygon(fx, fy, head)
      const inBase = roundedRectMask(fx, fy, size, S, [70, 204, 116, 18], 9)
      if (inArrow || inBase) {
        // 轻微透明度渐变让箭头更有层次
        const alpha = 255
        r = Math.round(r * 0 + 255)
        g = 255
        b = 255
        a = alpha
      }
      const i = (y * W + x) * 4
      buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = a
    }
  }

  // 盒式降采样 SS -> 1
  const out = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const i = ((y * SS + sy) * W + x * SS + sx) * 4
          const al = buf[i + 3] / 255
          r += buf[i] * al; g += buf[i + 1] * al; b += buf[i + 2] * al
          a += buf[i + 3]
        }
      }
      const n = SS * SS
      const o = (y * size + x) * 4
      const av = a / n
      if (av > 0.5) {
        out[o] = Math.round(r / (a / 255))
        out[o + 1] = Math.round(g / (a / 255))
        out[o + 2] = Math.round(b / (a / 255))
        out[o + 3] = Math.round(av)
      }
    }
  }
  return encodePng(size, size, out)
}

for (const [name, size] of [
  ['icon.png', 512],
  ['tray.png', 32],
  ['tray@2x.png', 64]
]) {
  const png = renderIcon(size)
  writeFileSync(resolve(outDir, name), png)
  console.log(`generated ${name} (${size}x${size}, ${png.length} bytes)`)
}
console.log('icons done ->', outDir)
