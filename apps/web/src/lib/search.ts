/**
 * 消息搜索的前端纯函数（不依赖 Vue/Pinia，可直接单测）。
 *
 * 高亮不走 `v-html`：把文本按命中的位置切成「匹配 / 非匹配」片段，模板里用
 * `<mark>` + `{{ }}` 渲染。这样即使搜索结果里带有 HTML（别人发的消息），
 * 也只会被当成文字展示，不存在注入面。
 */

/** 最短关键字长度：与服务端 `SEARCH_MIN_QUERY_LENGTH` 保持一致 */
export const SEARCH_MIN_QUERY_LENGTH = 2

/** 输入防抖：停手 300ms 才发请求，避免每敲一个字打一次库 */
export const SEARCH_DEBOUNCE_MS = 300

/** 单次搜索最多展示的条数（与服务端默认 limit 一致） */
export const SEARCH_RESULT_LIMIT = 20

/** `GET /api/search/messages` 返回的一行 */
export interface MessageSearchHit {
  messageId: string
  conversationId: string
  /** 展示用会话名：群聊是群名，单聊是对方姓名（服务端已补好） */
  conversationName: string
  conversationType: string
  senderId: string
  senderName: string
  seq: number
  /** 命中位置 ±30 字的摘要 */
  text: string
  createdAt: string
  attachmentName?: string
}

/** 高亮片段：连续同类内容合成一段，模板按 `match` 决定是否包 `<mark>` */
export interface HighlightSegment {
  text: string
  match: boolean
}

/** 按「字符」计数（不是 UTF-16 单元）：emoji 算一个字，与服务端口径一致 */
function charLength(value: string): number {
  return Array.from(value).length
}

/** 关键字是否够长（trim 后至少 2 个字符）：不够长就不发请求 */
export function isSearchQueryReady(raw: string): boolean {
  return charLength(raw.trim()) >= SEARCH_MIN_QUERY_LENGTH
}

/**
 * 把文本按关键字切成片段，大小写不敏感，关键字按**字面量**匹配。
 *
 * 不用正则拼接：用户搜 `(` `*` `[` `\` 这类元字符时，拼出来的正则会直接抛错或
 * 匹配到完全无关的内容。这里用 `toLowerCase` + `indexOf` 逐段前进，
 * 任何输入都只会命中它自己。
 *
 * 大小写折叠在极少数语言里会改变长度（土耳其语 İ），此时切片可能偏一个字符，
 * 但不会越界、也不会丢内容——中文与英文场景不受影响。
 */
export function highlight(text: string, q: string): HighlightSegment[] {
  if (text === '') return []
  const needle = q.trim()
  if (needle === '') return [{ text, match: false }]

  const haystack = text.toLowerCase()
  const lowerNeedle = needle.toLowerCase()
  const segments: HighlightSegment[] = []
  let index = 0

  while (index < text.length) {
    const at = haystack.indexOf(lowerNeedle, index)
    if (at === -1) {
      segments.push({ text: text.slice(index), match: false })
      break
    }
    if (at > index) segments.push({ text: text.slice(index, at), match: false })
    segments.push({ text: text.slice(at, at + needle.length), match: true })
    index = at + needle.length
  }
  return segments
}

/**
 * 结果行的正文：优先用摘要；只命中了附件文件名时给 `[文件] 文件名`。
 * 两者都空（例如空文本的卡片消息）时给占位，避免结果行看起来像坏了一条。
 */
export function searchSnippet(hit: Pick<MessageSearchHit, 'text' | 'attachmentName'>): string {
  if (hit.text !== '') return hit.text
  const name = hit.attachmentName?.trim() ?? ''
  if (name !== '') return `[文件] ${name}`
  return '[无文字内容]'
}

// ---------------------------------------------------------------------------
// 搜索筛选、查询串构造与搜索历史
// ---------------------------------------------------------------------------

/** 搜索范围：全部会话 / 仅当前会话 */
export type SearchScope = 'all' | 'current'

/** 搜索时间范围快捷项 */
export type SearchTimeRange = 'all' | 'today' | '7d' | '30d'

/** 搜索页筛选条件（`now` 仅用于固定时间范围计算，便于测试） */
export interface SearchFilters {
  q: string
  limit: number
  scope: SearchScope
  conversationId?: string | null
  senderId?: string | null
  range: SearchTimeRange
  cursor?: string | null
  now?: number | Date
}

