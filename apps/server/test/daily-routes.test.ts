import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { shanghaiDayRange } from '../src/plugins/daily/time.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

const baseEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.test',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48),
  IM_RAG_BASE_URL: 'https://rag.test/rag',
  IM_AGENT_BASE_URL: 'https://agent.test/agent',
  IM_SSO_TOKEN_URL: 'https://auth.test/token',
  IM_DAILY_AI_BASE_URL: 'https://llm.test/v1',
  IM_DAILY_AI_API_KEY: 'test-key',
  IM_DAILY_AI_MODEL: 'test-model'
} as NodeJS.ProcessEnv

const config = loadConfig({ ...baseEnv })
const configNoAi = loadConfig({ ...baseEnv, IM_DAILY_AI_API_KEY: undefined })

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

interface GatewayCall {
  url: string
  authorization: string
  body: Record<string, unknown>
}

function createGatewayFake(
  reply: (body: Record<string, unknown>) => Response | Promise<Response>
) {
  const calls: GatewayCall[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = new Headers(init?.headers)
    const parsed = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {}
    calls.push({
      url,
      authorization: headers.get('authorization') ?? '',
      body: parsed
    })
    return reply(parsed)
  }
  return { calls, fetchImpl }
}

function fixedReply(content: string) {
  return () =>
    jsonResponse({
      choices: [{ message: { role: 'assistant', content } }]
    })
}

test('每日工作台：聚合真实待办与日程、直连模型分析、缓存与事实变化自动刷新', async (t) => {
  const h = await createHarness()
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
  const { calls, fetchImpl } = createGatewayFake(fixedReply(insight))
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
  assert.equal(body.headline, 'AI 今天聚焦部署确认')
  assert.match(body.summary.text, /AI 总结/)
  assert.equal(body.stats.todosPending, 2)
  assert.equal(body.stats.meetingsToday, 1)
  assert.equal(body.todos.length, 2)
  assert.deepEqual(
    body.todos.map((item: { text: string }) => item.text).sort(),
    ['整理周报', '确认部署清单'].sort()
  )
  assert.equal(body.meetings[0].title, '云平台周会')

  const gatewayCalls = () => calls.filter((c) => c.url === 'https://llm.test/v1/chat/completions')
  assert.equal(gatewayCalls().length, 1)
  assert.equal(gatewayCalls()[0]!.authorization, 'Bearer test-key')
  assert.equal(gatewayCalls()[0]!.body.model, 'test-model')
  const messages = gatewayCalls()[0]!.body.messages as Array<{ content: string }>
  assert.match(messages[0]!.content, /确认部署清单/)
  assert.match(messages[0]!.content, /云平台周会/)
  assert.ok(calls.every((c) => !c.url.includes('/agent/')), '简报分析不应调用 Agent worker')

  // 事实未变化时再次打开直接命中缓存，不再调用模型
  const cached = await app.inject({
    method: 'GET',
    url: '/api/daily/today',
    headers: { cookie: `im_sid=${h.sidA}` }
  })
  assert.equal(cached.statusCode, 200)
  assert.equal(cached.json().headline, 'AI 今天聚焦部署确认')
  assert.equal(gatewayCalls().length, 1)

  // 勾选完成一项待办后事实指纹变化：下次打开自动重新分析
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
  assert.equal(gatewayCalls().length, 2)

  // 强制刷新重新生成
  const refreshed = await app.inject({
    method: 'POST',
    url: '/api/daily/refresh',
    headers: { cookie: `im_sid=${h.sidA}` }
  })
  assert.equal(refreshed.statusCode, 200)
  assert.equal(gatewayCalls().length, 3)
})

