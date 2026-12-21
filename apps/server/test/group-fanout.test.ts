import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { createBusStub, type BusStub } from '../src/chat/bus.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// 扇出分级测试（设计文档 §5.18）：成员数超过阈值的群不再广播 `read` 事件，
// 但 `message` 事件照常发给全部成员。用内存总线替身，不连 Redis。

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

interface Harness {
  app: FastifyInstance
  repos: Repos
  bus: BusStub
  users: { a: UserRow; b: UserRow; c: UserRow }
  sids: { a: string; b: string; c: string }
  dispose: () => Promise<void>
}

/** 装配 app：三个在职用户 + 会话 cookie + 内存总线替身（不监听端口，直接 inject） */
async function createHarness(): Promise<Harness> {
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

  const bus = createBusStub()
  const app = buildApp({ config, repos, bus })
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
    dispose: async () => {
      await app.close()
    }
  }
}

/** 合成成员 id：fake 群仓储不校验用户存在，用来造大群 */
function syntheticMembers(count: number, start = 0): string[] {
  return Array.from(
    { length: count },
    (_unused, index) => `member-${String(start + index).padStart(3, '0')}`
  )
}

/** 建群：owner 是 ownerId，memberIds 为其余成员 */
async function createGroup(
  repos: Repos,
  ownerId: string,
  memberIds: string[]
): Promise<string> {
  const conversation = await repos.groups.createGroup({
    ownerId,
    name: `${memberIds.length + 1} 人群`,
    memberIds
  })
  return conversation.id
}

/** 订阅某个用户，返回收到的事件数组 */
function record(bus: BusStub, userId: string): unknown[] {
  const received: unknown[] = []
  bus.subscribe(userId, (payload) => {
    received.push(payload)
  })
  return received
}

/** 发一条文本消息；返回 HTTP 响应 */
function sendMessage(app: FastifyInstance, sid: string, conversationId: string, text: string) {
  return app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/messages`,
    cookies: { im_sid: sid },
    payload: { clientMsgId: `msg-${text}`, text }
  })
}

/** 标记已读；返回 HTTP 响应 */
function markRead(app: FastifyInstance, sid: string, conversationId: string, seq: number) {
  return app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/read`,
    cookies: { im_sid: sid },
    payload: { seq }
  })
}

/** 总线替身上 type=read 的发布事件 */
function readPublishes(bus: BusStub): Array<{ userId: string; payload: unknown }> {
  return bus.published.filter(
    (item) => (item.payload as { type?: unknown }).type === 'read'
  )
}

/** 从收到的事件里筛出指定 type */
function eventsOf(events: unknown[], type: string): unknown[] {
  return events.filter((event) => (event as { type?: unknown }).type === type)
}

test('3 人群体：A 标已读后，另外 2 人各收到 1 次 read 事件', async () => {
  const h = await createHarness()
  try {
    const conversationId = await createGroup(h.repos, h.users.a.id, [
      h.users.b.id,
      h.users.c.id
    ])
    assert.equal((await sendMessage(h.app, h.sids.a, conversationId, '大家好')).statusCode, 200)

    const bEvents = record(h.bus, h.users.b.id)
    const cEvents = record(h.bus, h.users.c.id)
    h.bus.published.length = 0

    assert.equal((await markRead(h.app, h.sids.a, conversationId, 1)).statusCode, 200)

    assert.equal(eventsOf(bEvents, 'read').length, 1, 'B 应收到 1 次 read 事件')
    assert.equal(eventsOf(cEvents, 'read').length, 1, 'C 应收到 1 次 read 事件')
    assert.deepEqual(eventsOf(bEvents, 'read')[0], {
      type: 'read',
      conversationId,
      userId: h.users.a.id,
      lastReadSeq: 1
    })
    assert.deepEqual(
      readPublishes(h.bus).map((item) => item.userId).sort(),
      [h.users.a.id, h.users.b.id, h.users.c.id].sort()
    )
  } finally {
    await h.dispose()
  }
})

