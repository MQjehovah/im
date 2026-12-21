import type {
  AppendMessageWithAttachmentResult,
  AttachmentRow,
  MessageRow,
  ReactionSummary
} from '../repos/types.ts'
import { AttachmentBindError } from '../repos/errors.ts'
import { loadVisibleAttachment } from './attachments.ts'
import type { ChatDeps } from './conversations.ts'
import { ChatError } from './errors.ts'

/** 单条文本消息的最大长度（按 JS 字符计，与前端 maxlength 口径一致） */
export const MAX_TEXT_LENGTH = 4000

/**
 * 撤回窗口：消息发出后 5 分钟内允许发送者撤回。
 *
 * 这是一个产品选择（对齐主流 IM 的常见默认值），不是技术限制——改这个常量即可调整。
 * 撤回本身只写 `revokedAt`，不物理删除，所以放宽窗口不会带来额外的数据风险。
 */
export const RECALL_WINDOW_MS = 5 * 60 * 1000

/**
 * 编辑窗口：消息发出后 5 分钟内允许发送者编辑文本消息。
 * 与撤回窗口保持一致；仅本人、未撤回、已落库的文本消息可编辑。
 */
export const EDIT_WINDOW_MS = 5 * 60 * 1000

/** 历史消息默认条数与上限：上限防止一次拉全量把连接拖慢 */
export const DEFAULT_PAGE_SIZE = 30
export const MAX_PAGE_SIZE = 100

/**
 * 支持的消息类型：文本 / 图片 / 文件 / 语音 / 卡片。
 * 图片、文件、语音必须绑定一条附件；卡片不绑附件，内容放在 `content.card`。
 *
 * `system`（系统消息）**不在**这里：它只由服务端在群成员变更后写入，
 * 客户端提交 `type: 'system'` 会在 `sendMessage` 里被当成不支持的类型拒掉。
 */
export type MessageType = 'text' | 'image' | 'file' | 'voice' | 'card'

const MESSAGE_TYPES: readonly MessageType[] = ['text', 'image', 'file', 'voice', 'card']

/** 必须带附件的类型；其余（text / card）不带附件 */
const ATTACHMENT_MESSAGE_TYPES: readonly MessageType[] = ['image', 'file', 'voice']

function isMessageType(value: unknown): value is MessageType {
  return MESSAGE_TYPES.includes(value as MessageType)
}

/** 引用的最大显示长度：只存快照，不留原文全量，避免二次泄露 */
export const REPLY_PREVIEW_MAX_LENGTH = 60

/** 卡片标题 / 字段 / 动作的上限（与前端渲染能力对齐） */
export const MAX_CARD_TITLE_LENGTH = 200
export const MAX_CARD_FIELDS = 8
export const MAX_CARD_FIELD_LABEL_LENGTH = 20
export const MAX_CARD_FIELD_VALUE_LENGTH = 200
export const MAX_CARD_ACTIONS = 3

/** 卡片动作的 id / label 上限：id 用于点击接口的精确定位，同一卡片内必须唯一 */
export const MAX_CARD_ACTION_ID_LENGTH = 32
export const MAX_CARD_ACTION_LABEL_LENGTH = 20

/** 回调动作的 payload 上限（按 JSON.stringify 后的字符数计），防止把卡片表当成大字段存储 */
export const MAX_CARD_ACTION_PAYLOAD_BYTES = 2048

/** 卡片级回调地址：同一条卡片的所有 callback 动作共用 */
export const MAX_CARD_CALLBACK_URL_LENGTH = 500

/**
 * 卡片来源应用名上限。
 *
 * 只由入站接口（App Key 鉴权）写入，用户端发卡片时传了也会被校验/截断；
 * 前端仅在右上角显示一个淡淡的 `from <appName>` 标签。
 */
export const MAX_CARD_SOURCE_LENGTH = 40

/**
 * 合并转发的「聊天记录」卡片标题（前端固定写这一句）。
 *
 * 合并转发复用卡片的 `fields` 存每条消息的快照，最多 20 条；普通业务卡片仍然只允许 8 条，
 * 因为气泡里放不下更多行。用标题区分这两种用途是这里唯一的标记——
 * 多出来的字段只会让卡片更长，不涉及权限，也不能绕过其它校验。
 */
export const CHAT_RECORD_TITLE = '聊天记录'

/** 合并转发的快照条数上限（与前端 `FORWARD_RECORD_LIMIT` 一致） */
export const MAX_CHAT_RECORD_FIELDS = 20

/** 卡片字段：label 左、value 右，一行一条 */
export interface CardField {
  label: string
  value: string
}

/**
 * 卡片动作。
 *
 * - `kind='url'`：客户端打开 `url`（服务端只回地址，绝不代发请求，避免 SSRF）；
 * - `kind='callback'`：服务端按卡片的 `callbackUrl` 回调业务系统，`payload` 原样透传。
 *
 * `id` 由业务系统给出，点击接口用它定位动作；同一卡片内不允许重复。
 */
export interface CardAction {
  id: string
  label: string
  kind: 'url' | 'callback'
  /** kind='url' 必填，必须是 http(s) */
  url?: string
  /** kind='callback' 可选的透传数据（≤ 2KB） */
  payload?: unknown
}

/** 结构化卡片内容 */
export interface MessageCard {
  title: string
  text?: string
  fields?: CardField[]
  actions?: CardAction[]
  /** callback 动作共用的业务回调地址（http(s)，≤ 500 字） */
  callbackUrl?: string
  /** 来源应用名（仅入站接口自动填），前端显示 `from <appName>` */
  source?: string
}

