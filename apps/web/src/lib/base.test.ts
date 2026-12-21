import { test, expect } from 'vitest'
import { BASE, withBase, wsUrl } from './base.ts'

/** 单测里用注入的 base，避免依赖构建期的 import.meta.env.BASE_URL */
const SUB = '/im/'

test('默认构建（不传 IM_WEB_BASE）的 BASE 是根路径', () => {
  // vitest 用 vite.config.ts 的 base（默认 '/'），保证本地开发行为不变
  expect(BASE).toBe('/')
  expect(withBase('/api/x')).toBe('/api/x')
  expect(withBase('api/x')).toBe('/api/x')
})

test('子路径：不带开头斜杠的路径', () => {
  expect(withBase('api/x', SUB)).toBe('/im/api/x')
})

test('子路径：带开头斜杠的路径', () => {
  expect(withBase('/api/x', SUB)).toBe('/im/api/x')
})

test('根路径部署：补斜杠但不加前缀', () => {
  expect(withBase('/api/x', '/')).toBe('/api/x')
  expect(withBase('api/x', '/')).toBe('/api/x')
})

test('外部绝对地址原样返回', () => {
  expect(withBase('https://x.com/api', SUB)).toBe('https://x.com/api')
  expect(withBase('http://x.com/api?q=1', SUB)).toBe('http://x.com/api?q=1')
  expect(withBase('blob:https://x.com/1234-5678', SUB)).toBe('blob:https://x.com/1234-5678')
  expect(withBase('data:image/png;base64,AAAA', SUB)).toBe('data:image/png;base64,AAAA')
  // 协议相对地址同样是外部地址
  expect(withBase('//cdn.x.com/a.js', SUB)).toBe('//cdn.x.com/a.js')
})

test('幂等：已带前缀不重复拼接', () => {
  expect(withBase(withBase('api/x', SUB), SUB)).toBe('/im/api/x')
  expect(withBase('/im/api/x', SUB)).toBe('/im/api/x')
  expect(withBase('im/api/x', SUB)).toBe('/im/api/x')
})

test('查询串与锚点原样保留', () => {
  expect(withBase('api/x?a=1', SUB)).toBe('/im/api/x?a=1')
  expect(withBase('/api/x?a=1&b=2#frag', SUB)).toBe('/im/api/x?a=1&b=2#frag')
})

test('wsUrl：子路径部署拼成 wss://host/im/ws', () => {
  expect(wsUrl('ai.xzrobot.com', 'https:', SUB)).toBe('wss://ai.xzrobot.com/im/ws')
})

test('wsUrl：根路径部署保持 /ws，且 http 用 ws', () => {
  expect(wsUrl('127.0.0.1:5174', 'http:', '/')).toBe('ws://127.0.0.1:5174/ws')
})
