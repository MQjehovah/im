import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { createFakeRepos } from './fakes.ts'
import type { OidcPort } from '../src/auth/routes.ts'
import type { Repos } from '../src/repos/types.ts'

/**
 * 桌面端 loopback 登录的换会话接口。
 *
 * 桌面端自己完成 OIDC + PKCE，把 id_token 交给服务端；服务端必须验签后
 * 才建会话。这里用 fake 校验器覆盖 200 / 401 分支，真实 JOSE 验签见 oidc.test.ts。
 */

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

const claims = { sub: 'P202504000042', name: '冯佳瑞', dept: '平台组', roles: ['admin'] }

interface FakeOidcOptions {
  /** 校验器直接抛错：模拟伪造签名 / 过期 / aud 不匹配 */
  verifyError?: Error
  /** 覆盖默认 claims（例如把 sub 置空） */
  claims?: { sub: string; name: string; dept: string; roles: string[] }
}

interface VerifyCall {
  idToken: string
  issuer: string
  clientId: string
}

function createFakeOidc(options: FakeOidcOptions = {}): { oidc: OidcPort; calls: VerifyCall[] } {
  const calls: VerifyCall[] = []
  const oidc: OidcPort = {
    createPkce: () => ({ verifier: 'v', challenge: 'c' }),
    createStateNonce: () => ({ state: 's', nonce: 'n' }),
    buildAuthorizeUrl: () => 'https://auth.xzrobot.com/authorize',
    exchangeCode: async () => ({ idToken: 'id-token', accessToken: 'access-token' }),
    verifyIdToken: async () => options.claims ?? claims,
    verifyDesktopIdToken: async (p) => {
      calls.push({ ...p })
      if (options.verifyError) throw options.verifyError
      return options.claims ?? claims
    }
  }
  return { oidc, calls }
}

interface ResponseWithHeaders {
  headers: Record<string, string | string[] | number | undefined>
}

function setCookieHeaders(res: ResponseWithHeaders): string[] {
  const raw = res.headers['set-cookie']
  if (typeof raw === 'string') return [raw]
  if (typeof raw === 'number') return [String(raw)]
  if (Array.isArray(raw)) return raw.map(String)
  return []
}

function cookieValue(raw: string): string {
  const start = raw.indexOf('=') + 1
  const end = raw.indexOf(';')
  return raw.slice(start, end === -1 ? undefined : end)
}

async function createTestApp(options: FakeOidcOptions = {}): Promise<{
  app: FastifyInstance
  repos: Repos
  fake: ReturnType<typeof createFakeOidc>
}> {
  const repos = createFakeRepos()
  const fake = createFakeOidc(options)
  const app = buildApp({ config, repos, oidc: fake.oidc })
  return { app, repos, fake }
}

test('有效 id_token → 200、写 im_sid cookie，会话可访问 /api/auth/me', async () => {
  const { app, fake } = await createTestApp()
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/desktop-exchange',
      payload: { idToken: 'valid-id-token' }
    })

    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.json(), { ok: true })
    // 校验器必须用服务端配置的 issuer / clientId，而不是信任请求体
    assert.deepEqual(fake.calls, [
      { idToken: 'valid-id-token', issuer: config.ssoIssuer, clientId: config.ssoClientId }
    ])

    const cookie = setCookieHeaders(res).find((item) => item.startsWith('im_sid='))
    assert.ok(cookie !== undefined, `缺少 im_sid：${setCookieHeaders(res).join(' | ')}`)
    assert.match(cookie, /HttpOnly/i)
    assert.match(cookie, /SameSite=Lax/i)

    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      cookies: { im_sid: cookieValue(cookie) }
    })
    assert.equal(me.statusCode, 200)
    assert.equal(me.json().ssoSub, claims.sub)
    assert.equal(me.json().name, claims.name)
    assert.equal(me.json().isAdmin, true)
  } finally {
    await app.close()
  }
})

test('伪造 / 过期 / aud 不匹配（校验器抛错）→ 401 且不下发 cookie', async () => {
  const { app } = await createTestApp({ verifyError: new Error('id_token 校验失败：signature') })
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/desktop-exchange',
      payload: { idToken: 'forged' }
    })
    assert.equal(res.statusCode, 401)
    assert.equal(res.json().error, '登录凭证无效或已过期')
    assert.equal(
      setCookieHeaders(res).some((item) => item.startsWith('im_sid=')),
      false
    )
  } finally {
    await app.close()
  }
})

test('id_token 缺少 sub → 401，不建会话', async () => {
  const { app } = await createTestApp({
    claims: { sub: '   ', name: '无工号', dept: '', roles: [] }
  })
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/desktop-exchange',
      payload: { idToken: 'no-sub-token' }
    })
    assert.equal(res.statusCode, 401)
    assert.equal(
      setCookieHeaders(res).some((item) => item.startsWith('im_sid=')),
      false
    )
  } finally {
    await app.close()
  }
})

test('缺 body / 非字符串 / 超长 id_token → 401，且不调用校验器', async () => {
  const { app, fake } = await createTestApp()
  try {
    const payloads: unknown[] = [{}, { idToken: 123 }, { idToken: 'x'.repeat(9000) }]
    for (const payload of payloads) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/desktop-exchange',
        payload: payload as Record<string, unknown>
      })
      assert.equal(res.statusCode, 401)
    }
    assert.equal(fake.calls.length, 0)
  } finally {
    await app.close()
  }
})
