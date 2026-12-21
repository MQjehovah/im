import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import type { OidcPort } from '../src/auth/routes.ts'
import {
  RATE_LIMITED_MESSAGE,
  createRateLimiter,
  type RateLimitStore
} from '../src/lib/ratelimit.ts'
import type { Repos } from '../src/repos/types.ts'
import type { ObjectStore } from '../src/storage/s3.ts'
import { createFakeRepos } from './fakes.ts'

// 限流测试：全部使用假 Redis（内存计数 + 可注入时钟），绝不连真 Redis。

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

/** 假 Redis：只实现限流用到的 incr / pexpire，窗口过期由注入的时钟推进 */
interface FakeStore extends RateLimitStore {
  counts: Map<string, number>
  /** key -> 过期时刻（毫秒），用于断言「只在首次自增时设置 TTL」 */
  expirations: Map<string, number>
  /** 置为 true 后所有命令都抛错，模拟 Redis 故障 */
  failing: boolean
}

function createFakeStore(clock: { now: number }): FakeStore {
  const store: FakeStore = {
    counts: new Map(),
    expirations: new Map(),
    failing: false,

    async incr(key: string): Promise<number> {
      if (store.failing) throw new Error('Redis 连接不可用')
      const next = (store.counts.get(key) ?? 0) + 1
      store.counts.set(key, next)
      return next
    },

    async pexpire(key: string, milliseconds: number): Promise<unknown> {
      if (store.failing) throw new Error('Redis 连接不可用')
      store.expirations.set(key, clock.now + milliseconds)
      return 1
    }
  }
  return store
}

test('限流：前 N 次放行，第 N+1 次拒绝（并给出 Retry-After）', async () => {
  const clock = { now: 1_700_000_000_000 }
  const store = createFakeStore(clock)
  const rateLimit = createRateLimiter({ store, now: () => clock.now, prefix: 't:' })

  for (let i = 1; i <= 3; i += 1) {
    const result = await rateLimit({ key: 'msg:u1', limit: 3, windowMs: 10_000 })
    assert.equal(result.allowed, true, `第 ${i} 次必须放行`)
    assert.equal(result.remaining, 3 - i)
    assert.equal(result.degraded, false)
  }

  const blocked = await rateLimit({ key: 'msg:u1', limit: 3, windowMs: 10_000 })
  assert.equal(blocked.allowed, false, '第 4 次必须拒绝')
  assert.equal(blocked.remaining, 0)
  // 窗口是 10 秒且当前位于窗口中间，Retry-After 必须落在 1..10 秒之间
  assert.ok(blocked.retryAfterSeconds >= 1 && blocked.retryAfterSeconds <= 10)

  // TTL 只在首次自增时设置：3 次请求 + 1 次被拒，expirations 里只应有 1 个 key
  assert.equal(store.expirations.size, 1)
})

test('限流：窗口过期后恢复（新窗口重新计数）', async () => {
  const clock = { now: 1_700_000_000_000 }
  const store = createFakeStore(clock)
  const rateLimit = createRateLimiter({ store, now: () => clock.now })

  for (let i = 0; i < 2; i += 1) {
    assert.equal((await rateLimit({ key: 'msg:u1', limit: 2, windowMs: 10_000 })).allowed, true)
  }
  assert.equal((await rateLimit({ key: 'msg:u1', limit: 2, windowMs: 10_000 })).allowed, false)

  // 推进一个完整窗口：bucket 变化 -> 新 key -> 计数从头开始
  clock.now += 10_000
  const after = await rateLimit({ key: 'msg:u1', limit: 2, windowMs: 10_000 })
  assert.equal(after.allowed, true, '窗口过期后必须恢复放行')
  assert.equal(after.remaining, 1)
})

