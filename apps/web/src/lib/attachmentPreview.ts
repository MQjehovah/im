/**
 * 附件预览分类：与服务端 preview.ts 保持同一安全口径。
 * 只有安全 MIME 白名单或“空/octet-stream + 安全扩展名映射”才可预览；HTML/SVG 永不预览。
 */

export const TEXT_PREVIEW_MAX_BYTES = 512 * 1024

const PREVIEW_MIME_ALLOWLIST = new Set([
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

export type PreviewKind = 'image' | 'pdf' | 'text' | 'video' | 'audio' | 'none'

export function resolvePreviewMime(mime: string, fileName: string): string | null {
  const normalized = mime.split(';')[0]?.trim().toLowerCase() ?? ''
  if (PREVIEW_MIME_ALLOWLIST.has(normalized)) return normalized
  if (normalized !== '' && normalized !== 'application/octet-stream') return null
  const base = fileName.trim().toLowerCase()
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return null
  const mapped = EXTENSION_MIME[base.slice(dot + 1)]
  return mapped !== undefined && PREVIEW_MIME_ALLOWLIST.has(mapped) ? mapped : null
}

export function previewKind(input: { mime: string; name: string }): PreviewKind {
  const mime = resolvePreviewMime(input.mime, input.name)
  if (mime === null) return 'none'
  if (mime === 'application/pdf') return 'pdf'
  if (mime.startsWith('text/') || mime === 'application/json') return 'text'
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('audio/')) return 'audio'
  return 'none'
}

export function canTextPreview(size: number): boolean {
  return Number.isFinite(size) && size <= TEXT_PREVIEW_MAX_BYTES
}
