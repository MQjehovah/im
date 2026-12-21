import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import type { ChatRouteHooks } from '../src/chat/routes.ts'
import type { MessageRow, Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// 聊天 HTTP 接口测试：只跑内存 fake，不连数据库、不发网络请求。
// 覆盖未登录 401、跨会话越权 404、seq 递增与幂等、beforeSeq 分页、
// 请求体/查询参数校验，以及「写库成功后回调」的推送钩子。

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

/** 推送钩子的调用记录：测试用它断言「写库成功后确实通知了上层」 */
interface HookCalls {
  messages: Array<{ conversationId: string; message: MessageRow }>
  reads: Array<{ conversationId: string; userId: string; lastReadSeq: number }>
}

interface Harness {
  app: FastifyInstance
  repos: Repos
  users: { a: UserRow; b: UserRow; c: UserRow }
  /** 三个用户各自的 im_sid 值（直接建会话，跳过 SSO 流程，专注 HTTP 行为） */
  sids: { a: string; b: string; c: string }
  calls: HookCalls
}

/** 装配 app：三个在职用户 + 三条会话 cookie + 记录推送钩子（可覆盖某个钩子来模拟故障） */
async function createHarness(overrides: ChatRouteHooks = {}): Promise<Harness> {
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

  const calls: HookCalls = { messages: [], reads: [] }
  const app = buildApp({
    config,
    repos,
    chatHooks: {
      onMessage: (conversationId, message) => {
        calls.messages.push({ conversationId, message })
      },
      onRead: (conversationId, userId, lastReadSeq) => {
        calls.reads.push({ conversationId, userId, lastReadSeq })
      },
      ...overrides
    }
  })

  const ttlMs = 60 * 60 * 1000
  const sids = {
    a: await repos.sessions.create(a.id, ttlMs),
    b: await repos.sessions.create(b.id, ttlMs),
    c: await repos.sessions.create(c.id, ttlMs)
  }

  return { app, repos, users: { a, b, c }, sids, calls }
}

/** 以某个用户身份 POST 一条文本消息 */
function sendMessage(
  app: FastifyInstance,
  sid: string,
  conversationId: string,
  payload: unknown
) {
  return app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/messages`,
    cookies: { im_sid: sid },
    payload: payload as object
  })
}

/** A 与 B 建一个单聊，返回 conversationId */
async function openDirect(
  app: FastifyInstance,
  sid: string,
  peerId: string
): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations/direct',
    cookies: { im_sid: sid },
    payload: { userId: peerId }
  })
  assert.equal(res.statusCode, 200)
  return (res.json() as { conversation: { id: string } }).conversation.id
}

test('五个聊天接口未登录一律 401', async () => {
  const { app } = await createHarness()
  try {
    const cases: Array<[string, string, object?]> = [
      ['GET', '/api/conversations'],
      ['POST', '/api/conversations/direct', { userId: 'x' }],
      ['GET', '/api/conversations/whatever/messages'],
      ['POST', '/api/conversations/whatever/messages', { clientMsgId: 'c1', text: '你好' }],
      ['POST', '/api/conversations/whatever/read', { seq: 1 }]
    ]

    for (const [method, url, payload] of cases) {
      const res = await app.inject({ method: method as 'GET' | 'POST', url, payload })
      assert.equal(res.statusCode, 401, `${method} ${url}`)
      assert.deepEqual(res.json(), { error: '未登录' }, `${method} ${url}`)
    }
  } finally {
    await app.close()
  }
})

test('A 与 B 的会话：A 能发能读，C 用同一个 conversationId 读/写/标记已读都是 404', async () => {
  const { app, users, sids } = await createHarness()
  try {
    const conversationId = await openDirect(app, sids.a, users.b.id)

    const sent = await sendMessage(app, sids.a, conversationId, {
      clientMsgId: 'a-1',
      text: '你好，乙'
    })
    assert.equal(sent.statusCode, 200)
    const sentBody = sent.json() as { message: { seq: number }; duplicate: boolean }
    assert.equal(sentBody.message.seq, 1)
    assert.equal(sentBody.duplicate, false)

    // B 也能读到同一会话的历史
    const forB = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/messages`,
      cookies: { im_sid: sids.b }
    })
    assert.equal(forB.statusCode, 200)
    const forBBody = forB.json() as { messages: Array<{ seq: number; content: { text: string } }> }
    assert.deepEqual(
      forBBody.messages.map((row) => row.seq),
      [1]
    )
    assert.equal(forBBody.messages[0]?.content.text, '你好，乙')

    // C 不是成员：读历史、发消息、标记已读都必须 404（不是 403）
    const cRead = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/messages`,
      cookies: { im_sid: sids.c }
    })
    assert.equal(cRead.statusCode, 404)
    assert.deepEqual(cRead.json(), { error: '会话不存在' })

    const cSend = await sendMessage(app, sids.c, conversationId, {
      clientMsgId: 'c-1',
      text: '我不该在这里'
    })
    assert.equal(cSend.statusCode, 404)

    const cReadMark = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/read`,
      cookies: { im_sid: sids.c },
      payload: { seq: 1 }
    })
    assert.equal(cReadMark.statusCode, 404)

    // C 的会话列表里不能出现这个会话
    const cList = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      cookies: { im_sid: sids.c }
    })
    assert.equal(cList.statusCode, 200)
    assert.deepEqual((cList.json() as { conversations: unknown[] }).conversations, [])
  } finally {
    await app.close()
  }
})

