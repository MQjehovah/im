import type { FavoriteCursor, FavoriteRow, Repos } from '../repos/types.ts'
import { conversationDisplayName } from './conversations.ts'
import { ChatError } from './errors.ts'

/**
 * 消息收藏（业务层）。
 *
 * 收藏的核心取舍是**快照**而不是引用：正文、类型、发送者名、会话名、seq、原消息时间
 * 在收藏时全部复制一份存进 Favorite 表。之后原消息被撤回、会话被解散，
 * 收藏里那句话依然读得到——只存 messageId 的收藏会跟着原消息一起「消失」，
 * 而用户收藏恰恰是因为那句对话有价值。
 *
 * 唯一保留的定位信息是 messageId / conversationId，用于「按消息去重」与「点击跳回原消息」；
 * 跳转失败不影响阅读收藏内容。
 */

/** 备注上限（按字符计，与前端 maxlength 口径一致） */
export const FAVORITE_NOTE_MAX_LENGTH = 200

/** 正文快照上限：列表里只占一两行，全文留在原会话里 */
export const FAVORITE_TEXT_MAX_LENGTH = 200

/** 收藏列表默认条数与上限：上限防止一次把全部收藏拉下来 */
export const DEFAULT_FAVORITE_LIMIT = 20
export const MAX_FAVORITE_LIMIT = 100

/** 发送者行缺失时的占位名（与消息列表同一口径） */
const UNKNOWN_SENDER_NAME = '未知用户'

/** 业务层依赖：收藏只需要这几张表 */
export type FavoriteDeps = Pick<Repos, 'conversations' | 'messages' | 'users' | 'favorites'>

/** 按字符截断（emoji 等代理对算一个字），超出补省略号 */
function truncateChars(text: string, max: number): string {
  const chars = Array.from(text)
  if (chars.length <= max) return text
  return `${chars.slice(0, max).join('')}…`
}

/** 从 jsonb 里取正文；脏数据（不是对象 / text 不是字符串）按空串处理 */
function contentText(content: unknown): string {
  if (typeof content !== 'object' || content === null) return ''
  const text = (content as { text?: unknown }).text
  return typeof text === 'string' ? text : ''
}

/** 把 limit 收进 [1, MAX_FAVORITE_LIMIT]；非法值回落默认 20 */
export function normalizeFavoriteLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_FAVORITE_LIMIT
  return Math.min(MAX_FAVORITE_LIMIT, Math.max(1, Math.floor(limit)))
}

/** 备注规范化：缺省 / 空白都是 null；超长 400（不静默截断用户的备注） */
export function normalizeFavoriteNote(note: unknown): string | null {
  if (note === undefined || note === null) return null
  if (typeof note !== 'string') {
    throw new ChatError('备注必须是字符串', 400)
  }
  const trimmed = note.trim()
  if (trimmed === '') return null
  if (Array.from(trimmed).length > FAVORITE_NOTE_MAX_LENGTH) {
    throw new ChatError(`备注不能超过 ${FAVORITE_NOTE_MAX_LENGTH} 字`, 400)
  }
  return trimmed
}

/**
 * 游标编码：`<ISO 时间>|<收藏 id>`。
 * 用 (createdAt, id) 二元组而不是 offset：取消收藏会让列表变短，offset 翻页会漏行；
 * 同一毫秒内收藏多条时也只靠 id 才能稳定排序。
 */
export function encodeFavoriteCursor(row: Pick<FavoriteRow, 'createdAt' | 'id'>): string {
  return `${row.createdAt.toISOString()}|${row.id}`
}

/**
 * 解析游标。格式不对按「未提供」处理（与 beforeSeq 的宽松口径一致），
 * 不因为客户端传了脏参数就让整个列表 400。
 */
export function parseFavoriteCursor(raw: unknown): FavoriteCursor | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined
  const at = raw.indexOf('|')
  if (at <= 0) return undefined
  const time = Date.parse(raw.slice(0, at))
  const id = raw.slice(at + 1)
  if (!Number.isFinite(time) || id === '') return undefined
  return { createdAt: new Date(time), id }
}

export interface AddFavoriteInput {
  userId: string
  messageId: string
  note?: unknown
}

