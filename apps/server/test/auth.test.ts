import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { createFakeRepos } from './fakes.ts'
import type { OidcPort } from '../src/auth/routes.ts'
import { readOidcTransaction } from '../src/auth/session.ts'
import type { Repos } from '../src/repos/types.ts'

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

/** 默认的「一次正确登录」应拿到的声明 */
const defaultClaims = { sub: 'P202504000042', name: '冯佳瑞', dept: '平台组', roles: ['admin'] }

interface FakeOidcOptions {
  claims?: { sub: string; name: string; dept: string; roles: string[] }
  /** 设置后 exchangeCode 直接抛错，用于模拟 IdP 故障 */
  exchangeError?: Error
  /** 设置后 verifyIdToken 直接抛错，用于模拟「令牌不可接受」 */
  verifyError?: Error
  /** 覆盖 IM 管理员工号白名单（缺省用模块级 config，即空数组） */
  adminSubs?: string[]
}

/**
 * 内存版 OIDC 端口：不联网、不解 JWT，只回放固定值。
 * 每次调用记录入参，便于断言 nonce、state 真的来自 cookie 而不是 query。
 */
function createFakeOidc(options: FakeOidcOptions = {}) {
  const pkce = { verifier: 'verifier-1', challenge: 'challenge-1' }
  const stateNonce = { state: 'state-1', nonce: 'nonce-1' }
  const exchangeCalls: Array<{
    issuer: string
    clientId: string
    redirectUri: string
    code: string
    verifier: string
  }> = []
  const verifyCalls: Array<{
    idToken: string
    issuer: string
    clientId: string
    nonce: string
  }> = []

  const oidc: OidcPort = {
    createPkce: () => ({ ...pkce }),
    createStateNonce: () => ({ ...stateNonce }),
    buildAuthorizeUrl: (p) => {
      const url = new URL(`${p.issuer}/authorize`)
      url.searchParams.set('response_type', 'code')
      url.searchParams.set('client_id', p.clientId)
      url.searchParams.set('redirect_uri', p.redirectUri)
      url.searchParams.set('state', p.state)
      url.searchParams.set('nonce', p.nonce)
      url.searchParams.set('code_challenge', p.challenge)
      url.searchParams.set('code_challenge_method', 'S256')
      return url.toString()
    },
    exchangeCode: async (p) => {
      exchangeCalls.push({ ...p })
      if (options.exchangeError) throw options.exchangeError
      return { idToken: 'id-token', accessToken: 'access-token' }
    },
    verifyIdToken: async (p) => {
      verifyCalls.push({ ...p })
      if (options.verifyError) throw options.verifyError
      return options.claims ?? defaultClaims
    }
  }

  return { oidc, pkce, stateNonce, exchangeCalls, verifyCalls }
}

/** 只取响应头，兼容 fastify inject 的 OutgoingHttpHeaders（值可能是 number/数组） */
interface ResponseWithHeaders {
  headers: Record<string, string | string[] | number | undefined>
}

/** 读取响应里的全部 Set-Cookie 原始串 */
function setCookieHeaders(res: ResponseWithHeaders): string[] {
  const raw = res.headers['set-cookie']
  if (typeof raw === 'string') return [raw]
  if (typeof raw === 'number') return [String(raw)]
  if (Array.isArray(raw)) return raw.map(String)
  return []
}

/** 找到指定名字的 Set-Cookie 原始串；找不到时抛错并列出全部，便于排查 */
function findSetCookie(res: ResponseWithHeaders, name: string): string {
  const all = setCookieHeaders(res)
  const hit = all.find((cookie) => cookie.startsWith(`${name}=`))
  if (hit === undefined) {
    throw new Error(`响应里没有 ${name} cookie。实际 Set-Cookie：${all.join(' | ') || '(空)'}`)
  }
  return hit
}

/** 取出 Set-Cookie 串中 `=` 与第一个 `;` 之间的值 */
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
  // 白名单是可选覆盖：不传时沿用模块级 config（空数组 = 关闭白名单）
  const appConfig =
    options.adminSubs === undefined ? config : { ...config, adminSubs: options.adminSubs }
  const app = buildApp({ config: appConfig, repos, oidc: fake.oidc })
  return { app, repos, fake }
}

