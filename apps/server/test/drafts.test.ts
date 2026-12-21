import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// 服务端草稿：跨端续写的最小契约。
// 只验证 HTTP 行为（写后能读、空串删除、非成员 404、超长 400），
// 真正的多端合并规则在前端 `lib/draftSync.ts` 里单测。

const baseEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv

interface DraftHarness {
  app: FastifyInstance
  repos: Repos
  users: { a: UserRow; b: UserRow; c: UserRow }
  sids: { a: string; b: string; c: string }
  conversationId: string
  dispose: () => Promise<void>
}

/** 三个用户 + 一条 A/B 单聊：C 是稳定的「非成员」 */
async function createHarness(): Promise<DraftHarness> {
  const repos = createFakeRepos()
  const a = await repos.users.upsertBySsoSub({
    ssoSub: 'A001',
    name: '员工甲',
    dept: '研发部',
    status: 'active',
    isAdmin: false
  })
  const b = await repos.users.upsertBySsoSub({
    ssoSub: 'B002',
    name: '员工乙',
    dept: '产品部',
    status: 'active',
    isAdmin: false
  })
  const c = await repos.users.upsertBySsoSub({
    ssoSub: 'C003',
    name: '员工丙',
    dept: '运营部',
    status: 'active',
    isAdmin: false
  })

  const app = buildApp({ config: loadConfig(baseEnv), repos })
  await app.ready()

  const ttlMs = 60 * 60 * 1000
  const sids = {
    a: await repos.sessions.create(a.id, ttlMs),
    b: await repos.sessions.create(b.id, ttlMs),
    c: await repos.sessions.create(c.id, ttlMs)
  }
  const conversation = await repos.conversations.createDirect(a.id, b.id)

  return {
    app,
    repos,
    users: { a, b, c },
    sids,
    conversationId: conversation.id,
    dispose: async () => {
      await app.close()
    }
  }
}

test('PUT 草稿后 GET 能取到同一份内容与更新时间', async () => {
  const h = await createHarness()
  try {
    const put = await h.app.inject({
      method: 'PUT',
      url: `/api/conversations/${h.conversationId}/draft`,
      cookies: { im_sid: h.sids.a },
      payload: { text: '写了一半的草稿' }
    })
    assert.equal(put.statusCode, 200)
    const saved = put.json() as { text: string; updatedAt: string | null }
    assert.equal(saved.text, '写了一半的草稿')
    assert.ok(saved.updatedAt !== null)

    const get = await h.app.inject({
      method: 'GET',
      url: `/api/conversations/${h.conversationId}/draft`,
      cookies: { im_sid: h.sids.a }
    })
    assert.equal(get.statusCode, 200)
    const loaded = get.json() as { text: string; updatedAt: string | null }
    assert.equal(loaded.text, '写了一半的草稿')
    assert.equal(loaded.updatedAt, saved.updatedAt, '未再次写入时 updatedAt 不变')
  } finally {
    await h.dispose()
  }
})

test('没有草稿时返回空文本与 null 时间', async () => {
  const h = await createHarness()
  try {
    const get = await h.app.inject({
      method: 'GET',
      url: `/api/conversations/${h.conversationId}/draft`,
      cookies: { im_sid: h.sids.a }
    })
    assert.equal(get.statusCode, 200)
    assert.deepEqual(get.json(), { text: '', updatedAt: null })
  } finally {
    await h.dispose()
  }
})

test('空串视为删除：行被清掉，GET 回到空草稿', async () => {
  const h = await createHarness()
  try {
    const put = await h.app.inject({
      method: 'PUT',
      url: `/api/conversations/${h.conversationId}/draft`,
      cookies: { im_sid: h.sids.a },
      payload: { text: '待清除' }
    })
    assert.equal(put.statusCode, 200)

    const cleared = await h.app.inject({
      method: 'PUT',
      url: `/api/conversations/${h.conversationId}/draft`,
      cookies: { im_sid: h.sids.a },
      payload: { text: '' }
    })
    assert.equal(cleared.statusCode, 200)
    assert.deepEqual(cleared.json(), { text: '', updatedAt: null })

    const row = await h.repos.drafts.find(h.users.a.id, h.conversationId)
    assert.equal(row, null, '空串必须真的删行，而不是留一条空文本')

    const get = await h.app.inject({
      method: 'GET',
      url: `/api/conversations/${h.conversationId}/draft`,
      cookies: { im_sid: h.sids.a }
    })
    assert.deepEqual(get.json(), { text: '', updatedAt: null })
  } finally {
    await h.dispose()
  }
})

test('草稿只属于本人：A 写的草稿 B 读不到', async () => {
  const h = await createHarness()
  try {
    await h.app.inject({
      method: 'PUT',
      url: `/api/conversations/${h.conversationId}/draft`,
      cookies: { im_sid: h.sids.a },
      payload: { text: 'A 的私货' }
    })

    const get = await h.app.inject({
      method: 'GET',
      url: `/api/conversations/${h.conversationId}/draft`,
      cookies: { im_sid: h.sids.b }
    })
    assert.equal(get.statusCode, 200)
    assert.deepEqual(get.json(), { text: '', updatedAt: null })
  } finally {
    await h.dispose()
  }
})

test('非成员读写草稿一律 404（畸形请求体也不能先返回 400）', async () => {
  const h = await createHarness()
  try {
    const get = await h.app.inject({
      method: 'GET',
      url: `/api/conversations/${h.conversationId}/draft`,
      cookies: { im_sid: h.sids.c }
    })
    assert.equal(get.statusCode, 404)

    const put = await h.app.inject({
      method: 'PUT',
      url: `/api/conversations/${h.conversationId}/draft`,
      cookies: { im_sid: h.sids.c },
      payload: { text: 123 }
    })
    assert.equal(put.statusCode, 404, '先判成员再校验 body')

    const row = await h.repos.drafts.find(h.users.c.id, h.conversationId)
    assert.equal(row, null)
  } finally {
    await h.dispose()
  }
})

test('超过 4000 字的草稿返回 400，且不落库', async () => {
  const h = await createHarness()
  try {
    const put = await h.app.inject({
      method: 'PUT',
      url: `/api/conversations/${h.conversationId}/draft`,
      cookies: { im_sid: h.sids.a },
      payload: { text: 'x'.repeat(4001) }
    })
    assert.equal(put.statusCode, 400)

    const row = await h.repos.drafts.find(h.users.a.id, h.conversationId)
    assert.equal(row, null)
  } finally {
    await h.dispose()
  }
})

test('正好 4000 字可以保存（边界不误杀）', async () => {
  const h = await createHarness()
  try {
    const text = 'x'.repeat(4000)
    const put = await h.app.inject({
      method: 'PUT',
      url: `/api/conversations/${h.conversationId}/draft`,
      cookies: { im_sid: h.sids.a },
      payload: { text }
    })
    assert.equal(put.statusCode, 200)
    assert.equal((put.json() as { text: string }).text.length, 4000)
  } finally {
    await h.dispose()
  }
})
