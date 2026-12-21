import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import type { ChatRouteHooks } from '../src/chat/routes.ts'
import { loadConfig } from '../src/config.ts'
import {
  RECALL_WINDOW_MS,
  listMessages,
  recallMessage,
  sendMessage
} from '../src/chat/messages.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import type { ObjectStore } from '../src/storage/s3.ts'
import { createFakeRepos } from './fakes.ts'

// 消息撤回：内存 fake 仓储 + 注入的假对象存储，不连数据库、不连 MinIO。
// 覆盖「只能撤回自己的、5 分钟窗口、重复撤回、非成员 404、附件随撤回失效、
// 读取时清空正文，以及撤回事件的广播参数」。

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

/** 下载接口只要走到「撤回 → 404」就不会读对象；这里给一个绝不会被用到的空实现 */
function createUnusedStore(): ObjectStore {
  return {
    async ensureBucket(): Promise<void> {},
    async put(): Promise<void> {
      throw new Error('测试不应写入对象存储')
    },
    async get(): Promise<NodeJS.ReadableStream> {
      throw new Error('测试不应读取对象存储')
    },
    async remove(): Promise<void> {}
  }
}

/** 断言函数抛出指定 HTTP 状态的 ChatError（同时校验文案，避免两条 403 混用） */
async function expectChatError(
  fn: () => Promise<unknown>,
  status: number,
  message?: string
): Promise<void> {
  await assert.rejects(fn, (error: unknown) => {
    const record = error as { status?: unknown; message?: unknown }
    assert.equal(record.status, status, `状态码应为 ${status}，实际是 ${String(record.status)}`)
    if (message !== undefined) {
      assert.equal(record.message, message)
    }
    return true
  })
}

interface Seed {
  repos: Repos
  a: UserRow
  b: UserRow
  c: UserRow
  conversationId: string
}

/** A/B 单聊 + C 不是成员 */
async function seed(): Promise<Seed> {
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
  const conversation = await repos.conversations.createDirect(a.id, b.id)
  return { repos, a, b, c, conversationId: conversation.id }
}

/** 发一条文本，返回服务端消息 */
async function sendText(
  target: Pick<Seed, 'repos' | 'conversationId'>,
  p: { userId: string; clientMsgId: string; text: string }
) {
  const { message } = await sendMessage(target.repos, {
    conversationId: target.conversationId,
    userId: p.userId,
    clientMsgId: p.clientMsgId,
    type: 'text',
    text: p.text
  })
  return message
}

test('发送者 5 分钟内撤回：revokedAt 非空、seq 不变、正文清空', async () => {
  const seedData = await seed()
  const sent = await sendText(seedData, { userId: seedData.a.id, clientMsgId: 'a-1', text: '说错了' })

  const revoked = await recallMessage(seedData.repos, {
    conversationId: seedData.conversationId,
    messageId: sent.id,
    userId: seedData.a.id
  })

  assert.notEqual(revoked.revokedAt, null)
  assert.equal(revoked.seq, sent.seq, '撤回不能改 seq')
  assert.equal(revoked.id, sent.id)
  assert.deepEqual(revoked.content, { text: '' })
  assert.equal('attachment' in revoked, false, '撤回视图不应下发 attachment 字段')

  // 服务端存储的行本身也保留了 seq 与撤回时间
  const stored = await seedData.repos.messages.findById(sent.id)
  assert.notEqual(stored, null)
  assert.equal(stored?.seq, sent.seq)
  assert.notEqual(stored?.revokedAt, null)
})

test('撤回后 listMessages：该条 content.text 为空且没有 attachment，其他消息不受影响', async () => {
  const seedData = await seed()
  const attachment = await seedData.repos.attachments.create({
    messageId: null,
    uploaderId: seedData.a.id,
    kind: 'image',
    objectKey: 'test/recall-image',
    name: '截图.png',
    size: 128,
    mime: 'image/png',
    width: 10,
    height: 10,
    duration: null
  })
  const imageMessage = await sendMessage(seedData.repos, {
    conversationId: seedData.conversationId,
    userId: seedData.a.id,
    clientMsgId: 'img-1',
    type: 'image',
    attachmentId: attachment.id
  })
  const textMessage = await sendText(seedData, {
    userId: seedData.a.id,
    clientMsgId: 'text-1',
    text: '这条要留着'
  })

  await recallMessage(seedData.repos, {
    conversationId: seedData.conversationId,
    messageId: imageMessage.message.id,
    userId: seedData.a.id
  })

  const history = await listMessages(seedData.repos, {
    conversationId: seedData.conversationId,
    userId: seedData.b.id,
    limit: 30
  })

  // 撤回的消息必须仍在列表里（否则 seq 出现空洞，前端会误判成缺页）
  assert.deepEqual(
    history.map((row) => row.seq),
    [imageMessage.message.seq, textMessage.seq]
  )
  const revokedRow = history[0]
  assert.deepEqual(revokedRow?.content, { text: '' })
  assert.equal('attachment' in (revokedRow ?? {}), false, '撤回后不应下发 attachment')

  const normalRow = history[1]
  assert.deepEqual(normalRow?.content, { text: '这条要留着' })
  assert.equal(normalRow?.attachment, null, '纯文本消息仍然显式给 null')
})

