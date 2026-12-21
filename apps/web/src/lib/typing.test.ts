import { test, expect } from 'vitest'
import { TYPING_THROTTLE_MS, isTypingActive, shouldSendTyping } from './typing.ts'

/** 输入状态发送侧的节流：与展示侧的 3 秒有效期是同一个时间尺度 */

test('输入框为空或只有空白时不发送 typing', () => {
  expect(shouldSendTyping({ lastSentAt: null, now: 1000, hasText: false })).toBe(false)
})

test('本轮第一次有内容就发送', () => {
  expect(shouldSendTyping({ lastSentAt: null, now: 1000, hasText: true })).toBe(true)
})

test('3 秒内重复输入只发一次', () => {
  expect(
    shouldSendTyping({ lastSentAt: 1000, now: 1000 + TYPING_THROTTLE_MS - 1, hasText: true })
  ).toBe(false)
})

test('正好满 3 秒可以再发', () => {
  expect(
    shouldSendTyping({ lastSentAt: 1000, now: 1000 + TYPING_THROTTLE_MS, hasText: true })
  ).toBe(true)
})

test('清空输入后即使过了窗口也不发', () => {
  expect(shouldSendTyping({ lastSentAt: 1000, now: 9000, hasText: false })).toBe(false)
})

test('typing 展示只在有效期内', () => {
  expect(isTypingActive(3000, 2999)).toBe(true)
  expect(isTypingActive(3000, 3000)).toBe(false)
})
