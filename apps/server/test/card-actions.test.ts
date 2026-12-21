import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import {
  CALLBACK_NOT_CONFIGURED,
  CALLBACK_UNRESPONSIVE,
  verifyCardCallback,
  type CardActionStore
} from '../src/chat/cardActions.ts'
import type { AuditEntry } from '../src/audit.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// 卡片动作点击：权限、幂等、白名单、签名、上游失败、发卡片时的校验。
// 全部走内存 fake + 注入的假 fetch，绝不连 Redis / 外网。

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

const CALLBACK_HOST = 'biz.example.com:8443'
const CALLBACK_SECRET = 'card-callback-secret'

interface FetchCall {
  url: string
  init: RequestInit
}

interface Harness {
  app: FastifyInstance
  repos: Repos
  users: { a: UserRow; b: UserRow; c: UserRow }
  sids: { a: string; b: string; c: string }
  conversationId: string
  fetchCalls: FetchCall[]
  audit: AuditEntry[]
  /** 已抢到的幂等键（假 Redis），用于断言第二次点击不再回调 */
  seenKeys: Set<string>
}

interface HarnessOptions {
  allowedHosts?: string[]
  secret?: string | null
  fetchStatus?: number
  fetchBody?: string
  now?: () => Date
}

/** 假 Redis：只实现 SET NX 语义 */
function createFakeStore(seen: Set<string>): CardActionStore {
  return {
    async setIfAbsent(key: string): Promise<boolean> {
      if (seen.has(key)) return false
      seen.add(key)
      return true
    }
  }
}

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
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

  const fetchCalls: FetchCall[] = []
  const audit: AuditEntry[] = []
  const seenKeys = new Set<string>()
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    fetchCalls.push({ url: String(input), init: init ?? {} })
    return new Response(options.fetchBody ?? 'upstream-ok', {
      status: options.fetchStatus ?? 200
    })
  }) as typeof fetch

  const app = buildApp({
    config,
    repos,
    cardAction: {
      store: createFakeStore(seenKeys),
      allowedHosts: options.allowedHosts ?? [CALLBACK_HOST],
      secret: options.secret === undefined ? CALLBACK_SECRET : options.secret,
      fetch: fetchImpl,
      audit: {
        async record(entry: AuditEntry): Promise<void> {
          audit.push(entry)
        }
      },
      now: options.now ?? (() => new Date('2026-01-02T03:04:05.000Z'))
    }
  })

  const ttlMs = 60 * 60 * 1000
  const sids = {
    a: await repos.sessions.create(a.id, ttlMs),
    b: await repos.sessions.create(b.id, ttlMs),
    c: await repos.sessions.create(c.id, ttlMs)
  }

  const direct = await app.inject({
    method: 'POST',
    url: '/api/conversations/direct',
    cookies: { im_sid: sids.a },
    payload: { userId: b.id }
  })
  assert.equal(direct.statusCode, 200)
  const conversationId = (direct.json() as { conversation: { id: string } }).conversation.id

  return { app, repos, users: { a, b, c }, sids, conversationId, fetchCalls, audit, seenKeys }
}

function sendCard(
  app: FastifyInstance,
  sid: string,
  conversationId: string,
  card: unknown,
  clientMsgId = 'card-1'
) {
  return app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/messages`,
    cookies: { im_sid: sid },
    payload: { clientMsgId, type: 'card', card }
  })
}

function click(
  app: FastifyInstance,
  sid: string,
  conversationId: string,
  messageId: string,
  actionId: string
) {
  return app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/messages/${messageId}/actions/${actionId}`,
    cookies: { im_sid: sid }
  })
}

/** 发一张卡片并返回 messageId */
async function seedCard(
  app: FastifyInstance,
  sid: string,
  conversationId: string,
  card: unknown
): Promise<string> {
  const res = await sendCard(app, sid, conversationId, card)
  assert.equal(res.statusCode, 200, res.body)
  return (res.json() as { message: { id: string } }).message.id
}

const callbackCard = {
  title: '审批提醒',
  text: '请处理',
  callbackUrl: `https://${CALLBACK_HOST}/hook`,
  actions: [{ id: 'approve', label: '同意', kind: 'callback', payload: { orderId: 'O-1' } }]
}