test('撤回后附件下载返回 404（撤回不能只藏正文）', async () => {
  const seedData = await seed()
  const attachment = await seedData.repos.attachments.create({
    messageId: null,
    uploaderId: seedData.a.id,
    kind: 'file',
    objectKey: 'test/recall-file',
    name: '报价单.pdf',
    size: 256,
    mime: 'application/pdf',
    width: null,
    height: null,
    duration: null
  })
  const sent = await sendMessage(seedData.repos, {
    conversationId: seedData.conversationId,
    userId: seedData.a.id,
    clientMsgId: 'file-1',
    type: 'file',
    attachmentId: attachment.id
  })

  const app = buildApp({ config, repos: seedData.repos, objectStore: createUnusedStore() })
  try {
    const ttlMs = 60 * 60 * 1000
    const sidB = await seedData.repos.sessions.create(seedData.b.id, ttlMs)

    // 撤回前：同会话成员可以下载（这里会走到对象存储，故意让它抛错以证明不是被鉴权拦下）
    const before = await app.inject({
      method: 'GET',
      url: `/api/attachments/${attachment.id}`,
      cookies: { im_sid: sidB }
    })
    assert.equal(before.statusCode, 500, '撤回前应通过鉴权，失败只来自假对象存储')

    await recallMessage(seedData.repos, {
      conversationId: seedData.conversationId,
      messageId: sent.message.id,
      userId: seedData.a.id
    })

    const after = await app.inject({
      method: 'GET',
      url: `/api/attachments/${attachment.id}`,
      cookies: { im_sid: sidB }
    })
    assert.equal(after.statusCode, 404)
    assert.deepEqual(after.json(), { error: '附件不存在' })
  } finally {
    await app.close()
  }
})

test('别人撤回返回 403，文案与超时区分开', async () => {
  const seedData = await seed()
  const sent = await sendText(seedData, { userId: seedData.a.id, clientMsgId: 'a-2', text: '我的话' })

  await expectChatError(
    () =>
      recallMessage(seedData.repos, {
        conversationId: seedData.conversationId,
        messageId: sent.id,
        userId: seedData.b.id
      }),
    403,
    '只能撤回自己的消息'
  )

  // 越权尝试不能改动消息状态
  const stored = await seedData.repos.messages.findById(sent.id)
  assert.equal(stored?.revokedAt, null)
})

test('超过 5 分钟返回 403；正好 5 分钟仍可撤回', async () => {
  const seedData = await seed()
  const tooLateMessage = await sendText(seedData, {
    userId: seedData.a.id,
    clientMsgId: 'late-1',
    text: '发出去很久了'
  })
  await expectChatError(
    () =>
      recallMessage(seedData.repos, {
        conversationId: seedData.conversationId,
        messageId: tooLateMessage.id,
        userId: seedData.a.id,
        now: new Date(tooLateMessage.createdAt.getTime() + RECALL_WINDOW_MS + 1)
      }),
    403,
    '超过 5 分钟无法撤回'
  )

  // 边界：恰好 RECALL_WINDOW_MS 时仍在窗口内（与仓储的 gte 一致）
  const edgeMessage = await sendText(seedData, {
    userId: seedData.a.id,
    clientMsgId: 'edge-1',
    text: '刚好五分钟'
  })
  const revoked = await recallMessage(seedData.repos, {
    conversationId: seedData.conversationId,
    messageId: edgeMessage.id,
    userId: seedData.a.id,
    now: new Date(edgeMessage.createdAt.getTime() + RECALL_WINDOW_MS)
  })
  assert.notEqual(revoked.revokedAt, null)
})

test('非成员撤回返回 404（不是 403）', async () => {
  const seedData = await seed()
  const sent = await sendText(seedData, { userId: seedData.a.id, clientMsgId: 'a-3', text: '私聊内容' })

  await expectChatError(
    () =>
      recallMessage(seedData.repos, {
        conversationId: seedData.conversationId,
        messageId: sent.id,
        userId: seedData.c.id
      }),
    404,
    '会话不存在'
  )
})

test('消息不属于该会话时返回 404', async () => {
  const seedData = await seed()
  const other = await seedData.repos.conversations.createDirect(seedData.a.id, seedData.c.id)
  const inOther = await sendMessage(seedData.repos, {
    conversationId: other.id,
    userId: seedData.a.id,
    clientMsgId: 'other-1',
    type: 'text',
    text: '另一个会话的消息'
  })

  await expectChatError(
    () =>
      recallMessage(seedData.repos, {
        conversationId: seedData.conversationId,
        messageId: inOther.message.id,
        userId: seedData.a.id
      }),
    404,
    '消息不存在'
  )
})

