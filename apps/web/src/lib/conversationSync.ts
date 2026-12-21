/**
 * 群成员变更引发的会话列表更新（纯函数，不依赖 Vue/Pinia）。
 *
 * 服务端在拉人/踢人/退群/改名成功后推 `conversation_updated`，只带会变的三个字段：
 * 名字、人数、类型。前端就地改这一行，不整表重拉——否则每次有人进群，
 * 所有成员都会额外打一次 `/api/conversations`。
 */

/** 事件里 `conversation` 的形状 */
export interface ConversationSummary {
  name: string
  memberCount: number
  type?: string
}

/** `conversation_updated` 事件体（与系统消息无关的那部分） */
export interface ConversationUpdatedPayload {
  conversationId: string
  conversation: ConversationSummary
}

/** 列表项至少要有的字段：其余字段原样保留 */
export interface ConversationListItem {
  id: string
  name: string
  memberCount?: number
  type?: string
}

/**
 * 校验服务端推来的摘要是否可用。
 * 人数必须是有限非负数：`NaN` / 负数会被直接渲染成「NaN 位成员」。
 */
export function isConversationSummary(value: unknown): value is ConversationSummary {
  if (typeof value !== 'object' || value === null) return false
  const row = value as { name?: unknown; memberCount?: unknown; type?: unknown }
  return (
    typeof row.name === 'string' &&
    typeof row.memberCount === 'number' &&
    Number.isFinite(row.memberCount) &&
    row.memberCount >= 0 &&
    (row.type === undefined || typeof row.type === 'string')
  )
}

/**
 * 把摘要应用到会话列表。
 *
 * - 只改命中的那一行，其余行的引用保持不变（Vue 列表不会整片重渲染）；
 * - 目标不在列表里时**原样返回同一个数组**，调用方据此判断「本地没有这一行」
 *   并自行决定是否整表重拉（例如刚被拉进一个从没加载过的群）。
 */
export function applyConversationUpdated<T extends ConversationListItem>(
  list: T[],
  payload: ConversationUpdatedPayload
): T[] {
  const index = list.findIndex((item) => item.id === payload.conversationId)
  if (index === -1) return list

  const next = [...list]
  next[index] = {
    ...list[index],
    name: payload.conversation.name,
    memberCount: payload.conversation.memberCount,
    ...(payload.conversation.type === undefined ? {} : { type: payload.conversation.type })
  } as T
  return next
}

/**
 * 从列表里移除一个会话（被移出群聊）。
 * 用 `filter` 而不是 `delete list[i]`：后者会留下空洞，`v-for` 渲染出空行，
 * `length` 也不对。
 */
export function applyConversationRemoved<T extends { id: string }>(
  list: readonly T[],
  conversationId: string
): T[] {
  return list.filter((item) => item.id !== conversationId)
}
