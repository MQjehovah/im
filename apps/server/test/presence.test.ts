import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { WebSocket } from 'ws'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { createBusStub } from '../src/chat/bus.ts'
import { createPresenceRegistry } from '../src/chat/presenceRegistry.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// Phase 1-E：在线状态与自定义状态（仓储、注册表、路由与 WS 集成）。
// Task 1 覆盖进程内连接计数与 UserPresence 仓储语义；Task 2 追加路由、过期清理与 WS 在线计数测试。

test('presence registry counts connections per user', () => {
  const registry = createPresenceRegistry()

  assert.equal(registry.isOnline('A'), false, '未连接用户不在线')
  assert.equal(registry.connectionCount('A'), 0)

  registry.connect('A')
  registry.connect('A')
  assert.equal(registry.connectionCount('A'), 2, '同一用户多设备按连接数累计')
  assert.equal(registry.isOnline('A'), true)

  registry.disconnect('A')
  assert.equal(registry.connectionCount('A'), 1)
  assert.equal(registry.isOnline('A'), true, '断开一个连接后仍有连接，保持在线')

  registry.disconnect('A')
  assert.equal(registry.connectionCount('A'), 0)
  assert.equal(registry.isOnline('A'), false, '全部连接断开后才离线')

  // 重复断开不能产生负数
  registry.disconnect('A')
  assert.equal(registry.connectionCount('A'), 0)
  assert.equal(registry.isOnline('A'), false)
  registry.disconnect('从未连接过的用户')
  assert.equal(registry.connectionCount('从未连接过的用户'), 0)

  // B 与 A 互不影响
  registry.connect('B')
  registry.connect('A')
  assert.equal(registry.isOnline('B'), true)
  assert.equal(registry.isOnline('A'), true)
  assert.deepEqual([...registry.onlineUserIds()].sort(), ['A', 'B'])

  registry.disconnect('B')
  assert.equal(registry.isOnline('B'), false)
  assert.equal(registry.isOnline('A'), true, 'B 离线不影响 A 的在线状态')
  assert.deepEqual(registry.onlineUserIds(), ['A'], 'onlineUserIds 只含在线用户')

  registry.clear()
  assert.equal(registry.isOnline('A'), false)
  assert.equal(registry.connectionCount('A'), 0)
  assert.deepEqual(registry.onlineUserIds(), [], 'clear 后全部离线')
})

test('presence repo upsert preserves undefined fields and clears expired only custom fields', async () => {
  const repos = createFakeRepos()
  const future = new Date(Date.now() + 60_000)

  const created = await repos.presence.upsert('A', {
    status: 'busy',
    customStatus: '在开会',
    customEmoji: '📅',
    customExpiresAt: future
  })
  assert.equal(created.userId, 'A')
  assert.equal(created.status, 'busy')
  assert.equal(created.customStatus, '在开会')
  assert.equal(created.customEmoji, '📅')
  assert.deepEqual(created.customExpiresAt, future)
  assert.ok(created.updatedAt instanceof Date, 'updatedAt 必须是 Date')

  // 只改 status：未传字段（undefined）保持原值
  const updated = await repos.presence.upsert('A', { status: 'away' })
  assert.equal(updated.userId, 'A')
  assert.equal(updated.status, 'away')
  assert.equal(updated.customStatus, '在开会')
  assert.equal(updated.customEmoji, '📅')
  assert.deepEqual(updated.customExpiresAt, future)

  // 新用户缺省 status online，自定义字段全 null
  const fresh = await repos.presence.upsert('B', {})
  assert.equal(fresh.userId, 'B')
  assert.equal(fresh.status, 'online')
  assert.equal(fresh.customStatus, null)
  assert.equal(fresh.customEmoji, null)
  assert.equal(fresh.customExpiresAt, null)

  assert.deepEqual(await repos.presence.find('A'), updated)
  assert.equal(await repos.presence.find('missing'), null)

  const many = await repos.presence.findMany(['A', 'B', 'missing', 'A'])
  assert.equal(many.size, 2, '缺失 id 不出现在 Map 里，重复 id 只返回一次')
  assert.deepEqual(many.get('A'), updated)
  assert.equal(many.get('B')?.status, 'online')
  assert.equal((await repos.presence.findMany([])).size, 0, '空 ids 返回空 Map')

  // 未到期前不清空
  const beforeExpiry = new Date(future.getTime() - 1)
  assert.equal(await repos.presence.clearExpiredCustom(beforeExpiry), 0)
  assert.equal((await repos.presence.find('A'))?.customStatus, '在开会')

  // 到期后只清 customStatus / customEmoji / customExpiresAt，不动手动 status
  const nowAfterExpiry = new Date(future.getTime() + 1)
  assert.equal(await repos.presence.clearExpiredCustom(nowAfterExpiry), 1)
  const cleared = await repos.presence.find('A')
  assert.equal(cleared?.status, 'away', '过期只清自定义字段，手动状态保持不变')
  assert.equal(cleared?.customStatus, null)
  assert.equal(cleared?.customEmoji, null)
  assert.equal(cleared?.customExpiresAt, null)
  assert.equal(await repos.presence.clearExpiredCustom(nowAfterExpiry), 0, '重复清理返回 0')
})