/**
 * 收藏一条消息。
 *
 * 判定顺序就是安全边界：
 * 1. 消息必须存在（不存在 404）；
 * 2. **调用者必须仍在该会话里**（非成员同样 404，不泄露「这条消息存在」）；
 * 3. **已撤回的消息不能收藏**（400）——撤回的目的就是让原文不再流通，
 *    此时再把它复制进收藏等于绕过撤回；
 * 4. 备注 ≤ 200 字。
 *
 * 重复收藏是幂等的：仓储按 `(userId, messageId)` 唯一键返回已有那条，
 * 不覆盖第一次的快照与备注（第一次收藏时的原话才是用户想留下的）。
 */
export async function addFavorite(deps: FavoriteDeps, input: AddFavoriteInput): Promise<FavoriteRow> {
  const messageId = typeof input.messageId === 'string' ? input.messageId : ''
  if (messageId === '') {
    throw new ChatError('messageId 不能为空', 400)
  }

  const message = await deps.messages.findById(messageId)
  if (message === null) {
    throw new ChatError('消息不存在', 404)
  }
  // 成员校验必须在返回任何消息内容之前：非成员拿到的错误与「消息不存在」完全一致
  if (!(await deps.conversations.isMember(message.conversationId, input.userId))) {
    throw new ChatError('消息不存在', 404)
  }
  if (message.revokedAt !== null) {
    throw new ChatError('已撤回的消息不能收藏', 400)
  }

  const note = normalizeFavoriteNote(input.note)
  const sender = await deps.users.findById(message.senderId)
  const conversationName = await conversationDisplayName(
    deps,
    message.conversationId,
    input.userId
  )

  return deps.favorites.create({
    userId: input.userId,
    messageId,
    conversationId: message.conversationId,
    note,
    // 快照从这一刻固定下来：之后原消息被撤回也不影响这里
    text: truncateChars(contentText(message.content), FAVORITE_TEXT_MAX_LENGTH),
    type: message.type,
    senderName: sender?.name ?? UNKNOWN_SENDER_NAME,
    conversationName,
    seq: message.seq,
    messageCreatedAt: message.createdAt
  })
}

export interface RemoveFavoriteInput {
  userId: string
  messageId: string
}

/**
 * 取消收藏：只删自己那一行，幂等。
 * 不做成员校验：收藏是私有数据，原会话解散后用户仍应能把它删掉。
 */
export async function removeFavorite(
  deps: FavoriteDeps,
  input: RemoveFavoriteInput
): Promise<void> {
  await deps.favorites.delete(input.userId, input.messageId)
}

/** 收藏列表项：快照 + 收藏时间 + 备注，字段形状就是前端直接消费的形状 */
export interface FavoriteItem {
  messageId: string
  conversationId: string
  conversationName: string
  type: string
  /** 正文快照（已截断 200 字） */
  text: string
  senderName: string
  /** 原消息的 seq，用于点击跳转 */
  seq: number
  /** 原消息发送时间 */
  createdAt: Date
  /** 收藏时间（列表按它倒序） */
  favoritedAt: Date
  note: string | null
}

export interface ListFavoritesInput {
  userId: string
  /** 只看某个会话的收藏：消息气泡据此显示实心星 */
  conversationId?: string
  limit?: number
  before?: unknown
}

export interface ListFavoritesResult {
  items: FavoriteItem[]
  /** 下一页游标；null 表示已经到底 */
  nextBefore: string | null
}

/**
 * 我的收藏，按收藏时间倒序。
 *
 * 只返回调用者自己的行（仓储按 userId 过滤）——收藏是纯私有数据，
 * 不存在「管理员看别人的收藏」这种口径。
 */
export async function listFavorites(
  deps: FavoriteDeps,
  input: ListFavoritesInput
): Promise<ListFavoritesResult> {
  const limit = normalizeFavoriteLimit(input.limit)
  const before = parseFavoriteCursor(input.before)

  const rows = await deps.favorites.list({
    userId: input.userId,
    ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
    limit,
    ...(before === undefined ? {} : { before })
  })

  const items = rows.map(
    (row): FavoriteItem => ({
      messageId: row.messageId,
      conversationId: row.conversationId,
      conversationName: row.conversationName,
      type: row.type,
      text: row.text,
      senderName: row.senderName,
      seq: row.seq,
      createdAt: row.messageCreatedAt,
      favoritedAt: row.createdAt,
      note: row.note
    })
  )

  // 只有取满一页才可能还有下一页；不满一页直接给 null，前端就不会多发一次空请求
  const nextBefore =
    rows.length === limit && rows.length > 0 ? encodeFavoriteCursor(rows[rows.length - 1]!) : null

  return { items, nextBefore }
}
