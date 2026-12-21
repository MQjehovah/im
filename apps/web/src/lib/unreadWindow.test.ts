import { test, expect } from 'vitest'
import { advanceFrontier, initialUnreadPlan, remainingUnread } from './unreadWindow.ts'

// 未读窗口的前端纯函数：初始定位计划、已读前沿推进、剩余未读数。

test('initialUnreadPlan returns latest when unread fits one page', () => {
  expect(initialUnreadPlan({ unread: 5, lastReadSeq: 10, pageSize: 30 })).toEqual({
    mode: 'normal',
    afterSeq: null
  })
  expect(initialUnreadPlan({ unread: 0, lastReadSeq: 10, pageSize: 30 })).toEqual({
    mode: 'normal',
    afterSeq: null
  })
  expect(initialUnreadPlan({ unread: -1, lastReadSeq: 10, pageSize: 30 })).toEqual({
    mode: 'normal',
    afterSeq: null
  })
  expect(initialUnreadPlan({ unread: 30, lastReadSeq: 10, pageSize: 30 })).toEqual({
    mode: 'normal',
    afterSeq: null
  })
})

test('initialUnreadPlan starts at first unread when unread exceeds page', () => {
  expect(initialUnreadPlan({ unread: 31, lastReadSeq: 10, pageSize: 30 })).toEqual({
    mode: 'firstUnread',
    afterSeq: 10
  })
  expect(initialUnreadPlan({ unread: 40, lastReadSeq: 0, pageSize: 30 })).toEqual({
    mode: 'firstUnread',
    afterSeq: 0
  })
  // 负的 lastReadSeq 向下夹到 0；小数向下取整
  expect(initialUnreadPlan({ unread: 40, lastReadSeq: -5, pageSize: 30 })).toEqual({
    mode: 'firstUnread',
    afterSeq: 0
  })
  expect(initialUnreadPlan({ unread: 40, lastReadSeq: 12.9, pageSize: 30 })).toEqual({
    mode: 'firstUnread',
    afterSeq: 12
  })
})

test('advanceFrontier only crosses contiguous loaded seqs', () => {
  expect(advanceFrontier({ frontierSeq: 10, loadedSeqs: [11, 12, 14, 15] })).toBe(12)
  expect(advanceFrontier({ frontierSeq: 10, loadedSeqs: [11, 12, 13] })).toBe(13)
  expect(advanceFrontier({ frontierSeq: 10, loadedSeqs: [] })).toBe(10)
  // 重复与乱序不影响结果
  expect(advanceFrontier({ frontierSeq: 10, loadedSeqs: [15, 12, 11, 12, 14, 11] })).toBe(12)
  // 未加载的缺口之后即使有更大 seq 也不能越过
  expect(advanceFrontier({ frontierSeq: 0, loadedSeqs: [1, 3, 4] })).toBe(1)
  // frontier 之后的旧消息不触发推进
  expect(advanceFrontier({ frontierSeq: 10, loadedSeqs: [1, 2, 3, 10] })).toBe(10)
})

test('remainingUnread never negative', () => {
  expect(remainingUnread({ lastSeq: 10, frontierSeq: 10 })).toBe(0)
  expect(remainingUnread({ lastSeq: 10, frontierSeq: 3 })).toBe(7)
  expect(remainingUnread({ lastSeq: 10, frontierSeq: 15 })).toBe(0)
  expect(remainingUnread({ lastSeq: 0, frontierSeq: 0 })).toBe(0)
})
