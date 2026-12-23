import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import type { OidcPort } from '../src/auth/routes.ts'
import type { Repos } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.test',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'https://talk.test/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

const claims = { sub: 'A001', name: '张三', dept: '研发部', roles: [] }

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

interface SsoCall {
  path: string
  method: string
  body: Record<string, unknown>
}

interface FakeOptions {
  passwordStatus?: number
  passwordBody?: Record<string, unknown>
  dingtalkEnabled?: boolean
  failStart?: boolean
}

function createFakeOidc(): { oidc: OidcPort; exchangeCalls: unknown[] } {
  const exchangeCalls: unknown[] = []
  const oidc: OidcPort = {
    createPkce: () => ({ verifier: 'verifier-1', challenge: 'challenge-1' }),
    createStateNonce: () => ({ state: 'state-1', nonce: 'nonce-1' }),
    buildAuthorizeUrl: () => 'https://auth.test/authorize',
    exchangeCode: async (p) => {
      exchangeCalls.push(p)
      return { idToken: 'id-token', accessToken: 'access-token', refreshToken: 'refresh-1' }
    },
    verifyIdToken: async () => claims
  }
  return { oidc, exchangeCalls }
}

function createFakeSso(options: FakeOptions = {}) {
  const calls: SsoCall[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const parsed = new URL(url)
    const method = (init?.method ?? 'GET').toUpperCase()
    const body =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {}
    calls.push({ path: parsed.pathname, method, body })
    if (parsed.pathname === '/embedded/config') {
      return jsonResponse({
        client_id: 'im',
        client_name: 'Rosiwit Talk',
        dingtalk_enabled: options.dingtalkEnabled ?? true
      })
    }
    if (parsed.pathname === '/embedded/start' && method === 'POST') {
      if (options.failStart === true) return jsonResponse({ error: 'down' }, 503)
      return jsonResponse({
        tx: 'tx-1',
        csrf: 'csrf-1',
        dingtalk_enabled: options.dingtalkEnabled ?? true,
        client_name: 'Rosiwit Talk'
      })
    }
    if (parsed.pathname === '/embedded/password' && method === 'POST') {
      return jsonResponse(
        options.passwordBody ?? {
          code: 'auth-code-1',
          state: 'state-1',
          bridge_ticket: 'bridge-ticket-1'
        },
        options.passwordStatus ?? 200
      )
    }
    return jsonResponse({ error: 'not found' }, 404)
  }
  return { calls, fetchImpl }
}

async function createApp(options: FakeOptions = {}) {
  const repos: Repos = createFakeRepos()
  const fakeOidc = createFakeOidc()
  const fakeSso = createFakeSso(options)
  const app = buildApp({
    config,
    repos,
    oidc: fakeOidc.oidc,
    upstreamFetch: fakeSso.fetchImpl
  })
  return { app, repos, fakeOidc, fakeSso }
}

function setCookies(res: { headers: Record<string, string | string[] | number | undefined> }): string[] {
  const raw = res.headers['set-cookie']
  if (typeof raw === 'string') return [raw]
  if (Array.isArray(raw)) return raw.map(String)
  return []
}

function cookieValue(raw: string): string {
  const start = raw.indexOf('=') + 1
  const end = raw.indexOf(';')
  return raw.slice(start, end === -1 ? undefined : end)
}

