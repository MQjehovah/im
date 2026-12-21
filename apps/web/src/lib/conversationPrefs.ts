/**
 * 会话偏好（置顶 / 免打扰 / 标记未读）的纯函数。
 *
 * 放在 lib 里而不是组件里：排序链与通知判定都要在 store、列表组件、单测三处
 * 用同一份规则；任何一处自己写一遍，顺序或静音行为就会悄悄漂移。
 */

/** 免打扰档位：与服务端 `MuteOption` 一致 */
export type MuteOption = 'off' | '1h' | '8h' | 'forever'

/** PATCH /api/conversations/:id/prefs 的请求体（部分更新） */
export interface ConversationPrefsPatch {
  pinned?: boolean
  muted?: MuteOption
  markUnread?: boolean
}

/**
 * 排序所需的最小字段集。
 *
 * 只要会话行带上这些字段就能排，不依赖 store 的完整 `Conversation` 类型——
 * 单测可以直接构造普通对象，不用把整个 store 拖进来。
 */
export interface SortableConversation {
  id: string
  /** 是否置顶 */
  pinned: boolean
  /** 置顶时间（ISO 串）；多个置顶按它倒序 */
  pinnedAt?: string | null
  /** 未读区间里是否有人 @ 我 */
  hasMention: boolean
  unread: number
  /** 手动标记未读的时间（ISO 串）；非空时即使 unread 为 0 也算未读 */
  markedAt?: string | null
  /** 最近活动时间（ISO 串） */
  lastActivity: string
}

const HOUR_MS = 60 * 60 * 1000
/** 超过这个时长就按「永久静音」显示；服务端永久值是 now + 100 年 */
const PERMANENT_MUTE_THRESHOLD_MS = 50 * 365.25 * 24 * HOUR_MS

/** 会话是否显示为未读：有未读数，或被手动标记未读 */
export function isUnreadConversation(
  conversation: Pick<SortableConversation, 'unread' | 'markedAt'>
): boolean {
  return conversation.unread > 0 || (conversation.markedAt ?? null) !== null
}

function timeOf(iso: string | null | undefined): number {
  if (typeof iso !== 'string' || iso === '') return 0
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * 会话列表排序，顺序固定，勿随意调整：
 *
 * **置顶（pinnedAt 倒序）→ 有 @ 我 → 有未读 → 最近消息时间倒序**。
 *
 * 置顶先按「是否置顶」分组、再比置顶时间：`pinnedAt` 为空不能参与数字比较，
 * 否则未置顶的行会被 `Date.parse(null)` 的 0 混进置顶组里。
 */
export function sortConversations<T extends SortableConversation>(list: readonly T[]): T[] {
  return [...list].sort((x, y) => {
    if (x.pinned !== y.pinned) return x.pinned ? -1 : 1
    if (x.pinned && y.pinned) {
      const byPinnedAt = timeOf(y.pinnedAt) - timeOf(x.pinnedAt)
      if (byPinnedAt !== 0) return byPinnedAt
    }
    return (
      Number(y.hasMention) - Number(x.hasMention) ||
      Number(isUnreadConversation(y)) - Number(isUnreadConversation(x)) ||
      timeOf(y.lastActivity) - timeOf(x.lastActivity) ||
      x.id.localeCompare(y.id)
    )
  })
}

/**
 * 免打扰状态的展示文案。
 *
 * - 没有截止时间、或已经过期 → `null`（列表上不显示任何静音标记）；
 * - 永久静音（服务端 now + 100 年）→ `'已静音'`；
 * - 定时静音 → `'免打扰 N 小时'`（向上取整，剩 1 分钟也显示 1 小时）。
 *
 * `now` 可注入，单测不需要假时钟。
 */
export function muteLabel(
  mutedUntil: string | null | undefined,
  now: number | Date = Date.now()
): string | null {
  const until = timeOf(mutedUntil)
  if (until === 0) return null

  const nowMs = now instanceof Date ? now.getTime() : now
  const remaining = until - nowMs
  if (!Number.isFinite(remaining) || remaining <= 0) return null
  if (remaining >= PERMANENT_MUTE_THRESHOLD_MS) return '已静音'

  const hours = Math.max(1, Math.ceil(remaining / HOUR_MS))
  return `免打扰 ${hours} 小时`
}

export interface NotifyDecisionInput {
  /** 会话是否处于免打扰 */
  muted: boolean
  /** 这条消息是否 @ 了我 */
  mentioned: boolean
  /** 当前登录用户 id */
  selfId: string
  /** 消息发送者 id */
  senderId: string
}

/**
 * 这条消息要不要触发提醒（桌面通知 / 声音 / 高亮）。
 *
 * - 自己发的不提醒（多端回推同一条消息时也适用）；
 * - **被 @ 时即使静音也提醒**：静音是不想被闲聊打断，不是拒绝被点名；
 * - 其余情况看静音开关。
 */
export function shouldNotify(input: NotifyDecisionInput): boolean {
  if (input.selfId !== '' && input.senderId === input.selfId) return false
  if (input.mentioned) return true
  return !input.muted
}
