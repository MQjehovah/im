/**
 * 卡片消息的渲染安全层（纯函数，有单测）。
 *
 * 服务端已经校验过一轮，但前端不能假设 jsonb 里的内容永远合法：旧数据、手工写库、
 * 其它客户端都可能塞进畸形结构。这里只做「形状收敛」：结构不合法就返回 null
 * （界面降级成一条 `[卡片消息]` 文本），条数超限就截断并告诉调用方还有几项。
 *
 * 所有字段仍然走 `{{ }}` 转义显示，**绝不用 v-html**；本模块只处理数据形状，
 * 不负责把字符串拼进 HTML。
 */

import type { CardAction, CardField } from './content.ts'
import { CHAT_RECORD_TITLE } from './forward.ts'

/** 普通卡片气泡里最多显示几行字段（与服务端 `MAX_CARD_FIELDS` 一致） */
export const MAX_CARD_FIELDS = 8

/** 卡片动作按钮最多几个（与服务端 `MAX_CARD_ACTIONS` 一致） */
export const MAX_CARD_ACTIONS = 3

/** 合并转发的「聊天记录」最多保留多少条快照（与服务端 `MAX_CHAT_RECORD_FIELDS` 一致） */
export const MAX_CHAT_RECORD_FIELDS = 20

/** 聊天记录卡片在气泡里先展示几条摘要 */
export const CHAT_RECORD_PREVIEW_FIELDS = 3

/** 结构不合法时的降级文案 */
export const CARD_FALLBACK_TEXT = '[卡片消息]'

/** 卡片回调地址长度上限（与服务端一致） */
export const MAX_CARD_CALLBACK_URL_LENGTH = 500

/** 来源应用名长度上限（与服务端一致）；超出直接不显示，避免脏数据撑破标题行 */
export const MAX_CARD_SOURCE_LENGTH = 40

/** 只接受 http(s)：卡片里的 javascript:/data: 一律不渲染成可点按钮 */
export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/** 渲染层用的规范化卡片：字段/动作都已截断，且带「被截掉几项」 */
export interface SafeCard {
  title: string
  /** 正文；空串表示没有正文 */
  text: string
  fields: CardField[]
  actions: CardAction[]
  /** callback 动作共用的回调地址；缺失表示该卡片未配置回调 */
  callbackUrl?: string
  /** 来源应用名；缺失表示不是流程入口推来的卡片 */
  source?: string
  /** 超出展示上限、没有渲染出来的字段数（0 表示全部显示） */
  hiddenFieldCount: number
  /** 超出上限、没有渲染出来的动作数 */
  hiddenActionCount: number
  /** 是否是合并转发的「聊天记录」卡片（点击展开详情） */
  record: boolean
}

