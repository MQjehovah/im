import { test, expect } from 'vitest'
import {
  SYSTEM_MESSAGE_FALLBACK,
  SYSTEM_MESSAGE_TYPE,
  isSystemMessage,
  systemMessageText
} from './systemMessage.ts'

/** 系统消息渲染：正文提取与「不是普通气泡」的判定 */

test('systemMessageText：取 content.text 并去掉首尾空白', () => {
  expect(systemMessageText({ text: '群主甲 创建了群聊' })).toBe('群主甲 创建了群聊')
  expect(systemMessageText({ text: '  群名已改为「新名字」  ' })).toBe(
    '群名已改为「新名字」'
  )
})

test('systemMessageText：形状不对或空白时回落到占位文案', () => {
  expect(systemMessageText({ text: '   ' })).toBe(SYSTEM_MESSAGE_FALLBACK)
  expect(systemMessageText({ text: 42 })).toBe(SYSTEM_MESSAGE_FALLBACK)
  expect(systemMessageText({})).toBe(SYSTEM_MESSAGE_FALLBACK)
  expect(systemMessageText(null)).toBe(SYSTEM_MESSAGE_FALLBACK)
  expect(systemMessageText('群主甲 创建了群聊')).toBe(SYSTEM_MESSAGE_FALLBACK)
})

test('isSystemMessage：只有 type=system 的消息走居中系统提示', () => {
  expect(isSystemMessage({ type: SYSTEM_MESSAGE_TYPE })).toBe(true)
  expect(isSystemMessage({ type: 'text' })).toBe(false)
  expect(isSystemMessage({ type: 'revoked-placeholder' })).toBe(false)
  expect(isSystemMessage({})).toBe(false)
  expect(isSystemMessage(null)).toBe(false)
})
