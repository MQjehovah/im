import type {
  ConversationRow,
  ConversationWithUnread,
  Repos
} from '../repos/types.ts'
import { ChatError } from './errors.ts'

/**
 * 业务层依赖：只声明用得到的仓储。
 * 路由层把整套 `Repos` 传进来即可（结构类型允许多余字段），测试直接传 `createFakeRepos()`。
 * `attachments` 用于消息附件绑定与列表批量取附件。
 */
export type ChatDeps = Pick<Repos, 'conversations' | 'messages' | 'users' | 'attachments' | 'reactions'>

/** 单聊在库里没有名字：展示名用对方姓名，取不到时给一个中性文案 */
export const UNNAMED_DIRECT = '私聊'
/** 群名是空串（建群时没填）时的兜底文案 */
export const UNNAMED_GROUP = '群聊'

/**
 * 会话的展示名：群聊用群名（空串回落「群聊」），单聊用对方姓名（取不到回落「私聊」）。
 *
 * 库里单聊的 `Conversation.name` 恒为空串，展示名必须按成员关系现算；
 * 收藏快照与导出文件名都调它，两处口径才不会一个叫「私聊」一个叫「未知会话」。
 * 调用方应先确认调用者是成员（非成员不应走到这里），这里只负责拼名字。
 */
export async function conversationDisplayName(
  deps: Pick<Repos, 'conversations' | 'users'>,
  conversationId: string,
  viewerId: string
): Promise<string> {
  const conversation = await deps.conversations.findById(conversationId)
  if (conversation === null) return UNNAMED_GROUP

  if (conversation.type === 'group') {
    const name = conversation.name.trim()
    return name === '' ? UNNAMED_GROUP : name
  }

  const members = await deps.conversations.memberIds(conversationId)
  const peerId = members.find((id) => id !== viewerId)
  if (peerId === undefined) return UNNAMED_DIRECT

  const peer = await deps.users.findById(peerId)
  const name = peer?.name.trim() ?? ''
  return name === '' ? UNNAMED_DIRECT : name
}

/** 单聊里的「对方」；群聊不出这个字段 */
export interface ConversationPeer {
  id: string
  name: string
  dept: string
}

/** 会话列表项：仓储行 + 未读数 + 最近活动时间 + 单聊对方 + 未读 @ */
export interface ConversationSummary extends ConversationWithUnread {
  /**
   * 最近活动时间：该会话最后一条消息的时间；还没有消息时回落到会话创建时间。
   * 列表按它降序，保证「刚聊过的排在最上面」。
   */
  lastActivity: Date
  peer?: ConversationPeer
  /**
   * 当前用户在该会话的**未读区间**（`seq > lastReadSeq`）里是否被 @ 过。
   * 未读为 0 时恒为 false：进过会话、读掉了就不再提醒。
   */
  hasMention: boolean
  /** 当前用户是否置顶了它（`pinnedAt` 非空） */
  pinned: boolean
  /** 当前用户的免打扰是否仍在有效期内（按当前时间算，不只看字段是否为空） */
  muted: boolean
  /** 当前用户是否手动标记了未读（`markedAt` 非空）；即使 unread 为 0 也显示为未读 */
  marked: boolean
}

/** 免打扰时长选项：`off` = 关闭，`1h`/`8h` = 从现在起若干小时，`forever` = 直到手动关闭 */
export type MuteOption = 'off' | '1h' | '8h' | 'forever'

/** 固定时长各自的毫秒数；`forever` 不走这里，用 100 年的极大值表示 */
const MUTE_DURATION_MS: Record<'1h' | '8h', number> = {
  '1h': 60 * 60 * 1000,
  '8h': 8 * 60 * 60 * 1000
}

/** 「永久免打扰」用 now + 100 年表示：不引入额外的 bool 列，列表按时间比较即可 */
const FOREVER_MUTE_MS = 100 * 365.25 * 24 * 60 * 60 * 1000

/** PATCH 偏好的入参；三个字段都可选，只改传了的（部分更新） */
export interface UpdateConversationPrefsInput {
  conversationId: string
  userId: string
  pinned?: boolean
  muted?: MuteOption
  markUnread?: boolean
  /** 注入当前时间，便于测试免打扰截止时间；缺省用 `new Date()` */
  now?: Date
}

/** PATCH 偏好的响应：前端据此就地更新列表行，不必整表重拉 */
export interface ConversationPrefsView {
  conversationId: string
  pinned: boolean
  pinnedAt: Date | null
  muted: boolean
  mutedUntil: Date | null
  marked: boolean
  markedAt: Date | null
}

/** 由落库后的偏好行 + 当前时间组装响应（`muted` 按有效期实时计算） */
function toPrefsView(
  row: { conversationId: string; pinnedAt: Date | null; mutedUntil: Date | null; markedAt: Date | null },
  now: Date
): ConversationPrefsView {
  return {
    conversationId: row.conversationId,
    pinned: row.pinnedAt !== null,
    pinnedAt: row.pinnedAt,
    muted: row.mutedUntil !== null && row.mutedUntil.getTime() > now.getTime(),
    mutedUntil: row.mutedUntil,
    marked: row.markedAt !== null,
    markedAt: row.markedAt
  }
}

/**
 * 更新当前用户在某会话的偏好（部分更新、幂等）。
 *
 * - `pinned: true` 只会在原本未置顶时写入时间，重复调用 `pinnedAt` 不变；
 * - `muted` 按当前时间换算成截止时间：`off` → null，`1h`/`8h` → now + 时长，
 *   `forever` → now + 100 年；
 * - `markUnread: true` → markedAt = now；`false` → 清空。
 *
 * 非成员一律 404：偏好行只存在于 `ConversationMember` 上，不是成员就没有可写的行。
 */