test('150 人群体：A 标已读后没有任何人收到 read 事件', async () => {
  const h = await createHarness()
  try {
    const conversationId = await createGroup(h.repos, h.users.a.id, [
      h.users.b.id,
      ...syntheticMembers(148, 1)
    ])
    assert.equal((await sendMessage(h.app, h.sids.a, conversationId, '大群')).statusCode, 200)

    // 订阅发起人自己与一名普通成员：抑制后这两人都不该收到 read
    const aEvents = record(h.bus, h.users.a.id)
    const bEvents = record(h.bus, h.users.b.id)
    h.bus.published.length = 0

    assert.equal((await markRead(h.app, h.sids.a, conversationId, 1)).statusCode, 200)

    assert.deepEqual(readPublishes(h.bus), [], '超过阈值不能发布 read 事件')
    assert.deepEqual(eventsOf(aEvents, 'read'), [], 'A 不应收到 read 事件')
    assert.deepEqual(eventsOf(bEvents, 'read'), [], 'B 不应收到 read 事件')
  } finally {
    await h.dispose()
  }
})

test('150 人群体：A 发消息时在线成员仍收到 message 事件', async () => {
  const h = await createHarness()
  try {
    const conversationId = await createGroup(h.repos, h.users.a.id, [
      h.users.b.id,
      ...syntheticMembers(148, 1)
    ])
    const bEvents = record(h.bus, h.users.b.id)
    const aEvents = record(h.bus, h.users.a.id)

    assert.equal((await sendMessage(h.app, h.sids.a, conversationId, '大群消息')).statusCode, 200)

    assert.equal(eventsOf(bEvents, 'message').length, 1, '在线成员必须收到 message 事件')
    assert.equal(eventsOf(aEvents, 'message').length, 1, '发送者自己也应收到 message 事件')
    const delivered = eventsOf(bEvents, 'message')[0] as {
      message?: { content?: { text?: string } }
    }
    assert.equal(delivered.message?.content?.text, '大群消息')

    const publishedUsers = new Set(
      h.bus.published
        .filter((item) => (item.payload as { type?: unknown }).type === 'message')
        .map((item) => item.userId)
    )
    assert.equal(publishedUsers.size, 150, 'message 事件仍要发给全部成员，不受群规模影响')
  } finally {
    await h.dispose()
  }
})

test('单聊（2 人）：read 事件照常发布', async () => {
  const h = await createHarness()
  try {
    const opened = await h.app.inject({
      method: 'POST',
      url: '/api/conversations/direct',
      cookies: { im_sid: h.sids.a },
      payload: { userId: h.users.b.id }
    })
    assert.equal(opened.statusCode, 200)
    const conversationId = (opened.json() as { conversation: { id: string } }).conversation.id
    assert.equal((await sendMessage(h.app, h.sids.a, conversationId, '单聊')).statusCode, 200)

    h.bus.published.length = 0
    assert.equal((await markRead(h.app, h.sids.b, conversationId, 1)).statusCode, 200)

    assert.deepEqual(
      readPublishes(h.bus).map((item) => item.userId).sort(),
      [h.users.a.id, h.users.b.id].sort(),
      '单聊不涉及群规模，read 事件必须照常发布'
    )
  } finally {
    await h.dispose()
  }
})

test('阈值边界：正好 100 人仍发 read 事件，101 人不发', async () => {
  for (const size of [100, 101]) {
    const h = await createHarness()
    try {
      const conversationId = await createGroup(
        h.repos,
        h.users.a.id,
        syntheticMembers(size - 1)
      )
      assert.equal((await sendMessage(h.app, h.sids.a, conversationId, '边界')).statusCode, 200)
      h.bus.published.length = 0

      assert.equal((await markRead(h.app, h.sids.a, conversationId, 1)).statusCode, 200)

      const publishes = readPublishes(h.bus)
      if (size === 100) {
        assert.equal(publishes.length, 100, '正好 100 人属于「未超过阈值」，read 仍要发布')
      } else {
        assert.deepEqual(publishes, [], '101 人已超过阈值，read 不能发布')
      }
    } finally {
      await h.dispose()
    }
  }
})