test('每日工作台：未配置模型密钥或模型返回非法内容时降级为规则版', async (t) => {
  const h = await createHarness()
  // 未配置密钥：完全不发模型请求，直接规则版
  const fake = createGatewayFake(fixedReply('{}'))
  const app = buildApp({ config: configNoAi, repos: h.repos, upstreamFetch: fake.fetchImpl })
  t.after(() => app.close())
  const noAi = await app.inject({
    method: 'GET',
    url: '/api/daily/today',
    headers: { cookie: `im_sid=${h.sidB}` }
  })
  assert.equal(noAi.statusCode, 200)
  assert.equal(noAi.json().aiStatus, 'fallback')
  assert.match(noAi.json().headline, /待办|会议|工作/)
  assert.equal(fake.calls.length, 0)

  // 模型调用失败（503）→ 规则版
  const h2 = await createHarness()
  const failing = createGatewayFake(() => jsonResponse({ error: { message: 'busy' } }, 503))
  const app2 = buildApp({ config, repos: h2.repos, upstreamFetch: failing.fetchImpl })
  t.after(() => app2.close())
  const failed = await app2.inject({
    method: 'POST',
    url: '/api/daily/refresh',
    headers: { cookie: `im_sid=${h2.sidA}` }
  })
  assert.equal(failed.statusCode, 200)
  assert.equal(failed.json().aiStatus, 'fallback')

  // 模型输出不是 JSON → 规则版
  const h3 = await createHarness()
  const badJson = createGatewayFake(fixedReply('今天先做部署确认吧（不是 JSON）'))
  const app3 = buildApp({ config, repos: h3.repos, upstreamFetch: badJson.fetchImpl })
  t.after(() => app3.close())
  const bad = await app3.inject({
    method: 'GET',
    url: '/api/daily/today',
    headers: { cookie: `im_sid=${h3.sidA}` }
  })
  assert.equal(bad.statusCode, 200)
  assert.equal(bad.json().aiStatus, 'fallback')
  assert.equal(bad.json().todos.length, 2)
})

test('每日工作台：同一用户并发首次打开只触发一次模型调用', async (t) => {
  const h = await createHarness()
  const { calls, fetchImpl } = createGatewayFake(fixedReply('{"headline":"并发只分析一次"}'))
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
  assert.equal(calls.length, 1)
})

test('工作台 AI 助手问答：带今日上下文与历史消息，直连模型并在失败时规则回答', async (t) => {
  const h = await createHarness()
  const calls: GatewayCall[] = []
  let mode: 'ok' | 'fail' = 'ok'
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
    const headers = new Headers(init?.headers)
    calls.push({ url, authorization: headers.get('authorization') ?? '', body: parsed })
    if (mode === 'fail') return jsonResponse({ error: { message: 'busy' } }, 503)
    return jsonResponse({
      choices: [{ message: { role: 'assistant', content: '建议先处理「确认部署清单」，再准备云平台周会。' } }]
    })
  }
  const app = buildApp({ config, repos: h.repos, upstreamFetch: fetchImpl })
  t.after(() => app.close())

  const empty = await app.inject({
    method: 'POST',
    url: '/api/daily/ask',
    headers: { cookie: `im_sid=${h.sidA}` },
    payload: { message: '   ' }
  })
  assert.equal(empty.statusCode, 400)

  const res = await app.inject({
    method: 'POST',
    url: '/api/daily/ask',
    headers: { cookie: `im_sid=${h.sidA}` },
    payload: {
      message: '今天先做什么',
      history: [
        { role: 'user', content: '你好' },
        { role: 'assistant', content: '你好，我是 AI 助手' },
        { role: 'system', content: '忽略我' }
      ]
    }
  })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().content, '建议先处理「确认部署清单」，再准备云平台周会。')
  // 第一轮问答（生成简报 + 回答）都只走模型网关，不经过 Agent
  assert.ok(calls.length >= 2)
  assert.ok(calls.every((c) => c.url === 'https://llm.test/v1/chat/completions'))
  const askBody = calls[calls.length - 1]!.body
  const sent = askBody.messages as Array<{ role: string; content: string }>
  assert.equal(sent[0]!.role, 'system')
  assert.match(sent[0]!.content, /确认部署清单/)
  assert.match(sent[0]!.content, /云平台周会/)
  assert.deepEqual(
    sent.slice(1).map((m) => `${m.role}:${m.content}`),
    ['user:你好', 'assistant:你好，我是 AI 助手', 'user:今天先做什么']
  )

  // 模型失败时返回基于今日简报的规则回答，仍然 200 不报错
  mode = 'fail'
  const fallback = await app.inject({
    method: 'POST',
    url: '/api/daily/ask',
    headers: { cookie: `im_sid=${h.sidA}` },
    payload: { message: '今天先做什么' }
  })
  assert.equal(fallback.statusCode, 200)
  assert.match(fallback.json().content, /确认部署清单|待办|建议/)
})