test('会话列表返回自己参与的会话，并带单聊对方的姓名与部门', async () => {
  const { app, users, sids } = await createHarness()
  try {
    const conversationId = await openDirect(app, sids.a, users.b.id)

    const res = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      cookies: { im_sid: sids.a }
    })
    assert.equal(res.statusCode, 200)
    const body = res.json() as {
      conversations: Array<{ id: string; unread: number; peer?: { id: string; name: string; dept: string } }>
    }
    assert.equal(body.conversations.length, 1)
    assert.equal(body.conversations[0]?.id, conversationId)
    assert.equal(body.conversations[0]?.unread, 0)
    assert.deepEqual(body.conversations[0]?.peer, {
      id: users.b.id,
      name: '员工乙',
      dept: '产品部'
    })
  } finally {
    await app.close()
  }
})

test('发送返回的 seq 逐条递增；重复 clientMsgId 返回 duplicate: true 且是同一条消息', async () => {
  const { app, users, sids, calls } = await createHarness()
  try {
    const conversationId = await openDirect(app, sids.a, users.b.id)

    const first = (
      await sendMessage(app, sids.a, conversationId, { clientMsgId: 'dup-1', text: '第一条' })
    ).json() as { message: { id: string; seq: number }; duplicate: boolean }
    const second = (
      await sendMessage(app, sids.a, conversationId, { clientMsgId: 'dup-1', text: '第一条' })
    ).json() as { message: { id: string; seq: number }; duplicate: boolean }
    const third = (
      await sendMessage(app, sids.a, conversationId, { clientMsgId: 'dup-2', text: '第二条' })
    ).json() as { message: { id: string; seq: number }; duplicate: boolean }

    assert.equal(first.message.seq, 1)
    assert.equal(second.duplicate, true)
    assert.equal(second.message.id, first.message.id, '重发必须返回同一条消息')
    assert.equal(second.message.seq, first.message.seq, '重发不消耗新的 seq')
    assert.equal(third.message.seq, 2)
    assert.equal(third.duplicate, false)

    const list = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/messages`,
      cookies: { im_sid: sids.a }
    })
    const listBody = list.json() as { messages: Array<{ seq: number }> }
    assert.deepEqual(
      listBody.messages.map((row) => row.seq),
      [1, 2],
      '幂等重发只应落一条'
    )

    // 只有真正落库的那两条触发推送，重发不重复推送
    assert.deepEqual(
      calls.messages.map((call) => call.message.seq),
      [1, 2]
    )
    assert.ok(calls.messages.every((call) => call.conversationId === conversationId))
  } finally {
    await app.close()
  }
})

test('beforeSeq 分页：发 5 条后 beforeSeq=4&limit=2 返回 seq 2,3', async () => {
  const { app, users, sids } = await createHarness()
  try {
    const conversationId = await openDirect(app, sids.a, users.b.id)
    for (let i = 1; i <= 5; i += 1) {
      const res = await sendMessage(app, sids.a, conversationId, {
        clientMsgId: `page-${i}`,
        text: `第 ${i} 条`
      })
      assert.equal(res.statusCode, 200)
    }

    const res = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/messages?beforeSeq=4&limit=2`,
      cookies: { im_sid: sids.b }
    })
    assert.equal(res.statusCode, 200)
    const body = res.json() as { messages: Array<{ seq: number }> }
    assert.deepEqual(
      body.messages.map((row) => row.seq),
      [2, 3],
      'beforeSeq 自身不包含在结果里，且按 seq 升序'
    )
  } finally {
    await app.close()
  }
})

