/**
 * 用户全局通知偏好（免打扰 / 提醒范围 / 预览 / 提示音）的纯函数。
 *
 * 所有规则集中在 lib：store、设置页与单测共用同一份判定，避免弹通知、响铃、
 * 文案三处各写一遍后行为漂移。默认值必须与服务端 `DEFAULT_NOTIFICATION_SETTINGS` 一致。
 */

export interface UserNotificationSettings {
  desktopEnabled: boolean
  soundEnabled: boolean
  mentionOnly: boolean
  previewEnabled: boolean
  dndEnabled: boolean
  dndStart: string
  dndEnd: string
  dndAllowMentions: boolean
  updatedAt?: string | null
}

export type NotificationSettingsPatch = Partial<Omit<UserNotificationSettings, 'updatedAt'>>

/** 与后端默认设置保持一致 */
export const DEFAULT_NOTIFICATION_SETTINGS: UserNotificationSettings = {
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

function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

/**
 * 把服务端返回 / 本地缓存的任意数据整理为完整设置。
 *
 * 缺省字段回退默认值；非布尔、非字符串的脏数据不信任，逐字段回退，
 * 避免一个坏字段拖垮整份设置。未知字段不透传。
 */
export function normalizeNotificationSettings(
  raw: Partial<UserNotificationSettings> | null | undefined
): UserNotificationSettings {
  const source = raw ?? {}
  const updatedAt =
    typeof source.updatedAt === 'string' || source.updatedAt === null ? source.updatedAt : null

  return {
    desktopEnabled: booleanOr(source.desktopEnabled, DEFAULT_NOTIFICATION_SETTINGS.desktopEnabled),
    soundEnabled: booleanOr(source.soundEnabled, DEFAULT_NOTIFICATION_SETTINGS.soundEnabled),
    mentionOnly: booleanOr(source.mentionOnly, DEFAULT_NOTIFICATION_SETTINGS.mentionOnly),
    previewEnabled: booleanOr(source.previewEnabled, DEFAULT_NOTIFICATION_SETTINGS.previewEnabled),
    dndEnabled: booleanOr(source.dndEnabled, DEFAULT_NOTIFICATION_SETTINGS.dndEnabled),
    dndStart: stringOr(source.dndStart, DEFAULT_NOTIFICATION_SETTINGS.dndStart),
    dndEnd: stringOr(source.dndEnd, DEFAULT_NOTIFICATION_SETTINGS.dndEnd),
    dndAllowMentions: booleanOr(
      source.dndAllowMentions,
      DEFAULT_NOTIFICATION_SETTINGS.dndAllowMentions
    ),
    updatedAt
  }
}

/** HH:mm（00:00–23:59），与后端校验口径一致 */
const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/

function parseTimeToMinutes(value: string): number | null {
  if (typeof value !== 'string' || !TIME_PATTERN.test(value)) return null
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5))
}

/**
 * 当前时刻是否落在免打扰窗口内。
 *
 * - 格式非法或 `start === end` 一律不生效（不能把相同起止误判成全天免打扰）；
 * - `start < end` 为同日窗口 `[start, end)`；
 * - `start > end` 为跨零点窗口 `[start, 24:00) ∪ [00:00, end)`。
 */
export function inDndWindow(now: Date, start: string, end: string): boolean {
  const startMinutes = parseTimeToMinutes(start)
  const endMinutes = parseTimeToMinutes(end)
  if (startMinutes === null || endMinutes === null) return false
  if (startMinutes === endMinutes) return false

  const nowMinutes = now.getHours() * 60 + now.getMinutes()
  if (!Number.isFinite(nowMinutes)) return false

  if (startMinutes < endMinutes) {
    return nowMinutes >= startMinutes && nowMinutes < endMinutes
  }
  return nowMinutes >= startMinutes || nowMinutes < endMinutes
}

export interface NotifyDecisionWithSettingsInput {
  /** 会话是否处于免打扰 */
  muted: boolean
  /** 这条消息是否 @ 了我 */
  mentioned: boolean
  /** 当前登录用户 id */
  selfId: string
  /** 消息发送者 id */
  senderId: string
  /** 是否单聊（mentionOnly 下单聊始终提醒） */
  isDirect: boolean
  /** 当前用户全局通知设置 */
  settings: UserNotificationSettings
  /** 判定时刻，默认当前时间；单测可注入 */
  now?: Date | number
}

/**
 * 结合全局设置判定这条消息是否提醒。
 *
 * 顺序固定：
 * 1. 自己发的不提醒；
 * 2. 免打扰窗口内，非 @ 全部抑制，@ 受 `dndAllowMentions` 控制；
 * 3. @ 我 → 提醒（静音也穿透）；
 * 4. 会话静音 → 不提醒；
 * 5. `mentionOnly` 时群聊不提醒、单聊提醒；
 * 6. 其余提醒。
 */
export function shouldNotifyWithSettings(input: NotifyDecisionWithSettingsInput): boolean {
  if (input.selfId !== '' && input.senderId === input.selfId) return false

  const nowDate =
    input.now === undefined
      ? new Date()
      : input.now instanceof Date
        ? input.now
        : new Date(input.now)
  const dnd =
    input.settings.dndEnabled &&
    inDndWindow(nowDate, input.settings.dndStart, input.settings.dndEnd)
  if (dnd && !(input.mentioned && input.settings.dndAllowMentions)) return false

  if (input.mentioned) return true
  if (input.muted) return false
  if (input.settings.mentionOnly) return input.isDirect
  return true
}

/** 是否弹桌面通知（只看用户开关，最终是否提醒由 shouldNotifyWithSettings 决定） */
export function shouldShowDesktop(settings: UserNotificationSettings): boolean {
  return settings.desktopEnabled
}

/** 是否播放提示音：必须同时满足「要提醒」与「提示音开启」 */
export function shouldPlaySound(notify: boolean, settings: UserNotificationSettings): boolean {
  return notify && settings.soundEnabled
}

export interface NotificationBodyInput {
  senderName: string
  text: string
  previewEnabled: boolean
}

/**
 * 通知正文。关闭预览后使用统一文案，任何消息内容都不得出现在通知里。
 */
export function notificationBody(input: NotificationBodyInput): string {
  if (input.previewEnabled === false) return '你收到一条新消息'
  const name = input.senderName.trim()
  return name === '' ? input.text : `${name}：${input.text}`
}
