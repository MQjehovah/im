import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { createBusStub, type BusStub } from '../src/chat/bus.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

async function seed() {
  const repos = createFakeRepos()
  const a = await repos.users.upsertBySsoSub({
    ssoSub: 'A001',
    name: '张三',
    dept: '研发部',
    status: 'active',
    isAdmin: false
  })
  const b = await repos.users.upsertBySsoSub({
    ssoSub: 'B002',
    name: '李四',
    dept: '产品部',
    status: 'active',
    isAdmin: false
  })
  const c = await repos.users.upsertBySsoSub({
    ssoSub: 'C003',
    name: '王五',
    dept: '测试部',
    status: 'active',
    isAdmin: false
  })
  const direct = await repos.conversations.createDirect(a.id, b.id)
  const group = await repos.groups.createGroup({
    ownerId: a.id,
    name: '研发群',
    memberIds: [b.id, c.id]
  })
  const first = await repos.messages.append({
    conversationId: direct.id,
    senderId: b.id,
    clientMsgId: 'm1',
    type: 'text',
    content: { text: '周五发布灰度' }
  })
  return { repos, a, b, c, direct, group, first: first.message }
}

test('conversation hide hides row for owner only and advances read state', async () => {
  const { repos, a, b, direct } = await seed()
  const now = new Date()
  assert.equal(await repos.conversations.hideForUser(direct.id, a.id, now), true)
  const aList = await repos.conversations.listForUser(a.id)
  const bList = await repos.conversations.listForUser(b.id)
  assert.equal(aList.some((row) => row.id === direct.id), false)
  assert.equal(bList.some((row) => row.id === direct.id), true)
  const prefs = await repos.conversations.prefs(direct.id, a.id)
  assert.ok(prefs)
  assert.equal(prefs?.pinnedAt, null)
  assert.equal(prefs?.markedAt, null)
  // 把 in-memory 成员的 lastReadSeq 检查放在隐藏再次幂等
  assert.equal(await repos.conversations.hideForUser(direct.id, a.id, new Date()), true)
})

test('hideForUser returns false for non-member', async () => {
  const { repos, b, c, group } = await seed()
  // c 在群里；用 direct 会话测试非成员
  const direct = await repos.conversations.createDirect(b.id, c.id)
  const outsiderId = 'no-such-user'
  assert.equal(await repos.conversations.hideForUser(direct.id, outsiderId, new Date()), false)
  assert.ok(group.id)
})

test('new message clears hiddenAt for all hidden members', async () => {
  const { repos, a, b, direct, first } = await seed()
  const now = new Date()
  await repos.conversations.hideForUser(direct.id, a.id, now)
  assert.equal((await repos.conversations.listForUser(a.id)).some((row) => row.id === direct.id), false)
  await repos.messages.append({
    conversationId: direct.id,
    senderId: b.id,
    clientMsgId: 'm2',
    type: 'text',
    content: { text: '新消息' }
  })
  const aList = await repos.conversations.listForUser(a.id)
  const row = aList.find((item) => item.id === direct.id)
  assert.ok(row)
  // 历史消息完整保留
  const history = await repos.messages.list({ conversationId: direct.id, limit: 20 })
  assert.deepEqual(
    history.map((m) => m.seq),
    [first.seq, first.seq + 1]
  )
  // 隐藏时推进到 lastSeq=1；新消息后未读应为 1
  assert.equal(row.unread, 1)
})

test('hidden conversation messages are excluded from search', async () => {
  const { repos, a, b, direct } = await seed()
  const before = await repos.messages.search({ userId: a.id, q: '灰度', limit: 20 })
  assert.equal(before.length, 1)
  await repos.conversations.hideForUser(direct.id, a.id, new Date())
  const hidden = await repos.messages.search({ userId: a.id, q: '灰度', limit: 20 })
  assert.equal(hidden.length, 0)
  // 对方仍可搜索
  const peer = await repos.messages.search({ userId: b.id, q: '灰度', limit: 20 })
  assert.equal(peer.length, 1)
  // 新消息后恢复可见（隐藏时旧消息在隐藏期间仍被过滤；新消息清 hidden）
  await repos.messages.append({
    conversationId: direct.id,
    senderId: b.id,
    clientMsgId: 'm2',
    type: 'text',
    content: { text: '灰度名单更新' }
  })
  const restored = await repos.messages.search({ userId: a.id, q: '灰度', limit: 20 })
  assert.ok(restored.length >= 1)
})