/** 引用快照：messageId 只用于跳转定位，正文只留截断后的 preview */
export interface ReplyTo {
  messageId: string
  seq: number
  senderName: string
  preview: string
}

/** 转发来源里两个名字的最大展示长度：防止客户端塞超长字符串占满气泡 */
export const MAX_FORWARD_NAME_LENGTH = 100

/** 转发来源：只留会话名与发送者名，不保留可跳回原消息的入口（避免权限穿透） */
export interface ForwardFrom {
  conversationName: string
  senderName: string
}

/** 消息 content（jsonb）的完整形状；新增字段一律可选，旧消息不受影响 */
export interface MessageContent {
  text: string
  /** 附件消息的附件 id；权威数据仍是独立的 attachment 表 */
  attachmentId?: string
  /** 被 @ 的 userId 列表；服务端保证只含本会话成员 */
  mentions?: string[]
  replyTo?: ReplyTo
  forwardFrom?: ForwardFrom
  card?: MessageCard
}

/** 运行时判断是否普通对象（jsonb / 请求体里的值都可能是任意类型） */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 按「字符」计数（不是字节）：emoji 等代理对算一个字，截断时不会被劈成半个 */
function charLength(value: string): number {
  return Array.from(value).length
}

/**
 * 是否是可交给客户端/业务系统的 http(s) 地址。
 *
 * 只认 `http:` / `https:`：`javascript:`、`data:`、`file:` 等一律拒绝，
 * 否则卡片按钮会变成脚本注入或本地文件读取的入口。
 */
export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * 按字符截断文本，超出时补一个省略号。
 * `max` 非法或非正数时返回空串；正好等于上限时不加省略号。
 */
export function truncatePreview(text: string, max: number): string {
  if (!Number.isFinite(max) || max <= 0) return ''
  const chars = Array.from(text)
  if (chars.length <= max) return text
  return `${chars.slice(0, Math.floor(max)).join('')}…`
}

/**
 * 过滤 @ 目标：只保留本会话成员，并按首次出现顺序去重。
 *
 * 不在成员列表里的 id 不报错、直接剔除：客户端的成员列表可能过期（刚被踢的人还在本地缓存里），
 * 为此让整条消息发送失败，代价远大于丢掉一个 @。剔除动作由调用方记日志。
 */
export function filterMentions(
  input: readonly unknown[] | undefined,
  memberIds: readonly string[]
): string[] {
  if (input === undefined) return []
  const members = new Set(memberIds)
  const seen = new Set<string>()
  const mentions: string[] = []
  for (const raw of input) {
    if (typeof raw !== 'string' || raw === '') continue
    if (!members.has(raw) || seen.has(raw)) continue
    seen.add(raw)
    mentions.push(raw)
  }
  return mentions
}

/**
 * 从正文解析 @ 的占位实现。
 *
 * 本期 @ 目标由客户端显式给出（发送时带 `mentions`），服务端**不**从文本里猜名字：
 * 文本里的 `@张三` 可能只是普通文字，按名字反查既不可靠也会误伤。
 * 保留这个函数是为了后续支持粘贴/导入历史文本时有统一的落点。
 */
export function parseMentions(_text: string, _memberIds: readonly string[]): string[] {
  return []
}

/** 卡片校验结果：成功时带回去掉未知字段后的规范形状 */
export type CardValidationResult =
  | { ok: true; card: MessageCard }
  | { ok: false; reason: string }

/**
 * 校验并规范化卡片内容。
 *
 * 硬性上限（超出直接 400）：标题 1–200 字、字段最多 8 条（合并转发的「聊天记录」为 20 条）
 * 且 label ≤ 20 字 / value ≤ 200 字、动作最多 3 个。
 * 动作还要满足：id 1–32 字且同卡片内唯一、label ≤ 20 字、kind 只能是 url/callback；
 * url 动作的地址必须是 http(s)，callback 的 payload（JSON）≤ 2KB。
 * 卡片级 callbackUrl ≤ 500 字且必须是 http(s)。
 * 未知字段一律丢弃，避免业务系统把任意 JSON 塞进 jsonb 再被前端渲染。
 */
