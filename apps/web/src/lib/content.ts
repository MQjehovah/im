/**
 * 消息 content 的结构与解析工具（纯函数，有单测）。
 *
 * `content` 是服务端 jsonb，按消息 `type` 解释。新增字段一律可选，
 * 旧消息 / 旧客户端只会读 `text`，不会被新结构影响。
 */

/** 引用快照：只保留定位 id 与 60 字预览，不留原文全量 */
export interface ReplyTo {
  messageId: string
  seq: number
  senderName: string
  /** 服务端已截断到 60 字；前端只负责显示 */
  preview: string
}

/** 转发来源：只有名字，没有原消息 id（被转发方无权跳回原消息） */
export interface ForwardFrom {
  conversationName: string
  senderName: string
}

/** 卡片字段：label 左、value 右 */
export interface CardField {
  label: string
  value: string
}

/**
 * 卡片动作。
 *
 * - `url`：客户端自己打开地址（服务端只回地址，不代发请求）；
 * - `callback`：服务端回调业务系统，`payload` 由业务系统解释。
 */
export interface CardAction {
  id: string
  label: string
  kind: 'url' | 'callback'
  url?: string
  payload?: unknown
}

/** 结构化卡片 */
export interface MessageCard {
  title: string
  text?: string
  fields?: CardField[]
  actions?: CardAction[]
  /** callback 动作共用的业务回调地址 */
  callbackUrl?: string
  /** 来源应用名（入站接口自动填），卡片右上角显示 `from <appName>` */
  source?: string
}

/** 服务端消息 content 的完整形状 */
export interface MessageContent {
  text: string
  /** 附件消息的附件 id；完整元数据仍以消息上的 `attachment` 为准 */
  attachmentId?: string
  /** 被 @ 的 userId 列表（服务端已按会话成员过滤） */
  mentions?: string[]
  replyTo?: ReplyTo
  forwardFrom?: ForwardFrom
  card?: MessageCard
}

/**
 * 安全读取消息正文：卡片/附件等消息的 content 可能没有 text 字段（或为脏数据），
 * 统一折叠成空串，避免模板/复制/转发在 `.trim()` 处崩溃白屏。
 */
export function contentText(content: Partial<MessageContent> | null | undefined): string {
  const text = (content as { text?: unknown } | null | undefined)?.text
  return typeof text === 'string' ? text : ''
}

/**
 * 从正文解析 @ 的占位实现。
 *
 * 本期 @ 目标由输入框选择成员后显式写进 `mentions`，**不**从文本里猜名字：
 * 文本里的 `@张三` 可能只是普通文字，按名字反查既不可靠也会误伤。
 * 保留这个函数，方便后续支持粘贴/导入历史文本时有统一的落点。
 */
export function parseMentions(_text: string, _memberIds: readonly string[]): string[] {
  return []
}

/**
 * 按字符截断文本，超出时补一个省略号（与服务端 `truncatePreview` 同口径）。
 * `max` 非法或非正数时返回空串；正好等于上限时不加省略号。
 */
export function truncatePreview(text: string, max: number): string {
  if (!Number.isFinite(max) || max <= 0) return ''
  const chars = Array.from(text)
  if (chars.length <= max) return text
  return `${chars.slice(0, Math.floor(max)).join('')}…`
}

/** 当前用户是否被这条消息 @ 到；没有 mentions 字段时一律 false */
export function isMentioned(content: MessageContent, userId: string): boolean {
  if (userId === '') return false
  return content.mentions?.includes(userId) ?? false
}