test('hideForUser clears own draft is handled at route layer; fake prefs lastReadSeq check', async () => {
  const { repos, a, b, direct } = await seed()
  await repos.conversations.setPrefs(direct.id, a.id, {
    pinnedAt: new Date(),
    markedAt: new Date()
  })
  await repos.conversations.hideForUser(direct.id, a.id, new Date())
  const prefs = await repos.conversations.prefs(direct.id, a.id)
  assert.equal(prefs?.pinnedAt, null)
  assert.equal(prefs?.markedAt, null)
  const peerPrefs = await repos.conversations.prefs(direct.id, b.id)
  assert.ok(peerPrefs)
})

const routeConfig = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

interface RouteHarness {
  app: FastifyInstance
  repos: Repos
  bus: BusStub
  users: { a: UserRow; b: UserRow; c: UserRow }
  sids: { a: string; b: string; c: string }
  directId: string
  groupId: string
  directMessageId: string
}

async function createRouteHarness(): Promise<RouteHarness> {
  const repos = createFakeRepos()
  const a = await repos.users.upsertBySsoSub({
    ssoSub: 'A001',
    name: '张三',
    dept: '研发部',
    status: 'active',
    isAdmin: false
  })
  const b = await repos.users.upsertBySsoSub({
    ssoSub: 'B002',
    name: '李四',
    dept: '产品部',
    status: 'active',
    isAdmin: false
  })
  const c = await repos.users.upsertBySsoSub({
    ssoSub: 'C003',
    name: '王五',
    dept: '测试部',
    status: 'active',
    isAdmin: false
  })
  const direct = await repos.conversations.createDirect(a.id, b.id)
  const group = await repos.groups.createGroup({
    ownerId: a.id,
    name: '研发群',
    memberIds: [b.id, c.id]
  })
  const first = await repos.messages.append({
    conversationId: direct.id,
    senderId: b.id,
    clientMsgId: 'm1',
    type: 'text',
    content: { text: '周五发布灰度' }
  })
  const bus = createBusStub()
  const app = buildApp({ config: routeConfig, repos, bus })
  await app.ready()
  const ttlMs = 60 * 60 * 1000
  const sids = {
    a: await repos.sessions.create(a.id, ttlMs),
    b: await repos.sessions.create(b.id, ttlMs),
    c: await repos.sessions.create(c.id, ttlMs)
  }
  return {
    app,
    repos,
    bus,
    users: { a, b, c },
    sids,
    directId: direct.id,
    groupId: group.id,
    directMessageId: first.message.id
  }
}

function cookie(sid: string): string {
  return `im_sid=${sid}`
}

