import { test, expect } from 'vitest'
import { RECALL_WINDOW_MS, canRecall, recallLabel } from './recall.ts'

/**
 * 撤回入口的显示条件：只在本人的、未撤回的、5 分钟内的消息上出现。
 * 服务端还会再校验一遍，这里错了最多是多显示/少显示一个菜单项。
 */

const created = '2026-12-01T10:00:00.000Z'

function at(offsetMs: number): number {
  return new Date(created).getTime() + offsetMs
}

test('自己发的、窗口内的消息可以撤回', () => {
  expect(
    canRecall({ senderId: 'me', selfId: 'me', createdAt: created, now: at(60_000) })
  ).toBe(true)
})

test('正好到 5 分钟边界仍可撤回，多 1ms 就不行', () => {
  expect(
    canRecall({
      senderId: 'me',
      selfId: 'me',
      createdAt: created,
      now: at(RECALL_WINDOW_MS),
      windowMs: RECALL_WINDOW_MS
    })
  ).toBe(true)
  expect(
    canRecall({
      senderId: 'me',
      selfId: 'me',
      createdAt: created,
      now: at(RECALL_WINDOW_MS + 1),
      windowMs: RECALL_WINDOW_MS
    })
  ).toBe(false)
})

test('别人的消息不能撤回', () => {
  expect(
    canRecall({ senderId: 'other', selfId: 'me', createdAt: created, now: at(0) })
  ).toBe(false)
})

test('未登录（selfId 为空）一律不能撤回', () => {
  expect(canRecall({ senderId: 'me', selfId: '', createdAt: created, now: at(0) })).toBe(false)
})

test('非法时间按不能撤回处理', () => {
  expect(canRecall({ senderId: 'me', selfId: 'me', createdAt: '不是时间', now: at(0) })).toBe(false)
  expect(
    canRecall({ senderId: 'me', selfId: 'me', createdAt: created, now: Number.NaN })
  ).toBe(false)
})

test('创建时间在未来（时钟偏差）时仍可撤回', () => {
  expect(
    canRecall({ senderId: 'me', selfId: 'me', createdAt: created, now: at(-30_000) })
  ).toBe(true)
})

test('可以传入自定义窗口（例如把测试窗口缩短）', () => {
  expect(
    canRecall({
      senderId: 'me',
      selfId: 'me',
      createdAt: created,
      now: at(2_000),
      windowMs: 1_000
    })
  ).toBe(false)
  expect(
    canRecall({
      senderId: 'me',
      selfId: 'me',
      createdAt: created,
      now: new Date(at(500)),
      windowMs: 1_000
    })
  ).toBe(true)
})

test('撤回占位文案：自己用「你」，别人用姓名，缺名字回落到「对方」', () => {
  expect(recallLabel({ mine: true, senderName: '员工乙' })).toBe('你撤回了一条消息')
  expect(recallLabel({ mine: false, senderName: '员工乙' })).toBe('员工乙 撤回了一条消息')
  expect(recallLabel({ mine: false, senderName: '   ' })).toBe('对方撤回了一条消息')
  expect(recallLabel({ mine: false, senderName: null })).toBe('对方撤回了一条消息')
})
