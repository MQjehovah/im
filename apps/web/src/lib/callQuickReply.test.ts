import { test, expect } from 'vitest'
import {
  QUICK_REPLIES,
  canQuickReply,
  defaultQuickReplyText,
  pickDraftForChat
} from './callQuickReply.ts'

// 未接通话快捷回复纯函数：预设文案、可回复条件与草稿覆盖规则。

test('quick replies include three presets with non empty text', () => {
  expect(QUICK_REPLIES).toHaveLength(3)
  for (const preset of QUICK_REPLIES) {
    expect(preset.id.trim()).not.toBe('')
    expect(preset.label.trim()).not.toBe('')
    expect(preset.text.trim()).not.toBe('')
  }
  expect(QUICK_REPLIES.map((preset) => preset.id)).toEqual(['later', 'callback', 'busy'])
})

test('default quick reply is first preset text', () => {
  expect(defaultQuickReplyText()).toBe(QUICK_REPLIES[0]?.text)
  expect(defaultQuickReplyText()).toBe('刚在忙，没接到电话，稍后联系你。')
})

test('canQuickReply only allows direct calls with conversation', () => {
  expect(canQuickReply({ kind: 'direct', conversationId: 'c-1' })).toBe(true)
  expect(canQuickReply({ kind: 'meeting', conversationId: 'c-1' })).toBe(false)
  expect(canQuickReply({ kind: 'direct', conversationId: null })).toBe(false)
  expect(canQuickReply({ kind: 'direct', conversationId: '' })).toBe(false)
})

test('pickDraftForChat preserves existing draft and fills only when empty', () => {
  expect(pickDraftForChat({ existingDraft: '  我的草稿 ', presetText: '预设文案' })).toEqual({
    apply: false,
    text: '  我的草稿 '
  })
  expect(pickDraftForChat({ existingDraft: '', presetText: '预设文案' })).toEqual({
    apply: true,
    text: '预设文案'
  })
  expect(pickDraftForChat({ existingDraft: '   \n\t ', presetText: '预设文案' })).toEqual({
    apply: true,
    text: '预设文案'
  })
})
