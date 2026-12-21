import type { ConversationType } from '../repos/types.ts'
import type { ChatDeps } from './conversations.ts'
import { ChatError } from './errors.ts'
import { assertMember } from './messages.ts'

/**
 * 消息搜索（文字正文 + 附件文件名）。
 *
 * 为什么不用 PostgreSQL 的全文检索：中文没有空格分隔的词边界，`to_tsvector` 默认分词器
 * 会把一整句中文当成一个词（甚至直接丢弃），搜「发布会」永远命中不了「下周三的发布会安排」。
 * 所以走 `ILIKE '%关键词%'`：语义直观、对中文天然正确；索引靠 `pg_trgm` 的三元组 GIN
 * （见迁移 `search_trgm`），没装扩展时只是退化成顺序扫描，功能不受影响。
 */

/** 最短关键字长度（按字符）：单字搜索命中太多，三元组索引也基本用不上 */
export const SEARCH_MIN_QUERY_LENGTH = 2

/** 默认返回条数与上限：上限防止一次把整个历史库拉出来 */
export const DEFAULT_SEARCH_LIMIT = 20
export const MAX_SEARCH_LIMIT = 50

/** 摘要窗口：命中位置前后各保留 30 个字符 */
export const SEARCH_SNIPPET_RADIUS = 30

/** 用户行缺失时的占位名（与消息列表同一口径） */
const UNKNOWN_SENDER_NAME = '未知用户'

/** 单聊在库里没有名字：展示名用对方姓名，取不到时给一个中性文案 */
const UNNAMED_DIRECT = '私聊'
/** 群名是空串（建群时没填）时的兜底文案 */
const UNNAMED_GROUP = '群聊'

/** 搜索结果里的一条：字段形状就是前端列表直接消费的形状 */
export interface MessageSearchResult {
  messageId: string
  conversationId: string
  /** 展示用会话名：群聊是群名，单聊是对方姓名 */
  conversationName: string
  conversationType: ConversationType
  senderId: string
  senderName: string
  seq: number
  /** ±30 字的摘要（命中位置前后），不是完整正文 */
  text: string
  createdAt: Date
  /** 命中或随消息附带的文件名；纯文本消息没有这个字段 */
  attachmentName?: string
}

/** 按「字符」计数：emoji 等代理对算一个字 */
function charLength(value: string): number {
  return Array.from(value).length
}

/** 按字符截断（超长时补省略号） */
function truncateChars(text: string, max: number): string {
  const chars = Array.from(text)
  if (chars.length <= max) return text
  return `${chars.slice(0, Math.max(0, max)).join('')}…`
}

/** 把正文里的换行/连续空白压成单个空格：结果行只有一两行高 */
function flatten(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * 截取命中位置附近的摘要（±radius 个字符）。
 *
 * 取不到命中（例如只命中了附件文件名）时，从正文开头截断即可——
 * 这时正文本身就该整段展示一小节，而不是把 4000 字全塞进列表。
 */
export function snippetAround(
  text: string,
  q: string,
  radius: number = SEARCH_SNIPPET_RADIUS
): string {
  const plain = flatten(text)
  if (plain === '') return ''

  const needle = q.trim().toLowerCase()
  // 大小写折叠理论上可能改变长度（土耳其语 İ 等），中文场景不受影响；
  // 这里只用它定位，切片仍落在原串上，最多差一个字符，不会越界。
  const at = needle === '' ? -1 : plain.toLowerCase().indexOf(needle)
  if (at === -1) return truncateChars(plain, radius * 2)

  const start = Math.max(0, at - radius)
  const end = Math.min(plain.length, at + needle.length + radius)
  const head = start > 0 ? '…' : ''
  const tail = end < plain.length ? '…' : ''
  return `${head}${plain.slice(start, end)}${tail}`
}

/**
 * 去掉首尾空白并校验长度。
 * 只有空白、少一个字、非字符串都按「太短」处理——前端也挡了同一道，
 * 但服务端必须自己再判：接口可以被直接调用。
 */
export function normalizeQuery(raw: unknown): string {
  const q = typeof raw === 'string' ? raw.trim() : ''
  if (charLength(q) < SEARCH_MIN_QUERY_LENGTH) {
    throw new ChatError(`搜索关键词至少需要 ${SEARCH_MIN_QUERY_LENGTH} 个字符`, 400)
  }
  return q
}

/** 正文里取文本；jsonb 脏数据（不是对象 / text 不是字符串）按空串处理 */
function contentText(content: unknown): string {
  if (typeof content !== 'object' || content === null) return ''
  const text = (content as { text?: unknown }).text
  return typeof text === 'string' ? text : ''
}

/** 把 limit 收进 [1, MAX_SEARCH_LIMIT]；非法值回落默认 20 */
function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_SEARCH_LIMIT
  return Math.min(MAX_SEARCH_LIMIT, Math.max(1, Math.floor(limit)))
}

/**
 * 单聊的展示名：库里 `Conversation.name` 是空串，得按成员表找对方姓名。
 *
 * 先按会话去重再批量取用户，避免 20 条结果打 20 次用户表；
 * 取不到对方（本人已退群／脏数据）时回落成「私聊」，不让列表出现空标题。
 */