export async function updateConversationPrefs(
  deps: Pick<Repos, 'conversations'>,
  input: UpdateConversationPrefsInput
): Promise<ConversationPrefsView> {
  const now = input.now ?? new Date()
  const current = await deps.conversations.prefs(input.conversationId, input.userId)
  if (current === null) {
    throw new ChatError('会话不存在', 404)
  }

  const patch: {
    pinnedAt?: Date | null
    mutedUntil?: Date | null
    markedAt?: Date | null
  } = {}

  if (input.pinned !== undefined) {
    // 幂等：已经置顶时保留原时间，重复点「置顶」不会把它顶到最前面
    patch.pinnedAt = input.pinned ? (current.pinnedAt ?? now) : null
  }
  if (input.muted !== undefined) {
    if (input.muted === 'off') {
      patch.mutedUntil = null
    } else if (input.muted === 'forever') {
      patch.mutedUntil = new Date(now.getTime() + FOREVER_MUTE_MS)
    } else {
      patch.mutedUntil = new Date(now.getTime() + MUTE_DURATION_MS[input.muted])
    }
  }
  if (input.markUnread !== undefined) {
    patch.markedAt = input.markUnread ? now : null
  }

  // 什么都没传：不写库，按当前时间回一份现有偏好即可（部分更新的空操作）
  if (Object.keys(patch).length === 0) {
    return toPrefsView(current, now)
  }

  const updated = await deps.conversations.setPrefs(input.conversationId, input.userId, patch)
  if (updated === null) {
    throw new ChatError('会话不存在', 404)
  }
  return toPrefsView(updated, now)
}

/**
 * 当前用户参与的全部会话，按「有人@我优先，其次最近活动」降序。
 *
 * 查询次数是**常数**，与会话数量无关：
 * - `listForUser` 一条 `DISTINCT ON` 就带回每个会话的最后一条消息摘要与单聊对方的已读位置；
 * - 单聊对方的姓名/部门用一次 `findByIds` 批量补齐（不再逐会话 `memberIds` + `findById`）；
 * - 「未读里被 @」用**一次批量查询**得出（见 `MessageRepo.conversationIdsWithUnreadMention`），
 *   只有未读 > 0 的会话才可能命中，区间直接用现成的 lastReadSeq/lastSeq 拼。
 */
export async function listConversations(
  deps: ChatDeps,
  userId: string
): Promise<ConversationSummary[]> {
  const rows = await deps.conversations.listForUser(userId)
  const now = new Date()

  const mentioned = await deps.messages.conversationIdsWithUnreadMention({
    userId,
    ranges: rows
      .filter((row) => row.unread > 0)
      .map((row) => ({
        conversationId: row.id,
        afterSeq: row.lastReadSeq,
        upToSeq: row.lastSeq
      }))
  })

  // 单聊对方的资料一次取齐：逐会话查就是 N+1，50 个单聊会多打 50 次库
  const peerIds = [
    ...new Set(rows.map((row) => row.peerId).filter((id): id is string => id !== null))
  ]
  const peers = peerIds.length === 0 ? new Map() : await deps.users.findByIds(peerIds)

  return rows
    .map((row): ConversationSummary => {
      const summary: ConversationSummary = {
        ...row,
        lastActivity: row.lastMessage?.createdAt ?? row.createdAt,
        hasMention: mentioned.has(row.id),
        pinned: row.pinnedAt !== null,
        // 免打扰看「截止时间是否还在未来」：过期后即使字段非空也不该再静音
        muted: row.mutedUntil !== null && row.mutedUntil.getTime() > now.getTime(),
        marked: row.markedAt !== null
      }
      if (row.type === 'direct' && row.peerId !== null) {
        const peer = peers.get(row.peerId)
        // 用户行缺失（账号被物理删除等异常）时不出 peer，列表照常显示
        if (peer !== undefined) {
          summary.peer = { id: peer.id, name: peer.name, dept: peer.dept }
        }
      }
      return summary
    })
    .sort((x, y) => {
      // 排序链固定，勿随意调整顺序：
      // 置顶（pinnedAt 倒序）→ 有 @ 我 → 有未读 → 最近消息时间倒序。
      // 置顶用「是否置顶」先分组再比时间：pinnedAt 为 null 不能参与数字比较。
      const xPinned = x.pinnedAt !== null
      const yPinned = y.pinnedAt !== null
      if (xPinned !== yPinned) return xPinned ? -1 : 1
      if (xPinned && yPinned) {
        const byPinned = (y.pinnedAt as Date).getTime() - (x.pinnedAt as Date).getTime()
        if (byPinned !== 0) return byPinned
      }
      return (
        Number(y.hasMention) - Number(x.hasMention) ||
        Number(y.unread > 0) - Number(x.unread > 0) ||
        y.lastActivity.getTime() - x.lastActivity.getTime() ||
        x.id.localeCompare(y.id)
      )
    })
}

/**
 * 打开（必要时创建）与某人的单聊。
 * 自己和自己不能建会话；对方必须存在于用户表，否则 404。
 * `createDirect` 自身幂等：同一对用户永远返回同一个会话。
 */
export async function openDirect(
  deps: ChatDeps,
  userId: string,
  peerId: string
): Promise<ConversationRow> {
  if (peerId === userId) {
    throw new ChatError('不能和自己建立会话', 400)
  }

  const peer = await deps.users.findById(peerId)
  if (peer === null) {
    throw new ChatError('用户不存在', 404)
  }

  const conversation = await deps.conversations.createDirect(userId, peerId)
  // 从通讯录重新发起单聊 = 明确要打开这段会话：取消当前用户的隐藏
  await deps.conversations.unhideForUser(conversation.id, userId)
  return conversation
}
