import { z } from 'zod'
import { isCallbackHostAllowed } from '../chat/cardActions.ts'
import {
  isHttpUrl,
  validateCard,
  type MessageCard
} from '../chat/messages.ts'

/**
 * 内置卡片模板。
 *
 * 业务系统只传业务字段，卡片结构（标题、字段、动作、回调地址）由服务端拼装，
 * 这样：
 * 1. 业务系统不会被卡片的 8 字段 / 3 动作限制难住；
 * 2. 所有模板产物都必须再过一遍 `validateCard`，与用户端发卡片走同一套校验；
 * 3. `callbackUrl` 在**入站时**就按 `CARD_CALLBACK_ALLOWED_HOSTS` 校验，
 *    而不是等到用户点击才返回 403（早失败，业务系统能立刻发现配置错了）。
 */

/** 支持的模板名 */
export const CARD_TEMPLATES = ['daily_report', 'approval', 'alert'] as const

export type CardTemplateName = (typeof CARD_TEMPLATES)[number]

/** 可选 http(s) 链接：非法地址直接 400，而不是静默丢掉按钮 */
const httpLinkSchema = z
  .string()
  .trim()
  .min(1, { message: '链接不能为空' })
  .refine((value) => isHttpUrl(value), { message: '链接必须是 http(s)' })

const dailyReportSchema = z.object({
  author: z.string().trim().min(1, { message: '作者不能为空' }).max(50),
  date: z.string().trim().min(1, { message: '日期不能为空' }).max(40),
  summary: z.string().trim().min(1, { message: '摘要不能为空' }).max(200),
  items: z
    .array(z.string().trim().min(1, { message: '条目不能为空' }))
    .min(1, { message: '条目至少 1 条' })
    .max(20, { message: '条目最多 20 条' }),
  link: httpLinkSchema.optional()
})

const approvalSchema = z.object({
  title: z.string().trim().min(1, { message: '标题不能为空' }).max(200),
  applicant: z.string().trim().min(1, { message: '申请人不能为空' }).max(50),
  reason: z.string().trim().min(1, { message: '事由不能为空' }).max(200),
  amount: z.union([z.string(), z.number()]).optional(),
  callbackUrl: z
    .string()
    .trim()
    .min(1, { message: 'callbackUrl 不能为空' })
    .max(500, { message: 'callbackUrl 不能超过 500 字' })
    .refine((value) => isHttpUrl(value), { message: 'callbackUrl 必须是 http(s)' }),
  approvePayload: z.unknown(),
  rejectPayload: z.unknown()
})

const alertSchema = z.object({
  level: z.enum(['info', 'warning', 'critical'], {
    errorMap: () => ({ message: 'level 只能是 info、warning 或 critical' })
  }),
  title: z.string().trim().min(1, { message: '标题不能为空' }).max(160),
  detail: z.string().trim().min(1, { message: '详情不能为空' }).max(2000),
  link: httpLinkSchema.optional()
})

/** alert 级别对应的标题前缀；级别本身也是卡片上的视觉区分 */
export const ALERT_LEVEL_PREFIX: Record<'info' | 'warning' | 'critical', string> = {
  info: '[提示]',
  warning: '[警告]',
  critical: '[严重]'
}

export interface BuildTemplateInput {
  template: CardTemplateName
  data: unknown
  /** 回调白名单；空数组等同于回调功能关闭 */
  allowedHosts: readonly string[]
  /** 来源应用名，写在 card.source 上供前端显示 */
  source: string
}

export type BuildTemplateResult =
  | { ok: true; card: MessageCard }
  | { ok: false; reason: string }

/** 把 daily_report 的业务字段拼成卡片 */
function buildDailyReport(data: z.infer<typeof dailyReportSchema>, source: string): Record<string, unknown> {
  const itemsText = data.items.map((item, index) => `${index + 1}. ${item}`).join('\n')
  return {
    title: `日报 · ${data.date}`,
    source,
    fields: [
      { label: '作者', value: data.author },
      { label: '摘要', value: data.summary },
      { label: '条目', value: itemsText }
    ],
    ...(data.link === undefined
      ? {}
      : { actions: [{ id: 'view', label: '查看详情', kind: 'url', url: data.link }] })
  }
}