test('请求体非法返回 400：缺 clientMsgId、text 非字符串、缺 userId', async () => {
  const { app, users, sids } = await createHarness()
  try {
    const conversationId = await openDirect(app, sids.a, users.b.id)

    const noClientMsgId = await sendMessage(app, sids.a, conversationId, { text: '你好' })
    assert.equal(noClientMsgId.statusCode, 400)

    const badText = await sendMessage(app, sids.a, conversationId, {
      clientMsgId: 'bad-text',
      text: 123
    })
    assert.equal(badText.statusCode, 400)

    const emptyText = await sendMessage(app, sids.a, conversationId, {
      clientMsgId: 'empty-text',
      text: '   '
    })
    assert.equal(emptyText.statusCode, 400, '成员发空文本是内容校验失败')

    const directWithoutUserId = await app.inject({
      method: 'POST',
      url: '/api/conversations/direct',
      cookies: { im_sid: sids.a },
      payload: {}
    })
    assert.equal(directWithoutUserId.statusCode, 400)
  } finally {
    await app.close()
  }
})

test('查询参数严格解析：beforeSeq=abc / 1.5 视为未提供，返回最近一页而不是 500 或空数组', async () => {
  const { app, repos, users, sids } = await createHarness()
  try {
    const conversationId = await openDirect(app, sids.a, users.b.id)
    for (let i = 1; i <= 3; i += 1) {
      await sendMessage(app, sids.a, conversationId, {
        clientMsgId: `strict-${i}`,
        text: `第 ${i} 条`
      })
    }

    for (const raw of ['abc', '1.5', 'NaN', '-1', '0', '1e3', '']) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/conversations/${conversationId}/messages?beforeSeq=${raw}`,
        cookies: { im_sid: sids.a }
      })
      assert.equal(res.statusCode, 200, `beforeSeq=${raw} 不应 500`)
      const body = res.json() as { messages: Array<{ seq: number }> }
      assert.deepEqual(
        body.messages.map((row) => row.seq),
        [1, 2, 3],
        `beforeSeq=${raw} 应回落到「最近一页」`
      )
    }

    // 非法 limit 回落默认 30；合法但过大则夹到 100
    for (let i = 4; i <= 35; i += 1) {
      await sendMessage(app, sids.a, conversationId, {
        clientMsgId: `bulk-${i}`,
        text: `第 ${i} 条`
      })
    }
    const badLimit = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/messages?limit=abc`,
      cookies: { im_sid: sids.a }
    })
    assert.equal(badLimit.statusCode, 200)
    const badLimitBody = badLimit.json() as { messages: Array<{ seq: number }> }
    assert.equal(badLimitBody.messages.length, 30, '非法 limit 用默认 30')
    assert.deepEqual(
      badLimitBody.messages.map((row) => row.seq),
      Array.from({ length: 30 }, (_, index) => 6 + index),
      '默认取最近 30 条'
    )

    // 直接写库补齐到 105 条：验证上限不需要发 105 次 HTTP
    for (let i = 36; i <= 105; i += 1) {
      await repos.messages.append({
        conversationId,
        senderId: users.a.id,
        clientMsgId: `seed-${i}`,
        type: 'text',
        content: { text: `第 ${i} 条` }
      })
    }

    const tooLarge = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/messages?limit=999`,
      cookies: { im_sid: sids.a }
    })
    assert.equal(tooLarge.statusCode, 200)
    const tooLargeBody = tooLarge.json() as { messages: Array<{ seq: number }> }
    assert.equal(tooLargeBody.messages.length, 100, 'limit 超过 100 必须夹到 100')
    assert.equal(tooLargeBody.messages[0]?.seq, 6, '夹到 100 时仍取最近一页')
    assert.equal(tooLargeBody.messages.at(-1)?.seq, 105)
  } finally {
    await app.close()
  }
})

test('query 只认纯数字：1e3 / 0x10 / +4 不会被当成游标或条数', async () => {
  const { app, repos, users, sids } = await createHarness()
  try {
    const conversationId = await openDirect(app, sids.a, users.b.id)
    // 直接写库种 1005 条：只有数据量足够大，才能区分「1e3 被当成 1000」与「视为未提供」
    for (let i = 1; i <= 1005; i += 1) {
      await repos.messages.append({
        conversationId,
        senderId: users.a.id,
        clientMsgId: `pure-${i}`,
        type: 'text',
        content: { text: `第 ${i} 条` }
      })
    }

    for (const raw of ['1e3', '0x10', '+4', '1.5', '4.0']) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/conversations/${conversationId}/messages?beforeSeq=${encodeURIComponent(raw)}`,
        cookies: { im_sid: sids.a }
      })
      assert.equal(res.statusCode, 200, `beforeSeq=${raw}`)
      const body = res.json() as { messages: Array<{ seq: number }> }
      assert.equal(body.messages.length, 30, `beforeSeq=${raw} 应回落到默认 30 条`)
      assert.equal(
        body.messages.at(-1)?.seq,
        1005,
        `beforeSeq=${raw} 不能当游标（否则最后一条不会是最新消息）`
      )
    }

    const limitRes = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/messages?limit=1e3`,
      cookies: { im_sid: sids.a }
    })
    assert.equal(limitRes.statusCode, 200)
    const limitBody = limitRes.json() as { messages: Array<{ seq: number }> }
    assert.equal(limitBody.messages.length, 30, 'limit=1e3 不能变成 1000 条')
    assert.equal(limitBody.messages.at(-1)?.seq, 1005)

    // 对照：纯数字游标仍然生效，证明上面的回落不是因为参数被整体忽略
    const valid = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/messages?beforeSeq=1005&limit=2`,
      cookies: { im_sid: sids.a }
    })
    assert.equal(valid.statusCode, 200)
    assert.deepEqual(
      (valid.json() as { messages: Array<{ seq: number }> }).messages.map((row) => row.seq),
      [1003, 1004]
    )
  } finally {
    await app.close()
  }
})

