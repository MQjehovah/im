import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { FastifyInstance } from 'fastify'
import { WebSocket } from 'ws'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { createBusStub } from '../src/chat/bus.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// WS 网关测试：真的起服务（app.listen(0)），用 ws 客户端带 Cookie 连接，
// 但总线用内存替身，绝不连真 Redis——测试必须离线可跑。
// 覆盖：未登录/伪造 cookie/伪造 Origin 被拒且不订阅、成员能收到消息与已读事件、
// 非成员收不到、多标签页各自订阅、断开后订阅被清理、总线故障不影响 HTTP 200。

/** 必填环境变量基线；用例可按需覆盖（例如 PUBLIC_ORIGIN） */
const baseEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv

function loadTestConfig(extra: Record<string, string> = {}) {
  return loadConfig({ ...baseEnv, ...extra })
}

const config = loadTestConfig()

/** ws://host:port/ws → http://host:port（浏览器同源推导用的就是这个） */
function defaultOriginOf(url: string): string {
  return new URL(`http${url.slice(2)}`).origin
}

/** 服务端下发的实时事件；字段按 type 区分，测试里逐项断言 */
interface ServerEvent {
  type: string
  conversationId?: string
  message?: { seq: number; senderId: string; content: { text: string } }
  userId?: string
  lastReadSeq?: number
  name?: string
}

interface Harness {
  app: FastifyInstance
  repos: Repos
  bus: ReturnType<typeof createBusStub>
  url: string
  users: { a: UserRow; b: UserRow; c: UserRow }
  sids: { a: string; b: string; c: string }
  /** 本用例创建过的 socket，finally 里统一收掉，避免连接泄漏到下一个用例 */
  sockets: WebSocket[]
  /**
   * 建立一条连接；sid 为空表示不带 cookie，origin 传 null 表示不带 Origin 头。
   * 缺省使用与本服务同源的 Origin，模拟浏览器。
   */
  connect: (sid?: string, origin?: string | null) => Promise<WebSocket>
  dispose: () => Promise<void>
}

/** 装配服务：三个在职用户 + 三条会话 + 总线替身，并真的监听 127.0.0.1 的随机端口 */
async function createHarness(
  options: { failPublish?: boolean; heartbeatMs?: number; publicOrigin?: string } = {}
): Promise<Harness> {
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
  if (options.failPublish === true) {
    bus.publish = async () => {
      throw new Error('Redis 不可用 secret=xyz')
    }
  }

  // 注入总线：app 会据此注册 /ws 并把 onMessage/onRead 接到 publishToMembers
  const app = buildApp({
    config:
      options.publicOrigin === undefined
        ? config
        : loadTestConfig({ PUBLIC_ORIGIN: options.publicOrigin }),
    repos,
    bus,
    realtime: options.heartbeatMs === undefined ? undefined : { heartbeatMs: options.heartbeatMs }
  })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('服务没有拿到监听端口')
  }
  const url = `ws://127.0.0.1:${address.port}/ws`
  const defaultOrigin = defaultOriginOf(url)

  const sockets: WebSocket[] = []
  const connect = async (sid?: string, origin: string | null = defaultOrigin): Promise<WebSocket> => {
    const headers: Record<string, string> = {}
    if (sid !== undefined) headers.Cookie = `im_sid=${sid}`
    if (origin !== null) headers.Origin = origin
    const socket = new WebSocket(url, { headers })
    sockets.push(socket)
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve())
      socket.once('error', reject)
    })
    return socket
  }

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
    url,
    users: { a, b, c },
    sids,
    sockets,
    connect,
    dispose: async () => {
      for (const socket of sockets) {
        socket.terminate()
      }
      await app.close()
    }
  }
}

/** 发起连接但不等待 open：用于「预期被拒」的用例，close 可能比 open 更早到 */
function startSocket(
  url: string,
  sid?: string,
  origin: string | null = defaultOriginOf(url)
): { socket: WebSocket; opened: Promise<void> } {
  const headers: Record<string, string> = {}
  if (sid !== undefined) headers.Cookie = `im_sid=${sid}`
  if (origin !== null) headers.Origin = origin
  const socket = new WebSocket(url, { headers })
  const opened = new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve())
    socket.once('error', reject)
  })
  return { socket, opened }
}