test('限流：Redis 故障时降级放行，且同一段故障只告警一次', async () => {
  const clock = { now: 1_700_000_000_000 }
  const store = createFakeStore(clock)
  const errors: unknown[] = []
  const rateLimit = createRateLimiter({
    store,
    now: () => clock.now,
    onError: (error) => errors.push(error)
  })

  store.failing = true
  for (let i = 0; i < 5; i += 1) {
    const result = await rateLimit({ key: 'msg:u1', limit: 1, windowMs: 10_000 })
    assert.equal(result.allowed, true, 'Redis 故障必须放行（限流是保护不是门禁）')
    assert.equal(result.degraded, true)
    assert.equal(result.retryAfterSeconds, 0)
  }
  assert.equal(errors.length, 1, '同一次故障只记一条 warn，不能刷屏')

  // Redis 恢复后继续按正常规则计数
  store.failing = false
  assert.equal((await rateLimit({ key: 'msg:u1', limit: 1, windowMs: 10_000 })).allowed, true)
  clock.now += 10_000
  assert.equal((await rateLimit({ key: 'msg:u1', limit: 1, windowMs: 10_000 })).allowed, true)
  assert.equal((await rateLimit({ key: 'msg:u1', limit: 1, windowMs: 10_000 })).allowed, false)
})

test('限流：不同 key 互不影响（同一用户在两个维度上的计数独立）', async () => {
  const clock = { now: 1_700_000_000_000 }
  const store = createFakeStore(clock)
  const rateLimit = createRateLimiter({ store, now: () => clock.now })

  assert.equal((await rateLimit({ key: 'msg:u1', limit: 1, windowMs: 1000 })).allowed, true)
  assert.equal((await rateLimit({ key: 'msg:u1', limit: 1, windowMs: 1000 })).allowed, false)
  // 换了前缀（上传维度）后计数从 0 开始
  assert.equal((await rateLimit({ key: 'upload:u1', limit: 1, windowMs: 1000 })).allowed, true)
})

// ---------------------------------------------------------------------------
// 路由接线：验证三条路由真的挂上了限流，且 429 带 Retry-After 与中文文案
// ---------------------------------------------------------------------------

/** 假对象存储：只需要能接住上传，不关心内容 */
function createFakeStoreObject(): ObjectStore {
  return {
    async ensureBucket(): Promise<void> {},
    async put(): Promise<void> {},
    async get(): Promise<NodeJS.ReadableStream> {
      return Readable.from([Buffer.from('x')])
    },
    async remove(): Promise<void> {}
  }
}

/** 固定值的假 OIDC：登录路由只需要能生成跳转地址 */
function createFakeOidc(): OidcPort {
  return {
    createPkce: () => ({ verifier: 'v', challenge: 'c' }),
    createStateNonce: () => ({ state: 's', nonce: 'n' }),
    buildAuthorizeUrl: (p) => `https://auth.example/authorize?state=${p.state}`,
    exchangeCode: async () => ({ idToken: 'id', accessToken: 'at' }),
    verifyIdToken: async () => ({ sub: 'S1', name: '员工甲', dept: '研发部', roles: [] })
  }
}

interface Harness {
  app: FastifyInstance
  repos: Repos
  sid: string
  conversationId: string
  /** 已用的假时钟：所有测试在同一个窗口内，不会被窗口边界干扰 */
  clock: { now: number }
}

async function createHarness(): Promise<Harness> {
  const repos = createFakeRepos()
  const user = await repos.users.upsertBySsoSub({
    ssoSub: 'A001',
    name: '员工甲',
    dept: '研发部',
    status: 'active',
    isAdmin: false
  })
  const peer = await repos.users.upsertBySsoSub({
    ssoSub: 'B002',
    name: '员工乙',
    dept: '产品部',
    status: 'active',
    isAdmin: false
  })
  const conversation = await repos.conversations.createDirect(user.id, peer.id)
  const clock = { now: 1_700_000_000_000 }
  const rateLimit = createRateLimiter({ store: createFakeStore(clock), now: () => clock.now })

  const app = buildApp({
    config,
    repos,
    oidc: createFakeOidc(),
    objectStore: createFakeStoreObject(),
    rateLimit
  })
  const sid = await repos.sessions.create(user.id, 60 * 60 * 1000)
  return { app, repos, sid, conversationId: conversation.id, clock }
}

