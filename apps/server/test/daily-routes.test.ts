import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { encryptSecret } from '../src/lib/secretBox.ts'
import { shanghaiDayRange } from '../src/plugins/daily/time.ts'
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

interface Harness {
  repos: Repos
  userA: UserRow
  userB: UserRow
  sidA: string
  sidB: string
  groupId: string
}

async function createHarness(): Promise<Harness> {
  const repos = createFakeRepos()
  const userA = await repos.users.upsertBySsoSub({
    ssoSub: 'A001',
    name: '张三',
    dept: '研发部',
    status: 'active',
    isAdmin: false
  })
  const userB = await repos.users.upsertBySsoSub({
    ssoSub: 'B002',
    name: '李四',
    dept: '产品部',
    status: 'active',
    isAdmin: false
  })
  const group = await repos.groups.createGroup({
    ownerId: userB.id,
    name: '云平台研发群',
    memberIds: [userA.id]
  })
  const now = new Date()
  const { start } = shanghaiDayRange(now)
  await repos.todos.create({
    conversationId: group.id,
    creatorId: userB.id,
    text: '确认部署清单',
    assigneeId: userA.id
  })
  await repos.todos.create({
    conversationId: group.id,
    creatorId: userB.id,
    text: '整理周报',
    assigneeId: userA.id
  })
  await repos.calendar.create({
    ownerId: userA.id,
    title: '云平台周会',
    description: '同步进展',
    location: '3 楼会议室',
    startAt: new Date(start.getTime() + 2 * 60 * 60 * 1000),
    endAt: new Date(start.getTime() + 3 * 60 * 60 * 1000),
    allDay: false,
    remindMinutes: 15
  })
  const ttl = 60 * 60 * 1000
  return {
    repos,
    userA,
    userB,
    sidA: await repos.sessions.create(userA.id, ttl),
    sidB: await repos.sessions.create(userB.id, ttl),
    groupId: group.id
  }
}