/** 走一遍完整登录流程，返回 im_sid 的值 */
async function loginOnce(app: FastifyInstance, state: string): Promise<string> {
  const login = await app.inject({ method: 'GET', url: '/api/auth/login' })
  const transaction = cookieValue(findSetCookie(login, 'im_oidc'))
  const callback = await app.inject({
    method: 'GET',
    url: `/api/auth/oidc/callback?code=c&state=${encodeURIComponent(state)}`,
    cookies: { im_oidc: transaction }
  })
  return cookieValue(findSetCookie(callback, 'im_sid'))
}

test('GET /api/auth/login 返回 302 到授权地址并写入 im_oidc 短期 cookie', async () => {
  const { app, fake } = await createTestApp()
  try {
    const res = await app.inject({ method: 'GET', url: '/api/auth/login' })

    assert.equal(res.statusCode, 302)
    const location = String(res.headers.location)
    assert.ok(
      location.startsWith('https://auth.xzrobot.com/authorize?'),
      `授权地址不对：${location}`
    )

    const url = new URL(location)
    assert.equal(url.searchParams.get('state'), fake.stateNonce.state)
    assert.equal(url.searchParams.get('nonce'), fake.stateNonce.nonce)
    assert.equal(url.searchParams.get('code_challenge'), fake.pkce.challenge)
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256')

    const raw = findSetCookie(res, 'im_oidc')
    assert.match(raw, /HttpOnly/i)
    assert.match(raw, /SameSite=Lax/i)
    assert.match(raw, /Path=\//i, '登录事务 cookie 的 Path 必须是 /（子路径部署时浏览器地址带 /im 前缀）')
    // 10 分钟有效
    assert.match(raw, /Max-Age=600/i)

    // 必须是签名的 JWT（三段），不能是能被篡改的明文 JSON
    const value = cookieValue(raw)
    assert.equal(value.split('.').length, 3, `im_oidc 不是 JWT：${value}`)
    assert.ok(!value.includes(fake.stateNonce.state), 'im_oidc 里不应出现明文 state')
    assert.ok(!value.includes(fake.pkce.verifier), 'im_oidc 里不应出现明文 verifier')
  } finally {
    await app.close()
  }
})

test('GET /api/auth/oidc/callback 在 im_oidc 被篡改时 302 回登录门并带 login_error=timeout', async () => {
  const { app, fake } = await createTestApp()
  try {
    const login = await app.inject({ method: 'GET', url: '/api/auth/login' })
    const original = cookieValue(findSetCookie(login, 'im_oidc'))
    const [header, , signature] = original.split('.')

    // 攻击者替换 payload（把 verifier 换掉）但签不出合法签名
    const forgedPayload = Buffer.from(
      JSON.stringify({
        state: fake.stateNonce.state,
        nonce: fake.stateNonce.nonce,
        verifier: 'attacker-verifier',
        iss: 'im',
        aud: 'im-oidc',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 600
      }),
      'utf8'
    ).toString('base64url')
    const forged = `${header}.${forgedPayload}.${signature}`

    const res = await app.inject({
      method: 'GET',
      url: `/api/auth/oidc/callback?code=c&state=${fake.stateNonce.state}`,
      cookies: { im_oidc: forged }
    })

    assert.equal(res.statusCode, 302)
    assert.equal(res.headers.location, '/?login_error=timeout')
    assert.ok(
      !setCookieHeaders(res).some((cookie) => cookie.startsWith('im_sid=')),
      `伪造的 im_oidc 不应换出会话：${setCookieHeaders(res).join(' | ')}`
    )
    assert.equal(fake.exchangeCalls.length, 0, '验签失败时不应去换令牌')
  } finally {
    await app.close()
  }
})

test('GET /api/auth/oidc/callback 缺少 im_oidc cookie 时 302 回登录门（不是白页 JSON）', async () => {
  const { app, fake } = await createTestApp()
  try {
    const res = await app.inject({
      method: 'GET',
      url: `/api/auth/oidc/callback?code=c&state=${fake.stateNonce.state}`
    })
    assert.equal(res.statusCode, 302)
    assert.equal(res.headers.location, '/?login_error=timeout')
    // 浏览器顶级导航不该拿到 JSON body
    assert.equal(res.body, '')
    assert.ok(!setCookieHeaders(res).some((cookie) => cookie.startsWith('im_sid=')))
  } finally {
    await app.close()
  }
})

test('GET /api/auth/oidc/callback 在 state 不匹配时 302 回登录门并带 login_error=state_invalid', async () => {
  const { app, fake } = await createTestApp()
  try {
    const login = await app.inject({ method: 'GET', url: '/api/auth/login' })
    const transaction = cookieValue(findSetCookie(login, 'im_oidc'))

    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/oidc/callback?code=c&state=WRONG',
      cookies: { im_oidc: transaction }
    })

    assert.equal(res.statusCode, 302)
    assert.equal(res.headers.location, '/?login_error=state_invalid')
    assert.ok(
      !setCookieHeaders(res).some((cookie) => cookie.startsWith('im_sid=')),
      `state 不匹配不应下发会话：${setCookieHeaders(res).join(' | ')}`
    )
    assert.equal(fake.exchangeCalls.length, 0, 'state 不匹配时不应去换令牌')
  } finally {
    await app.close()
  }
})

