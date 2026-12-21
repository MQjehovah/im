import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { createBusStub, type BusStub } from '../src/chat/bus.ts'
import type { RtcJoinInput, RtcProvider } from '../src/calls/provider.ts'
import {
  CallError,
  RING_TIMEOUT_MS,
  acceptCall,
  listIncomingCalls,
  startDirectCall,
  type CallDeps
} from '../src/calls/service.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

const baseEnv: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
}

/** 可注入的假 RTC 提供方：记录所有调用，绝不触网 */
interface FakeProvider {
  provider: RtcProvider
  joins: RtcJoinInput[]
  ensured: Array<{ roomName: string; maxParticipants: number }>
  closed: string[]
  muted: Array<{ roomName: string; identity: string; kind: string }>
  mutedAll: Array<{ roomName: string; kind: string }>
  removed: Array<{ roomName: string; identity: string }>
}

function createFakeProvider(): FakeProvider {
  const joins: RtcJoinInput[] = []
  const ensured: Array<{ roomName: string; maxParticipants: number }> = []
  const closed: string[] = []
  const muted: Array<{ roomName: string; identity: string; kind: string }> = []
  const mutedAll: Array<{ roomName: string; kind: string }> = []
  const removed: Array<{ roomName: string; identity: string }> = []
  const provider: RtcProvider = {
    name: 'livekit',
    async join(input) {
      joins.push(input)
      return { url: 'ws://fake-rtc.test', token: `token:${input.roomName}:${input.identity}` }
    },
    async ensureRoom(roomName, options) {
      ensured.push({ roomName, maxParticipants: options.maxParticipants })
    },
    async closeRoom(roomName) {
      closed.push(roomName)
    },
    async muteParticipant(roomName, identity, kind) {
      muted.push({ roomName, identity, kind })
      return 1
    },
    async muteAll(roomName, kind) {
      mutedAll.push({ roomName, kind })
      return 2
    },
    async removeParticipant(roomName, identity) {
      removed.push({ roomName, identity })
    }
  }
  return { provider, joins, ensured, closed, muted, mutedAll, removed }
}

interface Harness {
  app: FastifyInstance
  repos: Repos
  bus: BusStub
  fake: FakeProvider
  users: { a: UserRow; b: UserRow; c: UserRow; d: UserRow }
  sids: { a: string; b: string; c: string; d: string }
  directId: string
  groupId: string
  dispose: () => Promise<void>
}

/** 四个用户 A/B/C/D：A-B 单聊；A/B/C 在「研发群」里，D 始终是局外人 */
async function createHarness(envOverrides: NodeJS.ProcessEnv = {}): Promise<Harness> {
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
  const d = await repos.users.upsertBySsoSub({
    ssoSub: 'D004',
    name: '赵六',
    dept: '市场部',
    status: 'active',
    isAdmin: false
  })
  const direct = await repos.conversations.createDirect(a.id, b.id)
  const group = await repos.groups.createGroup({
    ownerId: a.id,
    name: '研发群',
    memberIds: [b.id, c.id]
  })
  const fake = createFakeProvider()
  const bus = createBusStub()
  const config = loadConfig({
    ...baseEnv,
    PUBLIC_ORIGIN: 'https://ai.xzrobot.com',
    WEB_BASE: '/im/',
    ...envOverrides
  } as NodeJS.ProcessEnv)
  const app = buildApp({
    config,
    repos,
    bus,
    rtc: {
      active: fake.provider,
      get: (name: string) => (name === 'livekit' ? fake.provider : null)
    }
  })
  await app.ready()
  const ttlMs = 60 * 60 * 1000
  const sids = {
    a: await repos.sessions.create(a.id, ttlMs),
    b: await repos.sessions.create(b.id, ttlMs),
    c: await repos.sessions.create(c.id, ttlMs),
    d: await repos.sessions.create(d.id, ttlMs)
  }
  return {
    app,
    repos,
    bus,
    fake,
    users: { a, b, c, d },
    sids,
    directId: direct.id,
    groupId: group.id,
    dispose: async () => {
      await app.close()
    }
  }
}

interface Envelope {
  type?: string
  callId?: string
  call?: { id: string; status: string; kind: string; [key: string]: unknown }
  conversationId?: string
  message?: { type: string; content: Record<string, unknown> }
}

function eventsFor(bus: BusStub, userId: string): Envelope[] {
  return bus.published
    .filter((item) => item.userId === userId)
    .map((item) => item.payload as Envelope)
}