/** 聊天记录对话框需要的摘要：总条数 + 前几条 */
export interface CardSummary {
  total: number
  /** 「共 N 条」，气泡里直接显示 */
  totalText: string
  /** 前 `CHAT_RECORD_PREVIEW_FIELDS` 条 */
  previews: CardField[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 读取字段数组。
 *
 * - 缺省 / null 视为「没有字段」，返回空数组；
 * - 不是数组返回 null（调用方据此把整张卡片判为不合法）；
 * - 单个字段结构不对时只丢这一条，不让一张卡片因为一行脏数据整条消失。
 */
function readFields(raw: unknown): CardField[] | null {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) return null

  const fields: CardField[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const label = typeof item.label === 'string' ? item.label.trim() : ''
    if (label === '') continue
    const value = typeof item.value === 'string' ? item.value : ''
    fields.push({ label, value })
  }
  return fields
}

/**
 * 读取动作数组：结构不对的整条丢弃；不是数组就当作没有动作（比整卡降级温和）。
 *
 * 只保留 `url` / `callback` 两种 kind：未知 kind 不渲染成按钮，避免旧数据里的
 * 任意字符串被当成可执行动作。`id` 在同一卡片内去重，重复的只保留第一条。
 */
function readActions(raw: unknown): CardAction[] {
  if (!Array.isArray(raw)) return []

  const actions: CardAction[] = []
  const ids = new Set<string>()
  for (const item of raw) {
    if (!isRecord(item)) continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    const label = typeof item.label === 'string' ? item.label.trim() : ''
    if (id === '' || label === '' || ids.has(id)) continue
    const kind = typeof item.kind === 'string' ? item.kind.trim() : ''

    if (kind === 'url') {
      const url = typeof item.url === 'string' ? item.url.trim() : ''
      if (!isHttpUrl(url)) continue
      ids.add(id)
      actions.push({ id, label, kind: 'url', url })
      continue
    }
    if (kind === 'callback') {
      ids.add(id)
      const action: CardAction = { id, label, kind: 'callback' }
      if (item.payload !== undefined) action.payload = item.payload
      actions.push(action)
    }
  }
  return actions
}

/**
 * 把任意输入收敛成可渲染的卡片；无法渲染时返回 null。
 *
 * 判为不合法的只有三件事：不是对象、`title` 缺失/为空、`fields` 存在但不是数组。
 * 其余问题都按「能显示多少显示多少」处理：脏字段丢弃、超限截断。
 */
export function safeCard(input: unknown): SafeCard | null {
  if (!isRecord(input)) return null

  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (title === '') return null

  const fields = readFields(input.fields)
  if (fields === null) return null

  const record = title === CHAT_RECORD_TITLE
  // 聊天记录用同一形状存快照，上限放宽到 20；普通业务卡片仍然是 8 行
  const fieldLimit = record ? MAX_CHAT_RECORD_FIELDS : MAX_CARD_FIELDS
  const actions = readActions(input.actions)

  const rawCallbackUrl =
    typeof input.callbackUrl === 'string' ? input.callbackUrl.trim() : ''
  const callbackUrl =
    rawCallbackUrl !== '' &&
    rawCallbackUrl.length <= MAX_CARD_CALLBACK_URL_LENGTH &&
    isHttpUrl(rawCallbackUrl)
      ? rawCallbackUrl
      : undefined

  // 来源应用名只用于展示：空白、超长一律丢弃，不因为脏数据把标题行挤乱
  const rawSource = typeof input.source === 'string' ? input.source.trim() : ''
  const source =
    rawSource !== '' && Array.from(rawSource).length <= MAX_CARD_SOURCE_LENGTH
      ? rawSource
      : undefined

  return {
    title,
    text: typeof input.text === 'string' ? input.text : '',
    fields: fields.slice(0, fieldLimit),
    actions: actions.slice(0, MAX_CARD_ACTIONS),
    ...(callbackUrl === undefined ? {} : { callbackUrl }),
    ...(source === undefined ? {} : { source }),
    hiddenFieldCount: Math.max(0, fields.length - fieldLimit),
    hiddenActionCount: Math.max(0, actions.length - MAX_CARD_ACTIONS),
    record
  }
}

/** 动作的点击方式：url 直接打开；callback 由服务端回调业务系统 */
export type CardActionResolution =
  | { mode: 'url'; url: string }
  | { mode: 'callback'; disabled?: string }

/**
 * 决定一个动作按钮点下去做什么。
 *
 * - url 动作返回地址（地址不合法时禁用，不把空地址交给 window.open）；
 * - callback 动作要求卡片带 callbackUrl，没有就禁用并给出原因。
 */
export function resolveCardAction(
  action: CardAction,
  card: Pick<SafeCard, 'callbackUrl'>
): CardActionResolution {
  if (action.kind === 'url') {
    const url = typeof action.url === 'string' ? action.url.trim() : ''
    if (isHttpUrl(url)) return { mode: 'url', url }
    return { mode: 'callback', disabled: '该动作地址无效' }
  }
  if (card.callbackUrl !== undefined && isHttpUrl(card.callbackUrl)) {
    return { mode: 'callback' }
  }
  return { mode: 'callback', disabled: '该卡片未配置回调地址' }
}

/**
 * 「聊天记录」卡片的摘要：`共 N 条` 与前 3 条字段。
 *
 * 任何输入都不抛异常：不是对象、没有 fields 时按 0 条返回，气泡里显示「共 0 条」。
 * `total` 统计的是合法字段的**全部**条数（不受气泡展示上限影响）。
 */
export function cardSummary(input: unknown): CardSummary {
  const fields = isRecord(input) ? readFields(input.fields) : null
  const valid = fields ?? []

  return {
    total: valid.length,
    totalText: `共 ${valid.length} 条`,
    previews: valid.slice(0, CHAT_RECORD_PREVIEW_FIELDS)
  }
}