test('GET /api/auth/oidc/callback 缺少 code（用户在 SSO 点取消）时 302 带 login_error=code_missing', async () => {
  const { app, fake } = await createTestApp()
  try {
    const login = await app.inject({ method: 'GET', url: '/api/auth/login' })
    const transaction = cookieValue(findSetCookie(login, 'im_oidc'))

    const res = await app.inject({
      method: 'GET',
      url: `/api/auth/oidc/callback?state=${fake.stateNonce.state}`,
      cookies: { im_oidc: transaction }
    })

    assert.equal(res.statusCode, 302)
    assert.equal(res.headers.location, '/?login_error=code_missing')
    assert.equal(fake.exchangeCalls.length, 0)
  } finally {
    await app.close()
  }
})

test('GET /api/auth/oidc/callback 成功后 302 到 / 并写入 im_sid、清除 im_oidc', async () => {
  const { app, repos, fake } = await createTestApp()
  try {
    const login = await app.inject({ method: 'GET', url: '/api/auth/login' })
    const transaction = cookieValue(findSetCookie(login, 'im_oidc'))

    const res = await app.inject({
      method: 'GET',
      url: `/api/auth/oidc/callback?code=c&state=${fake.stateNonce.state}`,
      cookies: { im_oidc: transaction }
    })

    assert.equal(res.statusCode, 302)
    assert.equal(res.headers.location, '/')

    const sid = findSetCookie(res, 'im_sid')
    assert.match(sid, /HttpOnly/i)
    assert.match(sid, /SameSite=Lax/i)
    assert.match(sid, /Path=\//i)
    assert.match(sid, /Max-Age=43200/i)

    // 一次性登录事务必须被清掉
    const cleared = findSetCookie(res, 'im_oidc')
    assert.match(cleared, /Max-Age=0/i)

    // nonce 来自 cookie 里的登录事务
    assert.equal(fake.verifyCalls.length, 1)
    assert.equal(fake.verifyCalls[0]?.nonce, fake.stateNonce.nonce)
    // verifier 也来自 cookie 里的登录事务
    assert.equal(fake.exchangeCalls[0]?.verifier, fake.pkce.verifier)
    assert.equal(fake.exchangeCalls[0]?.code, 'c')

    // 用户已落库，isAdmin 来自 roles
    const user = await repos.users.findBySsoSub(defaultClaims.sub)
    assert.ok(user, '登录后应创建用户')
    assert.equal(user.name, defaultClaims.name)
    assert.equal(user.dept, defaultClaims.dept)
    assert.equal(user.status, 'active')
    assert.equal(user.isAdmin, true)
  } finally {
    await app.close()
  }
})

test('登录时 roles 不含 admin 则 isAdmin 为 false', async () => {
  const { app, repos } = await createTestApp({
    claims: { sub: 'P202504000043', name: '李小明', dept: '销售部', roles: ['employee'] }
  })
  try {
    await loginOnce(app, 'state-1')
    const user = await repos.users.findBySsoSub('P202504000043')
    assert.ok(user)
    assert.equal(user.isAdmin, false)
  } finally {
    await app.close()
  }
})

test('工号白名单命中时登录即为管理员：isAdmin 写库且 /api/auth/me 返回 true', async () => {
  // 需求方指定的 IM 管理员：目录里在职、工号 202202100024（季明清）
  const { app, repos } = await createTestApp({
    claims: { sub: '202202100024', name: '季明清', dept: '', roles: [] },
    adminSubs: ['202202100024']
  })
  try {
    const sid = await loginOnce(app, 'state-1')

    const user = await repos.users.findBySsoSub('202202100024')
    assert.ok(user, '登录后应创建用户')
    assert.equal(user.isAdmin, true, 'roles 为空但工号在白名单里，应当是管理员')

    const me = await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { im_sid: sid } })
    assert.equal(me.statusCode, 200)
    assert.equal((me.json() as { isAdmin: boolean }).isAdmin, true)
  } finally {
    await app.close()
  }
})

