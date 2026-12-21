import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import type { MessageRow, Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// 消息搜索接口测试（内存 fake，不连库）。
// 重点覆盖两件事：**权限边界**（A 搜不到 B 的会话）与**降级/边界**（短词 400、撤回不返回、文件名可搜、limit 上限）。
// 真实 SQL（join ConversationMember + ILIKE + trigram 索引）见 search-messages.integration.test.ts。

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

interface Harness {
  app: FastifyInstance
  repos: Repos
  users: { a: UserRow; b: UserRow; c: UserRow }
  sids: { a: string; b: string; c: string }
}

async function createHarness(): Promise<Harness> {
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

  const app = buildApp({ config, repos })
  const ttlMs = 60 * 60 * 1000
  const sids = {
    a: await repos.sessions.create(a.id, ttlMs),
    b: await repos.sessions.create(b.id, ttlMs),
    c: await repos.sessions.create(c.id, ttlMs)
  }
  return { app, repos, users: { a, b, c }, sids }
}

interface SearchHit {
  messageId: string
  conversationId: string
  conversationName: string
  conversationType: string
  senderId: string
  senderName: string
  seq: number
  text: string
  createdAt: string
  attachmentName?: string
}

/** 以某个用户身份搜索；`query` 原样拼到 query string（便于测非法值） */
async function search(
  app: FastifyInstance,
  sid: string | undefined,
  query: string
): Promise<{ statusCode: number; hits: SearchHit[]; nextCursor?: string | null; error?: string }> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/search/messages?${query}`,
    ...(sid === undefined ? {} : { cookies: { im_sid: sid } })
  })
  const body = res.json() as { results?: SearchHit[]; nextCursor?: string | null; error?: string }
  return {
    statusCode: res.statusCode,
    hits: body.results ?? [],
    nextCursor: body.nextCursor,
    error: body.error
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 直接走仓储造数据：比 HTTP 发消息快，也能精确控制正文 */
async function appendRow(
  repos: Repos,
  conversationId: string,
  senderId: string,
  text: string,
  index = 0
): Promise<MessageRow> {
  const result = await repos.messages.append({
    conversationId,
    senderId,
    clientMsgId: `search-${conversationId}-${senderId}-${index}-${Math.random().toString(36).slice(2)}`,
    type: 'text',
    content: { text }
  })
  return result.message
}

async function append(
  repos: Repos,
  conversationId: string,
  senderId: string,
  text: string,
  index = 0
): Promise<string> {
  return (await appendRow(repos, conversationId, senderId, text, index)).id
}

test('未登录搜索返回 401', async () => {
  const { app } = await createHarness()
  const result = await search(app, undefined, 'q=发布会')
  assert.equal(result.statusCode, 401)
})

test('只返回当前用户是成员的会话里的消息：A 搜不到 B 与 C 的单聊', async () => {
  const { app, repos, users, sids } = await createHarness()
  const ab = await repos.conversations.createDirect(users.a.id, users.b.id)
  const bc = await repos.conversations.createDirect(users.b.id, users.c.id)

  await append(repos, ab.id, users.b.id, '下周三的产品发布会安排在三点', 1)
  await append(repos, bc.id, users.c.id, '发布会的物料还没准备好', 2)

  const asA = await search(app, sids.a, 'q=发布会')
  assert.equal(asA.statusCode, 200)
  assert.equal(asA.hits.length, 1, 'A 只能看到自己参与的会话')
  assert.equal(asA.hits[0]?.conversationId, ab.id)
  assert.equal(asA.hits[0]?.conversationName, '员工乙', '单聊没有群名，用对方姓名当标题')
  assert.equal(asA.hits[0]?.conversationType, 'direct')
  assert.equal(asA.hits[0]?.senderName, '员工乙')
  assert.equal(typeof asA.hits[0]?.createdAt, 'string', 'createdAt 经 JSON 序列化成 ISO 串')

  const asC = await search(app, sids.c, 'q=发布会')
  assert.equal(asC.hits.length, 1)
  assert.equal(asC.hits[0]?.conversationId, bc.id)
  assert.equal(asC.hits[0]?.conversationName, '员工乙', 'C 的单聊对方是 B')

  const asB = await search(app, sids.b, 'q=发布会')
  assert.equal(asB.hits.length, 2, 'B 同时在两个会话里，两条都能搜到')
})

test('群聊结果带群名，且群外的人搜不到群里的消息', async () => {
  const { app, repos, users, sids } = await createHarness()
  const group = await repos.groups.createGroup({
    ownerId: users.a.id,
    name: '发布会筹备组',
    memberIds: [users.b.id]
  })
  await append(repos, group.id, users.a.id, '发布会场地已经定了', 1)

  const asB = await search(app, sids.b, 'q=发布会')
  assert.equal(asB.hits.length, 1)
  assert.equal(asB.hits[0]?.conversationName, '发布会筹备组')
  assert.equal(asB.hits[0]?.conversationType, 'group')

  // C 不在群里：一条都不该出现
  const asC = await search(app, sids.c, 'q=发布会')
  assert.equal(asC.hits.length, 0, '非成员不能通过搜索读到群消息')
})

test('已撤回的消息不出现在结果里', async () => {
  const { app, repos, users, sids } = await createHarness()
  const ab = await repos.conversations.createDirect(users.a.id, users.b.id)
  const kept = await append(repos, ab.id, users.a.id, '这条发布会信息保留', 1)
  const revoked = await append(repos, ab.id, users.a.id, '这条发布会信息要撤回', 2)

  const now = new Date()
  const result = await repos.messages.revoke({
    messageId: revoked,
    senderId: users.a.id,
    now,
    windowMs: 5 * 60 * 1000
  })
  assert.notEqual(result, null, '前置条件：撤回确实生效（仓储保留原文）')

  const found = await search(app, sids.b, 'q=发布会')
  assert.deepEqual(
    found.hits.map((hit) => hit.messageId),
    [kept],
    '撤回后正文与附件都不该再被搜到'
  )
})

test('关键词太短或只有空白返回 400，缺省 q 也是 400', async () => {
  const { app, sids } = await createHarness()

  for (const query of ['q=发', 'q=%20%20', 'q=', '', 'q=%09%09']) {
    const result = await search(app, sids.a, query)
    assert.equal(result.statusCode, 400, `query=${query} 应该 400`)
    assert.match(result.error ?? '', /至少/, '错误文案要说清楚原因')
  }

  // 正好两个字符是可以的（边界值，别把合法请求也挡掉）
  const ok = await search(app, sids.a, `q=${encodeURIComponent('发布')}`)
  assert.equal(ok.statusCode, 200)
})

test('附件文件名可以被搜到，结果带 attachmentName', async () => {
  const { app, repos, users, sids } = await createHarness()
  const ab = await repos.conversations.createDirect(users.a.id, users.b.id)
  const messageId = (
    await repos.messages.append({
      conversationId: ab.id,
      senderId: users.a.id,
      clientMsgId: 'attachment-search',
      type: 'file',
      content: { text: '' }
    })
  ).message.id
  await repos.attachments.create({
    messageId,
    uploaderId: users.a.id,
    kind: 'file',
    objectKey: 'search/2026/季度预算.xlsx',
    name: '季度预算.xlsx',
    size: 1024,
    mime: 'application/vnd.ms-excel',
    width: null,
    height: null,
    duration: null
  })

  const found = await search(app, sids.b, `q=${encodeURIComponent('季度预算')}`)
  assert.equal(found.hits.length, 1)
  assert.equal(found.hits[0]?.messageId, messageId)
  assert.equal(found.hits[0]?.attachmentName, '季度预算.xlsx')
  assert.equal(found.hits[0]?.text, '', '没有正文时摘要为空串，不返回 null')
})

test('limit 默认 20、上限 50：超限请求被夹到 50', async () => {
  const { app, repos, users, sids } = await createHarness()
  const ab = await repos.conversations.createDirect(users.a.id, users.b.id)
  for (let index = 0; index < 60; index += 1) {
    await append(repos, ab.id, users.a.id, `季度目标第 ${index} 条`, index)
  }

  const byDefault = await search(app, sids.a, 'q=季度目标')
  assert.equal(byDefault.hits.length, 20, '默认 20 条')

  const capped = await search(app, sids.a, 'q=季度目标&limit=999')
  assert.equal(capped.hits.length, 50, 'limit 上限 50')

  const small = await search(app, sids.a, 'q=季度目标&limit=3')
  assert.equal(small.hits.length, 3)
})

test('摘要只截命中附近 30 字，不返回整条长消息', async () => {
  const { app, repos, users, sids } = await createHarness()
  const ab = await repos.conversations.createDirect(users.a.id, users.b.id)
  const long = `${'前置内容'.repeat(40)}关键字在这里${'后置内容'.repeat(40)}`
  await append(repos, ab.id, users.a.id, long, 1)

  const found = await search(app, sids.a, 'q=关键字在这里')
  assert.equal(found.hits.length, 1)
  const text = found.hits[0]?.text ?? ''
  assert.ok(text.length < long.length, '摘要必须比原文短')
  assert.match(text, /关键字在这里/)
  assert.match(text, /^…/, '前面被截断时要有省略号')
  assert.match(text, /…$/, '后面被截断时也要有省略号')
})

test('关键字里的 % 和 _ 是字面量，不会变成通配符', async () => {
  const { app, repos, users, sids } = await createHarness()
  const ab = await repos.conversations.createDirect(users.a.id, users.b.id)
  const percent = await append(repos, ab.id, users.a.id, '完成度 100% 了', 1)
  await append(repos, ab.id, users.a.id, '完成度 100 了', 2)

  const found = await search(app, sids.a, `q=${encodeURIComponent('100%')}`)
  assert.deepEqual(
    found.hits.map((hit) => hit.messageId),
    [percent],
    '`%` 必须按字面量匹配，否则会把所有消息都搜出来'
  )
})

test('大小写不敏感：英文关键字小写也能命中原样大小写', async () => {
  const { app, repos, users, sids } = await createHarness()
  const ab = await repos.conversations.createDirect(users.a.id, users.b.id)
  const id = await append(repos, ab.id, users.a.id, 'Deploy Pipeline 已经跑通', 1)

  const found = await search(app, sids.a, 'q=deploy%20pipeline')
  assert.deepEqual(found.hits.map((hit) => hit.messageId), [id])
})

test('结果按时间倒序：最新的排最前', async () => {
  const { app, repos, users, sids } = await createHarness()
  const ab = await repos.conversations.createDirect(users.a.id, users.b.id)
  const first = await append(repos, ab.id, users.a.id, '版本发布 一', 1)
  // 内存实现的 createdAt 是 Date.now()：同一毫秒内两条会并列，排序退化成按 id，
  // 这里等一小会儿，让「时间倒序」这条断言真的在测时间
  await new Promise((resolve) => setTimeout(resolve, 5))
  const second = await append(repos, ab.id, users.a.id, '版本发布 二', 2)

  const found = await search(app, sids.a, 'q=版本发布')
  assert.deepEqual(found.hits.map((hit) => hit.messageId), [second, first])
})

test('搜索支持 conversationId/senderId/from/to 筛选与 cursor 翻页，响应含 nextCursor', async () => {
  const { app, repos, users, sids } = await createHarness()
  const ab = await repos.conversations.createDirect(users.a.id, users.b.id)
  const group = await repos.groups.createGroup({
    ownerId: users.a.id,
    name: '阶段评审群',
    memberIds: [users.b.id]
  })

  // 每条隔开几毫秒，保证 createdAt 严格递增便于精确断言排序与时间区间
  const m1 = await appendRow(repos, ab.id, users.a.id, '阶段 第一版', 1)
  await sleep(5)
  const m2 = await appendRow(repos, ab.id, users.b.id, '阶段 第二版', 2)
  await sleep(5)
  const m3 = await appendRow(repos, group.id, users.a.id, '阶段 第三版', 3)
  await sleep(5)
  const m4 = await appendRow(repos, group.id, users.b.id, '阶段 第四版', 4)
  await sleep(5)
  const m5 = await appendRow(repos, ab.id, users.a.id, '阶段 第五版', 5)

  const q = `q=${encodeURIComponent('阶段')}`

  // conversationId 过滤（当前用户是成员）
  const inGroup = await search(app, sids.a, `${q}&conversationId=${group.id}`)
  assert.equal(inGroup.statusCode, 200)
  assert.deepEqual(inGroup.hits.map((hit) => hit.messageId), [m4.id, m3.id])
  assert.equal(inGroup.nextCursor, null)

  // senderId 过滤
  const byA = await search(app, sids.a, `${q}&senderId=${users.a.id}`)
  assert.equal(byA.statusCode, 200)
  assert.deepEqual(byA.hits.map((hit) => hit.messageId), [m5.id, m3.id, m1.id])
  assert.equal(byA.nextCursor, null)

  // from/to 闭区间（ISO）
  const ranged = await search(
    app,
    sids.a,
    `${q}&from=${encodeURIComponent(m2.createdAt.toISOString())}` +
      `&to=${encodeURIComponent(m4.createdAt.toISOString())}`
  )
  assert.equal(ranged.statusCode, 200)
  assert.deepEqual(ranged.hits.map((hit) => hit.messageId), [m4.id, m3.id, m2.id])

  // 组合筛选同时生效
  const combined = await search(
    app,
    sids.a,
    `${q}&conversationId=${ab.id}&senderId=${users.a.id}` +
      `&from=${encodeURIComponent(m1.createdAt.toISOString())}` +
      `&to=${encodeURIComponent(m5.createdAt.toISOString())}`
  )
  assert.equal(combined.statusCode, 200)
  assert.deepEqual(combined.hits.map((hit) => hit.messageId), [m5.id, m1.id])

  // cursor 翻页：limit=2 逐页取完，不重复不遗漏，最后一页 nextCursor 为 null
  const first = await search(app, sids.a, `${q}&limit=2`)
  assert.equal(first.statusCode, 200)
  assert.deepEqual(first.hits.map((hit) => hit.messageId), [m5.id, m4.id])
  assert.equal(typeof first.nextCursor, 'string')
  const second = await search(
    app,
    sids.a,
    `${q}&limit=2&cursor=${encodeURIComponent(first.nextCursor ?? '')}`
  )
  assert.equal(second.statusCode, 200)
  assert.deepEqual(second.hits.map((hit) => hit.messageId), [m3.id, m2.id])
  assert.equal(typeof second.nextCursor, 'string')
  const third = await search(
    app,
    sids.a,
    `${q}&limit=2&cursor=${encodeURIComponent(second.nextCursor ?? '')}`
  )
  assert.equal(third.statusCode, 200)
  assert.deepEqual(third.hits.map((hit) => hit.messageId), [m1.id])
  assert.equal(third.nextCursor, null)
  const allPaged = [...first.hits, ...second.hits, ...third.hits].map((hit) => hit.messageId)
  assert.equal(new Set(allPaged).size, 5, '翻页无重复')
  assert.deepEqual(allPaged, [m5.id, m4.id, m3.id, m2.id, m1.id])

  // 行数正好等于 limit 时仍返回 nextCursor，下一页为空且 nextCursor=null
  const exact = await search(app, sids.a, `${q}&limit=5`)
  assert.equal(exact.hits.length, 5)
  assert.equal(typeof exact.nextCursor, 'string')
  const afterExact = await search(
    app,
    sids.a,
    `${q}&limit=5&cursor=${encodeURIComponent(exact.nextCursor ?? '')}`
  )
  assert.deepEqual(afterExact.hits, [])
  assert.equal(afterExact.nextCursor, null)
})

test('旧调用 GET /api/search/messages?q=...&limit=10 仍返回 { results, nextCursor } 且结果正确', async () => {
  const { app, repos, users, sids } = await createHarness()
  const ab = await repos.conversations.createDirect(users.a.id, users.b.id)
  const first = await append(repos, ab.id, users.a.id, '旧接口关键词 一', 1)
  await sleep(5)
  const second = await append(repos, ab.id, users.b.id, '旧接口关键词 二', 2)

  const res = await app.inject({
    method: 'GET',
    url: `/api/search/messages?q=${encodeURIComponent('旧接口关键词')}&limit=10`,
    cookies: { im_sid: sids.a }
  })
  assert.equal(res.statusCode, 200)
  const body = res.json() as { results: SearchHit[]; nextCursor: string | null }
  assert.deepEqual(Object.keys(body).sort(), ['nextCursor', 'results'])
  assert.deepEqual(body.results.map((hit) => hit.messageId), [second, first])
  assert.equal(body.nextCursor, null)
})

test('搜索参数权限与错误边界：非成员 conversationId 404、非法时间/游标/区间 400', async () => {
  const { app, repos, users, sids } = await createHarness()
  const ab = await repos.conversations.createDirect(users.a.id, users.b.id)
  const bc = await repos.conversations.createDirect(users.b.id, users.c.id)
  await appendRow(repos, ab.id, users.a.id, '边界 关键词', 1)
  await appendRow(repos, bc.id, users.b.id, '边界 关键词 别人', 2)

  const q = `q=${encodeURIComponent('边界')}`

  // 非成员指定会话：404「会话不存在」，不泄露会话存在性
  const foreign = await search(app, sids.a, `${q}&conversationId=${bc.id}`)
  assert.equal(foreign.statusCode, 404)
  assert.equal(foreign.error, '会话不存在')

  // 不存在的会话 id 同样 404
  const missing = await search(app, sids.a, `${q}&conversationId=missing-conversation`)
  assert.equal(missing.statusCode, 404)
  assert.equal(missing.error, '会话不存在')

  // 非法 from / to：400「时间参数有误」
  for (const query of [
    `${q}&from=not-a-date`,
    `${q}&to=2026-13-45`,
    `${q}&from=`
  ]) {
    const badTime = await search(app, sids.a, query)
    assert.equal(badTime.statusCode, 400, query)
    assert.equal(badTime.error, '时间参数有误')
  }

  // 非法 cursor：400「搜索游标无效」
  for (const cursor of [
    'not-a-cursor',
    'garbage|id',
    '|id',
    '2026-01-01T00:00:00.000Z|'
  ]) {
    const badCursor = await search(
      app,
      sids.a,
      `${q}&cursor=${encodeURIComponent(cursor)}`
    )
    assert.equal(badCursor.statusCode, 400, cursor)
    assert.equal(badCursor.error, '搜索游标无效')
  }

  // from 晚于 to：400
  const inverted = await search(
    app,
    sids.a,
    `${q}&from=2026-02-01T00:00:00.000Z&to=2026-01-01T00:00:00.000Z`
  )
  assert.equal(inverted.statusCode, 400)
  assert.equal(inverted.error, '时间范围有误：开始时间不能晚于结束时间')
})