test('重复撤回第二次返回 403（撤回是一次性状态变更）', async () => {
  const seedData = await seed()
  const sent = await sendText(seedData, { userId: seedData.a.id, clientMsgId: 'a-4', text: '撤一次就够了' })

  await recallMessage(seedData.repos, {
    conversationId: seedData.conversationId,
    messageId: sent.id,
    userId: seedData.a.id
  })

  await expectChatError(
    () =>
      recallMessage(seedData.repos, {
        conversationId: seedData.conversationId,
        messageId: sent.id,
        userId: seedData.a.id
      }),
    403,
    '消息已撤回'
  )
})

interface HttpHarness {
  app: FastifyInstance
  repos: Repos
  users: { a: UserRow; b: UserRow; c: UserRow }
  sids: { a: string; b: string; c: string }
  conversationId: string
  revokedCalls: Array<{ conversationId: string; messageId: string; seq: number }>
}

/** 走 HTTP 的装配：记录 onRevoked 钩子，用于断言广播参数 */
async function createHttpHarness(): Promise<HttpHarness> {
  const seedData = await seed()
  const revokedCalls: HttpHarness['revokedCalls'] = []
  const hooks: ChatRouteHooks = {
    onRevoked: (conversationId, messageId, seq) => {
      revokedCalls.push({ conversationId, messageId, seq })
    }
  }
  const app = buildApp({
    config,
    repos: seedData.repos,
    objectStore: createUnusedStore(),
    chatHooks: hooks
  })
  const ttlMs = 60 * 60 * 1000
  const sids = {
    a: await seedData.repos.sessions.create(seedData.a.id, ttlMs),
    b: await seedData.repos.sessions.create(seedData.b.id, ttlMs),
    c: await seedData.repos.sessions.create(seedData.c.id, ttlMs)
  }
  return {
    app,
    repos: seedData.repos,
    users: { a: seedData.a, b: seedData.b, c: seedData.c },
    sids,
    conversationId: seedData.conversationId,
    revokedCalls
  }
}

test('POST /revoke 成功：返回 ok + 撤回态消息，并广播一次 message_revoked', async () => {
  const harness = await createHttpHarness()
  try {
    const sent = await sendText(harness, { userId: harness.users.a.id, clientMsgId: 'http-1', text: '发出去后撤回' })

    const res = await harness.app.inject({
      method: 'POST',
      url: `/api/conversations/${harness.conversationId}/messages/${sent.id}/revoke`,
      cookies: { im_sid: harness.sids.a }
    })

    assert.equal(res.statusCode, 200)
    const body = res.json() as {
      ok: boolean
      message: {
        id: string
        seq: number
        revokedAt: string | null
        content: { text: string }
        attachment?: unknown
      }
    }
    assert.equal(body.ok, true)
    assert.equal(body.message.id, sent.id)
    assert.equal(body.message.seq, sent.seq)
    assert.notEqual(body.message.revokedAt, null)
    assert.deepEqual(body.message.content, { text: '' })
    assert.equal('attachment' in body.message, false)

    assert.equal(harness.revokedCalls.length, 1)
    assert.deepEqual(harness.revokedCalls[0], {
      conversationId: harness.conversationId,
      messageId: sent.id,
      seq: sent.seq
    })

    // 撤回后 B 拉历史：该条正文清空、不带附件
    const history = await harness.app.inject({
      method: 'GET',
      url: `/api/conversations/${harness.conversationId}/messages`,
      cookies: { im_sid: harness.sids.b }
    })
    assert.equal(history.statusCode, 200)
    const rows = (history.json() as { messages: Array<Record<string, unknown>> }).messages
    const row = rows.find((item) => item.id === sent.id)
    assert.equal((row?.content as { text: string }).text, '')
    assert.equal('attachment' in (row ?? {}), false)
  } finally {
    await harness.app.close()
  }
})

test('POST /revoke：非成员 404、未登录 401、别人 403', async () => {
  const harness = await createHttpHarness()
  try {
    const sent = await sendText(harness, { userId: harness.users.a.id, clientMsgId: 'http-2', text: '只给 A 撤' })
    const url = `/api/conversations/${harness.conversationId}/messages/${sent.id}/revoke`

    const anonymous = await harness.app.inject({ method: 'POST', url })
    assert.equal(anonymous.statusCode, 401)

    const stranger = await harness.app.inject({
      method: 'POST',
      url,
      cookies: { im_sid: harness.sids.c }
    })
    assert.equal(stranger.statusCode, 404)

    const notMine = await harness.app.inject({
      method: 'POST',
      url,
      cookies: { im_sid: harness.sids.b }
    })
    assert.equal(notMine.statusCode, 403)
    assert.deepEqual(notMine.json(), { error: '只能撤回自己的消息' })

    // 三次失败都不应触发广播
    assert.equal(harness.revokedCalls.length, 0)
  } finally {
    await harness.app.close()
  }
})
