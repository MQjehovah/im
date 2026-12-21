import { test, expect } from 'vitest'
import {
  muteLabel,
  shouldNotify,
  sortConversations,
  type SortableConversation
} from './conversationPrefs.ts'

/** 会话偏好纯函数：排序链、免打扰文案、通知判定 */

const NOW = Date.parse('2026-12-02T10:00:00.000Z')
const HOUR = 60 * 60 * 1000

function row(overrides: Partial<SortableConversation> & { id: string }): SortableConversation {
  return {
    pinned: false,
    pinnedAt: null,
    hasMention: false,
    unread: 0,
    markedAt: null,
    lastActivity: '2026-12-02T09:00:00.000Z',
    ...overrides
  }
}

test('排序：置顶在前，多个置顶按置顶时间倒序', () => {
  const list = [
    row({ id: 'normal-new', lastActivity: '2026-12-02T09:50:00.000Z' }),
    row({
      id: 'pinned-old',
      pinned: true,
      pinnedAt: '2026-12-01T09:00:00.000Z',
      lastActivity: '2026-12-01T09:00:00.000Z'
    }),
    row({
      id: 'pinned-new',
      pinned: true,
      pinnedAt: '2026-12-02T08:00:00.000Z',
      lastActivity: '2026-12-01T08:00:00.000Z'
    })
  ]
  expect(sortConversations(list).map((item) => item.id)).toEqual([
    'pinned-new',
    'pinned-old',
    'normal-new'
  ])
})

test('排序：置顶之后依次是 @、未读、最近消息时间', () => {
  const list = [
    row({ id: 'read', lastActivity: '2026-12-02T09:59:00.000Z' }),
    row({ id: 'unread-old', unread: 3, lastActivity: '2026-12-01T09:00:00.000Z' }),
    row({ id: 'unread-new', unread: 1, lastActivity: '2026-12-02T09:00:00.000Z' }),
    row({
      id: 'mention-read',
      hasMention: true,
      lastActivity: '2026-11-30T09:00:00.000Z'
    })
  ]
  expect(sortConversations(list).map((item) => item.id)).toEqual([
    'mention-read',
    'unread-new',
    'unread-old',
    'read'
  ])
})

test('排序：手动标记未读也算未读层级', () => {
  const list = [
    row({ id: 'plain', lastActivity: '2026-12-02T09:59:00.000Z' }),
    row({ id: 'marked', markedAt: '2026-12-02T09:30:00.000Z' })
  ]
  expect(sortConversations(list).map((item) => item.id)).toEqual(['marked', 'plain'])
})

test('排序不修改传入数组', () => {
  const list = [row({ id: 'a' }), row({ id: 'b', pinned: true, pinnedAt: '2026-12-02T09:00:00.000Z' })]
  const snapshot = list.map((item) => item.id)
  sortConversations(list)
  expect(list.map((item) => item.id)).toEqual(snapshot)
})

test('muteLabel：没有静音 / 已过期返回 null', () => {
  expect(muteLabel(null, NOW)).toBeNull()
  expect(muteLabel(undefined, NOW)).toBeNull()
  expect(muteLabel(new Date(NOW - 1).toISOString(), NOW)).toBeNull()
})

test('muteLabel：1 小时 / 8 小时显示剩余时长', () => {
  expect(muteLabel(new Date(NOW + HOUR).toISOString(), NOW)).toBe('免打扰 1 小时')
  expect(muteLabel(new Date(NOW + 8 * HOUR).toISOString(), NOW)).toBe('免打扰 8 小时')
  // 剩 1 分钟也向上取整成 1 小时，不显示「0 小时」
  expect(muteLabel(new Date(NOW + 60_000).toISOString(), NOW)).toBe('免打扰 1 小时')
})

test('muteLabel：永久静音显示「已静音」', () => {
  const hundredYears = 100 * 365.25 * 24 * HOUR
  expect(muteLabel(new Date(NOW + hundredYears).toISOString(), NOW)).toBe('已静音')
})

test('shouldNotify：自己发的不提醒', () => {
  expect(
    shouldNotify({ muted: false, mentioned: false, selfId: 'me', senderId: 'me' })
  ).toBe(false)
  expect(
    shouldNotify({ muted: false, mentioned: true, selfId: 'me', senderId: 'me' })
  ).toBe(false)
})

test('shouldNotify：被 @ 时即使静音也提醒', () => {
  expect(
    shouldNotify({ muted: true, mentioned: true, selfId: 'me', senderId: 'other' })
  ).toBe(true)
})

test('shouldNotify：普通消息按静音开关决定', () => {
  expect(
    shouldNotify({ muted: false, mentioned: false, selfId: 'me', senderId: 'other' })
  ).toBe(true)
  expect(
    shouldNotify({ muted: true, mentioned: false, selfId: 'me', senderId: 'other' })
  ).toBe(false)
})
