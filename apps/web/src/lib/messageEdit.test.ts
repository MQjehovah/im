import { test, expect } from 'vitest'
import { EDIT_WINDOW_MS, canEditMessage, editedLabel } from './messageEdit.ts'
import type { EditableMessageInput } from './messageEdit.ts'

// 消息编辑的前端纯函数：可编辑判定（本人 / 文本 / 未撤回 / 已落库 / 5 分钟内）与已编辑标签。

const BASE: EditableMessageInput = {
  senderId: 'u1',
  selfId: 'u1',
  type: 'text',
  createdAt: '2026-12-22T10:00:00.000Z',
  revokedAt: null,
  status: 'sent',
  now: Date.parse('2026-12-22T10:03:00.000Z')
}

test('canEditMessage allows own recent sent text message', () => {
  expect(EDIT_WINDOW_MS).toBe(5 * 60 * 1000)
  expect(canEditMessage(BASE)).toBe(true)
  // status 缺省视为已落库
  expect(canEditMessage({ ...BASE, status: undefined })).toBe(true)
  // 恰好 5 分钟边界仍可编辑
  expect(canEditMessage({ ...BASE, now: Date.parse('2026-12-22T10:05:00.000Z') })).toBe(true)
  // now 可以传 Date
  expect(canEditMessage({ ...BASE, now: new Date('2026-12-22T10:02:00.000Z') })).toBe(true)
  // 允许时钟偏差：createdAt 在未来但在窗口内
  expect(canEditMessage({ ...BASE, now: Date.parse('2026-12-22T09:59:00.000Z') })).toBe(true)
})

test('rejects other sender attachment type revoked expired or unsent message', () => {
  expect(canEditMessage({ ...BASE, senderId: 'u2' })).toBe(false)
  expect(canEditMessage({ ...BASE, senderId: '', selfId: '' })).toBe(false)
  expect(canEditMessage({ ...BASE, type: 'image' })).toBe(false)
  expect(canEditMessage({ ...BASE, type: 'card' })).toBe(false)
  expect(canEditMessage({ ...BASE, revokedAt: '2026-12-22T10:01:00.000Z' })).toBe(false)
  expect(canEditMessage({ ...BASE, now: Date.parse('2026-12-22T10:05:00.001Z') })).toBe(false)
  expect(canEditMessage({ ...BASE, status: 'sending' })).toBe(false)
  expect(canEditMessage({ ...BASE, status: 'failed' })).toBe(false)
  expect(canEditMessage({ ...BASE, createdAt: 'not-a-date' })).toBe(false)
})

test('editedLabel hidden when revoked', () => {
  expect(editedLabel('2026-12-22T10:02:00.000Z')).toBe('已编辑')
  expect(editedLabel('2026-12-22T10:02:00.000Z', null)).toBe('已编辑')
  expect(editedLabel('2026-12-22T10:02:00.000Z', '2026-12-22T10:03:00.000Z')).toBeNull()
  expect(editedLabel(null)).toBeNull()
  expect(editedLabel(undefined)).toBeNull()
  expect(editedLabel('')).toBeNull()
})