// ---------------------------------------------------------------------------
// Task 2：presence 路由、WS 在线计数与广播
// ---------------------------------------------------------------------------

const presenceBaseEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv

const presenceConfig = loadConfig(presenceBaseEnv)

interface PresenceEntryBody {
  online: boolean
  status: string
  customStatus: string | null
  customEmoji: string | null
  updatedAt: string | null
}

interface PresenceGetBody {
  presences?: Record<string, PresenceEntryBody>
  error?: string
}

interface PresencePutBody {
  presence: {
    userId: string
    status: string
    customStatus: string | null
    customEmoji: string | null
    customExpiresAt: string | null
    updatedAt: string
  }
  error?: string
}

interface PresenceHarness {
  app: FastifyInstance
  repos: Repos
  bus: ReturnType<typeof createBusStub>
  users: { a: UserRow; b: UserRow; c: UserRow }
  sids: { a: string; b: string; c: string }
  url: string
  sockets: WebSocket[]
  connect: (sid: string) => Promise<WebSocket>
  dispose: () => Promise<void>
}

async function seedPresenceUser(repos: Repos, ssoSub: string, name: string): Promise<UserRow> {
  return repos.users.upsertBySsoSub({
    ssoSub,
    name,
    dept: '研发部',
    status: 'active',
    isAdmin: false
  })
}

/** ws://host:port/ws → http://host:port（浏览器同源推导用的就是这个） */
function defaultOriginOf(url: string): string {
  return new URL(`http${url.slice(2)}`).origin
}

async function createPresenceHarness(options: { listen?: boolean } = {}): Promise<PresenceHarness> {
  const repos = createFakeRepos()
  const a = await seedPresenceUser(repos, 'A101', '员工甲')
  const b = await seedPresenceUser(repos, 'B102', '员工乙')
  const c = await seedPresenceUser(repos, 'C103', '员工丙')
  const bus = createBusStub()
  const app = buildApp({ config: presenceConfig, repos, bus })

  let url = ''
  if (options.listen === true) {
    await app.listen({ port: 0, host: '127.0.0.1' })
    const address = app.server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('服务没有拿到监听端口')
    }
    url = `ws://127.0.0.1:${address.port}/ws`
  }

  const ttlMs = 60 * 60 * 1000
  const sids = {
    a: await repos.sessions.create(a.id, ttlMs),
    b: await repos.sessions.create(b.id, ttlMs),
    c: await repos.sessions.create(c.id, ttlMs)
  }

  const sockets: WebSocket[] = []
  const connect = async (sid: string): Promise<WebSocket> => {
    if (url === '') throw new Error('HTTP 测试装配没有监听端口')
    const socket = new WebSocket(url, {
      headers: { Cookie: `im_sid=${sid}`, Origin: defaultOriginOf(url) }
    })
    sockets.push(socket)
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve())
      socket.once('error', reject)
    })
    return socket
  }

  return {
    app,
    repos,
    bus,
    users: { a, b, c },
    sids,
    url,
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

function startPresenceSocket(
  url: string,
  sid: string
): { socket: WebSocket; opened: Promise<void> } {
  const socket = new WebSocket(url, {
    headers: { Cookie: `im_sid=${sid}`, Origin: defaultOriginOf(url) }
  })
  const opened = new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve())
    socket.once('error', reject)
  })
  return { socket, opened }
}

