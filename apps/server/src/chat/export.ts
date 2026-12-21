import type { Repos } from '../repos/types.ts'
import { buildContentDisposition } from './attachments.ts'
import { conversationDisplayName } from './conversations.ts'
import { ChatError } from './errors.ts'

/**
 * 选中消息导出为 Markdown 文档。
 *
 * 两件事必须同时成立：
 * 1. **权限**：只有会话成员能导出，且请求里任何一条消息不属于该会话/对调用者不可见，
 *    整个请求就 404——否则拿别人的消息 id 混进来，导出接口就成了越权读取正文的通道。
 * 2. **内容是纯文本**：正文里的 Markdown 特殊字符要转义，不能让一条写着 `# 免职通知`
 *    或 `**免费**` 的聊天记录在导出物里变成标题/加粗；代码块例外，原样保留。
 *
 * 导出物的结构是固定的（测试逐行断言）：
 *
 * ```
 * # 会话名
 *
 * > 导出自 IM，共 N 条消息，2026-12-01
 *
 * **张三** 2026-12-01 14:32
 * 这是消息正文
 *
 * > 引用：这是被引用的内容（若有）
 * ```
 */

/** 单次导出上限：再多就变成「备份聊天记录」，不是「导出选中的几条」 */
export const MAX_EXPORT_MESSAGES = 200

/** 发送者行缺失时的占位名（与消息列表同一口径） */
const UNKNOWN_SENDER_NAME = '未知用户'

/** 业务层依赖：成员关系、消息、发送者、附件（文件名与语音时长） */
export type ExportDeps = Pick<Repos, 'conversations' | 'messages' | 'users' | 'attachments'>

/** 导出时用到的一条消息（已经是「可直接渲染」的形状，不再依赖仓储类型） */
export interface ExportMessage {
  seq: number
  type: string
  createdAt: Date
  revokedAt: Date | null
  senderName: string
  /** 正文（附件消息里是那句说明） */
  text: string
  replyTo?: { preview: string }
  card?: { title: string; text?: string; fields?: Array<{ label: string; value: string }> }
  attachment?: { kind: string; name: string; duration: number | null }
}

/** 两个数字补零：2026-12-01 09:05 这样的固定宽度 */
function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * 日期与时间都用**服务器本地时间**：导出物是给人看的，
 * 与聊天界面显示的时间口径一致，比 UTC 更不容易让人误会「半夜三点发的」。
 */