test('反枚举顺序：非成员 + 空文本必须是 404（不是 400）', async () => {
  const { app, users, sids, calls } = await createHarness()
  try {
    const conversationId = await openDirect(app, sids.a, users.b.id)

    const res = await sendMessage(app, sids.c, conversationId, {
      clientMsgId: 'c-empty',
      text: ''
    })
    assert.equal(res.statusCode, 404, '非成员不能通过状态码差异探测会话是否存在')
    assert.deepEqual(res.json(), { error: '会话不存在' })
    assert.equal(calls.messages.length, 0, '越权请求不能触发推送')
  } finally {
    await app.close()
  }
})

test('反枚举顺序：非成员 + 畸形请求体必须是 404；成员同样的请求体才是 400', async () => {
  const { app, users, sids, calls } = await createHarness()
  try {
    const conversationId = await openDirect(app, sids.a, users.b.id)

    // 非成员：发消息的畸形 body 全部 404，不能先撞上请求体校验
    for (const payload of [
      { text: 123 },
      {},
      { clientMsgId: 123, text: '你好' },
      { clientMsgId: 'c-bad', text: [] }
    ]) {
      const res = await sendMessage(app, sids.c, conversationId, payload)
      assert.equal(res.statusCode, 404, `非成员发 ${JSON.stringify(payload)} 必须 404`)
      assert.deepEqual(res.json(), { error: '会话不存在' })
    }

    // 非成员：已读接口的畸形 body 同样 404
    for (const payload of [{ seq: '2' }, {}, { seq: 1.5 }]) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/read`,
        cookies: { im_sid: sids.c },
        payload
      })
      assert.equal(res.statusCode, 404, `非成员已读 ${JSON.stringify(payload)} 必须 404`)
    }

    // 成员：同样的畸形 body 才轮到 400，证明校验没有被整体挪走
    assert.equal(
      (await sendMessage(app, sids.a, conversationId, { text: 123 })).statusCode,
      400
    )
    assert.equal((await sendMessage(app, sids.a, conversationId, {})).statusCode, 400)
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/conversations/${conversationId}/read`,
          cookies: { im_sid: sids.a },
          payload: { seq: '2' }
        })
      ).statusCode,
      400
    )

    assert.equal(calls.messages.length, 0, '越权与畸形请求都不能触发推送')
    assert.equal(calls.reads.length, 0)
  } finally {
    await app.close()
  }
})