function createAgentFake(insightText: string) {
  const calls: Array<{ url: string; method: string; body: string }> = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    const body = typeof init?.body === 'string' ? init.body : ''
    calls.push({ url, method, body })
    if (url === 'https://auth.test/token') {
      const form = new URLSearchParams(body)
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
    if (url === 'https://agent.test/agent/api/chat/stream' && method === 'POST') {
      return new Response(
        `data: ${JSON.stringify({ type: 'token', content: insightText })}\n\n` +
          `data: ${JSON.stringify({ type: 'done', content: insightText, session_id: 'web:im:s' })}\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
      )
    }
    if (url.startsWith('https://agent.test/agent/api/agent/sessions') && method === 'DELETE') {
      return jsonResponse({ success: true })
    }
    return jsonResponse({ error: 'not found' }, 404)
  }
  return { calls, fetchImpl }
}

test('每日工作台：聚合真实待办与日程、AI 分析、30 分钟缓存与强制刷新', async (t) => {
  const h = await createHarness()
  await h.repos.ssoCredentials.save(h.userA.id, encryptSecret('r-1', config.sessionSecret))
  const insight = JSON.stringify({
    headline: 'AI 今天聚焦部署确认',
    focus: [{ type: 'todo', id: 'ghost', reason: '无效 ID 应丢弃' }],
    todoOrder: [],
    todoHigh: [],
    importantOrder: [],
    importantReasons: {},
    meetingTips: {},
    summary: 'AI 总结：先完成部署确认，再准备周会。',
    suggestions: ['先确认部署清单']
  })
  const { calls, fetchImpl } = createAgentFake(insight)
  const app = buildApp({ config, repos: h.repos, upstreamFetch: fetchImpl })
  t.after(() => app.close())

  const unauth = await app.inject({ method: 'GET', url: '/api/daily/today' })
  assert.equal(unauth.statusCode, 401)

  const first = await app.inject({
    method: 'GET',
    url: '/api/daily/today',
    headers: { cookie: `im_sid=${h.sidA}` }
  })
  assert.equal(first.statusCode, 200)
  const body = first.json()
  assert.equal(body.aiStatus, 'ai')
  assert.equal(body.timezone, 'Asia/Shanghai')
  assert.equal(body.headline, 'AI 今天聚焦部署确认')
  assert.match(body.summary.text, /AI 总结/)
  assert.equal(body.stats.todosPending, 2)
  assert.equal(body.stats.todosDoneToday, 0)
  assert.equal(body.stats.meetingsToday, 1)
  assert.equal(body.todos.length, 2)
  assert.deepEqual(
    body.todos.map((item: { text: string }) => item.text).sort(),
    ['整理周报', '确认部署清单'].sort()
  )
  assert.ok(body.todos.every((item: { priority: string }) => item.priority === 'normal'))
  assert.equal(body.meetings[0].title, '云平台周会')
  assert.equal(body.meetings[0].source, 'schedule')

  const streamCalls = () => calls.filter((c) => c.url.endsWith('/api/chat/stream'))
  assert.equal(streamCalls().length, 1)
  const prompt = JSON.parse(streamCalls()[0]!.body).message as string
  assert.match(prompt, /确认部署清单/)
  assert.match(prompt, /云平台周会/)
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.includes('/api/agent/sessions')))

  // 30 分钟内再次打开直接命中缓存，不再调用 Agent
  const cached = await app.inject({
    method: 'GET',
    url: '/api/daily/today',
    headers: { cookie: `im_sid=${h.sidA}` }
  })
  assert.equal(cached.statusCode, 200)
  assert.equal(cached.json().headline, 'AI 今天聚焦部署确认')
  assert.equal(streamCalls().length, 1)

  // 勾选完成一项待办后事实指纹变化：下次打开自动重新分析，不再返回旧待办
  const completedId = body.todos[0].id as string
  await h.repos.todos.setDone({
    id: completedId,
    done: true,
    doneBy: h.userA.id,
    doneAt: new Date()
  })
  const afterDone = await app.inject({
    method: 'GET',
    url: '/api/daily/today',
    headers: { cookie: `im_sid=${h.sidA}` }
  })
  assert.equal(afterDone.statusCode, 200)
  assert.equal(afterDone.json().stats.todosPending, 1)
  assert.equal(afterDone.json().stats.todosDoneToday, 1)
  assert.equal(streamCalls().length, 2)

  // 强制刷新必须重新生成
  const refreshed = await app.inject({
    method: 'POST',
    url: '/api/daily/refresh',
    headers: { cookie: `im_sid=${h.sidA}` }
  })
  assert.equal(refreshed.statusCode, 200)
  assert.equal(streamCalls().length, 3)
})

test('每日工作台：AI 不可用或回答不是 JSON 时自动降级为规则版', async (t) => {
  const h = await createHarness()
  // 场景一：userB 无托管 refresh_token，无法调用 Agent，仍返回 200 规则版
  const app = buildApp({ config, repos: h.repos })
  t.after(() => app.close())
  const fallback = await app.inject({
    method: 'GET',
    url: '/api/daily/today',
    headers: { cookie: `im_sid=${h.sidB}` }
  })
  assert.equal(fallback.statusCode, 200)
  assert.equal(fallback.json().aiStatus, 'fallback')
  assert.match(fallback.json().headline, /待办|会议|工作/)

  // 场景二：有令牌但模型输出不是 JSON，也降级
  const h2 = await createHarness()
  await h2.repos.ssoCredentials.save(h2.userA.id, encryptSecret('r-1', config.sessionSecret))
  const { fetchImpl } = createAgentFake('今天先做部署确认吧（不是 JSON）')
  const app2 = buildApp({ config, repos: h2.repos, upstreamFetch: fetchImpl })
  t.after(() => app2.close())
  const res = await app2.inject({
    method: 'GET',
    url: '/api/daily/today',
    headers: { cookie: `im_sid=${h2.sidA}` }
  })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().aiStatus, 'fallback')
  assert.equal(res.json().todos.length, 2)
})

test('每日工作台：同一用户并发首次打开只触发一次 AI 调用', async (t) => {
  const h = await createHarness()
  await h.repos.ssoCredentials.save(h.userA.id, encryptSecret('r-1', config.sessionSecret))
  const { calls, fetchImpl } = createAgentFake('{"headline":"并发只分析一次"}')
  const app = buildApp({ config, repos: h.repos, upstreamFetch: fetchImpl })
  t.after(() => app.close())

  const [a, b] = await Promise.all([
    app.inject({ method: 'GET', url: '/api/daily/today', headers: { cookie: `im_sid=${h.sidA}` } }),
    app.inject({ method: 'GET', url: '/api/daily/today', headers: { cookie: `im_sid=${h.sidA}` } })
  ])
  assert.equal(a.statusCode, 200)
  assert.equal(b.statusCode, 200)
  assert.equal(a.json().headline, '并发只分析一次')
  assert.equal(b.json().headline, '并发只分析一次')
  assert.equal(calls.filter((c) => c.url.endsWith('/api/chat/stream')).length, 1)
})
