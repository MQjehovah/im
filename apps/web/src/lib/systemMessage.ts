/**
 * 系统消息（群成员变更记录）的前端纯函数。
 * 不依赖 Vue/Pinia，方便直接单测。
 */

/** 系统消息的类型标记：与服务端 `chat/systemMessages.ts` 的 `SYSTEM_MESSAGE_TYPE` 一致 */
export const SYSTEM_MESSAGE_TYPE = 'system'

/** 形状不合法时的兜底文案：宁可显示一句占位，也不让时间线出现空行 */
export const SYSTEM_MESSAGE_FALLBACK = '[系统消息]'

/** 只看类型：系统消息不渲染头像/气泡，也不提供撤回、转发入口 */
export function isSystemMessage(message: { type?: string } | null | undefined): boolean {
  return message?.type === SYSTEM_MESSAGE_TYPE
}

/**
 * 取系统消息的正文。
 *
 * 服务端只写入 `{ text }`，但历史数据/未来的字段扩展都可能出现别的形状，
 * 这里按「字符串且非空白」来判断，避免把 `undefined` 渲染成 `undefined`。
 */
export function systemMessageText(content: unknown): string {
  if (typeof content !== 'object' || content === null) return SYSTEM_MESSAGE_FALLBACK
  const text = (content as { text?: unknown }).text
  if (typeof text !== 'string') return SYSTEM_MESSAGE_FALLBACK
  const trimmed = text.trim()
  return trimmed === '' ? SYSTEM_MESSAGE_FALLBACK : trimmed
}