export function validateCard(input: unknown): CardValidationResult {
  if (!isRecord(input)) {
    return { ok: false, reason: '卡片必须是对象' }
  }

  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (title === '') {
    return { ok: false, reason: '卡片标题不能为空' }
  }
  if (charLength(title) > MAX_CARD_TITLE_LENGTH) {
    return { ok: false, reason: `卡片标题不能超过 ${MAX_CARD_TITLE_LENGTH} 字` }
  }

  const card: MessageCard = { title }

  // 来源应用名：空白视为没填，超长直接拒掉（截断会让不同应用显示成同一个名字）
  if (input.source !== undefined) {
    if (typeof input.source !== 'string') {
      return { ok: false, reason: '卡片来源必须是字符串' }
    }
    const source = input.source.trim()
    if (source !== '') {
      if (charLength(source) > MAX_CARD_SOURCE_LENGTH) {
        return { ok: false, reason: `卡片来源不能超过 ${MAX_CARD_SOURCE_LENGTH} 字` }
      }
      card.source = source
    }
  }

  if (input.text !== undefined) {
    if (typeof input.text !== 'string') {
      return { ok: false, reason: '卡片正文必须是字符串' }
    }
    if (charLength(input.text) > MAX_TEXT_LENGTH) {
      return { ok: false, reason: `卡片正文不能超过 ${MAX_TEXT_LENGTH} 字` }
    }
    card.text = input.text
  }

  if (input.fields !== undefined) {
    if (!Array.isArray(input.fields)) {
      return { ok: false, reason: '卡片字段必须是数组' }
    }
    // 合并转发的聊天记录用同一形状存快照，条数上限放宽到 20；其它卡片仍是 8 条
    const maxFields =
      title === CHAT_RECORD_TITLE ? MAX_CHAT_RECORD_FIELDS : MAX_CARD_FIELDS
    if (input.fields.length > maxFields) {
      return { ok: false, reason: `卡片字段最多 ${maxFields} 条` }
    }
    const fields: CardField[] = []
    for (const raw of input.fields) {
      if (!isRecord(raw)) {
        return { ok: false, reason: '卡片字段必须是对象' }
      }
      const label = typeof raw.label === 'string' ? raw.label.trim() : ''
      if (label === '') {
        return { ok: false, reason: '卡片字段的 label 不能为空' }
      }
      if (charLength(label) > MAX_CARD_FIELD_LABEL_LENGTH) {
        return { ok: false, reason: `卡片字段 label 不能超过 ${MAX_CARD_FIELD_LABEL_LENGTH} 字` }
      }
      if (typeof raw.value !== 'string') {
        return { ok: false, reason: '卡片字段的 value 必须是字符串' }
      }
      if (charLength(raw.value) > MAX_CARD_FIELD_VALUE_LENGTH) {
        return { ok: false, reason: `卡片字段 value 不能超过 ${MAX_CARD_FIELD_VALUE_LENGTH} 字` }
      }
      fields.push({ label, value: raw.value })
    }
    card.fields = fields
  }

  if (input.callbackUrl !== undefined) {
    if (typeof input.callbackUrl !== 'string') {
      return { ok: false, reason: '卡片回调地址必须是字符串' }
    }
    const callbackUrl = input.callbackUrl.trim()
    if (charLength(callbackUrl) > MAX_CARD_CALLBACK_URL_LENGTH) {
      return { ok: false, reason: `卡片回调地址不能超过 ${MAX_CARD_CALLBACK_URL_LENGTH} 字` }
    }
    if (!isHttpUrl(callbackUrl)) {
      return { ok: false, reason: '卡片回调地址必须是 http(s)' }
    }
    card.callbackUrl = callbackUrl
  }

  if (input.actions !== undefined) {
    if (!Array.isArray(input.actions)) {
      return { ok: false, reason: '卡片动作必须是数组' }
    }
    if (input.actions.length > MAX_CARD_ACTIONS) {
      return { ok: false, reason: `卡片动作最多 ${MAX_CARD_ACTIONS} 个` }
    }
    const actions: CardAction[] = []
    const ids = new Set<string>()
    for (const raw of input.actions) {
      if (!isRecord(raw)) {
        return { ok: false, reason: '卡片动作必须是对象' }
      }
      const id = typeof raw.id === 'string' ? raw.id.trim() : ''
      if (id === '') {
        return { ok: false, reason: '卡片动作的 id 不能为空' }
      }
      if (charLength(id) > MAX_CARD_ACTION_ID_LENGTH) {
        return { ok: false, reason: `卡片动作 id 不能超过 ${MAX_CARD_ACTION_ID_LENGTH} 字` }
      }
      if (ids.has(id)) {
        return { ok: false, reason: '卡片动作 id 不能重复' }
      }
      ids.add(id)

      const label = typeof raw.label === 'string' ? raw.label.trim() : ''
      if (label === '') {
        return { ok: false, reason: '卡片动作的 label 不能为空' }
      }
      if (charLength(label) > MAX_CARD_ACTION_LABEL_LENGTH) {
        return {
          ok: false,
          reason: `卡片动作 label 不能超过 ${MAX_CARD_ACTION_LABEL_LENGTH} 字`
        }
      }

      const kind = typeof raw.kind === 'string' ? raw.kind.trim() : ''
      if (kind !== 'url' && kind !== 'callback') {
        return { ok: false, reason: '卡片动作 kind 只能是 url 或 callback' }
      }

      const action: CardAction = { id, label, kind }
      if (kind === 'url') {
        const url = typeof raw.url === 'string' ? raw.url.trim() : ''
        if (url === '') {
          return { ok: false, reason: 'url 动作必须提供 url' }
        }
        if (!isHttpUrl(url)) {
          return { ok: false, reason: 'url 动作的 url 必须是 http(s)' }
        }
        action.url = url
      } else if (raw.payload !== undefined) {
        let size: number
        try {
          size = JSON.stringify(raw.payload).length
        } catch {
          return { ok: false, reason: 'callback 动作的 payload 必须是合法 JSON' }
        }
        if (size > MAX_CARD_ACTION_PAYLOAD_BYTES) {
          return {
            ok: false,
            reason: `callback 动作的 payload 不能超过 ${MAX_CARD_ACTION_PAYLOAD_BYTES} 字节`
          }
        }
        action.payload = raw.payload
      }
      actions.push(action)
    }
    card.actions = actions
  }

  return { ok: true, card }
}

/**
 * 附件「看不到」时的统一文案：不存在、属于别人，都用这一句。
 * 与附件下载接口（attachments.ts 的 ATTACHMENT_NOT_FOUND）保持一致，
 * 让调用方无法从文案差异判断这个 id 是否真实存在。
 */
