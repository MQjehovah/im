import { test, expect } from 'vitest'
import { resolveDraft } from './draftSync.ts'

/**
 * 多端草稿合并：整份选新，不做逐字 merge。
 * 关键安全线：本地正在输入时，不能被一次迟到的 GET 覆盖。
 */

test('本地从未输入过：用服务端草稿回填', () => {
  expect(
    resolveDraft({
      local: '',
      localUpdatedAt: null,
      server: '手机上的草稿',
      serverUpdatedAt: 1000
    })
  ).toEqual({ text: '手机上的草稿', updatedAt: 1000, from: 'server' })
})

test('服务端没有草稿且本地也没输入：保持空', () => {
  expect(
    resolveDraft({ local: '', localUpdatedAt: null, server: '', serverUpdatedAt: null })
  ).toEqual({ text: '', updatedAt: null, from: 'local' })
})

test('本地比服务端新：保留本地，不被覆盖', () => {
  expect(
    resolveDraft({
      local: '电脑上刚打的',
      localUpdatedAt: 2000,
      server: '手机上更早的',
      serverUpdatedAt: 1000
    })
  ).toEqual({ text: '电脑上刚打的', updatedAt: 2000, from: 'local' })
})

test('服务端严格更新：用服务端覆盖本地', () => {
  expect(
    resolveDraft({
      local: '本地旧内容',
      localUpdatedAt: 1000,
      server: '另一端的新内容',
      serverUpdatedAt: 2000
    })
  ).toEqual({ text: '另一端的新内容', updatedAt: 2000, from: 'server' })
})

test('时间相同保留本地（只有服务端“比它新”才覆盖）', () => {
  expect(
    resolveDraft({
      local: '本地',
      localUpdatedAt: 1000,
      server: '服务端',
      serverUpdatedAt: 1000
    })
  ).toEqual({ text: '本地', updatedAt: 1000, from: 'local' })
})

test('本地有未同步内容而服务端没有草稿：保留本地', () => {
  expect(
    resolveDraft({
      local: '还没写上去',
      localUpdatedAt: 3000,
      server: '',
      serverUpdatedAt: null
    })
  ).toEqual({ text: '还没写上去', updatedAt: 3000, from: 'local' })
})
