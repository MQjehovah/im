import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { apiUrl, normalizeAppUrl } = require('../dist/base-url.js')

test('normalizeAppUrl：保留 /im 子路径并补结尾斜杠', () => {
  assert.equal(normalizeAppUrl('https://ai.xzrobot.com/im'), 'https://ai.xzrobot.com/im/')
  assert.equal(normalizeAppUrl('https://ai.xzrobot.com/im/'), 'https://ai.xzrobot.com/im/')
  assert.equal(normalizeAppUrl('  https://ai.xzrobot.com/im/  '), 'https://ai.xzrobot.com/im/')
  assert.equal(normalizeAppUrl('http://127.0.0.1:5174'), 'http://127.0.0.1:5174/')
})

test('normalizeAppUrl：非 http(s) 与非 URL 一律返回 null（退回默认地址）', () => {
  assert.equal(normalizeAppUrl(undefined), null)
  assert.equal(normalizeAppUrl(''), null)
  assert.equal(normalizeAppUrl('ftp://example.com'), null)
  assert.equal(normalizeAppUrl('not a url'), null)
})

test('apiUrl：子路径部署保留 /im，且不会像 new URL 那样丢掉 base 路径', () => {
  const base = 'https://ai.xzrobot.com/im/'
  assert.equal(
    apiUrl(base, 'api/auth/desktop-exchange'),
    'https://ai.xzrobot.com/im/api/auth/desktop-exchange'
  )
  // 反例：new URL 的绝对路径会吃掉 /im
  assert.equal(
    new URL('/api/auth/desktop-exchange', base).toString(),
    'https://ai.xzrobot.com/api/auth/desktop-exchange'
  )
})

test('apiUrl：前导斜杠、缺失结尾斜杠、根路径部署都能拼对', () => {
  assert.equal(apiUrl('https://ai.xzrobot.com/im/', '/api/auth/login'), 'https://ai.xzrobot.com/im/api/auth/login')
  assert.equal(apiUrl('https://ai.xzrobot.com/im', 'api/auth/login'), 'https://ai.xzrobot.com/im/api/auth/login')
  assert.equal(apiUrl('http://127.0.0.1:5174/', 'api/auth/login'), 'http://127.0.0.1:5174/api/auth/login')
})