export function formatExportDate(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function formatExportDateTime(date: Date): string {
  return `${formatExportDate(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 需要转义的 Markdown 元字符：反斜杠本身也转，否则 `\*` 会变成「转义 + 星号」的歧义 */
const MARKDOWN_SPECIAL = /[\\`*_#]/g

/** 单个非代码段内的转义 */
function escapeInline(text: string): string {
  return text.replace(MARKDOWN_SPECIAL, (char) => `\\${char}`)
}

/**
 * 正文转义：代码块（``` 围起来的部分）**原样保留**，其余部分转义元字符。
 *
 * 为什么代码块例外：一段 SQL / 配置里的 `*`、`#`、反引号本来就是内容的一部分，
 * 加了反斜杠就不再是「复制粘贴能跑」的代码；而围栏之外的文字才是可能被当成格式的地方。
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

/** 附件占位符：`[图片] 文件名.png` / `[文件] …` / `[语音] 12 秒` */
export function attachmentLine(attachment: {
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

/** 卡片：标题一行 + 字段 `label: value`；字段值里的元字符同样转义 */
function cardLines(card: NonNullable<ExportMessage['card']>): string[] {
  const lines = [`[卡片] ${escapeInline(card.title)}`]
  if (card.text !== undefined && card.text.trim() !== '') {
    lines.push(escapeMarkdown(card.text))
  }
  for (const field of card.fields ?? []) {
    lines.push(`${escapeInline(field.label)}: ${escapeInline(field.value)}`)
  }
  return lines
}

/**
 * 一条消息的导出块：
 *
 * ```
 * **张三** 2026-12-01 14:32
 * 正文
 *
 * > 引用：被引用的内容
 * ```
 */
function messageBlock(message: ExportMessage): string {
  const lines = [
    `**${escapeInline(message.senderName)}** ${formatExportDateTime(message.createdAt)}`
  ]

  // 撤回的消息只留占位：原文已经不再下发，导出物也不该比聊天界面知道得更多
  if (message.revokedAt !== null) {
    lines.push('[已撤回]')
    return lines.join('\n')
  }

  if (message.attachment !== undefined) {
    lines.push(attachmentLine(message.attachment))
    // 附件消息允许带一句说明，放在占位符下面单独一行
    if (message.text.trim() !== '') lines.push(escapeMarkdown(message.text))
  } else if (message.type === 'card' && message.card !== undefined) {
    lines.push(...cardLines(message.card))
  } else if (message.text !== '') {
    lines.push(escapeMarkdown(message.text))
  }

  // 引用块跟在正文之后，空一行隔开；引用内容同样是「别人写的字」，要转义
  if (message.replyTo !== undefined) {
    lines.push('', `> 引用：${escapeInline(message.replyTo.preview)}`)
  }

  return lines.join('\n')
}

export interface BuildExportMarkdownInput {
  conversationName: string
  messages: readonly ExportMessage[]
  /** 导出时间：文件名与抬头都用它；缺省取当前时间（测试注入固定值） */
  exportedAt?: Date
}

/**
 * 生成导出用的 Markdown：
 * 标题 → 说明行 → 逐条消息块（块之间空一行），结尾留一个换行。
 *
 * 调用方负责按 `seq` 升序传入（见 `exportConversation`）；这里不再排序，
 * 以免「先排序再断言」把排序错误藏起来。
 */
export function buildExportMarkdown(input: BuildExportMarkdownInput): string {
  const exportedAt = input.exportedAt ?? new Date()
  const header = [
    `# ${escapeInline(input.conversationName)}`,
    '',
    `> 导出自 IM，共 ${input.messages.length} 条消息，${formatExportDate(exportedAt)}`
  ].join('\n')

  const blocks = input.messages.map(messageBlock)
  return `${[header, ...blocks].join('\n\n')}\n`
}

/** 导出文件名：`<会话名>-<日期>.md` */
export function exportFilename(conversationName: string, exportedAt: Date): string {
  return `${conversationName}-${formatExportDate(exportedAt)}.md`
}

export interface ExportConversationInput {
  conversationId: string
  userId: string
  /** 原始请求体里的值：形状校验在这里做，路由只透传 */
  messageIds: unknown
  /** 仅测试注入固定「现在」，生产省略 */
  now?: Date
}

export interface ExportConversationResult {
  /** 文件名（不含目录） */
  filename: string
  /** `Content-Disposition` 头：同时带 ASCII 回退与 RFC 5987，中文会话名才不会乱码 */
  contentDisposition: string
  markdown: string
  /** 实际导出的条数 */
  count: number
}

/** 把请求里的 messageIds 规范成去重后的字符串数组；非法形状 / 空数组 / 超上限一律 400 */
export function normalizeMessageIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw new ChatError('请求体有误：messageIds 必须是字符串数组', 400)
  }
  const ids: string[] = []
  const seen = new Set<string>()
  for (const value of raw) {
    if (typeof value !== 'string' || value === '') continue
    if (seen.has(value)) continue
    seen.add(value)
    ids.push(value)
  }
  if (ids.length === 0) {
    throw new ChatError('请至少选择一条消息', 400)
  }
  if (ids.length > MAX_EXPORT_MESSAGES) {
    throw new ChatError(`一次最多导出 ${MAX_EXPORT_MESSAGES} 条消息`, 400)
  }
  return ids
}

/** 从 jsonb 里取正文；脏数据按空串处理 */
function contentText(content: unknown): string {
  if (typeof content !== 'object' || content === null) return ''
  const text = (content as { text?: unknown }).text
  return typeof text === 'string' ? text : ''
}

/** 从 jsonb 里取引用快照；结构不合法就当作没有引用（不因为脏数据让整个导出失败） */
function contentReplyTo(content: unknown): { preview: string } | undefined {
  if (typeof content !== 'object' || content === null) return undefined
  const replyTo = (content as { replyTo?: unknown }).replyTo
  if (typeof replyTo !== 'object' || replyTo === null) return undefined
  const preview = (replyTo as { preview?: unknown }).preview
  if (typeof preview !== 'string' || preview === '') return undefined
  return { preview }
}

/** 从 jsonb 里取卡片；形状不合法就当作没有卡片 */
function contentCard(content: unknown): ExportMessage['card'] {
  if (typeof content !== 'object' || content === null) return undefined
  const card = (content as { card?: unknown }).card
  if (typeof card !== 'object' || card === null) return undefined
  const raw = card as { title?: unknown; text?: unknown; fields?: unknown }
  if (typeof raw.title !== 'string') return undefined

  const result: NonNullable<ExportMessage['card']> = { title: raw.title }
  if (typeof raw.text === 'string') result.text = raw.text
  if (Array.isArray(raw.fields)) {
    const fields: Array<{ label: string; value: string }> = []
    for (const field of raw.fields) {
      if (typeof field !== 'object' || field === null) continue
      const label = (field as { label?: unknown }).label
      const value = (field as { value?: unknown }).value
      if (typeof label !== 'string' || typeof value !== 'string') continue
      fields.push({ label, value })
    }
    if (fields.length > 0) result.fields = fields
  }
  return result
}

/**
 * 导出选中消息为 Markdown 文档。
 *
 * 权限顺序与其余聊天接口一致：**先判成员再碰消息**。
 * 非成员、消息不属于该会话、消息 id 不存在，全部是同一个 404「消息不存在」——
 * 任何差异都会变成「这个 id 是否真实存在 / 是否在别的会话里」的探测器。
 *
 * 导出条数上限 200 条在业务层判断（而不是请求体 schema）：
 * 这样能给出中文原因，也不会让「先判成员」的顺序被参数校验抢在前面。
 */
export async function exportConversation(
  deps: ExportDeps,
  input: ExportConversationInput
): Promise<ExportConversationResult> {
  if (!(await deps.conversations.isMember(input.conversationId, input.userId))) {
    throw new ChatError('会话不存在', 404)
  }

  const ids = normalizeMessageIds(input.messageIds)
  const rows = await deps.messages.findByIds(ids)
  if (rows.length !== ids.length) {
    throw new ChatError('消息不存在', 404)
  }
  // 任何一条不属于该会话就是越权尝试：整笔 404，不导出「能看的那部分」
  if (rows.some((row) => row.conversationId !== input.conversationId)) {
    throw new ChatError('消息不存在', 404)
  }

  const exportedAt = input.now ?? new Date()
  const attachments = await deps.attachments.listByMessageIds(rows.map((row) => row.id))
  const senders = await deps.users.findByIds([...new Set(rows.map((row) => row.senderId))])
  const conversationName = await conversationDisplayName(
    deps,
    input.conversationId,
    input.userId
  )

  // 导出顺序只认 seq 升序：与聊天界面的阅读顺序一致，不受请求体里传参顺序影响
  const messages: ExportMessage[] = rows
    .slice()
    .sort((x, y) => x.seq - y.seq)
    .map((row): ExportMessage => {
      const attachment = attachments.get(row.id)?.[0]
      const message: ExportMessage = {
        seq: row.seq,
        type: row.type,
        createdAt: row.createdAt,
        revokedAt: row.revokedAt,
        senderName: senders.get(row.senderId)?.name ?? UNKNOWN_SENDER_NAME,
        text: contentText(row.content)
      }
      // 撤回后附件不再下发，导出物里也不该出现文件名
      if (row.revokedAt === null && attachment !== undefined) {
        message.attachment = {
          kind: attachment.kind,
          name: attachment.name,
          duration: attachment.duration
        }
      }
      if (row.revokedAt === null) {
        const replyTo = contentReplyTo(row.content)
        if (replyTo !== undefined) message.replyTo = replyTo
        const card = contentCard(row.content)
        if (card !== undefined) message.card = card
      }
      return message
    })

  const markdown = buildExportMarkdown({ conversationName, messages, exportedAt })
  const filename = exportFilename(conversationName, exportedAt)

  return {
    filename,
    // 复用附件下载的同一个构造函数：ASCII 回退 + RFC 5987 的 filename*，中文名不乱码
    contentDisposition: buildContentDisposition('file', filename),
    markdown,
    count: messages.length
  }
}