/** 一天毫秒数 */
const DAY_MS = 24 * 60 * 60 * 1000

/** 把 `number | Date | undefined` 统一成毫秒时间戳 */
function toEpochMs(now?: number | Date): number {
  if (now === undefined) return Date.now()
  return now instanceof Date ? now.getTime() : now
}

/**
 * 把时间范围快捷项换算成服务端接受的 `from`/`to`（ISO 串）。
 * `today` 的起点按**本地时区**当日 00:00 计算；`7d`/`30d` 为滚动窗口，终点是 now。
 */
export function timeRangeToQuery(
  range: SearchTimeRange,
  now?: number | Date
): { from?: string; to?: string } {
  if (range === 'all') return {}
  const nowMs = toEpochMs(now)
  if (!Number.isFinite(nowMs)) return {}
  const to = new Date(nowMs).toISOString()
  if (range === 'today') {
    const current = new Date(nowMs)
    const start = new Date(
      current.getFullYear(),
      current.getMonth(),
      current.getDate(),
      0,
      0,
      0,
      0
    )
    return { from: start.toISOString(), to }
  }
  const days = range === '7d' ? 7 : 30
  return { from: new Date(nowMs - days * DAY_MS).toISOString(), to }
}

/** 追加一个非空查询参数（值先 trim 再 encodeURIComponent） */
function appendQueryParam(
  parts: string[],
  key: string,
  value: string | null | undefined
): void {
  if (value === null || value === undefined) return
  const trimmed = value.trim()
  if (trimmed === '') return
  parts.push(`${key}=${encodeURIComponent(trimmed)}`)
}

/**
 * 构造 `/api/search/messages` 的查询串（以 `?` 开头，不含路径）。
 * 固定包含 `q` 与 `limit`；`conversationId` 仅在 `scope === 'current'` 时生效；
 * `senderId`、`from`、`to`、`cursor` 仅在非空时追加。
 */
export function buildSearchQuery(filters: SearchFilters): string {
  const parts: string[] = [
    `q=${encodeURIComponent(filters.q)}`,
    `limit=${encodeURIComponent(String(filters.limit))}`
  ]
  if (filters.scope === 'current') {
    appendQueryParam(parts, 'conversationId', filters.conversationId)
  }
  appendQueryParam(parts, 'senderId', filters.senderId)
  const { from, to } = timeRangeToQuery(filters.range, filters.now)
  appendQueryParam(parts, 'from', from)
  appendQueryParam(parts, 'to', to)
  appendQueryParam(parts, 'cursor', filters.cursor)
  return `?${parts.join('&')}`
}

/** 搜索历史的 localStorage 键名 */
export const SEARCH_HISTORY_KEY = 'im:search-history'

/** 搜索历史最多保留的条数 */
export const SEARCH_HISTORY_MAX = 10

/** 规范化历史列表：trim、过滤空串、去重（保留首次出现）并按上限截断 */
function normalizeHistory(list: readonly string[], max: number): string[] {
  const cap = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : SEARCH_HISTORY_MAX
  const result: string[] = []
  for (const raw of list) {
    if (result.length >= cap) break
    if (typeof raw !== 'string') continue
    const item = raw.trim()
    if (item === '') continue
    if (result.includes(item)) continue
    result.push(item)
  }
  return result
}

/**
 * 记录一次搜索：trim 后忽略空串；已存在则去重并移到最前；超出 max 截断。
 * 返回新数组，不修改入参。
 */
export function pushSearchHistory(
  list: readonly string[],
  q: string,
  max: number = SEARCH_HISTORY_MAX
): string[] {
  const item = typeof q === 'string' ? q.trim() : ''
  if (item === '') return normalizeHistory(list, max)
  return normalizeHistory([item, ...list], max)
}

/**
 * 解析 localStorage 里的搜索历史：非法 JSON、非数组、非字符串项全部容错过滤，
 * 结果仍按 trim / 去重 / 上限规范化。
 */
export function parseSearchHistory(raw: string | null): string[] {
  if (typeof raw !== 'string' || raw === '') return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const strings = parsed.filter((item: unknown): item is string => typeof item === 'string')
  return normalizeHistory(strings, SEARCH_HISTORY_MAX)
}