function eventsOfType(bus: BusStub, userId: string, type: string): Envelope[] {
  return eventsFor(bus, userId).filter((item) => item.type === type)
}

test('未配置 RTC 提供方时：应用正常启动，通话接口返回 503', async () => {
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
  const direct = await repos.conversations.createDirect(a.id, b.id)
  const app = buildApp({ config: loadConfig(baseEnv), repos })
  try {
    await app.ready()
    const sid = await repos.sessions.create(a.id, 60_000)
    const res = await app.inject({
      method: 'POST',
      url: '/api/calls/direct',
      cookies: { im_sid: sid },
      payload: { conversationId: direct.id, mode: 'video' }
    })
    assert.equal(res.statusCode, 503)
    assert.deepEqual(res.json(), { error: '音视频通话未配置' })

    const meeting = await app.inject({
      method: 'POST',
      url: '/api/calls/meeting',
      cookies: { im_sid: sid },
      payload: { title: '周会' }
    })
    assert.equal(meeting.statusCode, 503)
  } finally {
    await app.close()
  }
})

test('未登录访问通话接口返回 401，非法参数返回 400', async () => {
  const h = await createHarness()
  try {
    const unauth = await h.app.inject({
      method: 'POST',
      url: '/api/calls/direct',
      payload: { conversationId: h.directId, mode: 'video' }
    })
    assert.equal(unauth.statusCode, 401)

    const badMode = await h.app.inject({
      method: 'POST',
      url: '/api/calls/direct',
      cookies: { im_sid: h.sids.a },
      payload: { conversationId: h.directId, mode: 'hologram' }
    })
    assert.equal(badMode.statusCode, 400)

    const missing = await h.app.inject({
      method: 'GET',
      url: '/api/calls/does-not-exist',
      cookies: { im_sid: h.sids.a }
    })
    assert.equal(missing.statusCode, 404)
  } finally {
    await h.dispose()
  }
})

test('1 对 1 通话完整流程：发起 → 来电 → 接听 → 挂断 → 系统消息', async () => {
  const h = await createHarness()
  try {
    const start = await h.app.inject({
      method: 'POST',
      url: '/api/calls/direct',
      cookies: { im_sid: h.sids.a },
      payload: { conversationId: h.directId, mode: 'video' }
    })
    assert.equal(start.statusCode, 200)
    const started = start.json() as {
      call: { id: string; status: string; kind: string; calleeId: string; creatorName: string; calleeName: string }
      rtc: { provider: string; url: string; token: string }
    }
    assert.equal(started.call.status, 'ringing')
    assert.equal(started.call.kind, 'direct')
    assert.equal(started.call.calleeId, h.users.b.id)
    assert.equal(started.call.creatorName, '张三')
    assert.equal(started.call.calleeName, '李四')
    assert.equal(started.rtc.provider, 'livekit')
    assert.equal(started.rtc.url, 'ws://fake-rtc.test')
    assert.equal(started.rtc.token, `token:call-${started.call.id}:${h.users.a.id}`)
    assert.equal(h.fake.joins.length, 1)
    assert.equal(h.fake.joins[0]?.identity, h.users.a.id)
    assert.deepEqual(h.fake.ensured[0], { roomName: `call-${started.call.id}`, maxParticipants: 2 })

    // 被叫收到 call:invited
    const invited = eventsOfType(h.bus, h.users.b.id, 'call:invited')
    assert.equal(invited.length, 1)
    assert.equal(invited[0]?.call?.id, started.call.id)

    // 被叫补拉来电
    const incoming = await h.app.inject({
      method: 'GET',
      url: '/api/calls/incoming',
      cookies: { im_sid: h.sids.b }
    })
    assert.equal(incoming.statusCode, 200)
    assert.equal((incoming.json() as { calls: unknown[] }).calls.length, 1)

    // 主叫不能替被叫接听
    const wrongAccept = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${started.call.id}/accept`,
      cookies: { im_sid: h.sids.a }
    })
    assert.equal(wrongAccept.statusCode, 403)

    const accept = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${started.call.id}/accept`,
      cookies: { im_sid: h.sids.b }
    })
    assert.equal(accept.statusCode, 200)
    const accepted = accept.json() as {
      call: { status: string; acceptedAt: string | null }
      rtc: { token: string }
    }
    assert.equal(accepted.call.status, 'active')
    assert.ok(accepted.call.acceptedAt !== null)
    assert.equal(accepted.rtc.token, `token:call-${started.call.id}:${h.users.b.id}`)
    assert.equal(eventsOfType(h.bus, h.users.a.id, 'call:accepted').length, 1)
    assert.equal(eventsOfType(h.bus, h.users.b.id, 'call:accepted').length, 1)

    // 加房接口对参与者幂等
    const join = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${started.call.id}/join`,
      cookies: { im_sid: h.sids.b }
    })
    assert.equal(join.statusCode, 200)

    // 非参与者看不到也加不了
    const outsiderJoin = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${started.call.id}/join`,
      cookies: { im_sid: h.sids.c }
    })
    assert.equal(outsiderJoin.statusCode, 404)
    const outsiderGet = await h.app.inject({
      method: 'GET',
      url: `/api/calls/${started.call.id}`,
      cookies: { im_sid: h.sids.c }
    })
    assert.equal(outsiderGet.statusCode, 404)

    // 挂断：结束、关房、通知双方、写系统消息
    const leave = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${started.call.id}/leave`,
      cookies: { im_sid: h.sids.a }
    })
    assert.equal(leave.statusCode, 200)
    assert.equal((leave.json() as { call: { status: string } }).call.status, 'ended')
    assert.deepEqual(h.fake.closed, [`call-${started.call.id}`])
    assert.equal(eventsOfType(h.bus, h.users.a.id, 'call:ended').length, 1)
    assert.equal(eventsOfType(h.bus, h.users.b.id, 'call:ended').length, 1)

    const messagesRes = await h.app.inject({
      method: 'GET',
      url: `/api/conversations/${h.directId}/messages`,
      cookies: { im_sid: h.sids.a }
    })
    assert.equal(messagesRes.statusCode, 200)
    const messages = (messagesRes.json() as { messages: Array<{ type: string; content: { text?: string } }> }).messages
    const system = messages.find((item) => item.type === 'system')
    assert.ok(system !== undefined)
    assert.match(system.content.text ?? '', /^视频通话 \d{2}:\d{2}$/)

    // 结束后再接听 → 409
    const lateAccept = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${started.call.id}/accept`,
      cookies: { im_sid: h.sids.b }
    })
    assert.equal(lateAccept.statusCode, 409)
  } finally {
    await h.dispose()
  }
})