test('卡片点击：非成员、已撤回、动作不存在、非卡片消息一律 404', async () => {
  const h = await createHarness()
  const messageId = await seedCard(h.app, h.sids.a, h.conversationId, callbackCard)

  // 非成员
  const outsider = await click(h.app, h.sids.c, h.conversationId, messageId, 'approve')
  assert.equal(outsider.statusCode, 404)

  // 动作不存在
  const missingAction = await click(h.app, h.sids.b, h.conversationId, messageId, 'nope')
  assert.equal(missingAction.statusCode, 404)

  // 非卡片消息
  const text = await h.app.inject({
    method: 'POST',
    url: `/api/conversations/${h.conversationId}/messages`,
    cookies: { im_sid: h.sids.a },
    payload: { clientMsgId: 'text-1', text: '普通消息' }
  })
  assert.equal(text.statusCode, 200)
  const textId = (text.json() as { message: { id: string } }).message.id
  const onText = await click(h.app, h.sids.a, h.conversationId, textId, 'approve')
  assert.equal(onText.statusCode, 404)

  // 已撤回
  const revoke = await h.app.inject({
    method: 'POST',
    url: `/api/conversations/${h.conversationId}/messages/${messageId}/revoke`,
    cookies: { im_sid: h.sids.a }
  })
  assert.equal(revoke.statusCode, 200)
  const revoked = await click(h.app, h.sids.b, h.conversationId, messageId, 'approve')
  assert.equal(revoked.statusCode, 404)

  // 全部 404 都不应发起任何出站请求
  assert.equal(h.fetchCalls.length, 0)
})

test('kind=url：只返回地址，服务端不发起任何出站请求', async () => {
  const h = await createHarness()
  const messageId = await seedCard(h.app, h.sids.a, h.conversationId, {
    title: '查看订单',
    actions: [
      { id: 'open', label: '打开', kind: 'url', url: 'https://biz.example.com/orders/1' }
    ]
  })

  const res = await click(h.app, h.sids.b, h.conversationId, messageId, 'open')
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { ok: true, url: 'https://biz.example.com/orders/1' })
  assert.equal(h.fetchCalls.length, 0, 'url 动作绝不能由服务端代发请求')
})

test('callback：白名单未配置返回 503，不发起请求', async () => {
  const h = await createHarness({ allowedHosts: [], secret: CALLBACK_SECRET })
  const messageId = await seedCard(h.app, h.sids.a, h.conversationId, callbackCard)

  const res = await click(h.app, h.sids.a, h.conversationId, messageId, 'approve')
  assert.equal(res.statusCode, 503)
  assert.equal((res.json() as { error: string }).error, CALLBACK_NOT_CONFIGURED)
  assert.equal(h.fetchCalls.length, 0)
})

test('callback：签名密钥未配置同样 503（功能关闭）', async () => {
  const h = await createHarness({ allowedHosts: [CALLBACK_HOST], secret: null })
  const messageId = await seedCard(h.app, h.sids.a, h.conversationId, callbackCard)

  const res = await click(h.app, h.sids.a, h.conversationId, messageId, 'approve')
  assert.equal(res.statusCode, 503)
  assert.equal((res.json() as { error: string }).error, CALLBACK_NOT_CONFIGURED)
  assert.equal(h.fetchCalls.length, 0)
})

test('callback：目标不在白名单返回 403，不发起请求', async () => {
  const h = await createHarness({ allowedHosts: ['other.example.com:8443'] })
  const messageId = await seedCard(h.app, h.sids.a, h.conversationId, callbackCard)

  const res = await click(h.app, h.sids.a, h.conversationId, messageId, 'approve')
  assert.equal(res.statusCode, 403)
  assert.equal(h.fetchCalls.length, 0)
})

