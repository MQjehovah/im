import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { decryptSecret, encryptSecret } from '../src/lib/secretBox.ts'
import type { SsoTokenService } from '../src/auth/ssoTokens.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.test',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48),
  IM_RAG_BASE_URL: 'https://rag.test/rag',
  IM_AGENT_BASE_URL: 'https://agent.test/agent',
  IM_SSO_TOKEN_URL: 'https://auth.test/token'
} as NodeJS.ProcessEnv)

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

interface RecordedCall {
  url: string
  method: string
  authorization: string
  body: string
  form: URLSearchParams
}

function createUpstreamFake() {
  const calls: RecordedCall[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = new Headers(init?.headers)
    const body = typeof init?.body === 'string' ? init.body : ''
    const call: RecordedCall = {
      url,
      method,
      authorization: headers.get('authorization') ?? '',
      body,
      form: new URLSearchParams(body)
    }
    calls.push(call)

    if (url === 'https://auth.test/token') {
      if (call.form.get('grant_type') === 'refresh_token') {
        const presented = call.form.get('refresh_token') ?? ''
        const n = Number(presented.replace(/^r-/, '')) || 1
        return jsonResponse({ id_token: `id-${n + 1}`, refresh_token: `r-${n + 1}` })
      }
      if (call.form.get('grant_type')?.startsWith('urn:ietf:params:oauth:grant-type:token-exchange')) {
        return jsonResponse({
          access_token: `tok:${call.form.get('audience')}:${call.form.get('subject_token')}`,
          expires_in: 3600
        })
      }
      return jsonResponse({ error: 'invalid_grant' }, 400)
    }

    if (url.startsWith('https://rag.test/rag/')) {
      assert.equal(call.authorization, 'Bearer tok:gateway:id-2')
      const path = new URL(url).pathname
      if (path === '/rag/api/notebooks') {
        return jsonResponse({ notebooks: [{ id: 'nb1', name: '产品知识库' }], unassigned_count: 0 })
      }
      if (path === '/rag/api/pages' && method === 'POST') {
        return jsonResponse({ id: 'n1', title: '新笔记', content: '正文', notebook_id: 'nb1' })
      }
      if (path === '/rag/api/pages' && method === 'GET') {
        return jsonResponse({ items: [], total: 0, page: 1, page_size: 50 })
      }
      if (path === '/rag/api/search' && method === 'POST') {
        return jsonResponse({ results: [{ id: 'n1', title: '新笔记', content: '正文', score: 0.9, source: 'bm25' }] })
      }
      return jsonResponse({ ok: true })
    }

    if (url.startsWith('https://agent.test/agent/')) {
      assert.equal(call.authorization, 'Bearer tok:agent:id-3')
      const parsed = new URL(url)
      if (parsed.pathname === '/agent/api/agent/status') {
        return jsonResponse({
          name: '零号员工',
          description: '在线 AI 同事',
          status: 'idle',
          model: 'mock-model',
          tools: ['a', 'b'],
          subagents: []
        })
      }
      if (parsed.pathname === '/agent/api/agent/sessions/history') {
        return jsonResponse({ total: 1, sessions: [{ id: 'web:1', title: '最近对话' }] })
      }
      if (parsed.pathname === '/agent/api/chat' && method === 'POST') {
        return jsonResponse({ session_id: 'web:2', status: 'processing' })
      }
      if (parsed.pathname === '/agent/api/chat/stream' && method === 'POST') {
        return new Response(
          `data: ${JSON.stringify({ type: 'token', content: '你好，' })}\n\n` +
            `data: ${JSON.stringify({ type: 'done', content: '你好，我是零号员工', session_id: 'web:3' })}\n\n`,
          { status: 200, headers: { 'content-type': 'text/event-stream' } }
        )
      }
      return jsonResponse({ ok: true })
    }

    return jsonResponse({ error: 'not found' }, 404)
  }
  return { calls, fetchImpl }
}

async function createHarness() {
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
  const ttl = 60 * 60 * 1000
  const sids = {
    a: await repos.sessions.create(a.id, ttl),
    b: await repos.sessions.create(b.id, ttl)
  }
  return { repos, users: { a, b }, sids }
}

