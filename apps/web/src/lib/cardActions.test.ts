import { test, expect } from 'vitest'
import { resolveCardAction, safeCard } from './card.ts'
import type { CardAction } from './content.ts'

// 卡片动作的纯函数：按钮点下去是打开链接还是回调业务系统，
// 以及「回调地址缺失」时按钮必须禁用。任何输入都不能抛异常。

function action(overrides: Partial<CardAction>): CardAction {
  return { id: 'a1', label: '查看', kind: 'url', url: 'https://biz.example.com/x', ...overrides }
}

test('resolveCardAction：http(s) 链接返回 url 模式', () => {
  expect(resolveCardAction(action({ url: 'https://biz.example.com/x' }), {})).toEqual({
    mode: 'url',
    url: 'https://biz.example.com/x'
  })
  expect(resolveCardAction(action({ url: 'http://10.0.0.5:8080/x' }), {})).toEqual({
    mode: 'url',
    url: 'http://10.0.0.5:8080/x'
  })
})

test('resolveCardAction：非法链接不打开，按钮禁用', () => {
  for (const url of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', '']) {
    const result = resolveCardAction(action({ url }), {})
    expect(result.mode).toBe('callback')
    expect(result).toHaveProperty('disabled')
  }
})

test('resolveCardAction：callback 动作需要卡片配置 callbackUrl', () => {
  const callback = action({ kind: 'callback', url: undefined })

  expect(resolveCardAction(callback, { callbackUrl: 'https://biz.example.com/hook' })).toEqual({
    mode: 'callback'
  })
  expect(resolveCardAction(callback, {})).toEqual({
    mode: 'callback',
    disabled: '该卡片未配置回调地址'
  })
  // 配置了非法地址同样按「未配置」处理
  expect(resolveCardAction(callback, { callbackUrl: 'javascript:alert(1)' })).toEqual({
    mode: 'callback',
    disabled: '该卡片未配置回调地址'
  })
})

test('safeCard 保留合法 callbackUrl，丢弃 javascript: 与超长地址', () => {
  expect(safeCard({ title: 't', callbackUrl: 'https://biz.example.com/hook' })?.callbackUrl).toBe(
    'https://biz.example.com/hook'
  )
  expect(safeCard({ title: 't', callbackUrl: 'javascript:alert(1)' })?.callbackUrl).toBeUndefined()
  expect(
    safeCard({ title: 't', callbackUrl: `https://biz.example.com/${'a'.repeat(500)}` })
      ?.callbackUrl
  ).toBeUndefined()
})

test('safeCard 只渲染已知 kind，并丢弃重复 id 与非法 url', () => {
  const card = safeCard({
    title: 't',
    actions: [
      { id: 'ok', label: '打开', kind: 'url', url: 'https://e.com' },
      { id: 'ok', label: '重复', kind: 'url', url: 'https://e.com/2' },
      { id: 'bad', label: '脚本', kind: 'url', url: 'javascript:alert(1)' },
      { id: 'unknown', label: '未知', kind: 'approve' },
      { id: 'cb', label: '审批', kind: 'callback', payload: { id: 1 } }
    ]
  })

  expect(card?.actions).toEqual([
    { id: 'ok', label: '打开', kind: 'url', url: 'https://e.com' },
    { id: 'cb', label: '审批', kind: 'callback', payload: { id: 1 } }
  ])
})
