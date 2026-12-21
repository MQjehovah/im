import type { LastMessageSummary, MessageRow } from './types.ts'

/**
 * 会话列表摘要的统一口径。
 *
 * 放在仓储层而不是业务层，是因为 Prisma 与内存 fake 两个实现必须给出**逐字一致**的摘要：
 * 截断长度、占位文案写两份就一定会漂移。业务层只负责排序与补对方资料。
 */

/** 摘要正文的最大字数：与引用预览同一个口径，列表一行放得下 */
export const LAST_MESSAGE_TEXT_MAX_LENGTH = 60

/**
 * 非文本类型的占位文案。
 * 不在表里的类型（未来新增）统一显示 `[消息]`，不会把 jsonb 原样漏到列表上。
 */
const TYPE_PLACEHOLDER: Record<string, string> = {
  image: '[图片]',
  file: '[文件]',
  voice: '[语音]',
  card: '[卡片]'
}

/** 按「字符」截断（emoji 等代理对算一个字），超出补一个省略号 */
function truncate(text: string, max: number): string {
  const chars = Array.from(text)
  if (chars.length <= max) return text
  return `${chars.slice(0, max).join('')}…`
}

/** 从 jsonb 的 content 里取正文：形状不对时按空串处理，脏数据不能打崩列表 */
function contentText(content: unknown): string {
  if (typeof content !== 'object' || content === null || Array.isArray(content)) return ''
  const text = (content as { text?: unknown }).text
  return typeof text === 'string' ? text : ''
}

/**
 * 把一条消息压成列表里的单行摘要。
 *
 * 撤回的消息**不能露出原文**：撤回只是打标记，库里 content 仍然保留，
 * 所以这里必须先判 `revokedAt`，否则会话列表会变成撤回内容的旁路出口。
 *
 * `system` 是群成员变更记录（`XX 加入了群聊`），它的正文本身就是一句给用户看的话，
 * 直接当摘要最自然；落到通用占位 `[消息]` 会让列表里出现一条莫名其妙的消息。
 */
export function lastMessageSummary(
  row: Pick<MessageRow, 'seq' | 'senderId' | 'type' | 'content' | 'createdAt' | 'revokedAt'>
): LastMessageSummary {
  const placeholder = TYPE_PLACEHOLDER[row.type] ?? '[消息]'
  let text: string
  if (row.revokedAt !== null) {
    text = '[已撤回]'
  } else if (row.type === 'text' || row.type === 'system') {
    const raw = contentText(row.content)
    const empty = row.type === 'system' ? '[系统消息]' : '[空消息]'
    text = raw.trim() === '' ? empty : truncate(raw, LAST_MESSAGE_TEXT_MAX_LENGTH)
  } else {
    text = placeholder
  }

  return {
    seq: row.seq,
    text,
    senderId: row.senderId,
    type: row.type,
    createdAt: row.createdAt
  }
}
