import { test, expect, vi } from 'vitest'
import { api, ApiError } from './api.ts'

test('非 2xx 抛出 ApiError 并带上状态码', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: '未登录' }), { status: 401 })))
  await expect(api.get('/api/auth/me')).rejects.toBeInstanceOf(ApiError)
  await expect(api.get('/api/auth/me')).rejects.toMatchObject({ status: 401 })
})

test('请求默认带上 credentials: include', async () => {
  // 给 spy 标上请求签名，否则 mock.calls 元组为空，取不到第 2 个参数
  const spy = vi.fn(async (_path: string, _init?: RequestInit) => new Response('{}', { status: 200 }))
  vi.stubGlobal('fetch', spy)
  await api.get('/api/auth/me')
  expect(spy.mock.calls[0]?.[1]).toMatchObject({ credentials: 'include' })
})