test('文本原样落库：前后空格不 trim', async () => {
  const { app, users, sids } = await createHarness()
  try {
    const conversationId = await openDirect(app, sids.a, users.b.id)

    const sent = (
      await sendMessage(app, sids.a, conversationId, {
        clientMsgId: 'space-1',
        text: '  你好  '
      })
    ).json() as { message: { content: { text: string } } }
    assert.equal(sent.message.content.text, '  你好  ', '用户主动敲的空格属于内容')

    const list = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/messages`,
      cookies: { im_sid: sids.b }
    })
    const listBody = list.json() as { messages: Array<{ content: { text: string } }> }
    assert.equal(listBody.messages[0]?.content.text, '  你好  ')
  } finally {
    await app.close()
  }
})

test('标记已读返回前进后的 lastReadSeq，并触发 onRead 回调', async () => {
  const { app, users, sids, calls } = await createHarness()
  try {
    const conversationId = await openDirect(app, sids.a, users.b.id)
    for (let i = 1; i <= 2; i += 1) {
      await sendMessage(app, sids.a, conversationId, {
        clientMsgId: `read-${i}`,
        text: `第 ${i} 条`
      })
    }

    const first = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/read`,
      cookies: { im_sid: sids.b },
      payload: { seq: 2 }
    })
    assert.equal(first.statusCode, 200)
    assert.deepEqual(first.json(), { lastReadSeq: 2 })

    // 旧游标不能把已读位置拉回去
    const second = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/read`,
      cookies: { im_sid: sids.b },
      payload: { seq: 1 }
    })
    assert.equal(second.statusCode, 200)
    assert.deepEqual(second.json(), { lastReadSeq: 2 })

    assert.deepEqual(calls.reads, [
      { conversationId, userId: users.b.id, lastReadSeq: 2 },
      { conversationId, userId: users.b.id, lastReadSeq: 2 }
    ])
  } finally {
    await app.close()
  }
})

test('请求体 seq 非法时返回 400，而不是把 0 当成已读位置', async () => {
  const { app, users, sids } = await createHarness()
  try {
    const conversationId = await openDirect(app, sids.a, users.b.id)

    for (const seq of ['2', null, undefined, 1.5]) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/read`,
        cookies: { im_sid: sids.b },
        payload: { seq }
      })
      assert.equal(res.statusCode, 400, `seq=${String(seq)}`)
    }
  } finally {
    await app.close()
  }
})

