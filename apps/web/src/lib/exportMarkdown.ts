/**
 * 把选中的消息导出成 Markdown 文档（纯函数，有单测）。
 *
 * 与服务端 `chat/export.ts` 的格式**逐字一致**：前端点「导出」时本地生成文件，
 * 不必为了一个下载多跑一次网络（选中的消息本来就已经在本地窗口里）。
 * 服务端那条 `POST /api/conversations/:id/export` 是同一份格式的权威实现，
 * 供别的客户端/脚本使用；两边都有「固定格式」的测试，改动时必须同时改。
 *
 * 安全上只有一条要求：正文是**纯文本**。`# 免职通知` / `**免费**` 这类内容
 * 必须转义成 `\# 免职通知` / `\*\*免费\*\*`，否则导出物会把它当成格式；
 * 代码块（``` 围起来的部分）例外——那里面的字符本来就是代码，原样保留。
 */

import { contentText } from './content.ts'
import type { Message } from './messageGroup.ts'

/** 单次导出上限：与服务端 `MAX_EXPORT_MESSAGES` 一致 */
export const MAX_EXPORT_MESSAGES = 200

/** 两个数字补零：固定宽度的 `2026-12-01 09:05` */
function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** 导出日期（本地时间）：`2026-12-01` */
export function formatExportDate(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 导出时间（本地时间）：`2026-12-01 14:32` */
export function formatExportDateTime(date: Date): string {
  return `${formatExportDate(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 文件名：`<会话名>-<日期>.md` */
export function exportFilename(conversationName: string, exportedAt: Date): string {
  return `${conversationName}-${formatExportDate(exportedAt)}.md`
}

/** 需要转义的 Markdown 元字符：反斜杠本身也转，否则 `\*` 会有两种解释 */
const MARKDOWN_SPECIAL = /[\\`*_#]/g

function escapeInline(text: string): string {
  return text.replace(MARKDOWN_SPECIAL, (char) => `\\${char}`)
}

/**
 * 正文转义：代码块原样保留，其余部分的 `*` `_` `` ` `` `#` 加反斜杠。
 * 未闭合的围栏按「从这里到结尾都是代码」处理，宁可少转义也不改写代码。
 */
export function escapeMarkdown(text: string): string {
  const parts: string[] = []
  let rest = text

  while (true) {
    const open = rest.indexOf('```')
    if (open === -1) {
      parts.push(escapeInline(rest))
      break
    }
    parts.push(escapeInline(rest.slice(0, open)))

    const close = rest.indexOf('```', open + 3)
    if (close === -1) {
      parts.push(rest.slice(open))
      break
    }
    parts.push(rest.slice(open, close + 3))
    rest = rest.slice(close + 3)
  }

  return parts.join('')
}

/** ISO 串转 Date；解析失败返回 null（脏数据不该让整份导出崩掉） */
function parseDate(iso: string): Date | null {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? null : date
}

/** 时间解析失败时留空，不输出 `Invalid Date` */
function formatTime(iso: string): string {
  const date = parseDate(iso)
  return date === null ? '' : formatExportDateTime(date)
}

/** 附件占位符：`[图片] 文件名` / `[文件] 文件名` / `[语音] 12 秒` */
export function attachmentPlaceholder(attachment: {
  kind: string
  name: string
  duration: number | null
}): string {
  if (attachment.kind === 'image') return `[图片] ${escapeInline(attachment.name)}`
  if (attachment.kind === 'voice') {
    const duration = attachment.duration
    return duration === null || !Number.isFinite(duration) || duration < 0
      ? '[语音]'
      : `[语音] ${Math.round(duration)} 秒`
  }
  return `[文件] ${escapeInline(attachment.name)}`
}

/** 卡片：`[卡片] 标题` + 字段 `label: value` */
function cardLines(card: NonNullable<Message['content']['card']>): string[] {
  const title = typeof card.title === 'string' ? card.title : ''
  const lines = [`[卡片] ${escapeInline(title)}`]
  if (typeof card.text === 'string' && card.text.trim() !== '') {
    lines.push(escapeMarkdown(card.text))
  }
  for (const field of Array.isArray(card.fields) ? card.fields : []) {
    if (typeof field?.label !== 'string' || typeof field?.value !== 'string') continue
    lines.push(`${escapeInline(field.label)}: ${escapeInline(field.value)}`)
  }
  return lines
}

/** 发送者名缺失时的占位：与服务端导出同一口径 */
const UNKNOWN_SENDER_NAME = '未知用户'

/** 一条消息的导出块（标题行 + 正文/占位符 + 可选的引用块） */
function messageBlock(message: Message): string {
  const senderName = message.sender?.name ?? UNKNOWN_SENDER_NAME
  const lines = [`**${escapeInline(senderName)}** ${formatTime(message.createdAt)}`]

  // 撤回的消息只留占位：正文在本地已经被清空，导出物不该比界面知道得更多
  if (message.revokedAt !== null && message.revokedAt !== undefined) {
    lines.push('[已撤回]')
    return lines.join('\n')
  }

  const attachment = message.attachment ?? null
  const text = contentText(message.content)
  if (attachment !== null) {
    lines.push(attachmentPlaceholder(attachment))
    if (text.trim() !== '') lines.push(escapeMarkdown(text))
  } else if (message.type === 'card' && message.content.card !== undefined) {
    lines.push(...cardLines(message.content.card))
  } else if (text !== '') {
    lines.push(escapeMarkdown(text))
  }

  const replyTo = message.content.replyTo
  if (replyTo !== undefined && typeof replyTo.preview === 'string' && replyTo.preview !== '') {
    lines.push('', `> 引用：${escapeInline(replyTo.preview)}`)
  }

  return lines.join('\n')
}

export interface ExportMeta {
  /** 会话展示名：群名或单聊对方姓名（由调用方算好，本模块不查数据） */
  conversationName: string
  /** 导出时间：抬头与文件名都按它；缺省当前时间（测试注入固定值） */
  exportedAt?: Date
}

/**
 * 生成导出用的 Markdown：标题 → 说明行 → 逐条消息块（块之间空一行），结尾一个换行。
 *
 * 消息按 `seq` 升序排列——即使调用方给的是勾选顺序（用户从上往下点也可能是乱的），
 * 导出物也必须是「按聊天记录读下来」的顺序。不修改入参数组。
 */
export function toMarkdown(messages: readonly Message[], meta: ExportMeta): string {
  const exportedAt = meta.exportedAt ?? new Date()
  const ordered = messages.slice().sort((x, y) => x.seq - y.seq)

  const header = [
    `# ${escapeInline(meta.conversationName)}`,
    '',
    `> 导出自 IM，共 ${ordered.length} 条消息，${formatExportDate(exportedAt)}`
  ].join('\n')

  return `${[header, ...ordered.map(messageBlock)].join('\n\n')}\n`
}
