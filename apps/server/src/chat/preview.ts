/**
 * 附件预览 MIME 解析与 HTTP Range 解析（纯函数，无 IO）。
 *
 * 安全口径：只有白名单 MIME 或“空/octet-stream + 安全扩展名映射”才可内联预览；
 * HTML、SVG、XML、JS 等可执行/可脚本类型永不进入映射。
 */

export const PREVIEW_MIME_ALLOWLIST: ReadonlySet<string> = new Set([
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/ogg',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/ogg',
  'audio/webm',
  'audio/mp4'
])

const EXTENSION_MIME: Readonly<Record<string, string>> = {
  pdf: 'application/pdf',
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4'
}

function normalizeMime(value: string): string {
  return value.split(';')[0]?.trim().toLowerCase() ?? ''
}

function extensionOf(fileName: string): string {
  const base = fileName.trim().toLowerCase()
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return ''
  return base.slice(dot + 1)
}

/** 有效预览 MIME：storedMime 命中白名单优先；否则当 storedMime 为空/octet-stream 时按安全扩展名映射 */
export function resolvePreviewMime(storedMime: string, fileName: string): string | null {
  const normalized = normalizeMime(storedMime)
  if (PREVIEW_MIME_ALLOWLIST.has(normalized)) return normalized
  if (normalized !== '' && normalized !== 'application/octet-stream') return null
  const mapped = EXTENSION_MIME[extensionOf(fileName)]
  return mapped !== undefined && PREVIEW_MIME_ALLOWLIST.has(mapped) ? mapped : null
}

/** 上传时规范化存储 MIME：已有具体 MIME 保持原样，空/octet-stream 且安全扩展名命中时替换为映射值 */
export function normalizeUploadMime(storedMime: string, fileName: string): string {
  const normalized = normalizeMime(storedMime)
  if (normalized !== '' && normalized !== 'application/octet-stream') return normalized
  const mapped = EXTENSION_MIME[extensionOf(fileName)]
  return mapped ?? 'application/octet-stream'
}

export type RangeParseResult =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'range'; start: number; end: number }

/** 解析单段 Range：只支持 `bytes=start-end` / `bytes=start-` / `bytes=-suffix`，多段或非法一律 invalid */
export function parseRangeHeader(header: string | undefined, size: number): RangeParseResult {
  if (header === undefined) return { kind: 'none' }
  const value = header.trim()
  if (value === '') return { kind: 'none' }
  if (!value.toLowerCase().startsWith('bytes=')) return { kind: 'invalid' }
  const spec = value.slice(6).trim()
  if (spec === '' || spec.includes(',')) return { kind: 'invalid' }
  if (!Number.isSafeInteger(size) || size <= 0) return { kind: 'invalid' }

  const dash = spec.indexOf('-')
  if (dash === -1) return { kind: 'invalid' }
  const rawStart = spec.slice(0, dash).trim()
  const rawEnd = spec.slice(dash + 1).trim()

  if (rawStart === '') {
    if (!/^\d+$/.test(rawEnd)) return { kind: 'invalid' }
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'invalid' }
    return { kind: 'range', start: Math.max(0, size - suffix), end: size - 1 }
  }

  if (!/^\d+$/.test(rawStart)) return { kind: 'invalid' }
  const start = Number(rawStart)
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return { kind: 'invalid' }

  if (rawEnd === '') return { kind: 'range', start, end: size - 1 }
  if (!/^\d+$/.test(rawEnd)) return { kind: 'invalid' }
  const end = Number(rawEnd)
  if (!Number.isSafeInteger(end) || end < start) return { kind: 'invalid' }
  return { kind: 'range', start, end: Math.min(end, size - 1) }
}
