/**
 * 生成 PWA 图标（不引入任何依赖）：
 * 纯色圆角方块 + 白色 "IM" 字样，输出 192×192 与 512×512 的 PNG。
 *
 * 用法：node apps/web/scripts/gen-icons.mjs
 * 产物提交在 apps/web/public/icons/，构建时不依赖本脚本。
 */
import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = resolve(HERE, '../public/icons')

/** 强调色 #1668dc */
const ACCENT = [0x16, 0x68, 0xdc]

/** 5×7 点阵：只画 I 与 M */
const GLYPHS = {
  I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  M: ['10001', '11011', '10101', '10001', '10001', '10001', '10001']
}

/** PNG 用的 CRC32 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let c = 0xffffffff
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([length, body, crc])
}

function encodePng(width, height, rgba) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = 6 // RGBA
  header[10] = 0
  header[11] = 0
  header[12] = 0

  // 每行前面加一个 filter 字节（0 = None）
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 4 + 1)
    raw[rowStart] = 0
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4)
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

/** 圆角方块：角落落在半径外就透明，只留极轻的一圈抗锯齿 */
function insideRoundedRect(x, y, size, radius) {
  const cx = Math.min(Math.max(x, radius), size - radius)
  const cy = Math.min(Math.max(y, radius), size - radius)
  const dx = x - cx
  const dy = y - cy
  return dx * dx + dy * dy <= radius * radius
}

function drawIcon(size) {
  const rgba = Buffer.alloc(size * size * 4)
  const radius = Math.round(size * 0.22)
  const scale = Math.floor((size * 0.9) / 11)
  const textWidth = scale * 11
  const textHeight = scale * 7
  const originX = Math.round((size - textWidth) / 2)
  const originY = Math.round((size - textHeight) / 2)
  const glyphs = [GLYPHS.I, GLYPHS.M]

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const index = (y * size + x) * 4
      if (!insideRoundedRect(x, y, size, radius)) continue

      // 先铺强调色
      rgba[index] = ACCENT[0]
      rgba[index + 1] = ACCENT[1]
      rgba[index + 2] = ACCENT[2]
      rgba[index + 3] = 255

      // 再画白色点阵文字
      if (
        x >= originX &&
        y >= originY &&
        x < originX + textWidth &&
        y < originY + textHeight
      ) {
        const gx = Math.floor((x - originX) / scale)
        const gy = Math.floor((y - originY) / scale)
        const glyphIndex = gx < 5 ? 0 : 1
        const localX = gx < 5 ? gx : gx - 6
        const row = glyphs[glyphIndex]?.[gy] ?? ''
        if (row[localX] === '1') {
          rgba[index] = 255
          rgba[index + 1] = 255
          rgba[index + 2] = 255
          rgba[index + 3] = 255
        }
      }
    }
  }

  return encodePng(size, size, rgba)
}

mkdirSync(OUT_DIR, { recursive: true })
for (const size of [192, 512]) {
  const file = resolve(OUT_DIR, `icon-${size}.png`)
  writeFileSync(file, drawIcon(size))
  console.log('wrote', file)
}
