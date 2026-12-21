/**
 * 引用回复的纯函数（不依赖 Vue/Pinia，可直接单测）。
 *
 * 引用只存「定位 id + seq + 发送者名 + 60 字预览」，不留原文全量：
 * 预览是给人看的快照，真正的定位与发送者以服务端按原消息校准后的值为准。
 * 撤回的消息不产生引用——原文已经没了，引用它只会得到一条空引用块。
 */

import { contentText, truncatePreview, type ReplyTo } from './content.ts'
import type { Message } from './messageGroup.ts'

/** preview 上限：与服务端 `REPLY_PREVIEW_MAX_LENGTH` 保持一致 */
export const REPLY_PREVIEW_MAX_LENGTH = 60

/** 被引用的消息已撤回时，引用块里的固定文案 */
export const REPLY_REVOKED_LABEL = '原消息已撤回'

/**
 * 待发送的引用：连 `conversationId` 一起存。
 * 只带 `replyTo` 的话，切到别的会话后引用条会跟着飘过去——那正是草稿串会话的同款问题。
 */
export interface PendingReply {
  conversationId: string
  replyTo: ReplyTo
}

export interface BuildReplyInput {
  /** 被引用的那条消息（来自当前会话的消息列表） */
  message: Message
  /** 当前用户姓名：`message.sender` 缺失时兜底，避免引用条上出现空名字 */
  selfName?: string
}

/**
 * 引用块/引用条的预览来源：
 * 正文压成一行（引用条只有一行高），附件与卡片按类型给占位，不把空字符串装上引用块。
 */
export function replyPreviewText(message: Message): string {
  if (message.type === 'image') return '[图片]'
  if (message.type === 'voice') return '[语音]'
  if (message.type === 'file') {
    const name = message.attachment?.name.trim() ?? ''
    return name === '' ? '[文件]' : `[文件] ${name}`
  }
  if (message.type === 'card') {
    const title = message.content.card?.title.trim() ?? ''
    return title === '' ? '[卡片]' : `[卡片] ${title}`
  }
  const text = contentText(message.content).replace(/\s+/g, ' ').trim()
  return text === '' ? '[空消息]' : text
}

/**
 * 由一条消息生成引用快照。
 *
 * 返回 null 的两种情形：
 * - 消息已撤回：原文不再渲染，引用它没有意义；
 * - 消息还没有服务端 `seq`（乐观发送中/失败）：服务端按 id 找不到它，会把整段 `replyTo` 剔除。
 *
 * `senderName` 以消息自带的 `sender.name` 为准（服务端都会下发）；
 * 缺失时用 `selfName` 兜底，再缺就显示「对方」，不至于让引用条空一行。
 */
export function buildReply(input: BuildReplyInput): ReplyTo | null {
  const { message } = input
  if (message.revokedAt != null) return null
  if (!Number.isInteger(message.seq) || message.seq <= 0) return null

  const messageId = message.id.trim()
  if (messageId === '') return null

  const senderName =
    (message.sender?.name.trim() ?? '') || (input.selfName?.trim() ?? '') || '对方'

  return {
    messageId,
    seq: message.seq,
    senderName,
    preview: truncatePreview(replyPreviewText(message), REPLY_PREVIEW_MAX_LENGTH)
  }
}

/**
 * 引用条该不该出现在输入区上方。
 *
 * 两件事一起判断：有待发送的引用，且它属于**当前**会话。
 * 切会话后即使忘了显式清理，这里也会返回 false，不会把上一段的引用带到新会话。
 */
export function shouldShowReplyBar(
  pending: PendingReply | null | undefined,
  activeConversationId: string | null
): boolean {
  if (pending === null || pending === undefined) return false
  if (activeConversationId === null || activeConversationId === '') return false
  if (pending.conversationId !== activeConversationId) return false
  return pending.replyTo.messageId !== ''
}

/** 在本地消息窗口里找被引用的那条；找不到说明还没加载（或已被删除） */
export function findReplyTarget(
  messages: readonly Message[],
  replyTo: ReplyTo
): Message | undefined {
  if (replyTo.messageId === '') return undefined
  return messages.find((message) => message.id === replyTo.messageId)
}

/**
 * 这条消息的引用块是否应显示成「原消息已撤回」。
 *
 * 只有被引用的消息**已加载且已撤回**时才算：没加载时无从判断，
 * 仍然显示快照预览并保持可点（点击会先往前翻页找到它）。
 */
export function isReplyTargetRevoked(
  message: Message,
  messages: readonly Message[]
): boolean {
  const replyTo = message.content.replyTo
  if (replyTo === undefined) return false
  const target = findReplyTarget(messages, replyTo)
  return target !== undefined && target.revokedAt != null
}
