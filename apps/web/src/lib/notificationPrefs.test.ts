import { test, expect } from 'vitest'
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  inDndWindow,
  normalizeNotificationSettings,
  notificationBody,
  shouldNotifyWithSettings,
  shouldPlaySound,
  shouldShowDesktop,
  type UserNotificationSettings
} from './notificationPrefs.ts'

/** 通知偏好纯函数：免打扰窗口、通知判定、预览文案与提示音开关 */

// DND 窗口相关时间均用本地时间构造，避免受运行环境时区影响
const at = (hour: number, minute: number): Date => new Date(2026, 11, 21, hour, minute)

function settings(overrides: Partial<UserNotificationSettings> = {}): UserNotificationSettings {
  return { ...DEFAULT_NOTIFICATION_SETTINGS, ...overrides }
}

test('inDndWindow handles cross midnight and equal endpoints', () => {
  // 跨零点：22:00–08:00
  expect(inDndWindow(at(23, 30), '22:00', '08:00')).toBe(true)
  expect(inDndWindow(at(7, 59), '22:00', '08:00')).toBe(true)
  expect(inDndWindow(at(8, 0), '22:00', '08:00')).toBe(false)
  expect(inDndWindow(at(22, 0), '22:00', '08:00')).toBe(true)
  expect(inDndWindow(at(21, 59), '22:00', '08:00')).toBe(false)

  // 起止相同视为不生效，不能误判为全天免打扰
  expect(inDndWindow(at(8, 0), '08:00', '08:00')).toBe(false)
  expect(inDndWindow(at(12, 0), '08:00', '08:00')).toBe(false)
  expect(inDndWindow(at(3, 0), '08:00', '08:00')).toBe(false)

  // 同日窗口：09:00–18:00
  expect(inDndWindow(at(12, 0), '09:00', '18:00')).toBe(true)
  expect(inDndWindow(at(9, 0), '09:00', '18:00')).toBe(true)
  expect(inDndWindow(at(18, 0), '09:00', '18:00')).toBe(false)
  expect(inDndWindow(at(8, 59), '09:00', '18:00')).toBe(false)

  // 非法时间格式一律不生效
  expect(inDndWindow(at(23, 30), '25:00', '08:00')).toBe(false)
  expect(inDndWindow(at(23, 30), '22:00', '25:00')).toBe(false)
  expect(inDndWindow(at(23, 30), '8:00', '08:00')).toBe(false)
  expect(inDndWindow(at(23, 30), 'abc', '08:00')).toBe(false)
  expect(inDndWindow(at(23, 30), '', '')).toBe(false)
})

test('shouldNotifyWithSettings respects self system mute mention and mentionOnly', () => {
  const base = { muted: false, mentioned: false, selfId: 'me', senderId: 'other', isDirect: false }

  // 自己发的消息不提醒，即使 @ 了自己
  expect(shouldNotifyWithSettings({ ...base, senderId: 'me', settings: settings() })).toBe(false)
  expect(
    shouldNotifyWithSettings({ ...base, senderId: 'me', mentioned: true, settings: settings() })
  ).toBe(false)
  // 未登录（selfId 为空）不做自己消息判定
  expect(
    shouldNotifyWithSettings({ ...base, selfId: '', senderId: '', settings: settings() })
  ).toBe(true)

  // 静音群：普通消息不提醒，@ 我仍提醒
  expect(
    shouldNotifyWithSettings({ ...base, muted: true, settings: settings() })
  ).toBe(false)
  expect(
    shouldNotifyWithSettings({ ...base, muted: true, mentioned: true, settings: settings() })
  ).toBe(true)
  // 未静音群普通消息提醒
  expect(shouldNotifyWithSettings({ ...base, settings: settings() })).toBe(true)

  // mentionOnly=true：群聊仅 @ 提醒，单聊始终提醒
  const mentionOnly = settings({ mentionOnly: true })
  expect(
    shouldNotifyWithSettings({ ...base, isDirect: false, settings: mentionOnly })
  ).toBe(false)
  expect(
    shouldNotifyWithSettings({ ...base, isDirect: false, mentioned: true, settings: mentionOnly })
  ).toBe(true)
  expect(
    shouldNotifyWithSettings({ ...base, isDirect: true, settings: mentionOnly })
  ).toBe(true)
  // 静音单聊在 mentionOnly 下仍按静音规则不提醒
  expect(
    shouldNotifyWithSettings({ ...base, isDirect: true, muted: true, settings: mentionOnly })
  ).toBe(false)
})

