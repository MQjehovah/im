/**
 * 在线状态的纯函数与类型（可单测，不依赖 Vue / 浏览器）。
 *
 * 对应服务端 `GET /api/presence` 与 WS `presence_updated` 的公开状态字段：
 * 在线与否由服务端按真实 WS 连接判定，手工状态与自定义文字/emoji 仅用于展示。
 */

export type PresenceStatus = 'online' | 'busy' | 'away' | 'dnd' | 'offline'

/** 单个用户对外可见的在线状态（日期已序列化为 ISO 串） */
export interface PresenceEntry {
  online: boolean
  status: PresenceStatus
  customStatus: string | null
  customEmoji: string | null
  updatedAt: string | null
}

/** 未缓存/未知用户的兜底状态：离线且无自定义内容 */
export const OFFLINE_PRESENCE: PresenceEntry = {
  online: false,
  status: 'offline',
  customStatus: null,
  customEmoji: null,
  updatedAt: null
}

/** 设置页可选的手工状态（不含 offline） */
export const PRESENCE_OPTIONS: ReadonlyArray<{
  value: Exclude<PresenceStatus, 'offline'>
  label: string
}> = [
  { value: 'online', label: '在线' },
  { value: 'busy', label: '忙碌' },
  { value: 'away', label: '离开' },
  { value: 'dnd', label: '勿扰' }
]

const PRESENCE_STATUSES: ReadonlyArray<PresenceStatus> = [
  'online',
  'busy',
  'away',
  'dnd',
  'offline'
]

/** 校验 WS 事件/接口返回的状态对象形状；脏数据直接丢弃，不写入缓存 */
export function isPresenceEntry(value: unknown): value is PresenceEntry {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Partial<PresenceEntry>
  return (
    typeof row.online === 'boolean' &&
    typeof row.status === 'string' &&
    (PRESENCE_STATUSES as readonly string[]).includes(row.status) &&
    (row.customStatus === null || typeof row.customStatus === 'string') &&
    (row.customEmoji === null || typeof row.customEmoji === 'string') &&
    (row.updatedAt === null || typeof row.updatedAt === 'string')
  )
}

/** 状态的中文文案 */
export function presenceLabel(status: PresenceStatus): string {
  switch (status) {
    case 'online':
      return '在线'
    case 'busy':
      return '忙碌'
    case 'away':
      return '离开'
    case 'dnd':
      return '勿扰'
    case 'offline':
    default:
      return '离线'
  }
}

/** 自定义状态展示文本：有文字时拼 emoji，没有自定义文字返回空串 */
function customSummary(entry: PresenceEntry): string {
  const text = entry.customStatus?.trim() ?? ''
  if (text === '') return ''
  const emoji = entry.customEmoji?.trim() ?? ''
  return emoji === '' ? text : `${emoji} ${text}`
}

/**
 * 单行摘要：有自定义文字就展示「emoji + 文字」（即使离线也保留服务端返回的内容）；
 * 否则回退到中文状态文案（离线且无自定义 → 「离线」）。
 */
export function presenceSummary(entry: PresenceEntry): string {
  const custom = customSummary(entry)
  return custom === '' ? presenceLabel(entry.status) : custom
}

/** 完整 title：中文状态 + 自定义内容（如「在线 · 📅 在开会」），无自定义时只有状态文案 */
export function presenceSummaryTitle(entry: PresenceEntry): string {
  const label = presenceLabel(entry.status)
  const custom = customSummary(entry)
  return custom === '' ? label : `${label} · ${custom}`
}

export type PresenceExpiry = 'never' | '1h' | '4h' | '8h' | 'today' | '7d' | 'clear'

/**
 * 有效期选项换算成 `ttlSeconds`：
 * - `never` / `clear` → null（分别表示不过期 / 清空自定义状态，由调用方区分）；
 * - `today` → 到本地次日 00:00:00 的秒数，最少 60 秒（23:59:30 之后也不会低于服务端下限）。
 */
export function expiryToTtlSeconds(expiry: PresenceExpiry, now: Date): number | null {
  switch (expiry) {
    case '1h':
      return 3600
    case '4h':
      return 14400
    case '8h':
      return 28800
    case '7d':
      return 604800
    case 'today': {
      const nextMidnight = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() + 1,
        0,
        0,
        0,
        0
      )
      return Math.max(60, Math.floor((nextMidnight.getTime() - now.getTime()) / 1000))
    }
    case 'never':
    case 'clear':
    default:
      return null
  }
}
