/**
 * 转发（单条 + 合并）的纯函数（不依赖 Vue/Pinia，可直接单测）。
 *
 * 转发是**内容快照**：新消息的 `content.text` 复制原文，`forwardFrom` 只放
 * 「会话名 + 发送者名」两个用于显示的字符串，**不放原消息 id / 原会话 id**，
 * 因此被转发方没有任何入口能跳回原消息（设计文档 §6.8：跨会话引用会造成权限穿透）。
 * 附件消息例外地只带**原附件 id**（不落进 content，也不带原消息 id），
 * 服务端会鉴权后复制一条新附件行；原消息撤回也不影响副本的下载。
 */

import { contentText, truncatePreview, type ForwardFrom, type MessageCard } from './content.ts'
import type { Message } from './messageGroup.ts'
import { replyPreviewText } from './reply.ts'

/** 合并转发的卡片标题：与服务端 `CHAT_RECORD_TITLE` 保持一致 */
export const CHAT_RECORD_TITLE = '聊天记录'

/** 合并转发最多带多少条快照：与服务端 `MAX_CHAT_RECORD_FIELDS` 保持一致 */
export const FORWARD_RECORD_LIMIT = 20

/** 每条快照摘要的最大长度（超出补省略号）：卡片一行放不下更多 */
export const FORWARD_SUMMARY_MAX_LENGTH = 50

/** 合并转发至少要选几条：1 条应该走单条转发 */
export const FORWARD_MIN_RECORDS = 2

/** 单条转发的正文快照 */
export interface ForwardTextDraft {
  type: 'text'
  text: string
  forwardFrom: ForwardFrom
}

/** 单条转发卡片 / 合并转发聊天记录：卡片本身也是快照，原样复制 */
export interface ForwardCardDraft {
  type: 'card'
  card: MessageCard
  /** 合并转发没有单一来源，可以为空 */
  forwardFrom?: ForwardFrom
}

/**
 * 单条转发的附件消息。
 *
 * 只携带**原附件 id**：服务端会先校验「转发者能看原消息」，再复制一条新附件行绑到新消息，
 * 存储对象不搬运。原消息撤回也不影响副本——副本有自己的一行与对象引用。
 */
export interface ForwardAttachmentDraft {
  type: 'image' | 'file' | 'voice'
  attachmentId: string
  forwardFrom: ForwardFrom
}

export type ForwardDraft = ForwardTextDraft | ForwardCardDraft | ForwardAttachmentDraft

/** 来源信息：会话展示名与发送者名，都只用于「来自 XX 的转发」这一行 */
export interface ForwardSource {
  conversationName: string
  senderName: string
}

/**
 * 为什么这条消息不能单条转发；返回空串表示可以转发。
 *
 * 附件消息可以转发：服务端会按「附件 → 消息 → 会话成员」鉴权后复制一条新附件行，
 * 原行与存储对象都不动。这里只要求客户端已经拿到附件元数据（没有 id 就无从转发）。
 * 合并转发仍然只留文字快照，不搬运附件（见 `buildMergedForward`）。
 */
export function forwardDisabledReason(message: Message): string {
  if (message.revokedAt != null) return '已撤回的消息不能转发'
  if (message.status !== undefined && message.status !== 'sent') {
    return '消息还没发送成功，暂不能转发'
  }
  if (message.type === 'image' || message.type === 'file' || message.type === 'voice') {
    return message.attachment == null ? '附件内容为空，不能转发' : ''
  }
  if (message.type === 'card') {
    return message.content.card === undefined ? '卡片内容为空，不能转发' : ''
  }
  if (message.type === 'text') {
    return contentText(message.content).trim() === '' ? '空消息不能转发' : ''
  }
  return '暂不支持转发这类消息'
}

export function canForward(message: Message): boolean {
  return forwardDisabledReason(message) === ''
}

/** 名字缺失时的兜底：宁可显示「对方」，也不能让转发来源空着 */
function nameOr(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim() ?? ''
  return trimmed === '' ? fallback : trimmed
}

/** 消息发送者名：群里用消息自带的 sender.name，单聊缺字段时用当前用户兜底 */
function senderNameOf(message: Message, selfName?: string): string {
  return nameOr(message.sender?.name, nameOr(selfName, '对方'))
}

/**
 * 由一条消息生成单条转发的内容快照。
 *
 * 不能转发（已撤回 / 还没落库 / 空文本 / 附件元数据缺失）时返回 null，调用方据
 * `forwardDisabledReason` 解释原因。`forwardFrom` 是新建的普通对象，只拷贝两个字符串——
 * 绝不 spread 原 message，避免把 id 之类的定位信息顺手带过去。
 * 附件草稿只留原附件 id（服务端据此新建一条附件行），同样不带原消息 / 原会话 id。
 */
export function buildSingleForward(
  message: Message,
  source: ForwardSource
): ForwardDraft | null {
  if (forwardDisabledReason(message) !== '') return null

  const forwardFrom: ForwardFrom = {
    conversationName: nameOr(source.conversationName, '会话'),
    senderName: nameOr(source.senderName, '对方')
  }

  if (message.type === 'card') {
    const card = message.content.card
    if (card === undefined) return null
    return { type: 'card', card, forwardFrom }
  }

  if (message.type === 'image' || message.type === 'file' || message.type === 'voice') {
    const attachment = message.attachment
    if (attachment == null) return null
    return { type: message.type, attachmentId: attachment.id, forwardFrom }
  }

  const text = contentText(message.content)
  if (text.trim() === '') return null
  return { type: 'text', text, forwardFrom }
}

/** 快照标签：`发送者 HH:mm`（本地时间）；名字过长时先截断，保证整行不超过服务端 20 字上限 */
export function recordLabel(message: Message, selfName?: string): string {
  // 留 7 个字给「 HH:mm」：截断后即使补了省略号也不会超过 20 字
  const name = truncatePreview(senderNameOf(message, selfName), 13)
  const date = new Date(message.createdAt)
  if (Number.isNaN(date.getTime())) return name
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${name} ${hh}:${mm}`
}

/**
 * 由若干条消息生成合并转发的「聊天记录」卡片。
 *
 * - 已撤回的消息不算快照（原文已经没了，本地也不再渲染）；
 * - 按 `seq` 升序取**前** `FORWARD_RECORD_LIMIT` 条，超出的部分不转发（不是截断成半条）；
 * - 每条 `value` 截断到 50 字，`label` 是发送者 + 时间；
 * - 少于 2 条返回 null：一条应该走单条转发。
 *
 * 附件消息在这里只贡献一行文字摘要（`[图片]` 等），不会产生任何附件绑定，
 * 因此单条转发的附件限制不会被合并转发绕开。
 */
export function buildMergedForward(
  messages: readonly Message[],
  options: { selfName?: string } = {}
): ForwardCardDraft | null {
  const usable = messages
    .filter((message) => message.revokedAt == null)
    .filter((message) => message.status === undefined || message.status === 'sent')
    .slice()
    .sort((x, y) => x.seq - y.seq)

  if (usable.length < FORWARD_MIN_RECORDS) return null

  const fields = usable.slice(0, FORWARD_RECORD_LIMIT).map((message) => ({
    label: recordLabel(message, options.selfName),
    value: truncatePreview(replyPreviewText(message), FORWARD_SUMMARY_MAX_LENGTH)
  }))

  return { type: 'card', card: { title: CHAT_RECORD_TITLE, fields } }
}