test('DND suppresses non mentions and respects mention passthrough', () => {
  const base = {
    muted: false,
    mentioned: false,
    selfId: 'me',
    senderId: 'other',
    isDirect: false,
    now: at(23, 30)
  }

  // DND 窗口内普通消息被抑制（即使未静音、即使单聊）
  expect(
    shouldNotifyWithSettings({ ...base, settings: settings({ dndEnabled: true }) })
  ).toBe(false)
  expect(
    shouldNotifyWithSettings({ ...base, isDirect: true, settings: settings({ dndEnabled: true }) })
  ).toBe(false)
  // now 支持毫秒时间戳
  expect(
    shouldNotifyWithSettings({
      ...base,
      now: at(23, 30).getTime(),
      settings: settings({ dndEnabled: true })
    })
  ).toBe(false)

  // dndAllowMentions=true：@ 我穿透 DND（静音也穿透）
  expect(
    shouldNotifyWithSettings({
      ...base,
      mentioned: true,
      settings: settings({ dndEnabled: true, dndAllowMentions: true })
    })
  ).toBe(true)
  expect(
    shouldNotifyWithSettings({
      ...base,
      muted: true,
      mentioned: true,
      settings: settings({ dndEnabled: true, dndAllowMentions: true })
    })
  ).toBe(true)

  // dndAllowMentions=false：@ 我也被抑制
  expect(
    shouldNotifyWithSettings({
      ...base,
      mentioned: true,
      settings: settings({ dndEnabled: true, dndAllowMentions: false })
    })
  ).toBe(false)

  // 窗口外：@ 与普通消息按原规则
  expect(
    shouldNotifyWithSettings({
      ...base,
      now: at(12, 0),
      mentioned: true,
      settings: settings({ dndEnabled: true, dndAllowMentions: false })
    })
  ).toBe(true)
  expect(
    shouldNotifyWithSettings({
      ...base,
      now: at(12, 0),
      settings: settings({ dndEnabled: true, dndAllowMentions: false })
    })
  ).toBe(true)
  expect(
    shouldNotifyWithSettings({
      ...base,
      now: at(12, 0),
      muted: true,
      settings: settings({ dndEnabled: true })
    })
  ).toBe(false)

  // dndEnabled=false 时时间窗口无效
  expect(
    shouldNotifyWithSettings({
      ...base,
      settings: settings({ dndEnabled: false, dndStart: '00:00', dndEnd: '23:59' })
    })
  ).toBe(true)
})

test('notificationBody masks preview when disabled', () => {
  expect(notificationBody({ senderName: '张三', text: '你好', previewEnabled: false })).toBe(
    '你收到一条新消息'
  )
  expect(notificationBody({ senderName: '张三', text: '你好', previewEnabled: true })).toBe(
    '张三：你好'
  )
  expect(notificationBody({ senderName: '', text: '你好', previewEnabled: true })).toBe('你好')
  expect(notificationBody({ senderName: '   ', text: '你好', previewEnabled: true })).toBe('你好')
  expect(notificationBody({ senderName: ' 张三 ', text: '你好', previewEnabled: true })).toBe(
    '张三：你好'
  )
})

test('shouldPlaySound requires notify and enabled', () => {
  expect(shouldPlaySound(true, settings({ soundEnabled: true }))).toBe(true)
  expect(shouldPlaySound(false, settings({ soundEnabled: true }))).toBe(false)
  expect(shouldPlaySound(true, settings({ soundEnabled: false }))).toBe(false)
  expect(shouldPlaySound(false, settings({ soundEnabled: false }))).toBe(false)

  // 桌面通知开关独立读取 desktopEnabled
  expect(shouldShowDesktop(settings({ desktopEnabled: true }))).toBe(true)
  expect(shouldShowDesktop(settings({ desktopEnabled: false }))).toBe(false)
})

test('normalizeNotificationSettings merges defaults and drops bad values', () => {
  expect(DEFAULT_NOTIFICATION_SETTINGS).toEqual({
    desktopEnabled: true,
    soundEnabled: true,
    mentionOnly: false,
    previewEnabled: true,
    dndEnabled: false,
    dndStart: '22:00',
    dndEnd: '08:00',
    dndAllowMentions: true,
    updatedAt: null
  })

  const normalized = normalizeNotificationSettings({
    desktopEnabled: false,
    dndStart: 123
  } as unknown as Partial<UserNotificationSettings>)
  expect(normalized.desktopEnabled).toBe(false)
  expect(normalized.dndStart).toBe('22:00')
  expect(normalized.soundEnabled).toBe(true)
  expect(normalized.dndEnd).toBe('08:00')
  expect(normalized.updatedAt).toBeNull()

  // null / undefined 回退完整默认值
  expect(normalizeNotificationSettings(null)).toEqual(DEFAULT_NOTIFICATION_SETTINGS)
  expect(normalizeNotificationSettings(undefined)).toEqual(DEFAULT_NOTIFICATION_SETTINGS)
  expect(normalizeNotificationSettings({})).toEqual(DEFAULT_NOTIFICATION_SETTINGS)

  // 非布尔 / 非字符串字段被过滤；未知字段不泄漏
  const dirty = normalizeNotificationSettings({
    soundEnabled: 'yes',
    mentionOnly: 1,
    previewEnabled: null,
    dndEnabled: undefined,
    dndEnd: { time: '07:00' },
    updatedAt: 999,
    foo: true
  } as unknown as Partial<UserNotificationSettings>)
  expect(dirty).toEqual(DEFAULT_NOTIFICATION_SETTINGS)
  expect('foo' in dirty).toBe(false)

  // 合法字段保留
  const kept = normalizeNotificationSettings({
    mentionOnly: true,
    dndEnabled: true,
    dndStart: '21:30',
    dndEnd: '07:15',
    dndAllowMentions: false,
    previewEnabled: false,
    updatedAt: '2026-12-21T10:00:00.000Z'
  })
  expect(kept).toEqual({
    desktopEnabled: true,
    soundEnabled: true,
    mentionOnly: true,
    previewEnabled: false,
    dndEnabled: true,
    dndStart: '21:30',
    dndEnd: '07:15',
    dndAllowMentions: false,
    updatedAt: '2026-12-21T10:00:00.000Z'
  })
})