/** 把 approval 的业务字段拼成卡片：同意/拒绝两个 callback 动作，payload 原样透传 */
function buildApproval(data: z.infer<typeof approvalSchema>, source: string): Record<string, unknown> {
  const fields = [
    { label: '申请人', value: data.applicant },
    { label: '事由', value: data.reason },
    ...(data.amount === undefined ? [] : [{ label: '金额', value: String(data.amount) }])
  ]
  return {
    title: data.title,
    source,
    fields,
    callbackUrl: data.callbackUrl,
    actions: [
      { id: 'approve', label: '同意', kind: 'callback', payload: data.approvePayload },
      { id: 'reject', label: '拒绝', kind: 'callback', payload: data.rejectPayload }
    ]
  }
}

/** 把 alert 的业务字段拼成卡片：级别映射成标题前缀 */
function buildAlert(data: z.infer<typeof alertSchema>, source: string): Record<string, unknown> {
  return {
    title: `${ALERT_LEVEL_PREFIX[data.level]}${data.title}`,
    source,
    text: data.detail,
    ...(data.link === undefined
      ? {}
      : { actions: [{ id: 'view', label: '查看', kind: 'url', url: data.link }] })
  }
}

/**
 * 构造并校验模板卡片。
 *
 * 顺序：先按模板 schema 校验业务字段 → 拼卡片 → `validateCard` 过统一上限 →
 * callbackUrl 命中白名单。任何一步失败都返回 `{ ok:false, reason }`，由路由回 400。
 */
export function buildTemplateCard(input: BuildTemplateInput): BuildTemplateResult {
  let raw: Record<string, unknown>
  const { data, source } = input

  try {
    switch (input.template) {
      case 'daily_report': {
        const parsed = dailyReportSchema.safeParse(data)
        if (!parsed.success) return { ok: false, reason: firstIssue(parsed.error) }
        raw = buildDailyReport(parsed.data, source)
        break
      }
      case 'approval': {
        const parsed = approvalSchema.safeParse(data)
        if (!parsed.success) return { ok: false, reason: firstIssue(parsed.error) }
        raw = buildApproval(parsed.data, source)
        break
      }
      case 'alert': {
        const parsed = alertSchema.safeParse(data)
        if (!parsed.success) return { ok: false, reason: firstIssue(parsed.error) }
        raw = buildAlert(parsed.data, source)
        break
      }
      default:
        return { ok: false, reason: '未知模板' }
    }
  } catch {
    return { ok: false, reason: '模板数据不是合法 JSON' }
  }

  const validated = validateCard(raw)
  if (!validated.ok) return { ok: false, reason: validated.reason }

  // 模板里带 callbackUrl 的（目前只有 approval）必须在入站时就命中白名单
  if (validated.card.callbackUrl !== undefined) {
    const allowed = checkCallbackUrl(validated.card.callbackUrl, input.allowedHosts)
    if (allowed !== null) return { ok: false, reason: allowed }
  }

  return { ok: true, card: validated.card }
}

/**
 * callbackUrl 白名单校验。
 * 返回 null 表示通过；否则返回中文原因。
 */
export function checkCallbackUrl(
  callbackUrl: string,
  allowedHosts: readonly string[]
): string | null {
  let url: URL
  try {
    url = new URL(callbackUrl)
  } catch {
    return 'callbackUrl 无效'
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return 'callbackUrl 必须是 http(s)'
  }
  if (!isCallbackHostAllowed(url, allowedHosts)) {
    return 'callbackUrl 不在回调白名单（CARD_CALLBACK_ALLOWED_HOSTS）内'
  }
  return null
}

/** zod 报错取第一条中文消息，避免把整个 issues 数组回给调用方 */
function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0]
  if (issue === undefined) return '模板数据有误'
  const path = issue.path.join('.')
  return path === '' ? issue.message : `${path}：${issue.message}`
}

/** 模板名是否合法（运行时守卫，防止非 HTTP 调用绕过 zod） */
export function isCardTemplateName(value: unknown): value is CardTemplateName {
  return typeof value === 'string' && (CARD_TEMPLATES as readonly string[]).includes(value)
}