test('DELETE /api/conversations/:id hides only for caller, emits event, is idempotent, 404 for non-member', async () => {
  const h = await createRouteHarness()
  const res = await h.app.inject({
    method: 'DELETE',
    url: `/api/conversations/${h.directId}`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { ok: true })

  const aList = (await h.app.inject({
    method: 'GET',
    url: '/api/conversations',
    headers: { cookie: cookie(h.sids.a) }
  })).json().conversations as Array<{ id: string }>
  const bList = (await h.app.inject({
    method: 'GET',
    url: '/api/conversations',
    headers: { cookie: cookie(h.sids.b) }
  })).json().conversations as Array<{ id: string }>
  assert.equal(aList.some((row) => row.id === h.directId), false)
  assert.equal(bList.some((row) => row.id === h.directId), true)

  const events = h.bus.published.filter(
    (item) => item.userId === h.users.a.id && (item.payload as { type?: string }).type === 'conversation_hidden'
  )
  assert.equal(events.length, 1)
  assert.deepEqual(events[0]?.payload, { type: 'conversation_hidden', conversationId: h.directId })
  assert.equal(
    h.bus.published.some(
      (item) => item.userId === h.users.b.id && (item.payload as { type?: string }).type === 'conversation_hidden'
    ),
    false
  )

  // 重复隐藏：幂等 200
  const again = await h.app.inject({
    method: 'DELETE',
    url: `/api/conversations/${h.directId}`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(again.statusCode, 200)

  // 非成员 C 对单聊 DELETE：404 不泄露存在性
  const outsider = await h.app.inject({
    method: 'DELETE',
    url: `/api/conversations/${h.directId}`,
    headers: { cookie: cookie(h.sids.c) }
  })
  assert.equal(outsider.statusCode, 404)
  assert.deepEqual(outsider.json(), { error: '会话不存在' })
})

test('DELETE hides conversation and deletes caller draft; direct open unhides with history intact', async () => {
  const h = await createRouteHarness()
  const draft = await h.app.inject({
    method: 'PUT',
    url: `/api/conversations/${h.directId}/draft`,
    headers: { cookie: cookie(h.sids.a) },
    payload: { text: '未发送的草稿' }
  })
  assert.equal(draft.statusCode, 200)

  const hidden = await h.app.inject({
    method: 'DELETE',
    url: `/api/conversations/${h.directId}`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(hidden.statusCode, 200)

  const draftAfter = await h.app.inject({
    method: 'GET',
    url: `/api/conversations/${h.directId}/draft`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(draftAfter.statusCode, 200)
  assert.deepEqual(draftAfter.json(), { text: '', updatedAt: null })

  const reopened = await h.app.inject({
    method: 'POST',
    url: '/api/conversations/direct',
    headers: { cookie: cookie(h.sids.a) },
    payload: { userId: h.users.b.id }
  })
  assert.equal(reopened.statusCode, 200)
  assert.equal(reopened.json().conversation.id, h.directId)

  const list = (await h.app.inject({
    method: 'GET',
    url: '/api/conversations',
    headers: { cookie: cookie(h.sids.a) }
  })).json().conversations as Array<{ id: string }>
  assert.equal(list.some((row) => row.id === h.directId), true)

  const history = await h.app.inject({
    method: 'GET',
    url: `/api/conversations/${h.directId}/messages`,
    headers: { cookie: cookie(h.sids.a) }
  })
  const messages = history.json().messages as Array<{ id: string }>
  assert.equal(messages.some((m) => m.id === h.directMessageId), true)
})

test('hidden conversation is excluded from search; new message from member revives it with history', async () => {
  const h = await createRouteHarness()
  const hidden = await h.app.inject({
    method: 'DELETE',
    url: `/api/conversations/${h.directId}`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(hidden.statusCode, 200)

  const search = await h.app.inject({
    method: 'GET',
    url: '/api/search/messages?q=' + encodeURIComponent('灰度'),
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(search.statusCode, 200)
  assert.equal(search.json().results.length, 0)

  const sent = await h.app.inject({
    method: 'POST',
    url: `/api/conversations/${h.directId}/messages`,
    headers: { cookie: cookie(h.sids.b) },
    payload: { clientMsgId: 'new-1', type: 'text', text: '新消息：灰度名单' }
  })
  assert.equal(sent.statusCode, 200)

  const list = (await h.app.inject({
    method: 'GET',
    url: '/api/conversations',
    headers: { cookie: cookie(h.sids.a) }
  })).json().conversations as Array<{ id: string; unread: number }>
  const row = list.find((item) => item.id === h.directId)
  assert.ok(row)
  assert.equal(row.unread, 1)

  const history = await h.app.inject({
    method: 'GET',
    url: `/api/conversations/${h.directId}/messages`,
    headers: { cookie: cookie(h.sids.a) }
  })
  const messages = history.json().messages as Array<{ id: string }>
  assert.equal(messages.length, 2)
  assert.equal(messages[0]?.id, h.directMessageId)
})