const ATTACHMENT_NOT_FOUND = '附件不存在'

/** 把 limit 收到 [1, 100]；缺省或非法值回落到默认 30 */
function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_PAGE_SIZE
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(limit)))
}

/**
 * 成员校验：不是成员（或会话根本不存在）一律 404。
 * 用同一个错误文案，确保调用方无法从响应里区分这两种情况。
 *
 * 导出给路由层用：POST 路由需要在解析请求体**之前**判成员，
 * 否则非成员发畸形 body 会拿到 400，等于用状态码差异探测会话是否存在。
 */
export async function assertMember(
  deps: Pick<ChatDeps, 'conversations'>,
  conversationId: string,
  userId: string
): Promise<void> {
  if (!(await deps.conversations.isMember(conversationId, userId))) {
    throw new ChatError('会话不存在', 404)
  }
}

/**
 * 业务层可选日志出口（与 pino 的 warn 同形）。
 * 路由注入 `request.log.warn`；单测注入 spy 断言「剔除 @ 但消息照常发出」。
 */
export type MessageLog = (detail: Record<string, unknown>, message: string) => void

/** 客户端提交的引用：seq / senderName 由服务端按原消息校准，preview 只做截断 */
export interface ReplyToInput {
  messageId: string
  seq?: number
  senderName?: string
  preview?: string
}

/** 客户端提交的转发来源快照 */
export interface ForwardFromInput {
  conversationName: string
  senderName: string
}

export interface SendMessageInput {
  conversationId: string
  userId: string
  clientMsgId: string
  /** 缺省按 text 处理 */
  type?: MessageType
  /** type=text 时必填；图片/文件/语音/卡片可选，作为说明/备注一起保存 */
  text?: string
  /** 图片/文件/语音必填：本人上传且尚未绑定消息的附件 id；text / card 忽略 */
  attachmentId?: string
  /**
   * 转发附件消息时，**原消息上附件**的 id。
   *
   * 与普通发送的 `attachmentId` 互斥：服务端会先按「附件是否可见」鉴权
   * （未绑定只看上传者，已绑定看原会话成员，撤回后的 404），
   * 再复制一条新附件行（同一 objectKey、uploaderId=转发者）绑到新消息。
   * 原附件行与对象都不动，原会话的下载鉴权因此不受影响。
   */
  forwardAttachmentId?: string
  /** 被 @ 的 userId；服务端只保留本会话成员 */
  mentions?: readonly unknown[]
  /** 引用回复；目标必须属于同一会话，否则整段剔除 */
  replyTo?: ReplyToInput
  /** 转发来源快照；转发就是普通消息，不保留原消息 id */
  forwardFrom?: ForwardFromInput
  /** 卡片内容；type=card 时必填，运行时再做形状校验 */
  card?: unknown
  /** 可选日志出口：目前用于记录被剔除的 @ 目标 */
  log?: MessageLog
}

/** 消息行 + 附件 + 发送者：列表与发送返回都带，群消息靠 sender 显示是谁说的 */
export interface MessageWithAttachment extends MessageRow {
  /**
   * 图片/文件/语音消息的附件；纯文本为 null。
   * 撤回后的消息**不带这个字段**（不是 null，而是没有）：正文与附件都不该再下发，
   * 否则「撤回」只是界面上遮了一下，附件 id 仍然可被直接拿去下载。
   */
  attachment?: AttachmentRow | null
  /** 发送者信息；前端不用再单独请求用户资料来拼名字 */
  sender: { id: string; name: string }
  /** 表情回应聚合（按首次回应时间排序；无回应为 []；撤回消息为 []） */
  reactions?: ReactionSummary[]
}

/** 用户行缺失时的占位名：宁可显示「未知用户」，也不能让消息气泡空着 */
const UNKNOWN_SENDER_NAME = '未知用户'

export interface SendMessageResult {
  message: MessageWithAttachment
  /** true 表示命中 clientMsgId 幂等，返回的是已有消息 */
  duplicate: boolean
}

/** 取一组附件里的第一条（一条消息最多绑一个附件；多余的是历史脏数据，取最早的） */
function firstAttachment(rows: AttachmentRow[] | undefined): AttachmentRow | null {
  return rows?.[0] ?? null
}

/**
 * 附件「能不能作为这条消息的附件」的前置校验：存在 / 属于本人 / kind 与消息 type 一致。
 *
 * 「是否已被别的消息绑定」故意不在这里判：查与绑之间可能被并发请求抢走，
 * 这一步必须和消息落库在**同一个事务**里（见 `MessageRepo.appendWithAttachment` 的条件更新）。
 * 也正因为不预判绑定状态，幂等重发（附件就绑在**同一条**已有消息上）不会被误判成「附件已使用」。
 */
async function assertAttachable(
  deps: ChatDeps,
  p: { attachmentId: string; userId: string; type: MessageType }
): Promise<void> {
  const row = await deps.attachments.findById(p.attachmentId)
  if (row === null || row.uploaderId !== p.userId) {
    throw new ChatError(ATTACHMENT_NOT_FOUND, 404)
  }
  if (row.kind !== p.type) {
    throw new ChatError('附件类型与消息类型不一致', 400)
  }
}

/**
 * 引用目标校准：目标必须属于**同一会话**，否则整段 `replyTo` 剔除（不报错）。
 *
 * `seq` 与 `senderName` 以库里的原消息为准，不采信客户端提交值：
 * 否则任何成员都能伪造一条「老板说：请转账」的引用块。`preview` 只留客户端给的截断快照
 * （本期不把原文全量写进 content），为空时回落到原消息的文本。
 */
