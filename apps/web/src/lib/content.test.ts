import { test, expect } from 'vitest'
import { contentText, isMentioned, parseMentions, truncatePreview, type MessageContent } from './content.ts'

// content 扩展的前端纯函数：占位解析、引用预览截断、@ 高亮判定。
// 服务端返回的 mentions 已按成员过滤，前端只负责读，不重新推导。

test('parseMentions 本期是占位：不从正文里猜名字', () => {
  expect(parseMentions('@员工乙 看一下', ['user-b'])).toEqual([])
  expect(parseMentions('', [])).toEqual([])
})

test('truncatePreview 按字符截断，正好等于上限时不加省略号', () => {
  expect(truncatePreview('短文本', 60)).toBe('短文本')
  expect(truncatePreview('a'.repeat(60), 60)).toBe('a'.repeat(60))
  expect(truncatePreview('a'.repeat(61), 60)).toBe(`${'a'.repeat(60)}…`)
})

test('truncatePreview 不会把 emoji 劈成半个', () => {
  expect(truncatePreview('😀'.repeat(61), 60)).toBe(`${'😀'.repeat(60)}…`)
})

test('truncatePreview 对非法上限返回空串', () => {
  expect(truncatePreview('abc', 0)).toBe('')
  expect(truncatePreview('abc', Number.NaN)).toBe('')
})

test('isMentioned 只认 userId，未提供 mentions 时为 false', () => {
  const content: MessageContent = { text: '@员工乙 看一下', mentions: ['user-b'] }
  expect(isMentioned(content, 'user-b')).toBe(true)
  expect(isMentioned(content, 'user-c')).toBe(false)
  expect(isMentioned(content, '')).toBe(false)
  expect(isMentioned({ text: '普通消息' }, 'user-b')).toBe(false)
})

test('MessageContent 兼容旧消息：只有 text 也是合法形状', () => {
  const legacy: MessageContent = { text: '老消息' }
  expect(legacy.mentions).toBeUndefined()
  expect(isMentioned(legacy, 'anyone')).toBe(false)
})

test('contentText 对卡片/附件等缺失 text 的消息返回空串而不是抛错', () => {
  expect(contentText({ text: '正文' })).toBe('正文')
  expect(contentText({ card: { title: '会议邀请' } } as unknown as MessageContent)).toBe('')
  expect(contentText(undefined)).toBe('')
  expect(contentText(null)).toBe('')
  expect(contentText({ text: 123 } as unknown as MessageContent)).toBe('')
})