test('SSO 刷新令牌加密与解密', () => {
  const secret = 'k'.repeat(40)
  const cipher = encryptSecret('refresh-token-1', secret)
  assert.notEqual(cipher, 'refresh-token-1')
  assert.equal(decryptSecret(cipher, secret), 'refresh-token-1')
  assert.throws(() => decryptSecret(cipher, 'x'.repeat(40)))
  assert.throws(() => decryptSecret('bad', secret))
})

test('笔记与零号员工插件：服务端代换下游令牌并封装上游能力', async (t) => {
  const h = await createHarness()
  const { calls, fetchImpl } = createUpstreamFake()
  await h.repos.ssoCredentials.save(
    h.users.a.id,
    encryptSecret('r-1', config.sessionSecret)
  )
  const app = buildApp({ config, repos: h.repos, upstreamFetch: fetchImpl })
  t.after(() => app.close())

  // 插件列表包含 notes / agent
  const pluginList = await app.inject({ method: 'GET', url: '/api/plugins' })
  assert.deepEqual(
    pluginList.json().plugins.map((plugin: { id: string }) => plugin.id).sort(),
    ['agent', 'ai', 'calendar', 'daily', 'drive', 'notes']
  )

  const notesAuth = await app.inject({
    method: 'GET',
    url: '/api/notes/notebooks',
    headers: { cookie: `im_sid=${h.sids.a}` }
  })
  assert.equal(notesAuth.statusCode, 200)
  assert.equal(notesAuth.json().notebooks[0].name, '产品知识库')

  // 第二次调用命中进程内缓存，不再调用 SSO
  const ssoCallsBefore = calls.filter((c) => c.url === 'https://auth.test/token').length
  const notesAgain = await app.inject({
    method: 'GET',
    url: '/api/notes/notebooks',
    headers: { cookie: `im_sid=${h.sids.a}` }
  })
  assert.equal(notesAgain.statusCode, 200)
  const ssoCallsAfter = calls.filter((c) => c.url === 'https://auth.test/token').length
  assert.equal(ssoCallsAfter, ssoCallsBefore)
  assert.equal(ssoCallsBefore, 2, 'refresh + token-exchange')

  const created = await app.inject({
    method: 'POST',
    url: '/api/notes',
    headers: { cookie: `im_sid=${h.sids.a}` },
    payload: { title: '新笔记', content: '正文', notebook_id: 'nb1' }
  })
  assert.equal(created.statusCode, 200)
  assert.equal(created.json().id, 'n1')

  const search = await app.inject({
    method: 'POST',
    url: '/api/notes/search',
    headers: { cookie: `im_sid=${h.sids.a}` },
    payload: { query: '笔记', top_k: 5 }
  })
  assert.equal(search.statusCode, 200)
  assert.equal(search.json().results.length, 1)

  const status = await app.inject({
    method: 'GET',
    url: '/api/agent/status',
    headers: { cookie: `im_sid=${h.sids.a}` }
  })
  assert.equal(status.statusCode, 200)
  assert.equal(status.json().name, '零号员工')
  assert.equal(status.json().model, 'mock-model')

  const sessions = await app.inject({
    method: 'GET',
    url: '/api/agent/sessions?limit=500',
    headers: { cookie: `im_sid=${h.sids.a}` }
  })
  assert.equal(sessions.statusCode, 200)
  const historyCall = calls.find((c) => c.url.includes('/api/agent/sessions/history'))
  assert.ok(historyCall)
  assert.equal(new URL(historyCall!.url).searchParams.get('limit'), '50')
  assert.equal(new URL(historyCall!.url).searchParams.get('scope'), 'mine')

  const chat = await app.inject({
    method: 'POST',
    url: '/api/agent/chat',
    headers: { cookie: `im_sid=${h.sids.a}` },
    payload: { message: '你好' }
  })
  assert.equal(chat.statusCode, 200)
  assert.equal(chat.json().session_id, 'web:2')

  const asked = await app.inject({
    method: 'POST',
    url: '/api/agent/ask',
    headers: { cookie: `im_sid=${h.sids.a}` },
    payload: { message: '今天先做什么', session_id: 'web:3' }
  })
  assert.equal(asked.statusCode, 200)
  assert.equal(asked.json().content, '你好，我是零号员工')
  assert.equal(asked.json().session_id, 'web:3')
  const streamCall = calls.find((c) => c.url.endsWith('/agent/api/chat/stream'))
  assert.ok(streamCall)
  assert.equal(JSON.parse(streamCall!.body).session_id, 'web:3')

  // refresh_token 轮换后已加密落库（r-1 -> r-2 -> r-3）
  const stored = await h.repos.ssoCredentials.find(h.users.a.id)
  assert.ok(stored)
  assert.equal(decryptSecret(stored!.refreshCipher, config.sessionSecret), 'r-3')

  // 未登录 / 无托管令牌用户被拒绝，且不触发 IM 登出（非 401）
  const unauth = await app.inject({ method: 'GET', url: '/api/notes/notebooks' })
  assert.equal(unauth.statusCode, 401)
  const noCredential = await app.inject({
    method: 'GET',
    url: '/api/notes/notebooks',
    headers: { cookie: `im_sid=${h.sids.b}` }
  })
  assert.equal(noCredential.statusCode, 403)
  assert.match(noCredential.json().error, /重新登录/)
})