/** 等 close 事件拿到关闭码；必须早于 await open 注册，否则会漏事件 */
function waitClose(socket: WebSocket, timeoutMs = 3000): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待连接关闭超时')), timeoutMs)
    socket.once('close', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

/** 读下一条服务端事件；超时说明推送没到 */
async function nextEvent(socket: WebSocket, timeoutMs = 2000): Promise<ServerEvent> {
  const [raw] = await once(socket, 'message', { signal: AbortSignal.timeout(timeoutMs) })
  return JSON.parse(String(raw)) as ServerEvent
}

/** 断言一段时间内没有事件：比「立刻没有」更强，能抓住异步迟到的泄漏推送 */
async function expectNoEvent(socket: WebSocket, waitMs = 300): Promise<void> {
  try {
    await once(socket, 'message', { signal: AbortSignal.timeout(waitMs) })
    assert.fail('不该收到任何实时事件')
  } catch (error) {
    if ((error as Error).name !== 'TimeoutError' && (error as Error).name !== 'AbortError') {
      throw error
    }
  }
}

/** 轮询等待条件成立：订阅/退订都是异步完成的，不能靠固定 sleep */
async function waitFor(predicate: () => boolean, message: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等待超时：${message}`)
}

/** 以某个用户身份打开与对方的单聊，返回 conversationId */
async function openDirect(app: FastifyInstance, sid: string, peerId: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations/direct',
    cookies: { im_sid: sid },
    payload: { userId: peerId }
  })
  assert.equal(res.statusCode, 200)
  return (res.json() as { conversation: { id: string } }).conversation.id
}

/** 以某个用户身份发一条文本消息 */
async function sendMessage(
  app: FastifyInstance,
  sid: string,
  conversationId: string,
  text: string
) {
  return app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/messages`,
    cookies: { im_sid: sid },
    payload: { clientMsgId: `msg-${text}`, text }
  })
}

test('未携带 cookie 或伪造 cookie 的连接被 1008 拒绝，且不订阅任何频道', async () => {
  const h = await createHarness()
  try {
    for (const sid of [undefined, 'forged-token']) {
      const { socket, opened } = startSocket(h.url, sid)
      h.sockets.push(socket)
      const closeCode = waitClose(socket)
      // 服务器接受升级后立刻关闭，所以 open 可能已经发生；这里不关心
      await opened.catch(() => undefined)
      assert.equal(await closeCode, 1008, '未登录必须用 1008（Policy Violation）关闭')
      await expectNoEvent(socket)
    }

    assert.deepEqual(h.bus.subscribed, [], '被拒的连接不能订阅任何频道')
  } finally {
    await h.dispose()
  }
})

test('伪造 Origin 的握手被 1008 拒绝，且不订阅任何频道（CSWSH）', async () => {
  const h = await createHarness()
  try {
    const { socket, opened } = startSocket(h.url, h.sids.b, 'http://evil.example')
    h.sockets.push(socket)
    const closeCode = waitClose(socket)
    await opened.catch(() => undefined)

    assert.equal(await closeCode, 1008, '跨站 Origin 必须用 1008 拒绝')
    await expectNoEvent(socket)
    assert.deepEqual(h.bus.subscribed, [], '被拒的连接不能订阅任何频道')
  } finally {
    await h.dispose()
  }
})

test('Origin 缺失的握手按策略拒绝并记 warn（非浏览器客户端默认不放行）', async () => {
  const h = await createHarness()
  try {
    const { socket, opened } = startSocket(h.url, h.sids.b, null)
    h.sockets.push(socket)
    const closeCode = waitClose(socket)
    await opened.catch(() => undefined)

    assert.equal(await closeCode, 1008)
    assert.deepEqual(h.bus.subscribed, [])
  } finally {
    await h.dispose()
  }
})

test('同源 Origin 的握手正常连接并完成订阅', async () => {
  const h = await createHarness()
  try {
    const socket = await h.connect(h.sids.b)
    await waitFor(() => h.bus.subscribed.includes(h.users.b.id), 'B 完成订阅')
    assert.equal(socket.readyState, WebSocket.OPEN)
  } finally {
    await h.dispose()
  }
})

test('显式配置 PUBLIC_ORIGIN 后允许对应跨站 Origin（为独立前端域名预留）', async () => {
  const h = await createHarness({ publicOrigin: 'https://im.example.com' })
  try {
    // 配置了白名单后，同源推导不再生效：本机 Origin 会被拒
    const rejected = startSocket(h.url, h.sids.b)
    h.sockets.push(rejected.socket)
    const rejectedClose = waitClose(rejected.socket)
    await rejected.opened.catch(() => undefined)
    assert.equal(await rejectedClose, 1008)

    const socket = await h.connect(h.sids.b, 'https://im.example.com')
    await waitFor(() => h.bus.subscribed.includes(h.users.b.id), '白名单 Origin 完成订阅')
    assert.equal(socket.readyState, WebSocket.OPEN)
  } finally {
    await h.dispose()
  }
})