async function sanitizeReplyTo(
  deps: ChatDeps,
  conversationId: string,
  input: unknown
): Promise<ReplyTo | undefined> {
  if (!isRecord(input)) return undefined
  const messageId = typeof input.messageId === 'string' ? input.messageId : ''
  if (messageId === '') return undefined

  const target = await deps.messages.findById(messageId)
  if (target === null || target.conversationId !== conversationId) return undefined

  const targetText =
    isRecord(target.content) && typeof target.content.text === 'string' ? target.content.text : ''
  const previewSource =
    typeof input.preview === 'string' && input.preview !== '' ? input.preview : targetText
  const sender = await deps.users.findById(target.senderId)

  return {
    messageId,
    seq: target.seq,
    senderName: sender?.name ?? UNKNOWN_SENDER_NAME,
    preview: truncatePreview(previewSource, REPLY_PREVIEW_MAX_LENGTH)
  }
}

/** 转发来源只接受两个非空字符串；形状不对就整段丢弃，不阻断转发本身 */
function sanitizeForwardFrom(input: unknown): ForwardFrom | undefined {
  if (!isRecord(input)) return undefined
  const conversationName =
    typeof input.conversationName === 'string' ? input.conversationName.trim() : ''
  const senderName = typeof input.senderName === 'string' ? input.senderName.trim() : ''
  if (conversationName === '' || senderName === '') return undefined
  // 只用于显示，超长直接截断：不因为一个离谱的名字让整条转发失败
  return {
    conversationName: truncatePreview(conversationName, MAX_FORWARD_NAME_LENGTH),
    senderName: truncatePreview(senderName, MAX_FORWARD_NAME_LENGTH)
  }
}

/**
 * 发送消息（文本、带附件的图片/文件/语音，或卡片）。
 *
 * 顺序上有三处刻意的安排：
 *
 * 1. **先校验成员再校验内容**：非成员即使发空文本也必须拿到 404，
 *    不能通过状态码差异探测会话是否存在。
 *
 * 2. **附件的前置校验（存在 / 本人 / kind）在写库之前**：不用先插一条再回滚，
 *    失败就不会碰到数据库。
 *
 * 3. **落库与绑定在同一个事务里**（`appendWithAttachment`）：取号、插消息、绑附件
 *    要么全成、要么全回滚。绑定条件更新影响行数不为 1（不存在 / 别人的 / 已绑定）
 *    时整笔回滚，消息不落库、`lastSeq` 一并退回——不会留下「type=image 但 attachment=null」
 *    的空白气泡，进程在写库途中被 kill 也不会留下半截状态（数据库事务自己保证）。
 *
 * clientMsgId 命中的重发（duplicate）由事务内的唯一键冲突（P2002）识别：
 * 返回已有消息，附件只读不重绑，也不会重复推送。
 * 落库成功后把**发送者**的已读位置推进到这条消息的 seq——
 * 否则「自己发的消息」会被算进自己的未读数，会话列表上出现莫名其妙的 N 条未读。
 *
 * 转发附件消息（`forwardAttachmentId`）走的是同一套落库路径：先按可见性鉴权（非原会话成员 404），
 * 再复制一条新附件行（共享 objectKey、uploaderId 记转发者），最后与普通附件一样在事务里绑定。
 * 复制行若没绑上（发送失败 / 幂等重发）会被立刻清掉；存储对象不删，原附件行仍在引用。
 */