test('零号员工插件：上游 401 时强制刷新下游令牌重试一次', async (t) => {
  const h = await createHarness()
  let agentAttempts = 0
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url === 'https://auth.test/token') {
      const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '')
      if (form.get('grant_type') === 'refresh_token') {
        const presented = form.get('refresh_token') ?? ''
        const n = Number(presented.replace(/^r-/, '')) || 1
        return jsonResponse({ id_token: `id-${n + 1}`, refresh_token: `r-${n + 1}` })
      }
      return jsonResponse({
        access_token: `tok:${form.get('audience')}:${form.get('subject_token')}`,
        expires_in: 3600
      })
    }
    if (url.startsWith('https://agent.test/agent/api/agent/status')) {
      agentAttempts += 1
      if (agentAttempts === 1) return jsonResponse({ error: 'Invalid or expired token' }, 401)
      return jsonResponse({ name: '零号员工', status: 'idle', model: 'm', tools: [] })
    }
    return jsonResponse({ error: 'not found' }, 404)
  }
  await h.repos.ssoCredentials.save(
    h.users.a.id,
    encryptSecret('r-1', config.sessionSecret)
  )
  const app = buildApp({ config, repos: h.repos, upstreamFetch: fetchImpl })
  t.after(() => app.close())

  const res = await app.inject({
    method: 'GET',
    url: '/api/agent/status',
    headers: { cookie: `im_sid=${h.sids.a}` }
  })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().model, 'm')
  assert.equal(agentAttempts, 2)
  const stored = await h.repos.ssoCredentials.find(h.users.a.id)
  assert.ok(stored)
  assert.equal(decryptSecret(stored!.refreshCipher, config.sessionSecret), 'r-3')
})

test('桌面端登录提交 refreshToken 时由 IM 加密托管', async (t) => {
  const h = await createHarness()
  const oidc = {
    createPkce: () => ({ verifier: 'v', challenge: 'c' }),
    createStateNonce: () => ({ state: 's', nonce: 'n' }),
    buildAuthorizeUrl: () => 'https://auth.test/authorize',
    exchangeCode: async () => ({ idToken: 'id', accessToken: 'at' }),
    verifyIdToken: async () => ({ sub: 'A001', name: '张三', dept: '研发部', roles: [] }),
    verifyDesktopIdToken: async () => ({ sub: 'A001', name: '张三', dept: '研发部', roles: [] })
  }
  const app = buildApp({ config, repos: h.repos, oidc })
  t.after(() => app.close())

  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/desktop-exchange',
    payload: { idToken: 'desktop-id-token', refreshToken: 'refresh-from-desktop' }
  })
  assert.equal(res.statusCode, 200)
  const stored = await h.repos.ssoCredentials.find(h.users.a.id)
  assert.ok(stored)
  assert.equal(
    decryptSecret(stored!.refreshCipher, config.sessionSecret),
    'refresh-from-desktop'
  )
})

// 仅供类型检查：确保 SsoTokenService 可从 auth 模块导入
export type _SsoTokenServiceType = SsoTokenService
export type _UserRowType = UserRow
export type _ReposType = Repos