function waitClose(socket: WebSocket, timeoutMs = 3000): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待连接关闭超时')), timeoutMs)
    socket.once('close', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

async function closePresenceSocket(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return
  await new Promise<void>((resolve) => {
    socket.once('close', () => resolve())
    socket.close()
  })
}

async function getPresence(
  app: FastifyInstance,
  sid: string | undefined,
  userIds?: string
): Promise<{ statusCode: number; body: PresenceGetBody }> {
  const url =
    userIds === undefined
      ? '/api/presence'
      : `/api/presence?userIds=${encodeURIComponent(userIds)}`
  const res = await app.inject({
    method: 'GET',
    url,
    ...(sid === undefined ? {} : { cookies: { im_sid: sid } })
  })
  return { statusCode: res.statusCode, body: JSON.parse(res.body) as PresenceGetBody }
}

async function putPresence(
  app: FastifyInstance,
  sid: string | undefined,
  payload: unknown
): Promise<{ statusCode: number; body: PresencePutBody & { error?: string } }> {
  const res = await app.inject({
    method: 'PUT',
    url: '/api/me/presence',
    ...(sid === undefined ? {} : { cookies: { im_sid: sid } }),
    payload: payload as Record<string, unknown>
  })
  return { statusCode: res.statusCode, body: JSON.parse(res.body) as PresencePutBody & { error?: string } }
}

function presenceEntry(body: PresenceGetBody, userId: string): PresenceEntryBody {
  const entry = body.presences?.[userId]
  assert.ok(entry !== undefined, `响应中缺少 ${userId} 的状态`)
  return entry
}

/** 轮询等待条件成立：WS 连接/断开都会异步传播，不能靠固定 sleep */
async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  message: string,
  timeoutMs = 2000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等待超时：${message}`)
}

async function waitForPresence(
  app: FastifyInstance,
  viewerSid: string,
  userId: string,
  predicate: (entry: PresenceEntryBody) => boolean,
  message: string,
  timeoutMs = 2000
): Promise<void> {
  await waitFor(async () => {
    const res = await getPresence(app, viewerSid, userId)
    if (res.statusCode !== 200) return false
    const entry = res.body.presences?.[userId]
    return entry !== undefined && predicate(entry)
  }, message, timeoutMs)
}

async function openDirectConversation(
  app: FastifyInstance,
  sid: string,
  peerId: string
): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations/direct',
    cookies: { im_sid: sid },
    payload: { userId: peerId }
  })
  assert.equal(res.statusCode, 200)
  return (res.json() as { conversation: { id: string } }).conversation.id
}

test('GET /api/presence returns offline entries for unknown and missing rows', async () => {
  const h = await createPresenceHarness()
  try {
    const res = await getPresence(h.app, h.sids.b, `unknown,${h.users.a.id}`)
    assert.equal(res.statusCode, 200)
    const offlineEntry = {
      online: false,
      status: 'offline',
      customStatus: null,
      customEmoji: null,
      updatedAt: null
    }
    assert.deepEqual(presenceEntry(res.body, 'unknown'), offlineEntry)
    assert.deepEqual(presenceEntry(res.body, h.users.a.id), offlineEntry)

    const unauth = await getPresence(h.app, undefined, h.users.a.id)
    assert.equal(unauth.statusCode, 401)
  } finally {
    await h.dispose()
  }
})

test('GET /api/presence validates batch size and dedupes ids', async () => {
  const h = await createPresenceHarness()
  try {
    const tooMany = Array.from({ length: 201 }, (_, index) => `u${index}`).join(',')
    const rejected = await getPresence(h.app, h.sids.a, tooMany)
    assert.equal(rejected.statusCode, 400)
    assert.deepEqual(rejected.body, { error: 'userIds 最多 200 个' })

    const exactly200 = Array.from({ length: 200 }, (_, index) => `u${index}`).join(',')
    const maxRes = await getPresence(h.app, h.sids.a, exactly200)
    assert.equal(maxRes.statusCode, 200)
    assert.equal(Object.keys(maxRes.body.presences ?? {}).length, 200)

    const deduped = await getPresence(h.app, h.sids.a, ` ${h.users.a.id} , ${h.users.a.id},unknown , `)
    assert.equal(deduped.statusCode, 200)
    assert.deepEqual(Object.keys(deduped.body.presences ?? {}), [h.users.a.id, 'unknown'])

    const empty = await getPresence(h.app, h.sids.a, '')
    assert.equal(empty.statusCode, 200)
    assert.deepEqual(empty.body, { presences: {} })
    const missing = await getPresence(h.app, h.sids.a)
    assert.equal(missing.statusCode, 200)
    assert.deepEqual(missing.body, { presences: {} })
    const onlyCommas = await getPresence(h.app, h.sids.a, ' , , ')
    assert.equal(onlyCommas.statusCode, 200)
    assert.deepEqual(onlyCommas.body, { presences: {} })
  } finally {
    await h.dispose()
  }
})

test('PUT /api/me/presence validates and persists manual and custom status', async () => {
  const h = await createPresenceHarness()
  try {
    const before = Date.now()
    const created = await putPresence(h.app, h.sids.a, {
      status: 'busy',
      customStatus: ' 在开会 ',
      customEmoji: '📅',
      ttlSeconds: 3600
    })
    const after = Date.now()
    assert.equal(created.statusCode, 200)
    assert.equal(created.body.presence.userId, h.users.a.id)
    assert.equal(created.body.presence.status, 'busy')
    assert.equal(created.body.presence.customStatus, '在开会')
    assert.equal(created.body.presence.customEmoji, '📅')
    assert.ok(created.body.presence.customExpiresAt !== null)
    const expiresAt = Date.parse(created.body.presence.customExpiresAt ?? '')
    assert.ok(
      expiresAt >= before + 3600_000 - 1000 && expiresAt <= after + 3600_000 + 1000,
      'customExpiresAt 应约为 now + 3600 秒'
    )
    assert.ok(!Number.isNaN(Date.parse(created.body.presence.updatedAt)))

    const offline = await getPresence(h.app, h.sids.b, h.users.a.id)
    assert.equal(offline.statusCode, 200)
    const offlineEntry = presenceEntry(offline.body, h.users.a.id)
    assert.equal(offlineEntry.online, false)
    assert.equal(offlineEntry.status, 'offline')
    assert.equal(offlineEntry.customStatus, '在开会')
    assert.equal(offlineEntry.customEmoji, '📅')
    assert.equal(offlineEntry.updatedAt, created.body.presence.updatedAt)

    const statusOnly = await putPresence(h.app, h.sids.a, { status: 'away' })
    assert.equal(statusOnly.statusCode, 200)
    assert.equal(statusOnly.body.presence.status, 'away')
    assert.equal(statusOnly.body.presence.customStatus, '在开会')
    assert.equal(statusOnly.body.presence.customEmoji, '📅')
    assert.equal(
      statusOnly.body.presence.customExpiresAt,
      created.body.presence.customExpiresAt,
      '未传 ttlSeconds 不改到期时间'
    )

    const cleared = await putPresence(h.app, h.sids.a, {
      status: 'dnd',
      customStatus: null,
      customEmoji: null
    })
    assert.equal(cleared.statusCode, 200)
    assert.equal(cleared.body.presence.status, 'dnd')
    assert.equal(cleared.body.presence.customStatus, null)
    assert.equal(cleared.body.presence.customEmoji, null)
    assert.equal(cleared.body.presence.customExpiresAt, null)

    const noExpiry = await putPresence(h.app, h.sids.a, {
      status: 'online',
      customStatus: 'x',
      ttlSeconds: null
    })
    assert.equal(noExpiry.statusCode, 200)
    assert.equal(noExpiry.body.presence.customStatus, 'x')
    assert.equal(noExpiry.body.presence.customExpiresAt, null)

    const partial = await putPresence(h.app, h.sids.a, {
      status: 'online',
      customStatus: 'x',
      customEmoji: '😀',
      ttlSeconds: 3600
    })
    assert.equal(partial.statusCode, 200)
    const singleClear = await putPresence(h.app, h.sids.a, {
      status: 'online',
      customStatus: '   '
    })
    assert.equal(singleClear.statusCode, 200)
    assert.equal(singleClear.body.presence.customStatus, null, '空白自定义状态视为清空')
    assert.equal(singleClear.body.presence.customEmoji, '😀', '未传的 customEmoji 保持原值')
    assert.equal(
      singleClear.body.presence.customExpiresAt,
      partial.body.presence.customExpiresAt,
      '只清空一项自定义内容时不改到期时间'
    )

    const clearBothByBlank = await putPresence(h.app, h.sids.a, {
      status: 'online',
      customStatus: '  ',
      customEmoji: ''
    })
    assert.equal(clearBothByBlank.statusCode, 200)
    assert.equal(clearBothByBlank.body.presence.customStatus, null)
    assert.equal(clearBothByBlank.body.presence.customEmoji, null)
    assert.equal(
      clearBothByBlank.body.presence.customExpiresAt,
      null,
      '两项都显式清空时清除到期时间'
    )
  } finally {
    await h.dispose()
  }
})

test('PUT /api/me/presence rejects invalid input', async () => {
  const h = await createPresenceHarness()
  try {
    const invalidCases: Array<{ label: string; payload: unknown; expectedError?: string }> = [
      { label: '非法 status', payload: { status: 'invisible' } },
      { label: '缺少 status', payload: {} },
      {
        label: 'customStatus 61 字',
        payload: { status: 'online', customStatus: 'a'.repeat(61) },
        expectedError: '自定义状态不能超过 60 字'
      },
      { label: 'customStatus 非字符串', payload: { status: 'online', customStatus: 123 } },
      {
        label: 'customEmoji 17 字符',
        payload: { status: 'online', customEmoji: 'a'.repeat(17) },
        expectedError: '状态表情不能超过 16 个字符'
      },
      {
        label: 'ttlSeconds 30',
        payload: { status: 'online', customStatus: 'x', ttlSeconds: 30 },
        expectedError: '有效期参数不合法'
      },
      {
        label: 'ttlSeconds 1.5',
        payload: { status: 'online', customStatus: 'x', ttlSeconds: 1.5 },
        expectedError: '有效期参数不合法'
      },
      {
        label: 'ttlSeconds 超上限',
        payload: { status: 'online', customStatus: 'x', ttlSeconds: 2_592_001 },
        expectedError: '有效期参数不合法'
      },
      {
        label: 'ttlSeconds 非数字',
        payload: { status: 'online', customStatus: 'x', ttlSeconds: '3600' },
        expectedError: '有效期参数不合法'
      },
      { label: '未知字段', payload: { status: 'online', unknownField: true } }
    ]
    for (const item of invalidCases) {
      const res = await putPresence(h.app, h.sids.a, item.payload)
      assert.equal(res.statusCode, 400, `${item.label} 必须返回 400`)
      assert.ok(res.body.error !== undefined, `${item.label} 应带错误信息`)
      if (item.expectedError !== undefined) {
        assert.equal(res.body.error, item.expectedError, item.label)
      } else {
        assert.ok(res.body.error.startsWith('请求参数有误：'), `${item.label} 错误文案前缀`)
      }
    }
    assert.equal(await h.repos.presence.find(h.users.a.id), null, '校验失败不能写库')

    // 长度按码点计算：60 个 emoji（UTF-16 长度 120）合法，61 个非法；emoji 字段 16 个合法
    const longOk = await putPresence(h.app, h.sids.a, {
      status: 'online',
      customStatus: '😀'.repeat(60),
      customEmoji: '😀'.repeat(16)
    })
    assert.equal(longOk.statusCode, 200)
    assert.equal(longOk.body.presence.customStatus, '😀'.repeat(60))
    assert.equal(longOk.body.presence.customEmoji, '😀'.repeat(16))
    const tooLong = await putPresence(h.app, h.sids.a, {
      status: 'online',
      customStatus: '😀'.repeat(61)
    })
    assert.equal(tooLong.statusCode, 400)
    assert.equal(tooLong.body.error, '自定义状态不能超过 60 字')
    const emojiTooLong = await putPresence(h.app, h.sids.a, {
      status: 'online',
      customEmoji: '😀'.repeat(17)
    })
    assert.equal(emojiTooLong.statusCode, 400)
    assert.equal(emojiTooLong.body.error, '状态表情不能超过 16 个字符')

    const unauth = await putPresence(h.app, undefined, { status: 'busy' })
    assert.equal(unauth.statusCode, 401)
  } finally {
    await h.dispose()
  }
})

test('expired custom status is cleared without resetting manual status', async () => {
  const h = await createPresenceHarness({ listen: true })
  try {
    const created = await putPresence(h.app, h.sids.a, {
      status: 'busy',
      customStatus: '外出',
      customEmoji: '🚶',
      ttlSeconds: 60
    })
    assert.equal(created.statusCode, 200)

    // 直接改 fake 行把到期时间推到过去，模拟时间流逝
    await h.repos.presence.upsert(h.users.a.id, { customExpiresAt: new Date(Date.now() - 1000) })

    const res = await getPresence(h.app, h.sids.b, h.users.a.id)
    assert.equal(res.statusCode, 200)
    const offlineEntry = presenceEntry(res.body, h.users.a.id)
    assert.equal(offlineEntry.online, false)
    assert.equal(offlineEntry.status, 'offline')
    assert.equal(offlineEntry.customStatus, null)
    assert.equal(offlineEntry.customEmoji, null)

    const row = await h.repos.presence.find(h.users.a.id)
    assert.equal(row?.status, 'busy', '过期只清自定义内容，手动状态保持')
    assert.equal(row?.customStatus, null)
    assert.equal(row?.customEmoji, null)
    assert.equal(row?.customExpiresAt, null, 'GET 触发 clearExpiredCustom 落库')

    // 再次过期后通过 WS 上线查看：手动状态 busy 保持不变（在线状态为 busy）
    await h.repos.presence.upsert(h.users.a.id, {
      customStatus: '外出',
      customEmoji: '🚶',
      customExpiresAt: new Date(Date.now() - 1000)
    })
    await h.connect(h.sids.a)
    await waitForPresence(
      h.app,
      h.sids.b,
      h.users.a.id,
      (entry) => entry.online === true && entry.customStatus === null,
      'A 通过 WS 在线后过期自定义被清理'
    )
    const onlineRes = await getPresence(h.app, h.sids.b, h.users.a.id)
    const onlineEntry = presenceEntry(onlineRes.body, h.users.a.id)
    assert.equal(onlineEntry.online, true)
    assert.equal(onlineEntry.status, 'busy', '在线时展示手动状态 busy')
    assert.equal(onlineEntry.customStatus, null)
    assert.equal(onlineEntry.customEmoji, null)
    assert.equal((await h.repos.presence.find(h.users.a.id))?.customExpiresAt, null)
  } finally {
    await h.dispose()
  }
})

test('PUT replaces expired custom status without resurrecting old expiry or expired fields', async () => {
  const h = await createPresenceHarness({ listen: true })
  try {
    // 构造「已过期但尚未被 GET 的 clearExpiredCustom 清掉」的既有行
    await h.repos.presence.upsert(h.users.a.id, {
      status: 'busy',
      customStatus: '旧状态',
      customEmoji: '📅',
      customExpiresAt: new Date(Date.now() - 1000)
    })
    await h.connect(h.sids.a)
    await waitFor(() => h.bus.subscribed.includes(h.users.a.id), 'A 完成订阅')

    const res = await putPresence(h.app, h.sids.a, { status: 'away', customStatus: '新状态' })
    assert.equal(res.statusCode, 200)
    assert.equal(res.body.presence.status, 'away')
    assert.equal(res.body.presence.customStatus, '新状态', '新自定义状态不能被旧过期时间立刻判为过期')
    assert.equal(res.body.presence.customEmoji, null, '过期的旧 emoji 视为 null，不能被带回来')
    assert.equal(res.body.presence.customExpiresAt, null, '未传 ttlSeconds 时清掉残留的过期时间')

    const events = h.bus.published.filter(
      (item) => (item.payload as { type?: string }).type === 'presence_updated'
    )
    assert.equal(events.length, 1)
    const broadcast = events[0]?.payload as {
      type: string
      userId: string
      presence: {
        online: boolean
        status: string
        customStatus: string | null
        customEmoji: string | null
        updatedAt: Date | null
      }
    }
    assert.equal(broadcast.type, 'presence_updated')
    assert.equal(broadcast.userId, h.users.a.id)
    assert.equal(broadcast.presence.online, true)
    assert.equal(broadcast.presence.status, 'away')
    assert.equal(broadcast.presence.customStatus, '新状态', '广播的 effective 状态必须包含新自定义状态')
    assert.equal(broadcast.presence.customEmoji, null)

    // 随后 GET 不能把刚保存的新状态清掉
    const fetched = await getPresence(h.app, h.sids.b, h.users.a.id)
    assert.equal(fetched.statusCode, 200)
    const onlineEntry = presenceEntry(fetched.body, h.users.a.id)
    assert.equal(onlineEntry.online, true)
    assert.equal(onlineEntry.status, 'away')
    assert.equal(onlineEntry.customStatus, '新状态')
    assert.equal(onlineEntry.customEmoji, null)
    const row = await h.repos.presence.find(h.users.a.id)
    assert.equal(row?.customStatus, '新状态')
    assert.equal(row?.customEmoji, null)
    assert.equal(row?.customExpiresAt, null)

    // 即使随后传入新的 ttlSeconds，过期的旧字段也不能被新到期时间复活
    await h.repos.presence.upsert(h.users.a.id, {
      customStatus: '旧状态',
      customEmoji: '📅',
      customExpiresAt: new Date(Date.now() - 1000)
    })
    const withTtl = await putPresence(h.app, h.sids.a, {
      status: 'busy',
      customStatus: '带期限',
      ttlSeconds: 60
    })
    assert.equal(withTtl.statusCode, 200)
    assert.equal(withTtl.body.presence.customStatus, '带期限')
    assert.equal(withTtl.body.presence.customEmoji, null, '未传的过期旧 emoji 不应被新 ttl 复活')
    assert.ok(withTtl.body.presence.customExpiresAt !== null)
  } finally {
    await h.dispose()
  }
})

test('WS connections drive online state and disconnect cleans up', async () => {
  const h = await createPresenceHarness({ listen: true })
  try {
    // 尚未连接时离线
    const initial = await getPresence(h.app, h.sids.b, h.users.a.id)
    assert.equal(presenceEntry(initial.body, h.users.a.id).online, false)

    // 鉴权失败的连接（停用账号）不能计入在线
    const inactive = await h.repos.users.upsertBySsoSub({
      ssoSub: 'D104',
      name: '离职员工',
      dept: '研发部',
      status: 'inactive',
      isAdmin: false
    })
    const inactiveSid = await h.repos.sessions.create(inactive.id, 60 * 60 * 1000)
    const rejected = startPresenceSocket(h.url, inactiveSid)
    h.sockets.push(rejected.socket)
    const rejectedClose = waitClose(rejected.socket)
    await rejected.opened.catch(() => undefined)
    assert.equal(await rejectedClose, 1008)
    const rejectedPresence = await getPresence(h.app, h.sids.b, inactive.id)
    assert.equal(presenceEntry(rejectedPresence.body, inactive.id).online, false)

    // 第一条连接上线
    const first = await h.connect(h.sids.a)
    await waitForPresence(
      h.app,
      h.sids.b,
      h.users.a.id,
      (entry) => entry.online === true && entry.status === 'online',
      'A 第一条连接上线'
    )

    // 第二条连接（多设备）：都完成订阅后仍在线
    const second = await h.connect(h.sids.a)
    await waitFor(
      () => h.bus.subscribed.filter((userId) => userId === h.users.a.id).length === 2,
      'A 两条连接都完成订阅'
    )
    const bothOnline = await getPresence(h.app, h.sids.b, h.users.a.id)
    assert.equal(presenceEntry(bothOnline.body, h.users.a.id).online, true)

    // 关闭一条：仍在线
    await closePresenceSocket(first)
    await waitFor(
      () => h.bus.unsubscribes.filter((userId) => userId === h.users.a.id).length === 1,
      '第一条连接清理完成'
    )
    const stillOnline = await getPresence(h.app, h.sids.b, h.users.a.id)
    assert.equal(
      presenceEntry(stillOnline.body, h.users.a.id).online,
      true,
      '同一用户多设备断掉一条仍应在线'
    )

    // 关闭最后一条：最终离线
    await closePresenceSocket(second)
    await waitForPresence(
      h.app,
      h.sids.b,
      h.users.a.id,
      (entry) => entry.online === false && entry.status === 'offline',
      '最后一条连接断开后离线'
    )

    // 总线不可用关闭全部连接时，在线计数同样归零（不泄漏）
    await h.connect(h.sids.a)
    await waitForPresence(h.app, h.sids.b, h.users.a.id, (entry) => entry.online === true, 'A 重新上线')
    h.bus.triggerUnavailable(new Error('Redis 连续发布失败'))
    await waitForPresence(
      h.app,
      h.sids.b,
      h.users.a.id,
      (entry) => entry.online === false && entry.status === 'offline',
      '总线不可用关闭连接后离线'
    )
  } finally {
    await h.dispose()
  }
})

test('PUT broadcasts presence_updated to self and direct peers', async () => {
  const h = await createPresenceHarness({ listen: true })
  try {
    await openDirectConversation(h.app, h.sids.a, h.users.b.id)

    // A 通过 WS 在线，使广播内容里是在线状态 + 手动忙碌
    await h.connect(h.sids.a)
    await waitFor(() => h.bus.subscribed.includes(h.users.a.id), 'A 完成订阅')

    const res = await putPresence(h.app, h.sids.a, { status: 'busy', customStatus: '在开会' })
    assert.equal(res.statusCode, 200)

    interface PresenceUpdatedPayload {
      type: string
      userId: string
      presence: {
        online: boolean
        status: string
        customStatus: string | null
        customEmoji: string | null
        updatedAt: Date | null
      }
    }
    const events = h.bus.published.filter(
      (item) => (item.payload as { type?: string }).type === 'presence_updated'
    )
    assert.equal(events.length, 2, '只应向本人与单聊对端各推一次')
    assert.deepEqual(
      events.map((item) => item.userId).sort(),
      [h.users.a.id, h.users.b.id].sort()
    )
    assert.ok(
      !events.some((item) => item.userId === h.users.c.id),
      '无关用户 C 不能收到 presence_updated'
    )
    for (const event of events) {
      const payload = event.payload as PresenceUpdatedPayload
      assert.equal(payload.type, 'presence_updated')
      assert.equal(payload.userId, h.users.a.id)
      assert.equal(payload.presence.online, true)
      assert.equal(payload.presence.status, 'busy')
      assert.equal(payload.presence.customStatus, '在开会')
      assert.equal(payload.presence.customEmoji, null)
      assert.ok(payload.presence.updatedAt instanceof Date)
    }

    // 广播抛错时 PUT 仍返回 200，且不泄露底层错误详情
    h.bus.publish = async () => {
      throw new Error('Redis 不可用 secret=xyz')
    }
    const failedBroadcast = await putPresence(h.app, h.sids.a, { status: 'away' })
    assert.equal(failedBroadcast.statusCode, 200)
    assert.equal(failedBroadcast.body.presence.status, 'away')
    assert.ok(!JSON.stringify(failedBroadcast.body).includes('secret'))
    assert.equal((await h.repos.presence.find(h.users.a.id))?.status, 'away')
  } finally {
    await h.dispose()
  }
})
