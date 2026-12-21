/**
 * 生成本地占位图标 build/icon.ico：256x256 透明底 + 紫色实心圆。
 *
 * 仅用 Node 内置模块（zlib）手写 PNG + ICO 容器，不引入任何图像库。
 * 后续有正式品牌图标时直接替换 icon.ico 即可，本脚本不必再跑。
 *
 * 用法：node scripts/generate-icon.mjs
 */
import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SIZE = 256
const CENTER = (SIZE - 1) / 2
const RADIUS = SIZE / 2 - 8
const COLOR = { r: 0x4f, g: 0x46, b: 0xe5, a: 0xff } // indigo-600

const crcTable = new Uint32Array(256)
for (let n = 0; n < 256; n += 1) {
  let c = n
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  crcTable[n] = c >>> 0
}

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0)
  return Buffer.concat([length, typeBuffer, data, crc])
}

/** 生成 256x256 RGBA PNG：圆外透明，圆内纯色，边缘做 1px 抗锯齿（按距离渐变 alpha） */
function createPng() {
  const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE)
  for (let y = 0; y < SIZE; y += 1) {
    const rowStart = y * (SIZE * 4 + 1)
    raw[rowStart] = 0 // filter: none
    for (let x = 0; x < SIZE; x += 1) {
      const dx = x - CENTER
      const dy = y - CENTER
      const distance = Math.sqrt(dx * dx + dy * dy)
      // 距离半径 1px 内做线性 alpha 过渡
      const alpha = Math.max(0, Math.min(1, RADIUS + 0.5 - distance))
      const offset = rowStart + 1 + x * 4
      raw[offset] = COLOR.r
      raw[offset + 1] = COLOR.g
      raw[offset + 2] = COLOR.b
      raw[offset + 3] = Math.round(COLOR.a * alpha)
    }
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(SIZE, 0)
  ihdr.writeUInt32BE(SIZE, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type: RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

const png = createPng()
const header = Buffer.alloc(6)
header.writeUInt16LE(0, 0) // reserved
header.writeUInt16LE(1, 2) // type: icon
header.writeUInt16LE(1, 4) // image count

const entry = Buffer.alloc(16)
entry[0] = 0 // width 256 用 0 表示
entry[1] = 0 // height 256 用 0 表示
entry[2] = 0 // palette
entry[3] = 0 // reserved
entry.writeUInt16LE(1, 4) // color planes
entry.writeUInt16LE(32, 6) // bits per pixel
entry.writeUInt32LE(png.length, 8) // bytes in resource
entry.writeUInt32LE(header.length + entry.length, 12)

const target = join(dirname(fileURLToPath(import.meta.url)), '..', 'build', 'icon.ico')
mkdirSync(dirname(target), { recursive: true })
writeFileSync(target, Buffer.concat([header, entry, png]))
console.log(`icon written: ${target} (${png.length} bytes PNG payload)`)