test('工号白名单不做 trim：带前导空格的 sub 不会被白名单命中', async () => {
  const { app, repos } = await createTestApp({
    claims: { sub: ' 202202100024', name: '季明清', dept: '', roles: [] },
    adminSubs: ['202202100024']
  })
  try {
    await loginOnce(app, 'state-1')
    const user = await repos.users.findBySsoSub(' 202202100024')
    assert.ok(user)
    assert.equal(user.isAdmin, false, '身份值逐字比较，绝不能因为白名单而误判')
  } finally {
    await app.close()
  }
})

test('GET /api/auth/me 不带 cookie 返回 401', async () => {
  const { app } = await createTestApp()
  try {
    const res = await app.inject({ method: 'GET', url: '/api/auth/me' })
    assert.equal(res.statusCode, 401)
  } finally {
    await app.close()
  }
})

test('GET /api/auth/me 带伪造 cookie 返回 401', async () => {
  const { app } = await createTestApp()
  try {
    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      cookies: { im_sid: 'forged-token' }
    })
    assert.equal(res.statusCode, 401)
  } finally {
    await app.close()
  }
})

test('登录后 GET /api/auth/me 返回 200 且只含公开字段，不含任何 token', async () => {
  const { app, repos, fake } = await createTestApp()
  try {
    const sid = await loginOnce(app, fake.stateNonce.state)
    const user = await repos.users.findBySsoSub(defaultClaims.sub)
    assert.ok(user)

    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      cookies: { im_sid: sid }
    })

    assert.equal(res.statusCode, 200)
    const body = res.json() as Record<string, unknown>
    assert.deepEqual(body, {
      id: user.id,
      ssoSub: defaultClaims.sub,
      name: defaultClaims.name,
      dept: defaultClaims.dept,
      status: 'active',
      isAdmin: true
    })
    // 字段白名单：多一个字段都算泄露
    assert.deepEqual(Object.keys(body).sort(), [
      'dept',
      'id',
      'isAdmin',
      'name',
      'ssoSub',
      'status'
    ])
    const text = res.body
    for (const secret of ['token', 'accessToken', 'idToken', 'access_token', 'id_token', sid]) {
      assert.ok(!text.includes(secret), `/api/auth/me 响应里不应出现 ${secret}`)
    }
  } finally {
    await app.close()
  }
})

test('账号被停用后已登录的会话立即失效', async () => {
  const { app, repos, fake } = await createTestApp()
  try {
    const sid = await loginOnce(app, fake.stateNonce.state)

    const before = await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { im_sid: sid } })
    assert.equal(before.statusCode, 200)

    // 目录同步把该账号停用（不删除）
    await repos.users.markInactiveExcept([])

    const after = await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { im_sid: sid } })
    assert.equal(after.statusCode, 401)
  } finally {
    await app.close()
  }
})

test('POST /api/auth/logout 返回 204，删掉库里的会话并清除 cookie', async () => {
  const { app, repos, fake } = await createTestApp()
  try {
    const sid = await loginOnce(app, fake.stateNonce.state)
    assert.ok(await repos.sessions.find(sid), '登录后库里应有会话')

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      cookies: { im_sid: sid }
    })

    assert.equal(res.statusCode, 204)
    assert.match(findSetCookie(res, 'im_sid'), /Max-Age=0/i)
    // 不只是清 cookie：库里的会话记录也必须删掉
    assert.equal(await repos.sessions.find(sid), null, '登出后库里的会话应被删除')

    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      cookies: { im_sid: sid }
    })
    assert.equal(me.statusCode, 401)
  } finally {
    await app.close()
  }
})

