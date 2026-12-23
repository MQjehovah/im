import { test, expect } from 'vitest'
import { pwaManifest, registerSwCondition } from './pwa.ts'

test('根路径部署：start_url / scope 都是 /，图标在 /icons 下', () => {
  const manifest = pwaManifest('/')
  expect(manifest.name).toBe('Rosiwit Talk')
  expect(manifest.short_name).toBe('Rosiwit Talk')
  expect(manifest.start_url).toBe('/')
  expect(manifest.scope).toBe('/')
  expect(manifest.display).toBe('standalone')
  expect(manifest.icons.map((icon) => icon.src)).toEqual([
    '/icons/icon-192.png',
    '/icons/icon-512.png'
  ])
})

test('子路径部署：start_url / scope / 图标都带 /im/', () => {
  const manifest = pwaManifest('/im/')
  expect(manifest.start_url).toBe('/im/')
  expect(manifest.scope).toBe('/im/')
  expect(manifest.icons.map((icon) => icon.src)).toEqual([
    '/im/icons/icon-192.png',
    '/im/icons/icon-512.png'
  ])
})

test('基路径容错：不传结尾斜杠也按子路径处理', () => {
  expect(pwaManifest('/im').start_url).toBe('/im/')
  expect(pwaManifest('im').scope).toBe('/im/')
})

test('Service Worker 只在生产 + HTTPS 下注册', () => {
  expect(registerSwCondition({ prod: true, protocol: 'https:' })).toBe(true)
  expect(registerSwCondition({ prod: false, protocol: 'https:' })).toBe(false)
  expect(registerSwCondition({ prod: true, protocol: 'http:' })).toBe(false)
  expect(registerSwCondition({ prod: false, protocol: 'http:' })).toBe(false)
})
