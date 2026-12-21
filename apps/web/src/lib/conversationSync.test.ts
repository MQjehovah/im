import { test, expect } from 'vitest'
import {
  applyConversationRemoved,
  applyConversationUpdated,
  isConversationSummary,
  type ConversationListItem
} from './conversationSync.ts'

/** 群成员变更后的会话列表更新：只改命中行、移除不留空洞 */

interface Row extends ConversationListItem {
  unread: number
}

function row(overrides: Partial<Row> & { id: string }): Row {
  return { name: `群-${overrides.id}`, type: 'group', memberCount: 3, unread: 0, ...overrides }
}

test('applyConversationUpdated：更新名字与人数，其余行保持原引用', () => {
  const first = row({ id: 'g1' })
  const second = row({ id: 'g2', name: '另一个群', memberCount: 8 })
  const list = [first, second]

  const next = applyConversationUpdated(list, {
    conversationId: 'g1',
    conversation: { name: '新群名', memberCount: 5, type: 'group' }
  })

  expect(next).not.toBe(list)
  expect(next[0]).toEqual({
    id: 'g1',
    name: '新群名',
    type: 'group',
    memberCount: 5,
    unread: 0
  })
  // 未命中的行原样保留（同一个对象引用）
  expect(next[1]).toBe(second)
  // 入参不被修改
  expect(first.name).toBe('群-g1')
  expect(first.memberCount).toBe(3)
})

test('applyConversationUpdated：目标不在列表里时返回同一个数组（调用方据此决定重拉）', () => {
  const list = [row({ id: 'g1' })]
  const next = applyConversationUpdated(list, {
    conversationId: 'g-unknown',
    conversation: { name: '被拉进的群', memberCount: 4, type: 'group' }
  })
  expect(next).toBe(list)
})

test('applyConversationUpdated：type 缺省时保留原值，不会被写成 undefined', () => {
  const next = applyConversationUpdated([row({ id: 'g1' })], {
    conversationId: 'g1',
    conversation: { name: '改名', memberCount: 2 }
  })
  expect(next[0]?.type).toBe('group')
})

test('applyConversationRemoved：移除目标且数组紧凑、不留空洞', () => {
  const list = [row({ id: 'g1' }), row({ id: 'g2' }), row({ id: 'g3' })]

  const next = applyConversationRemoved(list, 'g2')

  expect(next.map((item) => item.id)).toEqual(['g1', 'g3'])
  expect(next).toHaveLength(2)
  expect(Object.keys(next)).toEqual(['0', '1'])
  expect(list).toHaveLength(3)
})

test('applyConversationRemoved：目标不存在时列表内容不变', () => {
  const list = [row({ id: 'g1' })]
  expect(applyConversationRemoved(list, 'nope').map((item) => item.id)).toEqual(['g1'])
})

test('isConversationSummary：只接受 name 字符串 + 有限非负人数', () => {
  expect(isConversationSummary({ name: '群', memberCount: 3, type: 'group' })).toBe(true)
  expect(isConversationSummary({ name: '群', memberCount: 0 })).toBe(true)
  expect(isConversationSummary({ name: '群', memberCount: -1 })).toBe(false)
  expect(isConversationSummary({ name: '群', memberCount: Number.NaN })).toBe(false)
  expect(isConversationSummary({ name: 1, memberCount: 3 })).toBe(false)
  expect(isConversationSummary({ memberCount: 3 })).toBe(false)
  expect(isConversationSummary(null)).toBe(false)
  expect(isConversationSummary('群')).toBe(false)
})