test('不注入 oidc 时默认端口签发的登录事务与授权地址中的 state 一致', async () => {
  // 用真实的 oidc 工具（不联网）验证默认端口装配：授权地址里的 state/nonce 必须来自 cookie 里的签名事务
  const app = buildApp({ config, repos: createFakeRepos() })
  try {
    const res = await app.inject({ method: 'GET', url: '/api/auth/login' })
    assert.equal(res.statusCode, 302)

    const transaction = await readOidcTransaction(
      cookieValue(findSetCookie(res, 'im_oidc')),
      config.sessionSecret
    )
    assert.ok(transaction, 'im_oidc 应能被 sessionSecret 验签')
    assert.ok(transaction.verifier.length >= 43)

    const url = new URL(String(res.headers.location))
    assert.equal(url.searchParams.get('state'), transaction.state)
    assert.equal(url.searchParams.get('nonce'), transaction.nonce)
  } finally {
    await app.close()
  }
})

test('POST /api/auth/logout 只删当前会话，同一用户的其它端会话仍有效', async () => {
  const { app, repos, fake } = await createTestApp()
  try {
    // 同一账号登录两次（模拟 Web 与 Electron 并存）
    const sidA = await loginOnce(app, fake.stateNonce.state)
    const sidB = await loginOnce(app, fake.stateNonce.state)
    assert.notEqual(sidA, sidB)

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      cookies: { im_sid: sidA }
    })
    assert.equal(res.statusCode, 204)

    // 只按 token 删这一条，另一端的会话必须还活着
    assert.equal(await repos.sessions.find(sidA), null)
    assert.ok(await repos.sessions.find(sidB), '登出 A 不应影响 B 的会话')

    const other = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      cookies: { im_sid: sidB }
    })
    assert.equal(other.statusCode, 200)
  } finally {
    await app.close()
  }
})

test('生产模式下会话与登录事务 cookie 都带 Secure', async () => {
  const repos = createFakeRepos()
  const fake = createFakeOidc()
  const app = buildApp({ config: { ...config, cookieSecure: true }, repos, oidc: fake.oidc })
  try {
    const login = await app.inject({ method: 'GET', url: '/api/auth/login' })
    assert.match(findSetCookie(login, 'im_oidc'), /;\s*Secure/i)

    const callback = await app.inject({
      method: 'GET',
      url: `/api/auth/oidc/callback?code=c&state=${fake.stateNonce.state}`,
      cookies: { im_oidc: cookieValue(findSetCookie(login, 'im_oidc')) }
    })
    assert.match(findSetCookie(callback, 'im_sid'), /;\s*Secure/i)
  } finally {
    await app.close()
  }
})

test('换令牌失败（上游/网络）时 302 回登录门并带 login_error=token_exchange_failed', async () => {
  const { app, fake } = await createTestApp({ exchangeError: new Error('SSO 令牌接口返回 500') })
  try {
    const login = await app.inject({ method: 'GET', url: '/api/auth/login' })
    const transaction = cookieValue(findSetCookie(login, 'im_oidc'))

    const res = await app.inject({
      method: 'GET',
      url: `/api/auth/oidc/callback?code=c&state=${fake.stateNonce.state}`,
      cookies: { im_oidc: transaction }
    })

    assert.equal(res.statusCode, 302)
    assert.equal(res.headers.location, '/?login_error=token_exchange_failed')
    assert.ok(!setCookieHeaders(res).some((cookie) => cookie.startsWith('im_sid=')))
    // 不把上游错误细节回显给浏览器
    assert.ok(!res.body.includes('500'), `不应回显上游细节：${res.body}`)
    assert.ok(!String(res.headers.location).includes('500'))
  } finally {
    await app.close()
  }
})

test('id_token 验签失败按「凭证无效」处理：302 带 login_error=token_invalid（不是上游故障）', async () => {
  const { app, fake } = await createTestApp({
    verifyError: new Error('id_token 的 nonce 与本次登录不一致，已拒绝')
  })
  try {
    const login = await app.inject({ method: 'GET', url: '/api/auth/login' })
    const transaction = cookieValue(findSetCookie(login, 'im_oidc'))

    const res = await app.inject({
      method: 'GET',
      url: `/api/auth/oidc/callback?code=c&state=${fake.stateNonce.state}`,
      cookies: { im_oidc: transaction }
    })

    assert.equal(res.statusCode, 302)
    assert.equal(res.headers.location, '/?login_error=token_invalid')
    // 换令牌本身是成功的（上游没坏），只是这枚令牌不可接受
    assert.equal(fake.exchangeCalls.length, 1)
    assert.ok(!setCookieHeaders(res).some((cookie) => cookie.startsWith('im_sid=')))
  } finally {
    await app.close()
  }
})