test('总线报告不可用时，全部已建立的 WS 连接被 1011 关闭（客户端重连补拉）', async () => {
  const h = await createHarness()
  try {
    const first = await h.connect(h.sids.a)
    const second = await h.connect(h.sids.b)
    await waitFor(
      () => h.bus.subscribed.includes(h.users.a.id) && h.bus.subscribed.includes(h.users.b.id),
      'A、B 完成订阅'
    )

    const firstClosed = waitClose(first)
    const secondClosed = waitClose(second)
    h.bus.triggerUnavailable(new Error('Redis 连续发布失败'))

    assert.deepEqual(await Promise.all([firstClosed, secondClosed]), [1011, 1011])
    await waitFor(
      () => h.bus.unsubscribes.includes(h.users.a.id) && h.bus.unsubscribes.includes(h.users.b.id),
      '关闭后两边订阅都被清理'
    )
  } finally {
    await h.dispose()
  }
})

test('账号被停用后，已登录用户的 WS 连接同样被 1008 拒绝', async () => {
  const h = await createHarness()
  try {
    await h.repos.users.markInactiveExcept([])

    const { socket, opened } = startSocket(h.url, h.sids.b)
    h.sockets.push(socket)
    const closeCode = waitClose(socket)
    await opened.catch(() => undefined)

    assert.equal(await closeCode, 1008)
    assert.deepEqual(h.bus.subscribed, [])
  } finally {
    await h.dispose()
  }
})

test('A 发消息：B 实时收到 type=message 且 seq 正确，非成员 C 收不到', async () => {
  const h = await createHarness()
  try {
    const bSocket = await h.connect(h.sids.b)
    const cSocket = await h.connect(h.sids.c)
    await waitFor(
      () => h.bus.subscribed.includes(h.users.b.id) && h.bus.subscribed.includes(h.users.c.id),
      'B、C 完成订阅'
    )

    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)
    const sent = await sendMessage(h.app, h.sids.a, conversationId, '实时你好')
    assert.equal(sent.statusCode, 200)

    const event = await nextEvent(bSocket)
    assert.equal(event.type, 'message')
    assert.equal(event.conversationId, conversationId)
    assert.equal(event.message?.seq, 1, '推送里的 seq 必须与落库一致')
    assert.equal(event.message?.senderId, h.users.a.id)
    assert.equal(event.message?.content.text, '实时你好')

    await expectNoEvent(cSocket)
    // 只推给会话成员：A 与 B，绝不推给 C
    assert.deepEqual(
      [...new Set(h.bus.published.map((item) => item.userId))].sort(),
      [h.users.a.id, h.users.b.id].sort()
    )
  } finally {
    await h.dispose()
  }
})

test('同一用户开两个标签页：各自订阅、都能收到同一条消息', async () => {
  const h = await createHarness()
  try {
    const tab1 = await h.connect(h.sids.b)
    const tab2 = await h.connect(h.sids.b)
    await waitFor(
      () => h.bus.subscribed.filter((userId) => userId === h.users.b.id).length === 2,
      '两个标签页都完成订阅'
    )

    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)
    assert.equal((await sendMessage(h.app, h.sids.a, conversationId, '多标签')).statusCode, 200)

    for (const socket of [tab1, tab2]) {
      const event = await nextEvent(socket)
      assert.equal(event.type, 'message')
      assert.equal(event.message?.seq, 1)
    }
  } finally {
    await h.dispose()
  }
})

test('同一用户两个标签页：关掉一个后，另一个仍能收到新消息', async () => {
  const h = await createHarness()
  try {
    const tab1 = await h.connect(h.sids.b)
    const tab2 = await h.connect(h.sids.b)
    await waitFor(
      () => h.bus.subscribed.filter((userId) => userId === h.users.b.id).length === 2,
      '两个标签页都完成订阅'
    )

    const tab1Closed = new Promise<void>((resolve) => tab1.once('close', () => resolve()))
    tab1.close()
    await tab1Closed
    await waitFor(
      () => h.bus.unsubscribes.filter((userId) => userId === h.users.b.id).length === 1,
      'tab1 的订阅已清理'
    )

    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)
    assert.equal((await sendMessage(h.app, h.sids.a, conversationId, '关一个还有一个')).statusCode, 200)

    const event = await nextEvent(tab2)
    assert.equal(event.type, 'message')
    assert.equal(event.message?.seq, 1, 'tab1 断开不能把同用户的 tab2 一起带走')
  } finally {
    await h.dispose()
  }
})