export async function sendMessage(
  deps: ChatDeps,
  p: SendMessageInput
): Promise<SendMessageResult> {
  await assertMember(deps, p.conversationId, p.userId)

  // 运行时仍要守卫：调用方可能绕过 TS 直接传字符串（例如旧客户端）
  const type: unknown = p.type === undefined ? 'text' : p.type
  if (!isMessageType(type)) {
    throw new ChatError('不支持的消息类型', 400)
  }
  if (typeof p.clientMsgId !== 'string' || p.clientMsgId.trim() === '') {
    // 空幂等键会让该会话后续所有消息都命中同一条，必须在入口拦掉
    throw new ChatError('clientMsgId 不能为空', 400)
  }
  if (typeof p.text !== 'undefined' && typeof p.text !== 'string') {
    throw new ChatError('消息内容必须是字符串', 400)
  }
  if (typeof p.text === 'string' && p.text.length > MAX_TEXT_LENGTH) {
    throw new ChatError(`消息内容不能超过 ${MAX_TEXT_LENGTH} 字`, 400)
  }

  // 卡片：type=card 时必填，其它类型带了也一并校验（避免把畸形 JSON 写进库）
  let card: MessageCard | undefined
  if (type === 'card' || p.card !== undefined) {
    const result = validateCard(p.card)
    if (!result.ok) {
      throw new ChatError(`卡片消息格式有误：${result.reason}`, 400)
    }
    card = result.card
  }

  if (type === 'text') {
    if (typeof p.text !== 'string' || p.text.trim() === '') {
      throw new ChatError('消息内容不能为空', 400)
    }
  } else if (ATTACHMENT_MESSAGE_TYPES.includes(type)) {
    // 转发复制的附件由服务端新建，客户端不需要再给 attachmentId
    const hasSource = p.forwardAttachmentId !== undefined
    if (!hasSource && (typeof p.attachmentId !== 'string' || p.attachmentId.trim() === '')) {
      // 图片/文件/语音必须有附件：只有文字的消息必然渲染不出来
      throw new ChatError('附件消息必须带 attachmentId', 400)
    }
  }

  // 转发附件：只接受「原附件 id」，并且必须指明附件类型。
  // 与 attachmentId 互斥，避免同一个请求里既要求绑定又要求复制。
  if (p.forwardAttachmentId !== undefined) {
    if (typeof p.forwardAttachmentId !== 'string' || p.forwardAttachmentId.trim() === '') {
      throw new ChatError('forwardAttachmentId 不能为空', 400)
    }
    if (p.attachmentId !== undefined) {
      throw new ChatError('转发附件消息不能同时携带 attachmentId', 400)
    }
    if (!ATTACHMENT_MESSAGE_TYPES.includes(type)) {
      throw new ChatError('转发附件消息必须指定附件类型', 400)
    }
  }

  let attachmentId = ATTACHMENT_MESSAGE_TYPES.includes(type) ? p.attachmentId : undefined

  // @ 目标只保留本会话成员：客户端成员列表可能过期，剔除比让整条消息失败更划算
  let mentions: string[] = []
  if (p.mentions !== undefined) {
    const memberIds = await deps.conversations.memberIds(p.conversationId)
    mentions = filterMentions(p.mentions, memberIds)
    const members = new Set(memberIds)
    const dropped = Array.isArray(p.mentions)
      ? [
          ...new Set(
            p.mentions.filter(
              (id): id is string => typeof id === 'string' && id !== '' && !members.has(id)
            )
          )
        ]
      : []
    if (dropped.length > 0) {
      p.log?.(
        { conversationId: p.conversationId, senderId: p.userId, droppedMentions: dropped },
        '忽略不在会话成员中的 @ 目标'
      )
    }
  }

  const replyTo = await sanitizeReplyTo(deps, p.conversationId, p.replyTo)
  const forwardFrom = sanitizeForwardFrom(p.forwardFrom)

  // 转发附件：复制一条新附件行（对象不复制），新行绑到新消息上。
  // 先按「附件是否可见」鉴权，转发者看不到原消息就直接 404（与下载同一套规则）。
  // uploaderId 记转发者：这样万一新消息没发出去、行停留在未绑定状态，
  // 「未绑定 → 仅上传者可取」的语义仍然成立。
  let copiedAttachmentId: string | undefined
  if (p.forwardAttachmentId !== undefined) {
    const source = await loadVisibleAttachment(deps, p.forwardAttachmentId, p.userId)
    if (source.kind !== type) {
      throw new ChatError('附件类型与消息类型不一致', 400)
    }
    const copy = await deps.attachments.create({
      messageId: null,
      uploaderId: p.userId,
      kind: source.kind,
      objectKey: source.objectKey,
      name: source.name,
      size: source.size,
      mime: source.mime,
      width: source.width,
      height: source.height,
      duration: source.duration
    })
    copiedAttachmentId = copy.id
    attachmentId = copy.id
  }

  // 存在 / 本人 / kind 三项在写库前一次判掉；「已绑定」交给事务内的条件更新
  if (attachmentId !== undefined) {
    await assertAttachable(deps, { attachmentId, userId: p.userId, type })
  }

  // 发送者资料在写库之前取：查库失败时消息还没落库，调用方可以放心重试；
  // 放在 append 之后会让「已经发出去的消息」因为一次读失败变成 500 且不推送。
  const sender = await deps.users.findById(p.userId)

  // 可选字段只在实际有值时才写入：老消息/老客户端读到的仍是 { text }，不做无意义的空数组占位
  const content: MessageContent = { text: p.text ?? '' }
  if (attachmentId !== undefined) content.attachmentId = attachmentId
  if (mentions.length > 0) content.mentions = mentions
  if (replyTo !== undefined) content.replyTo = replyTo
  if (forwardFrom !== undefined) content.forwardFrom = forwardFrom
  if (card !== undefined) content.card = card

  let appended: AppendMessageWithAttachmentResult
  try {
    appended = await deps.messages.appendWithAttachment({
      conversationId: p.conversationId,
      senderId: p.userId,
      clientMsgId: p.clientMsgId,
      type,
      content,
      attachmentId
    })
  } catch (error) {
    // 转发副本没绑上就清掉这条刚建的未绑定行；对象不删——原附件行仍在引用它
    if (copiedAttachmentId !== undefined) {
      await deps.attachments.deleteUnbound(copiedAttachmentId).catch(() => undefined)
    }
    // 事务已整笔回滚（消息没落库、lastSeq 没涨），对外就是一次普通的 400
    if (error instanceof AttachmentBindError) {
      throw new ChatError(error.message, 400)
    }
    throw error
  }

  const { message, duplicate, attachment } = appended

  // 幂等重发没有新建消息：刚复制的附件行不会绑到任何消息上，删掉避免留孤儿
  if (duplicate && copiedAttachmentId !== undefined) {
    await deps.attachments.deleteUnbound(copiedAttachmentId).catch(() => undefined)
  }

  // 仓储的 markRead 只前进，所以重发旧消息（duplicate）时这里最多是空操作
  await deps.conversations.markRead(p.conversationId, p.userId, message.seq)
  // 有人发了新消息，所有人「手动标记未读」的那条标记都已失效（重发不重复清）
  if (!duplicate) {
    await deps.conversations.clearMarkedAt(p.conversationId)
  }

  return {
    message: {
      ...message,
      attachment,
      sender: { id: p.userId, name: sender?.name ?? UNKNOWN_SENDER_NAME },
      reactions: []
    },
    duplicate
  }
}