test('拒接与取消：记录状态、通知双方，后续不能接听', async () => {
  const h = await createHarness()
  try {
    const start1 = await h.app.inject({
      method: 'POST',
      url: '/api/calls/direct',
      cookies: { im_sid: h.sids.a },
      payload: { conversationId: h.directId, mode: 'voice' }
    })
    const call1 = (start1.json() as { call: { id: string } }).call

    const reject = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${call1.id}/reject`,
      cookies: { im_sid: h.sids.b }
    })
    assert.equal(reject.statusCode, 200)
    assert.equal((reject.json() as { call: { status: string } }).call.status, 'rejected')
    assert.equal(eventsOfType(h.bus, h.users.a.id, 'call:rejected').length, 1)

    const incomingAfterReject = await h.app.inject({
      method: 'GET',
      url: '/api/calls/incoming',
      cookies: { im_sid: h.sids.b }
    })
    assert.equal((incomingAfterReject.json() as { calls: unknown[] }).calls.length, 0)

    const acceptRejected = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${call1.id}/accept`,
      cookies: { im_sid: h.sids.a }
    })
    // 主叫调用 accept 是 403（只有被叫可以接听）；被叫再接听是 409（已结束）
    assert.equal(acceptRejected.statusCode, 403)
    const acceptRejectedByCallee = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${call1.id}/accept`,
      cookies: { im_sid: h.sids.b }
    })
    assert.equal(acceptRejectedByCallee.statusCode, 409)

    // 第二次发起是新通话，主叫取消
    const start2 = await h.app.inject({
      method: 'POST',
      url: '/api/calls/direct',
      cookies: { im_sid: h.sids.a },
      payload: { conversationId: h.directId, mode: 'voice' }
    })
    const call2 = (start2.json() as { call: { id: string } }).call
    assert.notEqual(call2.id, call1.id)
    const cancel = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${call2.id}/cancel`,
      cookies: { im_sid: h.sids.a }
    })
    assert.equal(cancel.statusCode, 200)
    assert.equal((cancel.json() as { call: { status: string } }).call.status, 'cancelled')
    assert.equal(eventsOfType(h.bus, h.users.b.id, 'call:cancelled').length, 1)

    // 被叫不能取消主叫的通话
    const start3 = await h.app.inject({
      method: 'POST',
      url: '/api/calls/direct',
      cookies: { im_sid: h.sids.a },
      payload: { conversationId: h.directId, mode: 'voice' }
    })
    const call3 = (start3.json() as { call: { id: string } }).call
    const wrongCancel = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${call3.id}/cancel`,
      cookies: { im_sid: h.sids.b }
    })
    assert.equal(wrongCancel.statusCode, 403)
  } finally {
    await h.dispose()
  }
})

test('同一单聊重复发起复用已有通话；对方正在呼叫时 409；群聊不能发 1 对 1', async () => {
  const h = await createHarness()
  try {
    const first = await h.app.inject({
      method: 'POST',
      url: '/api/calls/direct',
      cookies: { im_sid: h.sids.a },
      payload: { conversationId: h.directId, mode: 'video' }
    })
    const firstCall = (first.json() as { call: { id: string } }).call
    const second = await h.app.inject({
      method: 'POST',
      url: '/api/calls/direct',
      cookies: { im_sid: h.sids.a },
      payload: { conversationId: h.directId, mode: 'video' }
    })
    assert.equal(second.statusCode, 200)
    assert.equal((second.json() as { call: { id: string } }).call.id, firstCall.id)
    assert.equal(h.fake.joins.length, 2)

    // 被叫反向呼叫：对方（主叫）正在呼叫你 → 409
    const reverse = await h.app.inject({
      method: 'POST',
      url: '/api/calls/direct',
      cookies: { im_sid: h.sids.b },
      payload: { conversationId: h.directId, mode: 'voice' }
    })
    assert.equal(reverse.statusCode, 409)
    assert.deepEqual(reverse.json(), { error: '对方正在呼叫你，请先处理来电' })

    const groupCall = await h.app.inject({
      method: 'POST',
      url: '/api/calls/direct',
      cookies: { im_sid: h.sids.a },
      payload: { conversationId: h.groupId, mode: 'video' }
    })
    assert.equal(groupCall.statusCode, 400)

    const outsider = await h.app.inject({
      method: 'POST',
      url: '/api/calls/direct',
      cookies: { im_sid: h.sids.c },
      payload: { conversationId: h.directId, mode: 'video' }
    })
    assert.equal(outsider.statusCode, 404)
  } finally {
    await h.dispose()
  }
})

test('振铃 60 秒超时：不再出现在来电里，接听返回 410 并标记 missed', async () => {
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
  const direct = await repos.conversations.createDirect(a.id, b.id)
  const fake = createFakeProvider()
  // 以真实当前时间为起点：fake 仓储的 createdAt 用系统时间，时钟起点必须与它同一基准
  let current = new Date()
  const published: Array<{ userId: string; payload: Envelope }> = []
  const deps: CallDeps = {
    repos,
    rtc: {
      active: fake.provider,
      get: (name: string) => (name === 'livekit' ? fake.provider : null)
    },
    joinUrlBase: 'https://ai.xzrobot.com/im/?call=',
    now: () => current,
    publish: (userId, payload) => {
      published.push({ userId, payload: payload as Envelope })
    }
  }

  const started = await startDirectCall(deps, a, { conversationId: direct.id, mode: 'voice' })
  current = new Date(current.getTime() + RING_TIMEOUT_MS + 1000)

  const incoming = await listIncomingCalls(deps, b)
  assert.equal(incoming.calls.length, 0)
  // 查询来电前已收口过期振铃：记录变为 missed，随后接听按已结束处理
  assert.equal((await repos.calls.findById(started.call.id))?.status, 'missed')
  assert.ok(incoming.unseenMissedCount >= 1)

  await assert.rejects(
    () => acceptCall(deps, b, started.call.id),
    (error: unknown) => error instanceof CallError && error.status === 409 && error.message === '通话已结束'
  )
  const missed = await repos.calls.findById(started.call.id)
  assert.equal(missed?.status, 'missed')
  assert.ok(missed?.endedAt !== null)
  assert.ok(published.some((item) => item.userId === a.id && item.payload.type === 'call:ended'))

  // 超时后再次发起：新通话正常创建
  const restarted = await startDirectCall(deps, a, { conversationId: direct.id, mode: 'voice' })
  assert.notEqual(restarted.call.id, started.call.id)
  assert.equal(restarted.call.status, 'ringing')
})

test('会议：创建并发送卡片、加入、主持人静音/全员静音/移出/结束', async () => {
  const h = await createHarness()
  try {
    const create = await h.app.inject({
      method: 'POST',
      url: '/api/calls/meeting',
      cookies: { im_sid: h.sids.a },
      payload: { title: '每周站会', conversationId: h.groupId }
    })
    assert.equal(create.statusCode, 201)
    const created = create.json() as {
      call: { id: string; kind: string; status: string; maxParticipants: number; title: string; conversationId: string }
      joinUrl: string
    }
    assert.equal(created.call.kind, 'meeting')
    assert.equal(created.call.status, 'active')
    assert.equal(created.call.maxParticipants, 100)
    assert.equal(created.call.title, '每周站会')
    assert.equal(created.call.conversationId, h.groupId)
    assert.equal(created.joinUrl, `https://ai.xzrobot.com/im/?call=${created.call.id}`)
    assert.deepEqual(h.fake.ensured[0], { roomName: `call-${created.call.id}`, maxParticipants: 100 })

    // 邀请卡片落在群会话里，且广播给群成员
    const messagesRes = await h.app.inject({
      method: 'GET',
      url: `/api/conversations/${h.groupId}/messages`,
      cookies: { im_sid: h.sids.b }
    })
    const messages = (messagesRes.json() as {
      messages: Array<{ type: string; content: { card?: { title: string; actions?: Array<{ url: string; label: string }> } } }>
    }).messages
    const card = messages.find((item) => item.type === 'card')
    assert.ok(card !== undefined)
    assert.equal(card.content.card?.title, '会议邀请：每周站会')
    assert.equal(card.content.card?.actions?.[0]?.label, '加入会议')
    assert.equal(card.content.card?.actions?.[0]?.url, created.joinUrl)
    for (const user of [h.users.a, h.users.b, h.users.c]) {
      const pushed = eventsFor(h.bus, user.id).filter((item) => item.type === 'message')
      assert.equal(pushed.length, 1, '群成员都应实时收到会议卡片')
    }
    const outsiderPushed = eventsFor(h.bus, h.users.d.id).filter((item) => item.type === 'message')
    assert.equal(outsiderPushed.length, 0)

    // 群成员 B 可加入；局外人 D 不可见也不可加入
    const joinB = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${created.call.id}/join`,
      cookies: { im_sid: h.sids.b }
    })
    assert.equal(joinB.statusCode, 200)
    assert.equal((joinB.json() as { rtc: { token: string } }).rtc.token, `token:call-${created.call.id}:${h.users.b.id}`)
    const joinD = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${created.call.id}/join`,
      cookies: { im_sid: h.sids.d }
    })
    assert.equal(joinD.statusCode, 404)
    const getD = await h.app.inject({
      method: 'GET',
      url: `/api/calls/${created.call.id}`,
      cookies: { im_sid: h.sids.d }
    })
    assert.equal(getD.statusCode, 404)

    // 非主持人不能做主持人操作
    for (const [url, payload] of [
      [`/api/calls/${created.call.id}/mute-all`, {}],
      [`/api/calls/${created.call.id}/participants/${h.users.c.id}/mute`, { kind: 'all' }],
      [`/api/calls/${created.call.id}/participants/${h.users.c.id}/remove`, {}],
      [`/api/calls/${created.call.id}/end`, {}]
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await h.app.inject({
        method: 'POST',
        url,
        cookies: { im_sid: h.sids.b },
        payload
      })
      assert.equal(res.statusCode, 403, `非主持人访问 ${url} 应被拒绝`)
    }

    // 主持人静音单个成员 / 全员静音
    const muteB = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${created.call.id}/participants/${h.users.b.id}/mute`,
      cookies: { im_sid: h.sids.a },
      payload: { kind: 'audio' }
    })
    assert.equal(muteB.statusCode, 200)
    assert.deepEqual(h.fake.muted, [
      { roomName: `call-${created.call.id}`, identity: h.users.b.id, kind: 'audio' }
    ])
    const muteAll = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${created.call.id}/mute-all`,
      cookies: { im_sid: h.sids.a },
      payload: {}
    })
    assert.equal(muteAll.statusCode, 200)
    assert.deepEqual(h.fake.mutedAll, [{ roomName: `call-${created.call.id}`, kind: 'audio' }])

    // 主持人移出 B：通知 B、B 不能再加入、主持人不能移出自己
    const removeB = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${created.call.id}/participants/${h.users.b.id}/remove`,
      cookies: { im_sid: h.sids.a }
    })
    assert.equal(removeB.statusCode, 200)
    assert.deepEqual(h.fake.removed, [
      { roomName: `call-${created.call.id}`, identity: h.users.b.id }
    ])
    const removedEvent = eventsOfType(h.bus, h.users.b.id, 'call:removed')
    assert.equal(removedEvent.length, 1)
    assert.equal(removedEvent[0]?.callId, created.call.id)
    const rejoinB = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${created.call.id}/join`,
      cookies: { im_sid: h.sids.b }
    })
    assert.equal(rejoinB.statusCode, 403)
    assert.deepEqual(rejoinB.json(), { error: '你已被移出会议' })
    const removeSelf = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${created.call.id}/participants/${h.users.a.id}/remove`,
      cookies: { im_sid: h.sids.a }
    })
    assert.equal(removeSelf.statusCode, 400)

    // 普通成员离开只是记录离开，会议仍进行
    const leaveC = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${created.call.id}/leave`,
      cookies: { im_sid: h.sids.c }
    })
    assert.equal(leaveC.statusCode, 200)
    assert.equal((leaveC.json() as { call: { status: string } }).call.status, 'active')
    const participantC = await h.repos.calls.findParticipant(created.call.id, h.users.c.id)
    assert.ok(participantC?.leftAt !== null)

    // 主持人结束会议：关房、广播结束、之后加入 410
    const end = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${created.call.id}/end`,
      cookies: { im_sid: h.sids.a }
    })
    assert.equal(end.statusCode, 200)
    assert.deepEqual(h.fake.closed, [`call-${created.call.id}`])
    for (const user of [h.users.a, h.users.b, h.users.c]) {
      assert.ok(eventsOfType(h.bus, user.id, 'call:ended').length >= 1)
    }
    const joinAfterEnd = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${created.call.id}/join`,
      cookies: { im_sid: h.sids.a }
    })
    assert.equal(joinAfterEnd.statusCode, 410)
    // 重复结束幂等
    const endAgain = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${created.call.id}/end`,
      cookies: { im_sid: h.sids.a }
    })
    assert.equal(endAgain.statusCode, 200)
  } finally {
    await h.dispose()
  }
})

test('会议：独立会议任意登录用户可加入；空主题按群名生成；超长主题 400', async () => {
  const h = await createHarness()
  try {
    const standalone = await h.app.inject({
      method: 'POST',
      url: '/api/calls/meeting',
      cookies: { im_sid: h.sids.a },
      payload: { title: '临时讨论' }
    })
    assert.equal(standalone.statusCode, 201)
    const standaloneCall = (standalone.json() as { call: { id: string; conversationId: string | null }; joinUrl: string }).call
    assert.equal(standaloneCall.conversationId, null)
    // 独立会议没有会话，也不发卡片
    assert.equal(eventsFor(h.bus, h.users.d.id).filter((item) => item.type === 'message').length, 0)

    const joinD = await h.app.inject({
      method: 'POST',
      url: `/api/calls/${standaloneCall.id}/join`,
      cookies: { im_sid: h.sids.d }
    })
    assert.equal(joinD.statusCode, 200)
    const getD = await h.app.inject({
      method: 'GET',
      url: `/api/calls/${standaloneCall.id}`,
      cookies: { im_sid: h.sids.d }
    })
    assert.equal(getD.statusCode, 200)

    const defaultTitle = await h.app.inject({
      method: 'POST',
      url: '/api/calls/meeting',
      cookies: { im_sid: h.sids.a },
      payload: { title: '   ', conversationId: h.groupId }
    })
    assert.equal(defaultTitle.statusCode, 201)
    assert.equal((defaultTitle.json() as { call: { title: string } }).call.title, '研发群的会议')

    const tooLong = await h.app.inject({
      method: 'POST',
      url: '/api/calls/meeting',
      cookies: { im_sid: h.sids.a },
      payload: { title: '会'.repeat(101) }
    })
    assert.equal(tooLong.statusCode, 400)

    const outsiderMeeting = await h.app.inject({
      method: 'POST',
      url: '/api/calls/meeting',
      cookies: { im_sid: h.sids.d },
      payload: { title: '蹭会', conversationId: h.groupId }
    })
    assert.equal(outsiderMeeting.statusCode, 404)
  } finally {
    await h.dispose()
  }
})
