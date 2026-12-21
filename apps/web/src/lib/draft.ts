/**
 * 会话草稿的纯存取逻辑。
 *
 * 聊天输入框必须按会话隔离：在 A 打到一半切到 B，不能把 A 的文字带过去，
 * 否则一点发送就发给了错的人。切回来还能接着打，所以不做「切换即清空」。
 */

/** 会话 id → 未发送的文本；空串不入表，避免草稿表无限增长 */
export type DraftMap = Readonly<Record<string, string>>

/** 取某会话的草稿；没有就是空串 */
export function getDraft(drafts: DraftMap, conversationId: string): string {
  return drafts[conversationId] ?? ''
}

/**
 * 写入/清除某会话的草稿，返回新对象（不改入参，方便直接塞进 ref）。
 * `text` 为空串表示清掉该会话的草稿（发送成功后调用）。
 */
export function setDraft(
  drafts: DraftMap,
  conversationId: string,
  text: string
): Record<string, string> {
  const next = { ...drafts }
  if (text === '') {
    delete next[conversationId]
    return next
  }
  next[conversationId] = text
  return next
}