export interface ListMessagesInput {
  conversationId: string
  userId: string
  /** 取该 seq 之前（不含）的消息；不传则取最近的一页 */
  beforeSeq?: number
  /** 取该 seq 之后（不含）的消息，用于从第一条未读向后补拉；与 beforeSeq 同传时忽略 */
  afterSeq?: number
  /** 缺省 30，超过 100 按 100 处理 */
  limit?: number
}

/**
 * 拉取历史消息（按 seq 升序返回），每条带 `attachment`（纯文本为 null）与 `sender`。
 * 非成员 404；`beforeSeq` 用于向上翻页，不包含自身；`afterSeq` 用于从指定位置向后补拉。
 * 两者同时出现时以 `beforeSeq` 为准。
 *
 * 附件用 `listByMessageIds`、发送者用 `findByIds` 一次取齐：逐条查询是 N+1，
 * 一页 100 条就会多打 100 次库（群成员列表同理）。
 */
export async function listMessages(
  deps: ChatDeps,
  p: ListMessagesInput
): Promise<MessageWithAttachment[]> {
  await assertMember(deps, p.conversationId, p.userId)

  const limit = normalizeLimit(p.limit)
  const rows =
    p.beforeSeq === undefined && p.afterSeq !== undefined
      ? await deps.messages.listAfter({
          conversationId: p.conversationId,
          afterSeq: p.afterSeq,
          limit
        })
      : await deps.messages.list({
          conversationId: p.conversationId,
          beforeSeq: p.beforeSeq,
          limit
        })
  if (rows.length === 0) return []

  const attachments = await deps.attachments.listByMessageIds(rows.map((row) => row.id))
  const senders = await deps.users.findByIds([...new Set(rows.map((row) => row.senderId))])
  const reactions = await deps.reactions.listByMessageIds(rows.map((row) => row.id))
  return rows.map((row) => {
    const sender = {
      id: row.senderId,
      name: senders.get(row.senderId)?.name ?? UNKNOWN_SENDER_NAME
    }
    // 撤回的消息仍然返回（不能按 SQL 过滤掉，否则 seq 出现空洞，前端会误判成缺页），
    // 但正文清空、不带 attachment：历史里只剩一个「已撤回」占位，回应也不展示。
    if (row.revokedAt !== null) {
      return { ...row, content: { text: '' }, sender, reactions: [] }
    }
    return {
      ...row,
      attachment: firstAttachment(attachments.get(row.id)),
      sender,
      reactions: reactions.get(row.id) ?? []
    }
  })
}

export interface RecallMessageInput {
  conversationId: string
  messageId: string
  userId: string
  /** 仅测试注入「现在」以验证撤回窗口边界；生产由调用方省略 */
  now?: Date
}

/**
 * 撤回一条自己发的消息（5 分钟内）。
 *
 * 判定顺序与其余聊天接口保持一致，且顺序本身就是安全边界：
 * 1. **先判成员**：非成员一律 404，不能靠「有没有这条消息」探测会话；
 * 2. **消息必须属于该会话**：路径里的 conversationId 与消息实际所在会话不一致时也是 404，
 *    否则拿着 A 会话的 id 就能撤回 B 会话里的消息；
 * 3. **只能撤回自己的**：403，文案明确区分越权与超时；
 * 4. **超时**：超过 `RECALL_WINDOW_MS` 返回 403。
 *
 * 重复撤回**按 403 处理**（而不是幂等成功）：撤回是一次性的状态变更，
 * 第二次说明客户端状态已过期；明确报错比假装成功更容易暴露多端同步问题。
 *
 * 仓储的条件更新（senderId + revokedAt IS NULL + createdAt >= now-window）是最终防线：
 * 并发两次撤回只有一个能命中，另一个拿到 `null`，同样按「已撤回」返回。
 */
export async function recallMessage(
  deps: ChatDeps,
  p: RecallMessageInput
): Promise<MessageWithAttachment> {
  await assertMember(deps, p.conversationId, p.userId)

  const message = await deps.messages.findById(p.messageId)
  if (message === null || message.conversationId !== p.conversationId) {
    throw new ChatError('消息不存在', 404)
  }
  // 系统消息是群审计记录：虽然 senderId 记的是触发者，但任何人都不能撤回它，
  // 否则「谁把谁移出了群」可以被当事人抹掉。
  if (message.type === 'system') {
    throw new ChatError('系统消息不能撤回', 403)
  }
  if (message.senderId !== p.userId) {
    throw new ChatError('只能撤回自己的消息', 403)
  }
  if (message.revokedAt !== null) {
    throw new ChatError('消息已撤回', 403)
  }

  const now = p.now ?? new Date()
  if (now.getTime() - message.createdAt.getTime() > RECALL_WINDOW_MS) {
    throw new ChatError('超过 5 分钟无法撤回', 403)
  }

  const revoked = await deps.messages.revoke({
    messageId: p.messageId,
    senderId: p.userId,
    now,
    windowMs: RECALL_WINDOW_MS
  })
  // 条件更新落空只可能是并发撤回抢先一步；对外与「已撤回」一致
  if (revoked === null) {
    throw new ChatError('消息已撤回', 403)
  }

  const sender = await deps.users.findById(p.userId)
  return {
    ...revoked,
    // 返回视图同样清空正文、不带 attachment：调用方可直接当成事后读取的结果
    content: { text: '' },
    sender: { id: p.userId, name: sender?.name ?? UNKNOWN_SENDER_NAME }
  }
}