test('限流接线：发消息第 21 条返回 429，且被拒的那条没有落库', async () => {
  const h = await createHarness()
  try {
    for (let i = 1; i <= 20; i += 1) {
      const res = await h.app.inject({
        method: 'POST',
        url: `/api/conversations/${h.conversationId}/messages`,
        cookies: { im_sid: h.sid },
        payload: { clientMsgId: `m-${i}`, text: `第 ${i} 条` }
      })
      assert.equal(res.statusCode, 200, `第 ${i} 条应放行，实际 ${res.statusCode}`)
    }

    const blocked = await h.app.inject({
      method: 'POST',
      url: `/api/conversations/${h.conversationId}/messages`,
      cookies: { im_sid: h.sid },
      payload: { clientMsgId: 'm-21', text: '第 21 条' }
    })
    assert.equal(blocked.statusCode, 429)
    assert.equal((JSON.parse(blocked.body) as { error: string }).error, RATE_LIMITED_MESSAGE)
    const retryAfter = blocked.headers['retry-after']
    assert.ok(retryAfter !== undefined, '429 必须带 Retry-After')
    assert.ok(Number(retryAfter) >= 1)

    // 被限流的那条不能进库：否则「限流」只是给客户端看了个 429
    const list = await h.app.inject({
      method: 'GET',
      url: `/api/conversations/${h.conversationId}/messages`,
      cookies: { im_sid: h.sid }
    })
    const body = JSON.parse(list.body) as { messages: Array<{ seq: number }> }
    assert.equal(body.messages.length, 20)
    assert.equal(body.messages[19]?.seq, 20)
  } finally {
    await h.app.close()
  }
})

test('限流接线：上传第 11 次返回 429', async () => {
  const h = await createHarness()
  try {
    const upload = async () => {
      const boundary = `----imtest${randomUUID()}`
      const payload = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\nfile\r\n`
        ),
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n` +
            `Content-Type: text/plain\r\n\r\nhello\r\n`
        ),
        Buffer.from(`--${boundary}--\r\n`)
      ])
      return h.app.inject({
        method: 'POST',
        url: '/api/attachments',
        cookies: { im_sid: h.sid },
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload
      })
    }

    for (let i = 1; i <= 10; i += 1) {
      const res = await upload()
      assert.equal(res.statusCode, 200, `第 ${i} 次上传应放行，实际 ${res.statusCode}`)
    }
    const blocked = await upload()
    assert.equal(blocked.statusCode, 429)
    assert.equal((JSON.parse(blocked.body) as { error: string }).error, RATE_LIMITED_MESSAGE)
    assert.ok(blocked.headers['retry-after'] !== undefined)
  } finally {
    await h.app.close()
  }
})

test('限流接线：登录第 31 次返回 429（按 IP）', async () => {
  const repos = createFakeRepos()
  const clock = { now: 1_700_000_000_000 }
  const rateLimit = createRateLimiter({ store: createFakeStore(clock), now: () => clock.now })
  const app = buildApp({ config, repos, oidc: createFakeOidc(), rateLimit })

  try {
    for (let i = 1; i <= 30; i += 1) {
      const res = await app.inject({ method: 'GET', url: '/api/auth/login' })
      assert.equal(res.statusCode, 302, `第 ${i} 次登录应跳转 SSO，实际 ${res.statusCode}`)
    }
    const blocked = await app.inject({ method: 'GET', url: '/api/auth/login' })
    assert.equal(blocked.statusCode, 429)
    assert.equal((JSON.parse(blocked.body) as { error: string }).error, RATE_LIMITED_MESSAGE)
    assert.ok(blocked.headers['retry-after'] !== undefined)
  } finally {
    await app.close()
  }
})
