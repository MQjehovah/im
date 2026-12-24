import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { encryptSecret } from '../src/lib/secretBox.ts'
import { createFakeRepos } from './fakes.ts'

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.test',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48),
  IM_MARKET_BASE_URL: 'https://market.test/market',
  IM_MARKET_AGENT: 'zero-employee',
  IM_SSO_TOKEN_URL: 'https://auth.test/token'
} as NodeJS.ProcessEnv)

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

test('工作台 AI 问答代理：用户令牌访问 Market 零号员工会话并支持续聊/审批提示', async (t) => {
  const repos = createFakeRepos()
  const user = await repos.users.upsertBySsoSub({
    ssoSub: 'A001',
    name: '张三',
    dept: '研发部',
    status: 'active',
    isAdmin: false
  })
  await repos.ssoCredentials.save(user.id, encryptSecret('r-1', config.sessionSecret))
  const sid = await repos.sessions.create(user.id, 3600_000)

  const calls: Array<{ url: string; method: string; auth: string; body: string }> = []
  let mode: 'completed' | 'approval' = 'completed'
  const upstreamFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = new Headers(init?.headers)
    const body = typeof init?.body === 'string' ? init.body : ''
    calls.push({ url, method, auth: headers.get('authorization') ?? '', body })
    if (url === 'https://auth.test/token') {
      const form = new URLSearchParams(body)
      if (form.get('grant_type') === 'refresh_token') {
        return jsonResponse({ id_token: 'id-2', refresh_token: 'r-2' })
      }
      return jsonResponse({
        access_token: `tok:${form.get('audience')}:${form.get('subject_token')}`,
        expires_in: 3600
      })
    }
    if (url === 'https://market.test/market/api/runtime/agents/zero-employee/conversations') {
      assert.equal(method, 'POST')
      assert.equal(headers.get('authorization'), 'Bearer tok:market:id-2')
      return jsonResponse({ id: 'conv-1' })
    }
    if (url === 'https://market.test/market/api/runtime/conversations/conv-1/messages') {
      assert.equal(method, 'POST')
      if (mode === 'approval') {
        return jsonResponse({
          status: 'waiting_approval',
          output: '',
          approvals: [{ tool_name: 'skill' }]
        })
      }
      return jsonResponse({
        conversation_id: 'conv-1',
        run_id: 'run-1',
        status: 'completed',
        output: '你好，我是零号员工'
      })
    }
    return jsonResponse({ error: 'not found' }, 404)
  }

  const app = buildApp({ config, repos, upstreamFetch })
  await app.ready()
  t.after(() => app.close())

  const unauth = await app.inject({ method: 'POST', url: '/api/ai/ask', payload: { message: '你好' } })
  assert.equal(unauth.statusCode, 401)

  const first = await app.inject({
    method: 'POST',
    url: '/api/ai/ask',
    headers: { cookie: `im_sid=${sid}` },
    payload: { message: '你好' }
  })
  assert.equal(first.statusCode, 200, first.body)
  assert.equal(first.json().content, '你好，我是零号员工')
  assert.equal(first.json().conversation_id, 'conv-1')
  assert.equal(first.json().status, 'completed')

  const second = await app.inject({
    method: 'POST',
    url: '/api/ai/ask',
    headers: { cookie: `im_sid=${sid}` },
    payload: { message: '继续', conversation_id: 'conv-1' }
  })
  assert.equal(second.statusCode, 200, second.body)
  assert.equal(
    calls.filter((c) => c.url.endsWith('/api/runtime/agents/zero-employee/conversations')).length,
    1
  )

  mode = 'approval'
  const third = await app.inject({
    method: 'POST',
    url: '/api/ai/ask',
    headers: { cookie: `im_sid=${sid}` },
    payload: { message: '需要审批的操作', conversation_id: 'conv-1' }
  })
  assert.equal(third.statusCode, 200, third.body)
  assert.equal(third.json().status, 'waiting_approval')
  assert.match(third.json().content, /需要人工审批/)
  assert.match(third.json().content, /skill/)
})
