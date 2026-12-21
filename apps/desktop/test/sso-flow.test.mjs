import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createPkcePair, createSsoFlow } = require('../dist/sso-flow.js')
const { startLoopback } = require('../dist/loopback.js')

const ISSUER = 'https://auth.xzrobot.com'
const CLIENT_ID = 'im'
const REDIRECT_URI = 'http://127.0.0.1:8095/api/auth/oidc/callback'

test('createPkcePair：verifier 43 字符，challenge 是 S256(verifier)', () => {
  const pair = createPkcePair()
  assert.match(pair.codeVerifier, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(pair.codeChallengeMethod, 'S256')
  const expected = createHash('sha256').update(pair.codeVerifier).digest('base64url')
  assert.equal(pair.codeChallenge, expected)
})

test('authorize：授权 URL 参数正确，state 交给回环服务，token 请求不含 client_secret', async () => {
  let openedUrl = ''
  let callbackState = ''
  let tokenUrl = ''
  let tokenInit = undefined
  let closed = 0

  const flow = createSsoFlow({
    issuer: () => ISSUER,
    clientId: () => CLIENT_ID,
    redirectUri: () => REDIRECT_URI,
    openExternal: async (url) => {
      openedUrl = url
    },
    beginCallback: async (state) => {
      callbackState = state
      return {
        code: Promise.resolve('auth-code'),
        close: () => {
          closed += 1
        }
      }
    },
    fetchImpl: async (input, init) => {
      tokenUrl = String(input)
      tokenInit = init
      return new Response(JSON.stringify({ id_token: 'id-jwt', access_token: 'at' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
  })

  const tokens = await flow.authorize(60_000)
  assert.deepEqual(tokens, { id_token: 'id-jwt', access_token: 'at' })
  assert.equal(closed, 1, '回环服务应只关闭一次')

  const authorize = new URL(openedUrl)
  assert.equal(`${authorize.origin}${authorize.pathname}`, `${ISSUER}/authorize`)
  assert.equal(authorize.searchParams.get('response_type'), 'code')
  assert.equal(authorize.searchParams.get('client_id'), CLIENT_ID)
  assert.equal(authorize.searchParams.get('redirect_uri'), REDIRECT_URI)
  assert.equal(authorize.searchParams.get('scope'), 'openid profile')
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256')
  assert.match(authorize.searchParams.get('code_challenge') ?? '', /^[A-Za-z0-9_-]{43}$/)
  assert.equal(authorize.searchParams.get('state'), callbackState)
  assert.equal(authorize.searchParams.get('state')?.length, 32)

  assert.equal(tokenUrl, `${ISSUER}/token`)
  const body = String(tokenInit?.body)
  const params = new URLSearchParams(body)
  assert.equal(params.get('grant_type'), 'authorization_code')
  assert.equal(params.get('code'), 'auth-code')
  assert.equal(params.get('redirect_uri'), REDIRECT_URI)
  assert.equal(params.get('client_id'), CLIENT_ID)
  assert.match(params.get('code_verifier') ?? '', /^[A-Za-z0-9_-]{43}$/)
  assert.equal(params.get('client_secret'), null)
  assert.ok(!body.includes('client_secret'), 'token 请求体绝不能带 client_secret')
})

test('authorize：token 接口非 2xx 时抛错并关闭回环服务', async () => {
  let closed = 0
  const flow = createSsoFlow({
    issuer: () => ISSUER,
    clientId: () => CLIENT_ID,
    redirectUri: () => REDIRECT_URI,
    openExternal: async () => {},
    beginCallback: async () => ({
      code: Promise.resolve('auth-code'),
      close: () => {
        closed += 1
      }
    }),
    fetchImpl: async () => new Response('{"error":"invalid_grant"}', { status: 400 })
  })

  await assert.rejects(flow.authorize(60_000), /HTTP 400/)
  assert.equal(closed, 1)
})

test('loopback：state 匹配时回 200 并 resolve 授权码', async () => {
  const loopback = await startLoopback({
    port: 0,
    path: '/api/auth/oidc/callback',
    state: 'state-1',
    timeoutMs: 2_000
  })
  try {
    const res = await fetch(
      `http://127.0.0.1:${loopback.port}/api/auth/oidc/callback?code=abc&state=state-1`
    )
    assert.equal(res.statusCode ?? res.status, 200)
    assert.equal(await loopback.code, 'abc')
    assert.match(await res.text(), /登录成功/)
  } finally {
    loopback.close()
  }
})

test('loopback：state 不匹配时回 400 并拒绝（不交付授权码）', async () => {
  const loopback = await startLoopback({
    port: 0,
    path: '/api/auth/oidc/callback',
    state: 'state-1',
    timeoutMs: 2_000
  })
  try {
    const res = await fetch(
      `http://127.0.0.1:${loopback.port}/api/auth/oidc/callback?code=abc&state=wrong`
    )
    assert.equal(res.status, 400)
    await assert.rejects(loopback.code, /state/)
  } finally {
    loopback.close()
  }
})

test('loopback：超时会拒绝并给出可排查的中文提示', async () => {
  const loopback = await startLoopback({
    port: 0,
    path: '/callback',
    state: 'state-1',
    timeoutMs: 150
  })
  try {
    await assert.rejects(loopback.code, /超时/)
  } finally {
    loopback.close()
  }
})

test('loopback：端口被占用时明确报错（用于提示用户关掉本机 dev server）', async () => {
  const first = await startLoopback({
    port: 0,
    path: '/callback',
    state: 'state-1',
    timeoutMs: 2_000
  })
  try {
    await assert.rejects(
      startLoopback({ port: first.port, path: '/callback', state: 'state-2', timeoutMs: 2_000 }),
      /端口被占用/
    )
  } finally {
    first.close()
  }
})