test('本地登录配置与账号密码登录：不跳转 SSO，返回桥接地址并建立 IM 会话', async () => {
  const { app, fakeOidc, fakeSso } = await createApp()
  try {
    const configRes = await app.inject({ method: 'GET', url: '/api/auth/local/config' })
    assert.equal(configRes.statusCode, 200)
    assert.equal(configRes.json().dingtalkEnabled, true)
    assert.equal(configRes.json().ssoOrigin, 'https://auth.test')

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/local/password',
      payload: { username: 'A001', password: 'secret-1' }
    })
    assert.equal(res.statusCode, 200)
    assert.equal(res.json().ok, true)
    assert.equal(res.json().sso_bridge_url, 'https://auth.test/embedded/bridge?ticket=bridge-ticket-1')
    const sidCookie = setCookies(res).find((item) => item.startsWith('im_sid='))
    assert.ok(sidCookie !== undefined, '缺少 im_sid cookie')
    assert.match(sidCookie!, /HttpOnly/i)

    const startCall = fakeSso.calls.find((c) => c.path === '/embedded/start')
    assert.ok(startCall)
    assert.equal(startCall!.body.client_id, 'im')
    assert.equal(startCall!.body.redirect_uri, 'https://talk.test/api/auth/oidc/callback')
    assert.equal(startCall!.body.code_challenge, 'challenge-1')
    assert.equal(startCall!.body.code_challenge_method, 'S256')
    assert.equal(startCall!.body.state, 'state-1')
    const verifyCall = fakeSso.calls.find((c) => c.path === '/embedded/password')
    assert.ok(verifyCall)
    assert.equal(verifyCall!.body.tx, 'tx-1')
    assert.equal(verifyCall!.body.csrf, 'csrf-1')
    assert.equal(verifyCall!.body.username, 'A001')
    assert.equal(verifyCall!.body.password, 'secret-1')
    assert.equal(fakeOidc.exchangeCalls.length, 1)

    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      cookies: { im_sid: cookieValue(sidCookie!) }
    })
    assert.equal(me.statusCode, 200)
    assert.equal(me.json().name, '张三')
  } finally {
    await app.close()
  }
})

test('本地密码登录失败：透传 SSO 错误、不建立 IM 会话', async () => {
  const { app } = await createApp({
    passwordStatus: 401,
    passwordBody: { error: '工号/手机号或密码不正确' }
  })
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/local/password',
      payload: { username: 'A001', password: 'wrong' }
    })
    assert.equal(res.statusCode, 401)
    assert.equal(res.json().error, '工号/手机号或密码不正确')
    assert.equal(setCookies(res).some((item) => item.startsWith('im_sid=')), false)

    const empty = await app.inject({
      method: 'POST',
      url: '/api/auth/local/password',
      payload: { username: ' ', password: '' }
    })
    assert.equal(empty.statusCode, 400)
  } finally {
    await app.close()
  }
})

test('本地钉钉扫码：start 下发事务 cookie，complete 校验 state 并建立会话', async () => {
  const { app } = await createApp()
  try {
    const start = await app.inject({ method: 'POST', url: '/api/auth/local/dingtalk/start' })
    assert.equal(start.statusCode, 200)
    assert.equal(
      start.json().qr_url,
      'https://auth.test/embedded/qr?tx=tx-1&csrf=csrf-1'
    )
    const localCookie = setCookies(start).find((item) => item.startsWith('im_local_login='))
    assert.ok(localCookie !== undefined, '缺少 im_local_login cookie')
    assert.match(localCookie!, /HttpOnly/i)
    assert.match(localCookie!, /Path=\//i)

    const badState = await app.inject({
      method: 'POST',
      url: '/api/auth/local/dingtalk/complete',
      cookies: { im_local_login: cookieValue(localCookie!) },
      payload: { code: 'auth-code-1', state: 'wrong-state' }
    })
    assert.equal(badState.statusCode, 400)

    const startAgain = await app.inject({ method: 'POST', url: '/api/auth/local/dingtalk/start' })
    const cookie2 = setCookies(startAgain).find((item) => item.startsWith('im_local_login='))
    const done = await app.inject({
      method: 'POST',
      url: '/api/auth/local/dingtalk/complete',
      cookies: { im_local_login: cookieValue(cookie2!) },
      payload: { code: 'auth-code-1', state: 'state-1' }
    })
    assert.equal(done.statusCode, 200)
    assert.equal(done.json().ok, true)
    assert.ok(setCookies(done).some((item) => item.startsWith('im_sid=')))

    const missingCookie = await app.inject({
      method: 'POST',
      url: '/api/auth/local/dingtalk/complete',
      payload: { code: 'auth-code-1', state: 'state-1' }
    })
    assert.equal(missingCookie.statusCode, 400)
  } finally {
    await app.close()
  }
})

test('本地登录：SSO 不可用时返回 502 清晰提示', async () => {
  const { app } = await createApp({ failStart: true })
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/local/password',
      payload: { username: 'A001', password: 'secret' }
    })
    assert.equal(res.statusCode, 502)
    assert.match(res.json().error, /统一认证服务/)
  } finally {
    await app.close()
  }
})