test('心跳重校验：账号被停用后，已建立的连接在下一个心跳内被 1008 关闭', async () => {
  const h = await createHarness({ heartbeatMs: 20 })
  try {
    const socket = await h.connect(h.sids.b)
    const closed = waitClose(socket, 3000)
    await waitFor(() => h.bus.subscribed.includes(h.users.b.id), 'B 完成订阅')

    // 握手已经通过，连接建立后才被目录同步停用
    await h.repos.users.markInactiveExcept([])

    assert.equal(await closed, 1008, '停用账号的已建立连接必须被断开')
    await waitFor(() => h.bus.unsubscribes.includes(h.users.b.id), '心跳断开后订阅被清理')
  } finally {
    await h.dispose()
  }
})

test('心跳重校验：会话被删除的连接同样被 1008 关闭', async () => {
  const h = await createHarness({ heartbeatMs: 20 })
  try {
    const socket = await h.connect(h.sids.b)
    const closed = waitClose(socket, 3000)
    await waitFor(() => h.bus.subscribed.includes(h.users.b.id), 'B 完成订阅')

    await h.repos.sessions.delete(h.sids.b)

    assert.equal(await closed, 1008)
  } finally {
    await h.dispose()
  }
})

test('心跳重校验：正常用户经过多个心跳周期仍保持连接，断开后清理完成', async () => {
  const h = await createHarness({ heartbeatMs: 20 })
  try {
    const socket = await h.connect(h.sids.b)
    await waitFor(() => h.bus.subscribed.includes(h.users.b.id), 'B 完成订阅')

    // 约 6 个心跳周期
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(socket.readyState, WebSocket.OPEN, '正常账号不能被心跳误踢')

    socket.close()
    await waitFor(
      () => h.bus.unsubscribes.includes(h.users.b.id),
      '断开时 cleanup 必须执行（清 timer + 退订）'
    )
  } finally {
    await h.dispose()
  }
})

test('WS 单帧超过 64KB 时连接被断开（不接受业务数据）', async () => {
  const h = await createHarness()
  try {
    const socket = await h.connect(h.sids.b)
    await waitFor(() => h.bus.subscribed.includes(h.users.b.id), 'B 完成订阅')

    const closed = waitClose(socket, 3000)
    socket.send('x'.repeat(64 * 1024 + 1))

    // ws 的实现可能在超限时回 1009，也可能直接销毁 TCP（客户端看到 1006）：
    // 关键是不能把它当正常消息处理，连接必须断开
    const code = await closed
    assert.ok([1006, 1009].includes(code), `超限帧必须断开连接，实际关闭码 ${code}`)
  } finally {
    await h.dispose()
  }
})