export interface EditMessageInput {
  /** 可选：传入时必须与消息实际所在会话一致，避免跨会话改消息 */
  conversationId?: string
  messageId: string
  userId: string
  text: unknown
  mentions?: unknown
  /** 仅测试注入「现在」以验证编辑窗口边界；生产由调用方省略 */
  now?: Date
}

/**
 * 编辑一条自己发的文本消息（5 分钟内）。
 *
 * 判定顺序与其余聊天接口一致，且顺序本身就是安全边界：
 * 1. **先确认消息存在并判成员**：不存在/非成员一律 404，且不提前校验正文，
 *    避免非成员用 400 与 404 的差异探测消息是否存在；
 * 2. **状态与归属**：仅本人（403）、仅文本消息（400）、未撤回（403）；
 * 3. **超时**：超过 `EDIT_WINDOW_MS` 返回 403；
 * 4. **正文与 mentions 形状**最后校验；
 * 5. 仓储条件更新落空（并发撤回/超时）按 403 兜底，绝不返回成功。
 */
export async function editMessage(
  deps: ChatDeps,
  p: EditMessageInput
): Promise<MessageWithAttachment> {
  const message = await deps.messages.findById(p.messageId)
  if (message === null) {
    throw new ChatError('消息不存在', 404)
  }
  await assertMember(deps, message.conversationId, p.userId)
  if (p.conversationId !== undefined && p.conversationId !== message.conversationId) {
    throw new ChatError('消息不存在', 404)
  }
  if (message.senderId !== p.userId) {
    throw new ChatError('只能编辑自己的消息', 403)
  }
  if (message.type !== 'text') {
    throw new ChatError('只有文本消息可以编辑', 400)
  }
  if (message.revokedAt !== null) {
    throw new ChatError('消息已撤回', 403)
  }

  const now = p.now ?? new Date()
  if (now.getTime() - message.createdAt.getTime() > EDIT_WINDOW_MS) {
    throw new ChatError('超过 5 分钟无法编辑', 403)
  }

  if (typeof p.text !== 'string') {
    throw new ChatError('消息内容必须是字符串', 400)
  }
  if (p.text.trim() === '') {
    throw new ChatError('消息内容不能为空', 400)
  }
  if (p.text.length > MAX_TEXT_LENGTH) {
    throw new ChatError(`消息内容不能超过 ${MAX_TEXT_LENGTH} 字`, 400)
  }
  if (p.mentions !== undefined) {
    if (!Array.isArray(p.mentions) || p.mentions.some((item) => typeof item !== 'string')) {
      throw new ChatError('mentions 必须是字符串数组', 400)
    }
  }

  // 保留原 content 的其它字段（引用、转发来源、附件 id 等），只替换正文与 mentions
  const content: MessageContent = {
    ...(isRecord(message.content) ? (message.content as Partial<MessageContent>) : {}),
    text: p.text
  }
  if (p.mentions !== undefined) {
    const memberIds = await deps.conversations.memberIds(message.conversationId)
    const mentions = filterMentions(p.mentions, memberIds)
    if (mentions.length > 0) {
      content.mentions = mentions
    } else {
      delete content.mentions
    }
  }

  const edited = await deps.messages.edit({
    messageId: p.messageId,
    senderId: p.userId,
    content,
    now,
    windowMs: EDIT_WINDOW_MS
  })
  // 条件更新落空只可能是并发撤回/超时抢先一步；对外与「超时」一致
  if (edited === null) {
    throw new ChatError('超过 5 分钟无法编辑', 403)
  }

  const sender = await deps.users.findById(p.userId)
  const attachments = await deps.attachments.listByMessage(p.messageId)
  const reactions = await deps.reactions.listByMessageIds([p.messageId])
  return {
    ...edited,
    attachment: firstAttachment(attachments),
    sender: { id: p.userId, name: sender?.name ?? UNKNOWN_SENDER_NAME },
    reactions: reactions.get(p.messageId) ?? []
  }
}

export interface MarkReadInput {
  conversationId: string
  userId: string
  seq: number
}

/**
 * 标记已读到 seq。
 *
 * `seq` 必须先夹到会话当前的 `lastSeq`：客户端可能拿着过期/伪造的游标（比如 999），
 * 直接落库会让 `unread = lastSeq - lastReadSeq` 变成负数，也会让「已读」跑到未来消息上。
 * 负数一律按 0 处理；仓储自身只前进，旧值不会覆盖新值。
 */
export async function markRead(
  deps: ChatDeps,
  p: MarkReadInput
): Promise<{ lastReadSeq: number }> {
  await assertMember(deps, p.conversationId, p.userId)

  const conversation = await deps.conversations.findById(p.conversationId)
  if (conversation === null) {
    // 理论上不可达：是成员就一定有会话；仍按 404 处理，避免把内部不一致暴露出去
    throw new ChatError('会话不存在', 404)
  }

  const requested = Number.isFinite(p.seq) ? Math.floor(p.seq) : 0
  const target = Math.max(0, Math.min(requested, conversation.lastSeq))
  const lastReadSeq = await deps.conversations.markRead(p.conversationId, p.userId, target)
  // 进过会话（自己读了）就清掉手动标记未读，否则会一直挂着一个假的未读
  await deps.conversations.clearMarkedAt(p.conversationId, p.userId)

  return { lastReadSeq }
}
