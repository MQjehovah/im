import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { createBusStub } from '../src/chat/bus.ts'
import { ChatError } from '../src/chat/errors.ts'
import { EDIT_WINDOW_MS, editMessage, type MessageWithAttachment } from '../src/chat/messages.ts'
import type { ChatRouteHooks } from '../src/chat/routes.ts'
import type { ConversationRow, MessageRow, MessageSearchRow, Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// 消息编辑 / listAfter / 搜索筛选与 keyset 游标的仓储契约测试（内存 fake，不连数据库）。
// 真实 Prisma 实现必须与这里断言的行为一致。

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

interface Seed {
  repos: Repos
  a: UserRow
  b: UserRow
  c: UserRow
  direct: ConversationRow
  group: ConversationRow
}

/** 建 A/B/C 三个用户、A-B 单聊与 A/B/C 群聊，省掉每个用例的重复代码 */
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
  const direct = await repos.conversations.createDirect(a.id, b.id)
  const group = await repos.groups.createGroup({
    ownerId: a.id,
    name: '研发群',
    memberIds: [b.id, c.id]
  })
  return { repos, a, b, c, direct, group }
}

let clientMsgSeq = 0

async function send(
  repos: Repos,
  conversationId: string,
  senderId: string,
  content: unknown,
  type = 'text'
): Promise<MessageRow> {
  clientMsgSeq += 1
  const result = await repos.messages.append({
    conversationId,
    senderId,
    clientMsgId: `edit-test-${clientMsgSeq}-${Math.random().toString(36).slice(2)}`,
    type,
    content
  })
  return result.message
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function searchIds(rows: MessageSearchRow[]): string[] {
  return rows.map((row) => row.message.id)
}

test('message edit sets editedAt and preserves seq and other content fields', async () => {
  const { repos, a, direct } = await seed()
  const originalContent = {
    text: '原始正文',
    replyTo: { seq: 1, senderName: '员工乙', preview: '被引用的消息' }
  }
  const original = await send(repos, direct.id, a.id, originalContent)
  const now = new Date(original.createdAt.getTime() + 60_000)

  const edited = await repos.messages.edit({
    messageId: original.id,
    senderId: a.id,
    content: { ...originalContent, text: '新正文' },
    now,
    windowMs: 300_000
  })

  assert.ok(edited, '本人窗口内编辑文本消息应成功')
  assert.equal(edited.id, original.id)
  assert.equal(edited.seq, original.seq, 'seq 不因编辑改变')
  assert.equal((edited.content as { text?: string }).text, '新正文')
  assert.deepEqual(
    (edited.content as { replyTo?: unknown }).replyTo,
    originalContent.replyTo,
    '引用等其它内容字段必须保留'
  )
  assert.equal(edited.editedAt?.getTime(), now.getTime(), 'editedAt 等于传入的 now')

  // 读路径、搜索、会话摘要都应看到更新后的正文
  const stored = await repos.messages.findById(original.id)
  assert.equal((stored?.content as { text?: string }).text, '新正文')
  assert.equal(stored?.editedAt?.getTime(), now.getTime())
  assert.equal(stored?.seq, original.seq)

  const found = await repos.messages.search({ userId: a.id, q: '新正文', limit: 10 })
  assert.deepEqual(searchIds(found), [original.id], '搜索结果看到更新后的正文')
  const oldFound = await repos.messages.search({ userId: a.id, q: '原始正文', limit: 10 })
  assert.deepEqual(searchIds(oldFound), [], '旧正文不应再被搜到')

  const conversation = (await repos.conversations.listForUser(a.id)).find(
    (row) => row.id === direct.id
  )
  assert.equal(conversation?.lastMessage?.text, '新正文', '会话列表摘要同步为更新后的正文')
})

test('message edit fails for wrong sender expired window or revoked message', async () => {
  const { repos, a, b, direct } = await seed()
  const message = await send(repos, direct.id, a.id, { text: '原始正文' })
  const withinWindow = new Date(message.createdAt.getTime() + 60_000)

  // 非本人：返回 null，不泄露也不改动
  const byOther = await repos.messages.edit({
    messageId: message.id,
    senderId: b.id,
    content: { text: '别人改的' },
    now: withinWindow,
    windowMs: 300_000
  })
  assert.equal(byOther, null)

  // 超出编辑窗口：now - createdAt > windowMs
  const expired = await repos.messages.edit({
    messageId: message.id,
    senderId: a.id,
    content: { text: '超时修改' },
    now: new Date(message.createdAt.getTime() + 300_000 + 1),
    windowMs: 300_000
  })
  assert.equal(expired, null)

  // 失败的编辑不能改动原文
  const untouched = await repos.messages.findById(message.id)
  assert.equal((untouched?.content as { text?: string }).text, '原始正文')
  assert.equal(untouched?.editedAt, null)

  // 附件/图片等非文本消息不能编辑
  const image = await send(repos, direct.id, a.id, { text: '' }, 'image')
  const editImage = await repos.messages.edit({
    messageId: image.id,
    senderId: a.id,
    content: { text: '不能改图片' },
    now: new Date(image.createdAt.getTime() + 1_000),
    windowMs: 300_000
  })
  assert.equal(editImage, null, '仅文本消息可以编辑')

  // 已撤回消息不能编辑，避免撤回后因编辑重新露出内容
  const revokedMessage = await send(repos, direct.id, a.id, { text: '将被撤回' })
  const revokedAt = new Date()
  const revoked = await repos.messages.revoke({
    messageId: revokedMessage.id,
    senderId: a.id,
    now: revokedAt,
    windowMs: 300_000
  })
  assert.ok(revoked, '前置条件：撤回成功')
  const afterRevoke = await repos.messages.edit({
    messageId: revokedMessage.id,
    senderId: a.id,
    content: { text: '撤回后修改' },
    now: new Date(revokedAt.getTime() + 1_000),
    windowMs: 300_000
  })
  assert.equal(afterRevoke, null)

  const stored = await repos.messages.findById(revokedMessage.id)
  assert.equal(stored?.revokedAt?.getTime(), revokedAt.getTime(), '撤回状态保持不变')
  assert.equal((stored?.content as { text?: string }).text, '将被撤回', '原文不被编辑覆盖')
  assert.equal(stored?.editedAt, null)
})

test('listAfter returns ascending messages strictly after seq', async () => {
  const { repos, a, b, direct, group } = await seed()
  const sent: MessageRow[] = []
  for (let index = 1; index <= 5; index += 1) {
    sent.push(await send(repos, direct.id, a.id, { text: `第 ${index} 条` }))
  }
  assert.deepEqual(
    sent.map((row) => row.seq),
    [1, 2, 3, 4, 5]
  )
  // 另一个会话的消息不应混入结果
  await send(repos, group.id, b.id, { text: '群里的消息' })

  const afterTwo = await repos.messages.listAfter({
    conversationId: direct.id,
    afterSeq: 2,
    limit: 2
  })
  assert.deepEqual(
    afterTwo.map((row) => row.seq),
    [3, 4],
    '严格大于 afterSeq、升序、最多 limit 条'
  )

  const fromZero = await repos.messages.listAfter({
    conversationId: direct.id,
    afterSeq: 0,
    limit: 2
  })
  assert.deepEqual(
    fromZero.map((row) => row.seq),
    [1, 2]
  )

  const tail = await repos.messages.listAfter({
    conversationId: direct.id,
    afterSeq: 4,
    limit: 10
  })
  assert.deepEqual(
    tail.map((row) => row.seq),
    [5],
    'limit 超过剩余条数时返回剩余全部'
  )

  const empty = await repos.messages.listAfter({
    conversationId: direct.id,
    afterSeq: 5,
    limit: 10
  })
  assert.deepEqual(empty, [])
})

test('search filters by conversation sender time and keyset cursor', async () => {
  const { repos, a, b, c, direct, group } = await seed()
  const directAC = await repos.conversations.createDirect(a.id, c.id)
  const directBC = await repos.conversations.createDirect(b.id, c.id)

  // 每条之间隔开几毫秒，保证 createdAt 严格递增，便于精确断言时间区间与排序
  const m1 = await send(repos, direct.id, a.id, { text: '检索消息一' })
  await sleep(10)
  const m2 = await send(repos, direct.id, b.id, { text: '检索消息二' })
  await sleep(10)
  const m3 = await send(repos, group.id, a.id, { text: '检索消息三' })
  await sleep(10)
  const m4 = await send(repos, group.id, b.id, { text: '检索消息四' })
  await sleep(10)
  // A 不是 directBC 的成员：这些消息不能出现在 A 的搜索结果里
  await send(repos, directBC.id, b.id, { text: '检索消息五' })
  await sleep(10)
  await send(repos, directBC.id, c.id, { text: '检索消息六' })
  await sleep(10)
  // A 隐藏了 directAC：隐藏会话的消息不返回
  await send(repos, directAC.id, c.id, { text: '检索消息七' })
  await sleep(10)
  const m8 = await send(repos, group.id, a.id, { text: '检索撤回消息' })

  await repos.conversations.hideForUser(directAC.id, a.id, new Date())
  const revoked = await repos.messages.revoke({
    messageId: m8.id,
    senderId: a.id,
    now: new Date(),
    windowMs: 300_000
  })
  assert.ok(revoked, '前置条件：撤回成功')

  const base = { userId: a.id, q: '检索', limit: 20 }

  // 基本结果：排除非成员会话、隐藏会话、已撤回消息；按 (createdAt DESC, id DESC)
  const all = await repos.messages.search(base)
  assert.deepEqual(searchIds(all), [m4.id, m3.id, m2.id, m1.id])
  for (let index = 1; index < all.length; index += 1) {
    const prev = all[index - 1]?.message
    const curr = all[index]?.message
    assert.ok(prev !== undefined && curr !== undefined)
    const prevTime = prev.createdAt.getTime()
    const currTime = curr.createdAt.getTime()
    assert.ok(
      prevTime > currTime || (prevTime === currTime && prev.id > curr.id),
      '排序必须是 (createdAt DESC, id DESC)'
    )
  }

  // conversationId 过滤；传非成员会话也不能绕过权限边界
  const inGroup = await repos.messages.search({ ...base, conversationId: group.id })
  assert.deepEqual(searchIds(inGroup), [m4.id, m3.id])
  const inDirect = await repos.messages.search({ ...base, conversationId: direct.id })
  assert.deepEqual(searchIds(inDirect), [m2.id, m1.id])
  const inForeign = await repos.messages.search({ ...base, conversationId: directBC.id })
  assert.deepEqual(searchIds(inForeign), [])

  // senderId 过滤
  const byB = await repos.messages.search({ ...base, senderId: b.id })
  assert.deepEqual(searchIds(byB), [m4.id, m2.id], '只返回 B 在 A 可见会话里的消息')
  const byC = await repos.messages.search({ ...base, senderId: c.id })
  assert.deepEqual(searchIds(byC), [], 'C 的消息所在会话对 A 非成员或已隐藏')

  // from/to 为闭区间
  const fromTo = await repos.messages.search({ ...base, from: m2.createdAt, to: m3.createdAt })
  assert.deepEqual(searchIds(fromTo), [m3.id, m2.id])
  const fromOnly = await repos.messages.search({ ...base, from: m3.createdAt })
  assert.deepEqual(searchIds(fromOnly), [m4.id, m3.id])
  const toOnly = await repos.messages.search({ ...base, to: m2.createdAt })
  assert.deepEqual(searchIds(toOnly), [m2.id, m1.id])

  // 组合筛选同时生效
  const combined = await repos.messages.search({
    ...base,
    conversationId: group.id,
    senderId: a.id,
    from: m3.createdAt,
    to: m4.createdAt
  })
  assert.deepEqual(searchIds(combined), [m3.id])

  // keyset 游标翻页：limit=1 连续用 before 翻页，不重复、不遗漏、顺序稳定
  const paged: MessageRow[] = []
  let before: { createdAt: Date; id: string } | undefined
  for (let guard = 0; guard < 10; guard += 1) {
    const page = await repos.messages.search({
      ...base,
      limit: 1,
      ...(before === undefined ? {} : { before })
    })
    if (page.length === 0) break
    assert.equal(page.length, 1)
    const row = page[0]?.message
    assert.ok(row !== undefined)
    paged.push(row)
    before = { createdAt: row.createdAt, id: row.id }
  }
  assert.deepEqual(
    paged.map((row) => row.id),
    [m4.id, m3.id, m2.id, m1.id],
    'keyset 翻页结果不重复不遗漏'
  )

  // before 与 beforeSeq 同时传入时 before 优先
  const withBefore = await repos.messages.search({
    ...base,
    before: { createdAt: m4.createdAt, id: m4.id },
    beforeSeq: 2
  })
  assert.deepEqual(
    searchIds(withBefore),
    [m3.id, m2.id, m1.id],
    'before 优先于 beforeSeq（beforeSeq 被忽略）'
  )
  // 只传 beforeSeq 仍保持兼容：按 seq < beforeSeq 过滤
  const onlyBeforeSeq = await repos.messages.search({ ...base, beforeSeq: 2 })
  assert.deepEqual(searchIds(onlyBeforeSeq), [m3.id, m1.id])
})

// ---------------------------------------------------------------------------
// HTTP 层测试：PATCH /api/messages/:id、afterSeq 拉取、编辑事件 hook / WS 广播
// ---------------------------------------------------------------------------

interface HttpHarness extends Seed {
  app: FastifyInstance
  sids: { a: string; b: string; c: string }
  updates: Array<{ conversationId: string; message: MessageWithAttachment }>
}

async function createHttpHarness(): Promise<HttpHarness> {
  const seeded = await seed()
  const updates: Array<{ conversationId: string; message: MessageWithAttachment }> = []
  const chatHooks: ChatRouteHooks = {
    onMessageUpdated: (conversationId, message) => {
      updates.push({ conversationId, message })
    }
  }
  const app = buildApp({ config, repos: seeded.repos, chatHooks })
  await app.ready()
  const ttlMs = 60 * 60 * 1000
  const sids = {
    a: await seeded.repos.sessions.create(seeded.a.id, ttlMs),
    b: await seeded.repos.sessions.create(seeded.b.id, ttlMs),
    c: await seeded.repos.sessions.create(seeded.c.id, ttlMs)
  }
  return { ...seeded, app, sids, updates }
}

function patchMessage(h: HttpHarness, sid: string, messageId: string, payload: unknown) {
  return h.app.inject({
    method: 'PATCH',
    url: `/api/messages/${messageId}`,
    cookies: { im_sid: sid },
    payload: payload as object
  })
}

test('PATCH /api/messages/:id edits own text message and returns full view', async () => {
  const h = await createHttpHarness()
  try {
    const original = await send(h.repos, h.direct.id, h.a.id, { text: '原始正文' })
    await h.repos.reactions.add({ messageId: original.id, userId: h.b.id, emoji: '👍' })

    const res = await patchMessage(h, h.sids.a, original.id, { text: '编辑后的正文' })
    assert.equal(res.statusCode, 200)
    const body = res.json() as {
      message: {
        id: string
        content: { text: string }
        editedAt: string | null
        attachment: unknown
        sender: { id: string; name: string }
        reactions: Array<{ emoji: string; userIds: string[] }>
      }
    }
    assert.equal(body.message.id, original.id)
    assert.equal(body.message.content.text, '编辑后的正文')
    assert.ok(body.message.editedAt !== null, 'editedAt 非空')
    assert.equal(body.message.attachment, null, '纯文本消息附件为 null')
    assert.deepEqual(body.message.sender, { id: h.a.id, name: '员工甲' })
    assert.deepEqual(body.message.reactions, [{ emoji: '👍', userIds: [h.b.id] }])

    // 历史列表看到更新后的正文与 editedAt
    const history = await h.app.inject({
      method: 'GET',
      url: `/api/conversations/${h.direct.id}/messages`,
      cookies: { im_sid: h.sids.b }
    })
    assert.equal(history.statusCode, 200)
    const listed = (
      history.json() as {
        messages: Array<{ id: string; content: { text: string }; editedAt: string | null }>
      }
    ).messages
    const row = listed.find((item) => item.id === original.id)
    assert.ok(row)
    assert.equal(row.content.text, '编辑后的正文')
    assert.notEqual(row.editedAt, null)
    assert.equal(row.editedAt, body.message.editedAt, '列表与编辑响应带同一个 editedAt')

    // hook 收到一次 onMessageUpdated(conversationId, message)
    assert.equal(h.updates.length, 1)
    assert.equal(h.updates[0]?.conversationId, h.direct.id)
    assert.equal(h.updates[0]?.message.id, original.id)
    assert.equal(
      (h.updates[0]?.message.content as { text?: string }).text,
      '编辑后的正文'
    )
    assert.equal(h.updates[0]?.message.editedAt?.toISOString(), body.message.editedAt)
  } finally {
    await h.app.close()
  }
})

test('PATCH /api/messages/:id enforces ownership type revoked membership and validation order', async () => {
  const h = await createHttpHarness()
  try {
    const textMsg = await send(h.repos, h.direct.id, h.a.id, { text: '原始正文' })

    // 非本人 403；即使正文非法也先返回权限错误
    const byB = await patchMessage(h, h.sids.b, textMsg.id, { text: '   ' })
    assert.equal(byB.statusCode, 403)
    assert.deepEqual(byB.json(), { error: '只能编辑自己的消息' })

    // 非成员 404；即使正文非法也先判成员，避免用状态码差异探测消息是否存在
    const byC = await patchMessage(h, h.sids.c, textMsg.id, { text: '' })
    assert.equal(byC.statusCode, 404)
    assert.deepEqual(byC.json(), { error: '会话不存在' })

    // 消息不存在 404
    const missing = await patchMessage(h, h.sids.a, 'not-exist', { text: '新正文' })
    assert.equal(missing.statusCode, 404)
    assert.deepEqual(missing.json(), { error: '消息不存在' })

    // 附件消息不能编辑
    const image = await send(h.repos, h.direct.id, h.a.id, { text: '' }, 'image')
    const editImage = await patchMessage(h, h.sids.a, image.id, { text: '改图片' })
    assert.equal(editImage.statusCode, 400)
    assert.deepEqual(editImage.json(), { error: '只有文本消息可以编辑' })

    // 已撤回消息不能编辑，且正文不会被覆盖
    const revoked = await send(h.repos, h.direct.id, h.a.id, { text: '将被撤回' })
    const revokedRow = await h.repos.messages.revoke({
      messageId: revoked.id,
      senderId: h.a.id,
      now: new Date(),
      windowMs: EDIT_WINDOW_MS
    })
    assert.ok(revokedRow, '前置条件：撤回成功')
    const editRevoked = await patchMessage(h, h.sids.a, revoked.id, { text: '撤回后修改' })
    assert.equal(editRevoked.statusCode, 403)
    assert.deepEqual(editRevoked.json(), { error: '消息已撤回' })
    const storedRevoked = await h.repos.messages.findById(revoked.id)
    assert.notEqual(storedRevoked?.revokedAt ?? null, null)
    assert.equal((storedRevoked?.content as { text?: string }).text, '将被撤回')
    assert.equal(storedRevoked?.editedAt, null)

    // 正文与 mentions 校验
    const empty = await patchMessage(h, h.sids.a, textMsg.id, { text: '   ' })
    assert.equal(empty.statusCode, 400)
    assert.deepEqual(empty.json(), { error: '消息内容不能为空' })

    const tooLong = await patchMessage(h, h.sids.a, textMsg.id, { text: 'x'.repeat(4001) })
    assert.equal(tooLong.statusCode, 400)
    assert.deepEqual(tooLong.json(), { error: '消息内容不能超过 4000 字' })

    const notString = await patchMessage(h, h.sids.a, textMsg.id, { text: 123 })
    assert.equal(notString.statusCode, 400)
    assert.deepEqual(notString.json(), { error: '消息内容必须是字符串' })

    const badMentions = await patchMessage(h, h.sids.a, textMsg.id, {
      text: '合法正文',
      mentions: [h.b.id, 123]
    })
    assert.equal(badMentions.statusCode, 400)
    assert.deepEqual(badMentions.json(), { error: 'mentions 必须是字符串数组' })

    // 以上失败都不应触发推送，也不改动原文
    assert.equal(h.updates.length, 0)
    const unchanged = await h.repos.messages.findById(textMsg.id)
    assert.equal((unchanged?.content as { text?: string }).text, '原始正文')
    assert.equal(unchanged?.editedAt, null)
  } finally {
    await h.app.close()
  }
})

test('PATCH /api/messages/:id filters mentions to members and preserves other content fields', async () => {
  const h = await createHttpHarness()
  try {
    const replyTo = { messageId: 'quoted-1', seq: 1, senderName: '员工乙', preview: '被引用的消息' }
    const forwardFrom = { conversationName: '来源群', senderName: '员工甲' }
    const message = await send(h.repos, h.direct.id, h.a.id, {
      text: '原始正文',
      mentions: [h.b.id],
      replyTo,
      forwardFrom
    })

    // 传入 mentions：非成员 C 被静默剔除，只保留成员 B（并去重）
    const filtered = await patchMessage(h, h.sids.a, message.id, {
      text: '带提及的正文',
      mentions: [h.c.id, h.b.id, h.b.id]
    })
    assert.equal(filtered.statusCode, 200)
    const filteredContent = (
      filtered.json() as {
        message: { content: { text: string; mentions?: string[]; replyTo?: unknown; forwardFrom?: unknown } }
      }
    ).message.content
    assert.equal(filteredContent.text, '带提及的正文')
    assert.deepEqual(filteredContent.mentions, [h.b.id], '只保留会话成员')
    assert.deepEqual(filteredContent.replyTo, replyTo, '保留原引用字段')
    assert.deepEqual(filteredContent.forwardFrom, forwardFrom, '保留原转发来源字段')

    // 不传 mentions：沿用原 mentions
    const kept = await patchMessage(h, h.sids.a, message.id, { text: '不改提及' })
    assert.equal(kept.statusCode, 200)
    const keptContent = (
      kept.json() as { message: { content: { mentions?: string[] } } }
    ).message.content
    assert.deepEqual(keptContent.mentions, [h.b.id])

    // 传空数组：显式清空 mentions，content 中不写该字段
    const cleared = await patchMessage(h, h.sids.a, message.id, {
      text: '清空提及',
      mentions: []
    })
    assert.equal(cleared.statusCode, 200)
    const clearedContent = (
      cleared.json() as { message: { content: Record<string, unknown> } }
    ).message.content
    assert.equal('mentions' in clearedContent, false)
  } finally {
    await h.app.close()
  }
})

test('editMessage enforces 5 minute window with injected now', async () => {
  const { repos, a, direct, group } = await seed()
  const message = await send(repos, direct.id, a.id, { text: '原始正文' })

  // 超过 5 分钟：403
  await assert.rejects(
    () =>
      editMessage(repos, {
        conversationId: direct.id,
        messageId: message.id,
        userId: a.id,
        text: '超时修改',
        now: new Date(message.createdAt.getTime() + EDIT_WINDOW_MS + 1)
      }),
    (error: unknown) =>
      error instanceof ChatError &&
      error.status === 403 &&
      error.message === '超过 5 分钟无法编辑'
  )
  const untouched = await repos.messages.findById(message.id)
  assert.equal((untouched?.content as { text?: string }).text, '原始正文')
  assert.equal(untouched?.editedAt, null)

  // 传入的 conversationId 与消息实际会话不一致：404，防止跨会话改消息
  await assert.rejects(
    () =>
      editMessage(repos, {
        conversationId: group.id,
        messageId: message.id,
        userId: a.id,
        text: '跨会话修改',
        now: new Date(message.createdAt.getTime() + 1_000)
      }),
    (error: unknown) => error instanceof ChatError && error.status === 404
  )

  // 正好 5 分钟边界仍允许编辑
  const boundary = await editMessage(repos, {
    conversationId: direct.id,
    messageId: message.id,
    userId: a.id,
    text: '边界内修改',
    now: new Date(message.createdAt.getTime() + EDIT_WINDOW_MS)
  })
  assert.equal((boundary.content as { text?: string }).text, '边界内修改')
  assert.equal(boundary.editedAt?.getTime(), message.createdAt.getTime() + EDIT_WINDOW_MS)
})

test('GET /api/conversations/:id/messages supports afterSeq and beforeSeq wins when both given', async () => {
  const h = await createHttpHarness()
  try {
    for (let index = 1; index <= 5; index += 1) {
      await send(h.repos, h.direct.id, h.a.id, { text: `第 ${index} 条` })
    }
    const fetchSeqs = async (query: string): Promise<number[]> => {
      const res = await h.app.inject({
        method: 'GET',
        url: `/api/conversations/${h.direct.id}/messages?${query}`,
        cookies: { im_sid: h.sids.b }
      })
      assert.equal(res.statusCode, 200)
      return (res.json() as { messages: Array<{ seq: number }> }).messages.map((row) => row.seq)
    }

    assert.deepEqual(await fetchSeqs('afterSeq=2&limit=2'), [3, 4], '严格大于 afterSeq 升序')
    assert.deepEqual(await fetchSeqs('afterSeq=0&limit=2'), [1, 2], 'afterSeq=0 从第一条开始')
    assert.deepEqual(
      await fetchSeqs('beforeSeq=3&afterSeq=1&limit=10'),
      [1, 2],
      'beforeSeq 与 afterSeq 同时出现时按 beforeSeq 返回'
    )
    assert.deepEqual(await fetchSeqs('afterSeq=abc&limit=2'), [4, 5], '非法 afterSeq 按未提供处理')
  } finally {
    await h.app.close()
  }
})

test('createBusChatHooks broadcasts message_updated to conversation members only', async () => {
  const seeded = await seed()
  const bus = createBusStub()
  const app = buildApp({ config, repos: seeded.repos, bus })
  await app.ready()
  try {
    const ttlMs = 60 * 60 * 1000
    const sidA = await seeded.repos.sessions.create(seeded.a.id, ttlMs)
    const message = await send(seeded.repos, seeded.direct.id, seeded.a.id, { text: '原始正文' })

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/messages/${message.id}`,
      cookies: { im_sid: sidA },
      payload: { text: '广播新正文' }
    })
    assert.equal(res.statusCode, 200)

    const events = bus.published.filter(
      (item) => (item.payload as { type?: string }).type === 'message_updated'
    )
    assert.equal(events.length, 2, 'A、B 两个成员各收到一条')
    assert.deepEqual(
      events.map((item) => item.userId).sort(),
      [seeded.a.id, seeded.b.id].sort()
    )
    for (const event of events) {
      const payload = event.payload as {
        type: string
        conversationId: string
        message: { id: string; content: { text?: string }; editedAt: unknown }
      }
      assert.equal(payload.conversationId, seeded.direct.id)
      assert.equal(payload.message.id, message.id)
      assert.equal(payload.message.content.text, '广播新正文')
      assert.notEqual(payload.message.editedAt ?? null, null)
    }
    assert.equal(
      bus.published.some((item) => item.userId === seeded.c.id),
      false,
      '非成员 C 收不到'
    )
  } finally {
    await app.close()
  }
})
