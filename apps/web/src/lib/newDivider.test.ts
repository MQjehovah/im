import { test, expect } from 'vitest'
import { newDividerSeq } from './newDivider.ts'

/** 「以下是新消息」：插在 lastReadSeq 之后第一条的上方 */

test('有未读时锚点 = lastReadSeq + 1', () => {
  expect(newDividerSeq({ lastReadSeq: 12, lastSeq: 18 })).toBe(13)
})

test('没有未读时不插线', () => {
  expect(newDividerSeq({ lastReadSeq: 18, lastSeq: 18 })).toBeNull()
  // lastSeq 比已读还小（数据回退）也不插
  expect(newDividerSeq({ lastReadSeq: 20, lastSeq: 18 })).toBeNull()
})

test('从来没读过（lastReadSeq=0）不插线，避免贴在时间线最顶上', () => {
  expect(newDividerSeq({ lastReadSeq: 0, lastSeq: 5 })).toBeNull()
})

test('脏数据（非数字/负数）按不需要处理', () => {
  expect(newDividerSeq({ lastReadSeq: Number.NaN, lastSeq: 5 })).toBeNull()
  expect(newDividerSeq({ lastReadSeq: -3, lastSeq: 5 })).toBeNull()
  expect(newDividerSeq({ lastReadSeq: 2, lastSeq: Number.NaN })).toBeNull()
})

test('小数 seq 向下取整，不会算出小数锚点', () => {
  expect(newDividerSeq({ lastReadSeq: 2.9, lastSeq: 8.4 })).toBe(3)
})