test('登录不会用空 claim 覆盖目录同步来的姓名与部门', async () => {
  const { app, repos } = await createTestApp({
    claims: { sub: 'P202504000042', name: '', dept: '', roles: ['employee'] }
  })
  try {
    // 通讯录里已有这个人的完整资料
    await repos.users.upsertBySsoSub({
      ssoSub: 'P202504000042',
      name: '张三',
      dept: '平台组',
      status: 'active',
      isAdmin: false
    })

    await loginOnce(app, 'state-1')

    const row = await repos.users.findBySsoSub('P202504000042')
    assert.equal(row?.name, '张三', '空 name 不能把通讯录的名字刷空')
    assert.equal(row?.dept, '平台组', '空 dept 同理')
  } finally {
    await app.close()
  }
})

test('登录会用非空 claim 更新姓名与部门（不能为了防刷空而完全冻结）', async () => {
  const { app, repos } = await createTestApp({
    claims: { sub: 'P202504000042', name: '冯佳瑞', dept: '研发中心', roles: ['employee'] }
  })
  try {
    await repos.users.upsertBySsoSub({
      ssoSub: 'P202504000042',
      name: '旧名字',
      dept: '旧部门',
      status: 'active',
      isAdmin: false
    })

    await loginOnce(app, 'state-1')

    const row = await repos.users.findBySsoSub('P202504000042')
    assert.equal(row?.name, '冯佳瑞')
    assert.equal(row?.dept, '研发中心')
  } finally {
    await app.close()
  }
})

test('WEB_BASE 解析：默认 /，各种写法都规范成带首尾斜杠', () => {
  const baseEnv = {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
    SSO_ISSUER: 'https://auth.xzrobot.com',
    SSO_CLIENT_ID: 'im',
    SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
    SSO_SCIM_TOKEN: 'tok',
    SESSION_SECRET: 's'.repeat(48)
  } as NodeJS.ProcessEnv

  assert.equal(loadConfig(baseEnv).webBase, '/', '未设置时是根路径，行为与历史一致')
  assert.equal(loadConfig({ ...baseEnv, WEB_BASE: '' }).webBase, '/', '空串等同未设置')
  assert.equal(loadConfig({ ...baseEnv, WEB_BASE: '/im/' }).webBase, '/im/')
  assert.equal(loadConfig({ ...baseEnv, WEB_BASE: '/im' }).webBase, '/im/', '缺末尾斜杠自动补齐')
  assert.equal(loadConfig({ ...baseEnv, WEB_BASE: 'im' }).webBase, '/im/', '缺首尾斜杠都能规范')
})

test('子路径部署：WEB_BASE=/im/ 时登录成功与失败都回到 /im/，登录事务 cookie 放宽到 /', async () => {
  const repos = createFakeRepos()
  const fake = createFakeOidc()
  const app = buildApp({ config: { ...config, webBase: '/im/' }, repos, oidc: fake.oidc })
  try {
    const login = await app.inject({ method: 'GET', url: '/api/auth/login' })
    const oidcCookie = findSetCookie(login, 'im_oidc')
    // 浏览器地址是 /im/api/auth/oidc/callback：Path=/api/auth 的 cookie 不会被带上，登录必失败
    assert.match(oidcCookie, /Path=\//i, '登录事务 cookie 的 Path 必须是 /')
    const transaction = cookieValue(oidcCookie)

    const ok = await app.inject({
      method: 'GET',
      url: `/api/auth/oidc/callback?code=c&state=${fake.stateNonce.state}`,
      cookies: { im_oidc: transaction }
    })
    assert.equal(ok.statusCode, 302)
    assert.equal(ok.headers.location, '/im/')

    const failed = await app.inject({
      method: 'GET',
      url: '/api/auth/oidc/callback?state=wrong',
      cookies: { im_oidc: transaction }
    })
    assert.equal(failed.statusCode, 302)
    assert.equal(failed.headers.location, '/im/?login_error=state_invalid')
  } finally {
    await app.close()
  }
})
