import { z } from 'zod'
import { ChatError } from '../chat/errors.ts'
import type { NotificationSettingPatch, NotificationSettingRow } from '../repos/types.ts'

/**
 * 通知设置：服务端只负责存储与校验，提醒判定规则由前端按同一份数据执行。
 * 时间一律为 HH:mm 本地时间，免打扰窗口支持跨零点。
 */

/** 接口响应里的通知设置：不暴露内部 userId；没有行时 updatedAt 为 null */
export type NotificationSettingsView = Omit<NotificationSettingRow, 'userId' | 'updatedAt'> & {
  updatedAt: Date | null
}

/** 默认通知设置：与 Prisma 默认值、前端 DEFAULT_NOTIFICATION_SETTINGS 保持一致 */
export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettingsView = {
  desktopEnabled: true,
  soundEnabled: true,
  mentionOnly: false,
  previewEnabled: true,
  dndEnabled: false,
  dndStart: '22:00',
  dndEnd: '08:00',
  dndAllowMentions: true,
  updatedAt: null
}

/** HH:mm（00:00–23:59）：必须两位补零，拒绝 `8:00` 这类歧义写法 */
const HH_MM_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/

/**
 * 部分更新校验：所有字段可选、未知字段拒绝（strict），且至少提供一个字段。
 * 注意 `start === end` 是合法存储值（业务上当「不生效」处理），这里不拒绝。
 */
const notificationSettingPatchSchema = z
  .object({
    desktopEnabled: z.boolean().optional(),
    soundEnabled: z.boolean().optional(),
    mentionOnly: z.boolean().optional(),
    previewEnabled: z.boolean().optional(),
    dndEnabled: z.boolean().optional(),
    dndStart: z.string().regex(HH_MM_PATTERN).optional(),
    dndEnd: z.string().regex(HH_MM_PATTERN).optional(),
    dndAllowMentions: z.boolean().optional()
  })
  .strict()
  .refine((value) => Object.values(value).some((item) => item !== undefined), {
    message: '至少需要提供一个通知设置项'
  })

/** 校验 PATCH 请求体；任何不合法输入统一抛 400 ChatError（不泄露字段细节） */
export function parseNotificationSettingPatch(body: unknown): NotificationSettingPatch {
  const parsed = notificationSettingPatchSchema.safeParse(body)
  if (!parsed.success) {
    throw new ChatError('请求参数有误：通知设置项不合法', 400)
  }
  return parsed.data
}

/** 把落库行转成接口响应形状：去掉内部 userId，updatedAt 原样保留 */
export function toView(row: NotificationSettingRow): NotificationSettingsView {
  const { userId: _userId, ...rest } = row
  return rest
}
