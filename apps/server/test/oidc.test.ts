import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify } from 'jose'
import type { JWTPayload, JWTVerifyGetKey } from 'jose'
import {
  buildAuthorizeUrl,
  createJwks,
  createPkce,
  createStateNonce,
  exchangeCode,
  verifyDesktopIdToken,
  verifyIdToken
} from '../src/auth/oidc.ts'

const issuer = 'https://auth.xzrobot.com'
const clientId = 'im'
const redirectUri = 'http://127.0.0.1:8095/api/auth/oidc/callback'

const keyPair = await generateKeyPair('RS256')
const publicJwk = await exportJWK(keyPair.publicKey)
publicJwk.kid = 'test-key'
publicJwk.alg = 'RS256'
const jwks = createLocalJWKSet({ keys: [publicJwk] })

/** 用本地私钥签一个 id_token，claims 覆盖默认值（默认值是「一次正确登录」）。 */
async function signIdToken(claims: JWTPayload = {}): Promise<string> {
  return new SignJWT({ nonce: 'n', name: '冯佳瑞', dept: '平台组', roles: ['admin'], ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(issuer)
    .setAudience(clientId)
    .setSubject('P202504000042')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(keyPair.privateKey)
}

test('createPkce 生成 S256 challenge 且 verifier 长度不少于 43', () => {
  const { verifier, challenge } = createPkce()
  assert.ok(verifier.length >= 43, `verifier 太短：${verifier.length}`)
  assert.match(verifier, /^[A-Za-z0-9_-]+$/)
  const expected = createHash('sha256').update(verifier).digest('base64url')
  assert.equal(challenge, expected)
})

test('createStateNonce 返回互不相同的 state 与 nonce', () => {
  const first = createStateNonce()
  const second = createStateNonce()
  assert.ok(first.state.length >= 16)
  assert.ok(first.nonce.length >= 16)
  assert.notEqual(first.state, first.nonce)
  assert.notEqual(first.state, second.state)
  assert.notEqual(first.nonce, second.nonce)
})

test('buildAuthorizeUrl 组装授权地址且参数全部正确编码', () => {
  const state = 'st ate&x=1'
  const nonce = 'no nce&y=2'
  const challenge = 'ch allenge&z=3'
  const url = buildAuthorizeUrl({ issuer, clientId, redirectUri, state, nonce, challenge })

  assert.ok(url.startsWith(`${issuer}/authorize?`), `授权地址前缀不对：${url}`)

  const parsed = new URL(url)
  assert.equal(parsed.searchParams.get('response_type'), 'code')
  assert.equal(parsed.searchParams.get('client_id'), 'im')
  assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(parsed.searchParams.get('scope'), 'openid profile')
  // 解码后应与原值一致，说明特殊字符没有被当成参数分隔符
  assert.equal(parsed.searchParams.get('state'), state)
  assert.equal(parsed.searchParams.get('nonce'), nonce)
  assert.equal(parsed.searchParams.get('code_challenge'), challenge)
  assert.equal(parsed.searchParams.get('redirect_uri'), redirectUri)
  // 原文里不应出现未编码的空格与 &（否则参数会被截断）
  assert.ok(!url.includes(' '), `URL 中残留未编码空格：${url}`)
  assert.ok(url.includes('redirect_uri=http%3A%2F%2F127.0.0.1%3A8095%2Fapi%2Fauth%2Foidc%2Fcallback'))
})

test('verifyIdToken 校验通过后返回 sub/name/dept/roles', async () => {
  const idToken = await signIdToken()
  const claims = await verifyIdToken({ idToken, issuer, clientId, nonce: 'n', jwks })
  assert.deepEqual(claims, {
    sub: 'P202504000042',
    name: '冯佳瑞',
    dept: '平台组',
    roles: ['admin']
  })
})

test('verifyIdToken 在 roles 缺失时返回空数组', async () => {
  const idToken = await signIdToken({ roles: undefined })
  const claims = await verifyIdToken({ idToken, issuer, clientId, nonce: 'n', jwks })
  assert.deepEqual(claims.roles, [])
})

test('verifyIdToken 在 nonce 不匹配时抛错', async () => {
  const idToken = await signIdToken({ nonce: 'other' })
  await assert.rejects(
    verifyIdToken({ idToken, issuer, clientId, nonce: 'n', jwks }),
    /nonce/
  )
})

test('verifyIdToken 在 aud 不是本客户端时抛错', async () => {
  const idToken = await new SignJWT({ nonce: 'n', name: 'x', dept: '', roles: [] })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(issuer)
    .setAudience('garbage')
    .setSubject('P202504000042')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(keyPair.privateKey)

  await assert.rejects(verifyIdToken({ idToken, issuer, clientId, nonce: 'n', jwks }), /aud/i)
})

test('verifyIdToken 在 iss 不是本 issuer 时抛错', async () => {
  const idToken = await new SignJWT({ nonce: 'n', name: 'x', dept: '', roles: [] })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer('https://garbage.example.com')
    .setAudience(clientId)
    .setSubject('P202504000042')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(keyPair.privateKey)

  await assert.rejects(verifyIdToken({ idToken, issuer, clientId, nonce: 'n', jwks }), /iss/i)
})

test('verifyIdToken 在令牌过期时抛错', async () => {
  const now = Math.floor(Date.now() / 1000)
  const idToken = await new SignJWT({ nonce: 'n', name: 'x', dept: '', roles: [] })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(issuer)
    .setAudience(clientId)
    .setSubject('P202504000042')
    .setIssuedAt(now - 600)
    .setExpirationTime(now - 300)
    .sign(keyPair.privateKey)

  await assert.rejects(verifyIdToken({ idToken, issuer, clientId, nonce: 'n', jwks }), /exp/i)
})

test('exchangeCode 以表单请求 /token 且绝不含 client_secret', async () => {
  let capturedUrl = ''
  let capturedInit: RequestInit | undefined

  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    capturedUrl = String(input)
    capturedInit = init
    return new Response(JSON.stringify({ id_token: 'id-jwt', access_token: 'at-token' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }) as typeof fetch

  const result = await exchangeCode({
    issuer,
    clientId,
    redirectUri,
    code: 'c0de',
    verifier: 'v3rifier',
    fetchImpl
  })

  assert.deepEqual(result, { idToken: 'id-jwt', accessToken: 'at-token' })
  assert.equal(capturedUrl, `${issuer}/token`)

  const headers = new Headers(capturedInit?.headers)
  assert.match(headers.get('content-type') ?? '', /application\/x-www-form-urlencoded/)
  assert.equal(capturedInit?.method, 'POST')

  const body = String(capturedInit?.body)
  const params = new URLSearchParams(body)
  assert.equal(params.get('grant_type'), 'authorization_code')
  assert.equal(params.get('code'), 'c0de')
  assert.equal(params.get('code_verifier'), 'v3rifier')
  assert.equal(params.get('redirect_uri'), redirectUri)
  assert.equal(params.get('client_id'), clientId)
  // 公共客户端没有 client_secret，任何形式都不允许出现
  assert.equal(params.get('client_secret'), null)
  assert.ok(!body.includes('client_secret'), `请求体不应包含 client_secret：${body}`)
})

test('exchangeCode 在非 2xx 时抛错并带上状态码', async () => {
  const fetchImpl = (async (): Promise<Response> =>
    new Response(JSON.stringify({ error: 'invalid_grant' }), {
      status: 400,
      headers: { 'content-type': 'application/json' }
    })) as typeof fetch

  await assert.rejects(
    exchangeCode({ issuer, clientId, redirectUri, code: 'c0de', verifier: 'v3rifier', fetchImpl }),
    /400/
  )
})

test('exchangeCode 在响应缺少令牌字段时抛错', async () => {
  const fetchImpl = (async (): Promise<Response> =>
    new Response(JSON.stringify({ token_type: 'Bearer' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })) as typeof fetch

  await assert.rejects(
    exchangeCode({ issuer, clientId, redirectUri, code: 'c0de', verifier: 'v3rifier', fetchImpl })
  )
})

test('verifyIdToken 在 id_token 缺少 exp 时抛错', async () => {
  // jose 对缺少 exp 的 token 会跳过过期校验，必须由我们自己拦住
  const idToken = await new SignJWT({ nonce: 'n', name: 'x', dept: '', roles: [] })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(issuer)
    .setAudience(clientId)
    .setSubject('P202504000042')
    .setIssuedAt()
    .sign(keyPair.privateKey)

  await assert.rejects(verifyIdToken({ idToken, issuer, clientId, nonce: 'n', jwks }), /exp/)
})

test('verifyIdToken 用 algorithms 白名单拦住 HS256 算法混淆', async () => {
  // 算法混淆：攻击者把 alg 改成 HS256 并用对称密钥签名。
  // 这里让取键函数直接交出那枚对称密钥，模拟「取键环节能给出 HS256 可用的密钥」；
  // 若 algorithms 白名单失效，这枚 iss/aud/nonce/exp 全部正确的 token 会被完整接受。
  const sharedSecret = new TextEncoder().encode('shared-secret-shared-secret-123456')
  const resolveSharedKey: JWTVerifyGetKey = async () => sharedSecret

  const idToken = await new SignJWT({ nonce: 'n', name: 'x', dept: '', roles: [] })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience(clientId)
    .setSubject('P202504000042')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(sharedSecret)

  // 反证：不带算法白名单时，这枚 token 的签名、iss、aud、exp 全部合法
  const unguarded = await jwtVerify(idToken, resolveSharedKey, {
    issuer,
    audience: clientId
  })
  assert.equal(unguarded.payload.sub, 'P202504000042')

  await assert.rejects(
    verifyIdToken({ idToken, issuer, clientId, nonce: 'n', jwks: resolveSharedKey }),
    /校验失败/
  )
})

test('exchangeCode 在 /token 返回 JSON null 时抛中文错误而不是 TypeError', async () => {
  const fetchImpl = (async (): Promise<Response> =>
    new Response('null', {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })) as typeof fetch

  await assert.rejects(
    exchangeCode({ issuer, clientId, redirectUri, code: 'c0de', verifier: 'v3rifier', fetchImpl }),
    (error: Error) => {
      assert.match(error.message, /SSO 令牌接口/)
      // 不能是 `Cannot read properties of null` 这类内部 TypeError
      assert.doesNotMatch(error.message, /Cannot read|TypeError/i)
      return true
    }
  )
})

test('exchangeCode 的 200 响应体是数组等非对象时同样抛中文错误', async () => {
  const fetchImpl = (async (): Promise<Response> =>
    new Response('[]', {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })) as typeof fetch

  await assert.rejects(
    exchangeCode({ issuer, clientId, redirectUri, code: 'c0de', verifier: 'v3rifier', fetchImpl }),
    /SSO 令牌接口/
  )
})

test('exchangeCode 的失败响应优先只取 error / error_description 并截断', async () => {
  const huge = 'x'.repeat(20_000)
  const fetchImpl = (async (): Promise<Response> =>
    new Response(
      JSON.stringify({ error: 'invalid_grant', error_description: '授权码已过期', echo: huge }),
      { status: 400, headers: { 'content-type': 'application/json' } }
    )) as typeof fetch

  await assert.rejects(
    exchangeCode({ issuer, clientId, redirectUri, code: 'c0de', verifier: 'v3rifier', fetchImpl }),
    (error: Error) => {
      assert.match(error.message, /400/)
      assert.match(error.message, /invalid_grant/)
      assert.match(error.message, /授权码已过期/)
      // 不把对方回显的大对象写进日志
      assert.ok(!error.message.includes(huge), '错误信息里不应出现完整响应体')
      assert.ok(!error.message.includes('echo'), '错误信息里不应带无关字段')
      return true
    }
  )
})

test('exchangeCode 的失败响应是非 JSON 大文本时截断到 500 字符以内', async () => {
  const fetchImpl = (async (): Promise<Response> =>
    new Response('y'.repeat(5_000), {
      status: 502,
      headers: { 'content-type': 'text/plain' }
    })) as typeof fetch

  await assert.rejects(
    exchangeCode({ issuer, clientId, redirectUri, code: 'c0de', verifier: 'v3rifier', fetchImpl }),
    (error: Error) => {
      assert.match(error.message, /502/)
      // 前缀「SSO 令牌接口返回 502：」约 20 字符，正文最多 500 字符
      assert.ok(error.message.length <= 600, `错误信息过长：${error.message.length}`)
      return true
    }
  )
})

test('exchangeCode 给 /token 请求带上超时信号', async () => {
  let capturedInit: RequestInit | undefined
  const fetchImpl = (async (
    _input: Parameters<typeof fetch>[0],
    init?: RequestInit
  ): Promise<Response> => {
    capturedInit = init
    return new Response(JSON.stringify({ id_token: 'i', access_token: 'a' }), { status: 200 })
  }) as typeof fetch

  await exchangeCode({ issuer, clientId, redirectUri, code: 'c0de', verifier: 'v3rifier', fetchImpl })

  assert.ok(capturedInit?.signal instanceof AbortSignal, 'fetch 未带 AbortSignal 超时')
})

test('verifyDesktopIdToken 校验收到的 id_token 并返回 claims（无 nonce）', async () => {
  const idToken = await signIdToken()
  const claims = await verifyDesktopIdToken({ idToken, issuer, clientId, jwks })
  assert.deepEqual(claims, {
    sub: 'P202504000042',
    name: '冯佳瑞',
    dept: '平台组',
    roles: ['admin']
  })
})

test('verifyDesktopIdToken 拒绝伪造签名', async () => {
  const idToken = await signIdToken()
  const [header, payload] = idToken.split('.')
  const forged = `${header}.${payload}.${'x'.repeat(342)}`
  await assert.rejects(
    verifyDesktopIdToken({ idToken: forged, issuer, clientId, jwks }),
    /校验失败/
  )
})

test('verifyDesktopIdToken 拒绝过期令牌', async () => {
  const now = Math.floor(Date.now() / 1000)
  const idToken = await new SignJWT({ name: 'x', dept: '', roles: [] })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(issuer)
    .setAudience(clientId)
    .setSubject('P202504000042')
    .setIssuedAt(now - 600)
    .setExpirationTime(now - 300)
    .sign(keyPair.privateKey)

  await assert.rejects(verifyDesktopIdToken({ idToken, issuer, clientId, jwks }), /exp/i)
})

test('verifyDesktopIdToken 拒绝 aud 不是本客户端的令牌', async () => {
  const idToken = await new SignJWT({ name: 'x', dept: '', roles: [] })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(issuer)
    .setAudience('other-client')
    .setSubject('P202504000042')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(keyPair.privateKey)

  await assert.rejects(verifyDesktopIdToken({ idToken, issuer, clientId, jwks }), /aud/i)
})

test('verifyDesktopIdToken 缺少 sub 时拒绝', async () => {
  const idToken = await new SignJWT({ name: 'x', dept: '', roles: [] })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(issuer)
    .setAudience(clientId)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(keyPair.privateKey)

  await assert.rejects(verifyDesktopIdToken({ idToken, issuer, clientId, jwks }), /sub/)
})

test('createJwks 构造时不发起网络请求', () => {
  const getKey = createJwks(issuer)
  assert.equal(typeof getKey, 'function')
})