test('callback：命中白名单发起一次 POST，签名与请求头可验证', async () => {
  const h = await createHarness()
  const messageId = await seedCard(h.app, h.sids.a, h.conversationId, callbackCard)

  const res = await click(h.app, h.sids.b, h.conversationId, messageId, 'approve')
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { ok: true })
  assert.equal(h.fetchCalls.length, 1)

  const call = h.fetchCalls[0]
  assert.ok(call !== undefined)
  assert.equal(call.url, `https://${CALLBACK_HOST}/hook`)
  assert.equal(call.init.method, 'POST')

  const headers = call.init.headers as Record<string, string>
  const body = String(call.init.body)
  const parsed = JSON.parse(body) as Record<string, unknown>
  assert.equal(parsed.messageId, messageId)
  assert.equal(parsed.actionId, 'approve')
  assert.equal(parsed.actionLabel, '同意')
  assert.equal(parsed.conversationId, h.conversationId)
  assert.equal(parsed.userId, h.users.b.id)
  assert.equal(parsed.ssoSub, 'B002')
  assert.equal(parsed.userName, '员工乙')
  assert.deepEqual(parsed.payload, { orderId: 'O-1' })
  assert.equal(parsed.clickedAt, '2026-01-02T03:04:05.000Z')

  const timestamp = headers['x-im-timestamp']
  assert.ok(timestamp !== undefined)
  assert.equal(timestamp, String(Math.floor(Date.parse(parsed.clickedAt as string) / 1000)))
  assert.equal(headers['idempotency-key'], `${messageId}:approve:${h.users.b.id}`)

  const signature = headers['x-im-signature']
  assert.ok(signature !== undefined)
  assert.match(signature, /^sha256=[0-9a-f]{64}$/)

  // 自己算一遍 HMAC 比对，不依赖被测的签名函数
  const expected = createHmac('sha256', CALLBACK_SECRET)
    .update(`${timestamp}.${body}`)
    .digest('hex')
  assert.equal(signature, `sha256=${expected}`)
  assert.equal(verifyCardCallback(signature.slice('sha256='.length), timestamp, body, CALLBACK_SECRET), true)

  // 成功审计：detail 只放定位信息，不放 payload
  assert.equal(h.audit.length, 1)
  assert.equal(h.audit[0]?.action, 'card_action')
  assert.deepEqual(h.audit[0]?.detail, {
    messageId,
    actionId: 'approve',
    userId: h.users.b.id
  })
  assert.ok(!JSON.stringify(h.audit[0]?.detail).includes('O-1'))
})

test('callback：上游非 2xx 返回 ok=false，且不泄露上游响应体', async () => {
  const h = await createHarness({ fetchStatus: 500, fetchBody: 'INTERNAL-UPSTREAM-SECRET' })
  const messageId = await seedCard(h.app, h.sids.a, h.conversationId, callbackCard)

  const res = await click(h.app, h.sids.a, h.conversationId, messageId, 'approve')
  assert.equal(res.statusCode, 502)
  const text = res.body
  assert.ok(!text.includes('INTERNAL-UPSTREAM-SECRET'))
  const body = res.json() as { ok: boolean; error: string }
  assert.equal(body.ok, false)
  assert.equal(body.error, CALLBACK_UNRESPONSIVE)
  assert.equal(h.audit[0]?.action, 'card_action_failed')
  assert.deepEqual(h.audit[0]?.detail, {
    messageId,
    actionId: 'approve',
    userId: h.users.a.id
  })
})

test('幂等：连续两次点击第二次 duplicate=true，业务系统只被调用一次', async () => {
  const h = await createHarness()
  const messageId = await seedCard(h.app, h.sids.a, h.conversationId, callbackCard)

  const first = await click(h.app, h.sids.a, h.conversationId, messageId, 'approve')
  assert.equal(first.statusCode, 200)
  assert.deepEqual(first.json(), { ok: true })

  const second = await click(h.app, h.sids.a, h.conversationId, messageId, 'approve')
  assert.equal(second.statusCode, 200)
  assert.deepEqual(second.json(), { ok: true, duplicate: true })

  assert.equal(h.fetchCalls.length, 1, '重复点击不能再次回调业务系统')
  assert.equal(h.audit.length, 1, '重复点击不能重复写审计')
  assert.ok(h.seenKeys.has(`im:card-action:${messageId}:approve:${h.users.a.id}`))
})

test('发卡片校验：javascript: 链接、重复 id、payload 超 2KB 均返回 400', async () => {
  const h = await createHarness()

  const javascriptUrl = await sendCard(h.app, h.sids.a, h.conversationId, {
    title: '危险链接',
    actions: [{ id: 'x', label: '点击', kind: 'url', url: 'javascript:alert(1)' }]
  })
  assert.equal(javascriptUrl.statusCode, 400)

  const duplicateId = await sendCard(h.app, h.sids.a, h.conversationId, {
    title: '重复 id',
    actions: [
      { id: 'same', label: '一', kind: 'url', url: 'https://e.com/1' },
      { id: 'same', label: '二', kind: 'url', url: 'https://e.com/2' }
    ]
  })
  assert.equal(duplicateId.statusCode, 400)

  const hugePayload = await sendCard(h.app, h.sids.a, h.conversationId, {
    title: 'payload 太大',
    callbackUrl: `https://${CALLBACK_HOST}/hook`,
    actions: [{ id: 'big', label: '提交', kind: 'callback', payload: 'x'.repeat(2049) }]
  })
  assert.equal(hugePayload.statusCode, 400)

  // 一条都不该落库
  assert.deepEqual(
    await h.repos.messages.list({ conversationId: h.conversationId, limit: 10 }),
    []
  )
})