async function directDisplayNames(
  deps: ChatDeps,
  userId: string,
  conversationIds: readonly string[]
): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  if (conversationIds.length === 0) return names

  const peerIdByConversation = new Map<string, string>()
  await Promise.all(
    conversationIds.map(async (conversationId) => {
      const members = await deps.conversations.memberIds(conversationId)
      const peerId = members.find((id) => id !== userId)
      if (peerId !== undefined) peerIdByConversation.set(conversationId, peerId)
    })
  )

  const users = await deps.users.findByIds([...new Set(peerIdByConversation.values())])
  for (const [conversationId, peerId] of peerIdByConversation) {
    const name = users.get(peerId)?.name.trim() ?? ''
    names.set(conversationId, name === '' ? UNNAMED_DIRECT : name)
  }
  return names
}

export interface SearchMessagesInput {
  userId: string
  /** 原始关键字（未 trim）：校验与规范化在这里做，路由只透传 query 值 */
  q: unknown
  limit?: number
  /** 只要 seq 小于它的消息；缺省不限制 */
  beforeSeq?: number
  /** 只看指定会话；仍由 userId 的成员关系作为唯一权限边界 */
  conversationId?: string
  /** 只看指定发送者 */
  senderId?: string
  /** 起始时间（含） */
  from?: Date
  /** 结束时间（含） */
  to?: Date
  /** keyset 翻页游标，格式 `<ISO>|<id>`；非法直接 400 */
  cursor?: string
}

export interface SearchMessagesResult {
  results: MessageSearchResult[]
  nextCursor: string | null
}

/** 解析 `<ISO>|<id>` 游标；格式或时间非法一律 400，不把畸形值传给仓储 */
function parseSearchCursor(
  cursor: string | undefined
): { createdAt: Date; id: string } | undefined {
  if (cursor === undefined) return undefined
  const separator = cursor.indexOf('|')
  if (separator <= 0 || separator === cursor.length - 1) {
    throw new ChatError('搜索游标无效', 400)
  }
  const iso = cursor.slice(0, separator)
  const id = cursor.slice(separator + 1)
  const createdAt = new Date(iso)
  if (Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== iso) {
    throw new ChatError('搜索游标无效', 400)
  }
  return { createdAt, id }
}

/**
 * 搜索当前用户可访问的消息。
 *
 * 权限由仓储 WHERE 里的 `ConversationMember` join 保证：非成员的会话连一行都查不出来，
 * 业务层不需要（也不该）在拿到结果之后再逐条过滤——那种写法一旦漏判就是越权泄漏。
 * 显式指定 conversationId 时先判成员，非成员统一 404「会话不存在」。
 */
export async function searchMessages(
  deps: ChatDeps,
  input: SearchMessagesInput
): Promise<SearchMessagesResult> {
  // 显式指定会话时先判成员：非成员统一 404，不泄露会话是否存在
  if (input.conversationId !== undefined) {
    await assertMember(deps, input.conversationId, input.userId)
  }
  const q = normalizeQuery(input.q)
  if (
    (input.from !== undefined && Number.isNaN(input.from.getTime())) ||
    (input.to !== undefined && Number.isNaN(input.to.getTime()))
  ) {
    throw new ChatError('时间参数有误', 400)
  }
  if (
    input.from !== undefined &&
    input.to !== undefined &&
    input.from.getTime() > input.to.getTime()
  ) {
    throw new ChatError('时间范围有误：开始时间不能晚于结束时间', 400)
  }
  const before = parseSearchCursor(input.cursor)
  const limit = normalizeLimit(input.limit)

  const rows = await deps.messages.search({
    userId: input.userId,
    q,
    limit,
    beforeSeq: input.beforeSeq,
    ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
    ...(input.senderId === undefined ? {} : { senderId: input.senderId }),
    ...(input.from === undefined ? {} : { from: input.from }),
    ...(input.to === undefined ? {} : { to: input.to }),
    ...(before === undefined ? {} : { before })
  })
  if (rows.length === 0) return { results: [], nextCursor: null }

  // 单聊没有名字：只对「确实是单聊且名字为空」的会话补对方姓名
  const unnamedDirect = [
    ...new Set(
      rows
        .filter((row) => row.conversationType === 'direct' && row.conversationName.trim() === '')
        .map((row) => row.message.conversationId)
    )
  ]
  const directNames = await directDisplayNames(deps, input.userId, unnamedDirect)

  const results = rows.map((row): MessageSearchResult => {
    const conversationId = row.message.conversationId
    // 群名可能为空（建群时没填），单聊在库里根本没有名字：
    // 前者给「群聊」，后者优先用对方姓名
    const fallback =
      row.conversationType === 'group'
        ? UNNAMED_GROUP
        : (directNames.get(conversationId) ?? UNNAMED_DIRECT)
    const name = row.conversationName.trim() !== '' ? row.conversationName : fallback

    const result: MessageSearchResult = {
      messageId: row.message.id,
      conversationId,
      conversationName: name,
      conversationType: row.conversationType,
      senderId: row.message.senderId,
      senderName: row.senderName?.trim() || UNKNOWN_SENDER_NAME,
      seq: row.message.seq,
      text: snippetAround(contentText(row.message.content), q),
      createdAt: row.message.createdAt
    }
    if (row.attachmentName !== null) result.attachmentName = row.attachmentName
    return result
  })

  // 行数达到 limit 时说明后面可能还有下一页；用最后一行的 (createdAt, id) 作为 keyset 游标
  const last = rows[rows.length - 1]
  const nextCursor =
    last !== undefined && rows.length >= limit
      ? `${last.message.createdAt.toISOString()}|${last.message.id}`
      : null
  return { results, nextCursor }
}