test('B 标记已读：A 收到 type=read 且带正确的 userId 与 lastReadSeq', async () => {
  const h = await createHarness()
  try {
    const aSocket = await h.connect(h.sids.a)
    await waitFor(() => h.bus.subscribed.includes(h.users.a.id), 'A 完成订阅')

    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)
    assert.equal((await sendMessage(h.app, h.sids.a, conversationId, '待已读')).statusCode, 200)

    const read = await h.app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/read`,
      cookies: { im_sid: h.sids.b },
      payload: { seq: 1 }
    })
    assert.equal(read.statusCode, 200)

    const event = await nextEvent(aSocket)
    assert.equal(event.type, 'read')
    assert.equal(event.conversationId, conversationId)
    assert.equal(event.userId, h.users.b.id)
    assert.equal(event.lastReadSeq, 1)
  } finally {
    await h.dispose()
  }
})

test('客户端断开后，总线订阅被清理（unsubscribe 被调用）', async () => {
  const h = await createHarness()
  try {
    const socket = await h.connect(h.sids.b)
    await waitFor(() => h.bus.subscribed.includes(h.users.b.id), 'B 完成订阅')

    socket.close()
    await waitFor(
      () => h.bus.unsubscribes.includes(h.users.b.id),
      '断开后必须调用 unsubscribe，否则频道订阅会泄漏'
    )
  } finally {
    await h.dispose()
  }
})

test('总线发布失败时发消息/已读仍返回 200，消息已落库', async () => {
  const h = await createHarness({ failPublish: true })
  try {
    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)

    const sent = await sendMessage(h.app, h.sids.a, conversationId, 'Redis 挂了也要能发')
    assert.equal(sent.statusCode, 200, '推送失败不能把已落库的成功响应变成 500')
    const sentBody = sent.json() as { message: { seq: number }; duplicate: boolean }
    assert.equal(sentBody.message.seq, 1)
    assert.ok(!sent.body.includes('secret'), '总线错误细节不能回显给调用方')

    const read = await h.app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/read`,
      cookies: { im_sid: h.sids.b },
      payload: { seq: 1 }
    })
    assert.equal(read.statusCode, 200)
    assert.deepEqual(read.json(), { lastReadSeq: 1 })

    // 消息确实落库：B 拉历史能看到
    const history = await h.app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/messages`,
      cookies: { im_sid: h.sids.b }
    })
    assert.equal(history.statusCode, 200)
    const body = history.json() as { messages: Array<{ seq: number; content: { text: string } }> }
    assert.deepEqual(
      body.messages.map((row) => row.seq),
      [1]
    )
    assert.equal(body.messages[0]?.content.text, 'Redis 挂了也要能发')
  } finally {
    await h.dispose()
  }
})

test('typing 帧：B 收到带姓名的 typing，发送者自己收不到；非成员发帧不广播', async () => {
  const h = await createHarness()
  try {
    const aSocket = await h.connect(h.sids.a)
    const bSocket = await h.connect(h.sids.b)
    const cSocket = await h.connect(h.sids.c)
    await waitFor(
      () =>
        h.bus.subscribed.includes(h.users.a.id) &&
        h.bus.subscribed.includes(h.users.b.id) &&
        h.bus.subscribed.includes(h.users.c.id),
      'A、B、C 完成订阅'
    )

    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)

    // 非成员 C 发同一会话的 typing：静默忽略，没有任何广播
    cSocket.send(JSON.stringify({ type: 'typing', conversationId }))
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(
      h.bus.published.filter((item) => (item.payload as { type?: string }).type === 'typing')
        .length,
      0,
      '非成员的 typing 不能被广播'
    )

    // A 发 typing：B 收到，且事件里带 A 的 userId 与姓名
    aSocket.send(JSON.stringify({ type: 'typing', conversationId }))
    const event = await nextEvent(bSocket)
    assert.equal(event.type, 'typing')
    assert.equal(event.conversationId, conversationId)
    assert.equal(event.userId, h.users.a.id)
    assert.equal(event.name, h.users.a.name)

    // 自己不会收到自己的事件：A 的 socket 上不应再有 typing
    await expectNoEvent(aSocket)
  } finally {
    await h.dispose()
  }
})

test('Redis 配置：REDIS_URL 可选（未设置不启用实时），前缀默认 im:', () => {
  const base = {
    DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
    SSO_ISSUER: 'https://auth.xzrobot.com',
    SSO_CLIENT_ID: 'im',
    SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
    SSO_SCIM_TOKEN: 'tok',
    SESSION_SECRET: 's'.repeat(48)
  } as NodeJS.ProcessEnv

  const defaults = loadConfig(base)
  assert.equal(defaults.redisUrl, null, '未配置 REDIS_URL 时不应尝试连接 Redis')
  assert.equal(defaults.redisPrefix, 'im:')
  assert.equal(loadConfig({ ...base, REDIS_URL: '' }).redisUrl, null, '空串等同未设置')

  const configured = loadConfig({
    ...base,
    REDIS_URL: 'redis://127.0.0.1:6379/0',
    REDIS_PREFIX: 'imtest:'
  })
  assert.equal(configured.redisUrl, 'redis://127.0.0.1:6379/0')
  assert.equal(configured.redisPrefix, 'imtest:')

  // 畸形连接串必须在配置解析阶段就点名失败，不能等 ioredis 在 buildApp 里抛原始错误
  for (const bad of ['not-a-url', 'http://127.0.0.1:6379', 'redis//127.0.0.1']) {
    assert.throws(
      () => loadConfig({ ...base, REDIS_URL: bad }),
      /REDIS_URL/,
      `REDIS_URL=${bad} 必须校验失败`
    )
  }
})

test('PUBLIC_ORIGIN：缺省推导、逗号分隔、规范化，非法值启动即失败', () => {
  assert.equal(loadTestConfig().publicOrigin, null, '未设置时交给请求 Host 推导')
  assert.equal(loadTestConfig({ PUBLIC_ORIGIN: '' }).publicOrigin, null, '空串等同未设置')
  assert.equal(
    loadTestConfig({ PUBLIC_ORIGIN: 'https://im.example.com, http://127.0.0.1:8095/' })
      .publicOrigin,
    'https://im.example.com,http://127.0.0.1:8095',
    '每项规范化为 URL.origin 并去掉空白'
  )

  for (const bad of ['im.example.com', 'ftp://im.example.com', 'https://im.example.com/path']) {
    assert.throws(
      () => loadTestConfig({ PUBLIC_ORIGIN: bad }),
      /PUBLIC_ORIGIN/,
      `PUBLIC_ORIGIN=${bad} 必须校验失败`
    )
  }
})