test('推送钩子抛错不能把已落库的成功响应变成 500', async () => {
  // Task 4 会在钩子里做 Redis publish：总线抖动时消息已经落库，HTTP 必须仍然是 200
  const { app, users, sids } = await createHarness({
    onMessage: () => {
      throw new Error('bus down secret=xyz')
    },
    onRead: () => {
      throw new Error('bus down secret=xyz')
    }
  })
  try {
    const conversationId = await openDirect(app, sids.a, users.b.id)

    const sent = await sendMessage(app, sids.a, conversationId, {
      clientMsgId: 'hook-boom',
      text: '你好'
    })
    assert.equal(sent.statusCode, 200, '钩子失败不能影响发送结果')
    const sentBody = sent.json() as { message: { seq: number }; duplicate: boolean }
    assert.equal(sentBody.message.seq, 1)
    assert.equal(sentBody.duplicate, false)
    assert.ok(!sent.body.includes('bus down'), '钩子错误不能回显给调用方')
    assert.ok(!sent.body.includes('secret'))

    const read = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/read`,
      cookies: { im_sid: sids.b },
      payload: { seq: 1 }
    })
    assert.equal(read.statusCode, 200, '钩子失败不能影响已读结果')
    assert.deepEqual(read.json(), { lastReadSeq: 1 })
    assert.ok(!read.body.includes('bus down'))
  } finally {
    await app.close()
  }
})

test('会话 id 为空串时直接 404，不落到仓储', async () => {
  const { app, sids } = await createHarness()
  try {
    // GET /api/conversations//messages 之类的畸形路径不能被当成「有效 id 但查不到」
    const requests: Array<{ method: 'GET' | 'POST'; url: string; payload?: object }> = [
      { method: 'GET', url: '/api/conversations//messages' },
      {
        method: 'POST',
        url: '/api/conversations//messages',
        payload: { clientMsgId: 'empty-id', text: '你好' }
      },
      { method: 'POST', url: '/api/conversations//read', payload: { seq: 1 } }
    ]

    for (const request of requests) {
      const res = await app.inject({
        method: request.method,
        url: request.url,
        cookies: { im_sid: sids.a },
        payload: request.payload
      })
      assert.equal(res.statusCode, 404, `${request.method} ${request.url}`)
      assert.deepEqual(res.json(), { error: '会话不存在' }, `${request.method} ${request.url}`)
    }
  } finally {
    await app.close()
  }
})

test('POST 发消息时底层异常回 500 且不回显细节', async () => {
  const { app, repos, users, sids } = await createHarness()
  try {
    const conversationId = await openDirect(app, sids.a, users.b.id)
    // 成员校验走 conversations，appendWithAttachment 才是真正写库
    repos.messages.appendWithAttachment = async () => {
      throw new Error('boom secret=abc')
    }

    const res = await sendMessage(app, sids.a, conversationId, {
      clientMsgId: 'post-500',
      text: '你好'
    })
    assert.equal(res.statusCode, 500)
    assert.deepEqual(res.json(), { error: '服务器内部错误，请稍后重试' })
    assert.ok(!res.body.includes('abc'), '不能把底层细节回显给调用方')
  } finally {
    await app.close()
  }
})

test('非 ChatError 的异常统一回 500，且响应体不回显内部信息', async () => {
  const { app, repos, users, sids } = await createHarness()
  try {
    const conversationId = await openDirect(app, sids.a, users.b.id)
    // 模拟真实 Prisma 抛出的底层错误（带连接串等敏感细节）
    repos.messages.list = async () => {
      throw new Error('数据库连接失败 postgresql://u:secret@db/im')
    }

    const res = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/messages`,
      cookies: { im_sid: sids.a }
    })
    assert.equal(res.statusCode, 500)
    assert.deepEqual(res.json(), { error: '服务器内部错误，请稍后重试' })
    assert.ok(!res.body.includes('secret'), '不能把底层细节回显给调用方')

    // 业务层抛出的 ChatError 仍按自带状态码映射
    const badText = await sendMessage(app, sids.a, conversationId, {
      clientMsgId: 'after-failure',
      text: ''
    })
    assert.equal(badText.statusCode, 400)
    assert.deepEqual(badText.json(), { error: '消息内容不能为空' })
  } finally {
    await app.close()
  }
})
