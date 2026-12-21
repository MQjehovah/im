import { test, expect } from 'vitest'
import { getDraft, setDraft, type DraftMap } from './draft.ts'

/**
 * 草稿按会话隔离：切到别的会话不能把上一个人没打完的字带过去。
 * 纯函数，直接单测；界面只负责把结果存进 ref。
 */

test('空草稿返回空串', () => {
  expect(getDraft({}, 'a')).toBe('')
})

test('写入后能读回，且不改原对象', () => {
  const before: DraftMap = {}
  const after = setDraft(before, 'a', '你好')
  expect(getDraft(after, 'a')).toBe('你好')
  expect(before).toEqual({})
})

test('A 的草稿不会出现在 B', () => {
  const drafts = setDraft({}, 'a', '给 A 的')
  expect(getDraft(drafts, 'a')).toBe('给 A 的')
  expect(getDraft(drafts, 'b')).toBe('')
})

test('发送后（写空串）清掉该会话的草稿，不影响别的会话', () => {
  const drafts = setDraft(setDraft({}, 'a', '给 A 的'), 'b', '给 B 的')
  const cleared = setDraft(drafts, 'a', '')
  expect(getDraft(cleared, 'a')).toBe('')
  expect(getDraft(cleared, 'b')).toBe('给 B 的')
  // 清空时把 key 真正删掉，避免草稿表无限增长
  expect(Object.keys(cleared)).toEqual(['b'])
})

test('清空不存在的草稿是无操作', () => {
  const drafts = setDraft({}, 'a', 'x')
  expect(setDraft(drafts, 'b', '')).toEqual(drafts)
})
