/**
 * 音视频通话/会议的纯函数工具（无 DOM 依赖，有单测）。
 * 供 call store 与通话界面共用；与具体 RTC 提供方无关。
 */

/** 1 对 1 振铃超时：与服务端 `RING_TIMEOUT_MS` 保持一致（60 秒） */
export const RING_TIMEOUT_MS = 60_000

/** 会议每页最多展示的瓦片数（桌面 4×4；手机端由界面按 2×3 覆写） */
export const MEETING_PAGE_SIZE_DESKTOP = 16
export const MEETING_PAGE_SIZE_MOBILE = 6

/**
 * 服务端下发的通话/会议记录形状（`PublicCall` 的前端镜像）。
 * 只用界面需要的字段做结构校验，多余字段忽略。
 */
export interface CallLike {
  id: string
  kind: 'direct' | 'meeting'
  mode: 'voice' | 'video'
  status: 'ringing' | 'active' | 'ended' | 'cancelled' | 'rejected' | 'missed'
  conversationId: string | null
  creatorId: string
  creatorName: string
  calleeId: string | null
  calleeName: string | null
  title: string
  roomName: string
  maxParticipants: number
  createdAt: string
  acceptedAt: string | null
  endedAt: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 结构校验：WS 事件里的 call 字段来自网络，缺字段的脏数据一律丢弃 */
export function isCallLike(value: unknown): value is CallLike {
  if (!isRecord(value)) return false
  if (typeof value.id !== 'string' || value.id === '') return false
  if (value.kind !== 'direct' && value.kind !== 'meeting') return false
  if (value.mode !== 'voice' && value.mode !== 'video') return false
  if (typeof value.creatorId !== 'string') return false
  if (typeof value.createdAt !== 'string') return false
  if (value.status !== 'ringing' && value.status !== 'active' && value.status !== 'ended' &&
    value.status !== 'cancelled' && value.status !== 'rejected' && value.status !== 'missed') {
    return false
  }
  return true
}

/** 把秒数格式化成 `mm:ss`（超过 1 小时用 `h:mm:ss`） */
export function formatCallDuration(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0
  const hours = Math.floor(safe / 3600)
  const minutes = Math.floor((safe % 3600) / 60)
  const seconds = safe % 60
  const pad = (value: number): string => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`
}

/** 通话类型文案 */
export function callModeLabel(mode: 'voice' | 'video'): string {
  return mode === 'voice' ? '语音通话' : '视频通话'
}

/**
 * 从卡片动作地址 / 会议链接里解析会议 id：
 * 只接受 http(s) 且带非空 `call` 查询参数；其它地址返回 null（交给原逻辑按普通链接处理）。
 */
export function parseMeetingCallId(raw: string): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const id = (url.searchParams.get('call') ?? '').trim()
  return id === '' ? null : id
}

/** 生成会议分享链接：`<origin><webBase>?call=<id>`（webBase 形状与 `withBase('/')` 一致） */
export function buildMeetingLink(origin: string, webBase: string, callId: string): string {
  const base = origin.replace(/\/+$/, '')
  const body = webBase.replace(/^\/+/, '').replace(/\/+$/, '')
  const path = body === '' ? '/' : `/${body}/`
  return `${base}${path}?call=${encodeURIComponent(callId)}`
}

/** 振铃是否已超过 60 秒（解析失败按未超时处理，避免误吞来电） */
export function isRingingExpired(
  createdAt: string,
  nowMs: number = Date.now(),
  timeoutMs: number = RING_TIMEOUT_MS
): boolean {
  const created = Date.parse(createdAt)
  if (Number.isNaN(created)) return false
  return nowMs - created > timeoutMs
}

/** 界面标题：1 对 1 显示对方姓名，会议显示会议主题 */
export function callDisplayTitle(
  call: Pick<CallLike, 'kind' | 'creatorId' | 'creatorName' | 'calleeName' | 'title'>,
  selfId: string
): string {
  if (call.kind === 'meeting') {
    const title = call.title.trim()
    return title === '' ? '会议' : title
  }
  const peer = call.creatorId === selfId ? call.calleeName : call.creatorName
  const trimmed = (peer ?? '').trim()
  return trimmed === '' ? '对方' : trimmed
}

/** 头像首字：空名回落 `?`，emoji 等代理对按字素取首字符 */
export function nameInitial(name: string): string {
  const trimmed = name.trim()
  if (trimmed === '') return '?'
  return Array.from(trimmed)[0] ?? '?'
}

/** 把列表按页切分；越界页回落到最后一页，空列表返回 1 页空数组 */
export function paginate<T>(items: readonly T[], page: number, pageSize: number): { items: T[]; page: number; pageCount: number } {
  const size = Math.max(1, Math.floor(pageSize))
  const pageCount = Math.max(1, Math.ceil(items.length / size))
  const safePage = Math.min(Math.max(0, Math.floor(page)), pageCount - 1)
  return {
    items: items.slice(safePage * size, safePage * size + size),
    page: safePage,
    pageCount
  }
}
