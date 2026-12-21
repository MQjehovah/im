import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { ChatError } from '../src/chat/errors.ts'
import {
  FAVORITE_NOTE_MAX_LENGTH,
  addFavorite,
  listFavorites,
  normalizeFavoriteNote,
  parseFavoriteCursor,
  removeFavorite
} from '../src/chat/favorites.ts'
import {
  listMessages,
  recallMessage,
  sendMessage
} from '../src/chat/messages.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// 消息收藏：业务层（内存 fake）+ HTTP 两个层面。
//
// 最关键的几条：
// - **收藏是快照**：原消息撤回后，收藏里那句话仍然读得到；
// - **非成员 404**：拿别人的 messageId 不能收藏，也不能借 404/200 的差异探测消息是否存在；
// - **已撤回 400**：撤回就是为了停止传播，收藏不能变成绕过撤回的通道；
// - 重复收藏幂等，且不覆盖第一次保存的快照与备注。

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

async function seedUser(repos: Repos, ssoSub: string, name: string): Promise<UserRow> {
  return repos.users.upsertBySsoSub({
    ssoSub,
    name,
    dept: '研发部',
    status: 'active',
    isAdmin: false
  })
}

interface Harness {
  app: FastifyInstance
  repos: Repos
  users: { a: UserRow; b: UserRow; c: UserRow }
  sids: { a: string; b: string; c: string }
  group: { id: string }
}

/**
 * 甲、乙在同一个群；丙不在群里。
 * 「非成员」用例直接用丙，不必再造一个会话。
 */
async function createHarness(): Promise<Harness> {
  const repos = createFakeRepos()
  const a = await seedUser(repos, 'A001', '员工甲')
  const b = await seedUser(repos, 'B002', '员工乙')
  const c = await seedUser(repos, 'C003', '员工丙')

  const group = await repos.groups.createGroup({
    ownerId: a.id,
    name: '知识库项目组',
    memberIds: [b.id]
  })

  const app = buildApp({ config, repos })
  const ttlMs = 60 * 60 * 1000
  const sids = {
    a: await repos.sessions.create(a.id, ttlMs),
    b: await repos.sessions.create(b.id, ttlMs),
    c: await repos.sessions.create(c.id, ttlMs)
  }
  return { app, repos, users: { a, b, c }, sids, group }
}

async function expectChatError(fn: () => Promise<unknown>, status: number): Promise<ChatError> {
  let caught: ChatError | null = null
  await assert.rejects(fn, (error: unknown) => {
    assert.ok(error instanceof ChatError, `应抛 ChatError，实际是 ${String(error)}`)
    assert.equal(error.status, status)
    caught = error
    return true
  })
  assert.ok(caught !== null)
  return caught
}

/** 直接走仓储造消息，省掉一次 HTTP 往返 */
async function append(
  repos: Repos,
  conversationId: string,
  senderId: string,
  text: string,
  index = 0
): Promise<string> {
  const result = await repos.messages.append({
    conversationId,
    senderId,
    clientMsgId: `fav-${index}-${Math.random().toString(36).slice(2)}`,
    type: 'text',
    content: { text }
  })
  return result.message.id
}

/** 让两条收藏的 createdAt 落在不同的毫秒上：排序断言才稳定 */
async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 3))
}

interface FavoriteBody {
  messageId: string
  conversationId: string
  conversationName: string
  senderName: string
  text: string
  type: string
  seq: number
  createdAt: string
  favoritedAt: string
  note: string | null
}

async function getFavorites(
  app: FastifyInstance,
  sid: string,
  query = ''
): Promise<{ statusCode: number; items: FavoriteBody[]; nextBefore: string | null }> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/favorites${query}`,
    cookies: { im_sid: sid }
  })
  const body = res.json() as { items?: FavoriteBody[]; nextBefore?: string | null }
  return { statusCode: res.statusCode, items: body.items ?? [], nextBefore: body.nextBefore ?? null }
}

test('未登录收藏返回 401', async () => {
  const { app } = await createHarness()
  const res = await app.inject({
    method: 'POST',
    url: '/api/favorites',
    payload: { messageId: 'whatever' }
  })
  assert.equal(res.statusCode, 401)
})

test('收藏成功：返回正文与发送者/会话名快照', async () => {
  const { app, repos, users, sids, group } = await createHarness()
  const messageId = await append(repos, group.id, users.b.id, '这条结论要留下来', 1)

  const res = await app.inject({
    method: 'POST',
    url: '/api/favorites',
    cookies: { im_sid: sids.a },
    payload: { messageId }
  })
  assert.equal(res.statusCode, 200)

  const body = res.json() as { favorite: FavoriteBody }
  assert.equal(body.favorite.messageId, messageId)
  assert.equal(body.favorite.conversationId, group.id)
  assert.equal(body.favorite.conversationName, '知识库项目组')
  assert.equal(body.favorite.senderName, '员工乙', '发送者名取收藏当时的值')
  assert.equal(body.favorite.text, '这条结论要留下来')
  assert.equal(body.favorite.type, 'text')
  assert.equal(body.favorite.seq, 1)
  assert.equal(body.favorite.note, null)
  assert.ok(body.favorite.favoritedAt !== '')
})

test('单聊收藏：会话名快照是对方姓名（库里单聊 name 为空串）', async () => {
  const { repos, users } = await createHarness()
  const direct = await repos.conversations.createDirect(users.a.id, users.b.id)
  const messageId = await append(repos, direct.id, users.b.id, '单聊里的结论', 1)

  const favorite = await addFavorite(repos, { userId: users.a.id, messageId })
  assert.equal(favorite.conversationName, '员工乙', '展示名按成员关系现算，不能是空串')
})

test('非成员不能收藏：404，且与「消息不存在」文案一致', async () => {  const { repos, users, group } = await createHarness()
  const messageId = await append(repos, group.id, users.a.id, '只给组内看', 1)

  const outsider = await expectChatError(
    () => addFavorite(repos, { userId: users.c.id, messageId }),
    404
  )
  const missing = await expectChatError(
    () => addFavorite(repos, { userId: users.a.id, messageId: 'not-exist' }),
    404
  )
  assert.equal(outsider.message, missing.message, '两种情况不能有任何文案差异')
})

test('已撤回的消息不能收藏（400）', async () => {
  const { repos, users, group } = await createHarness()
  const sent = await sendMessage(repos, {
    conversationId: group.id,
    userId: users.a.id,
    clientMsgId: 'recall-me',
    text: '发错了'
  })
  await recallMessage(repos, {
    conversationId: group.id,
    messageId: sent.message.id,
    userId: users.a.id
  })

  const error = await expectChatError(
    () => addFavorite(repos, { userId: users.a.id, messageId: sent.message.id }),
    400
  )
  assert.ok(error.message.includes('撤回'), error.message)
})

test('重复收藏幂等：只有一条，且不覆盖第一次的快照与备注', async () => {
  const { app, repos, users, sids, group } = await createHarness()
  const messageId = await append(repos, group.id, users.a.id, '第一次收藏的原话', 1)

  const first = await app.inject({
    method: 'POST',
    url: '/api/favorites',
    cookies: { im_sid: sids.a },
    payload: { messageId, note: '重要结论' }
  })
  const second = await app.inject({
    method: 'POST',
    url: '/api/favorites',
    cookies: { im_sid: sids.a },
    payload: { messageId, note: '后来改的备注' }
  })
  assert.equal(first.statusCode, 200)
  assert.equal(second.statusCode, 200, '重复收藏不能报错')

  const firstBody = first.json() as { favorite: { id: string; note: string; text: string } }
  const secondBody = second.json() as { favorite: { id: string; note: string; text: string } }
  assert.equal(secondBody.favorite.id, firstBody.favorite.id, '返回的是已有那条')
  assert.equal(secondBody.favorite.note, '重要结论', '不覆盖第一次的备注')

  const list = await getFavorites(app, sids.a)
  assert.equal(list.items.length, 1)
})

test('收藏后原消息撤回：列表里的快照仍完整可读', async () => {
  const { app, repos, users, sids, group } = await createHarness()
  const sent = await sendMessage(repos, {
    conversationId: group.id,
    userId: users.a.id,
    clientMsgId: 'snapshot-1',
    text: '数据库连接串的排查结论：是超时设置'
  })
  const messageId = sent.message.id

  await addFavorite(repos, { userId: users.b.id, messageId })

  // 5 分钟内撤回：原会话里只剩「已撤回」占位
  await recallMessage(repos, { conversationId: group.id, messageId, userId: users.a.id })
  const visible = await listMessages(repos, {
    conversationId: group.id,
    userId: users.b.id,
    limit: 30
  })
  const recalled = visible.find((message) => message.id === messageId)
  assert.ok(recalled !== undefined)
  assert.equal((recalled.content as { text: string }).text, '', '原消息正文已清空')

  // 收藏是快照：正文与元数据都还在
  const list = await getFavorites(app, sids.b)
  assert.equal(list.statusCode, 200)
  assert.equal(list.items.length, 1)
  assert.equal(list.items[0]?.text, '数据库连接串的排查结论：是超时设置')
  assert.equal(list.items[0]?.senderName, '员工甲')
  assert.equal(list.items[0]?.conversationName, '知识库项目组')
})

test('收藏列表只含自己的：乙收藏的东西甲看不到', async () => {
  const { app, repos, users, sids, group } = await createHarness()
  const one = await append(repos, group.id, users.a.id, '甲说的话', 1)
  const two = await append(repos, group.id, users.b.id, '乙说的话', 2)

  await addFavorite(repos, { userId: users.a.id, messageId: one })
  await addFavorite(repos, { userId: users.b.id, messageId: two })

  const forA = await getFavorites(app, sids.a)
  assert.deepEqual(
    forA.items.map((item) => item.text),
    ['甲说的话']
  )
  const forB = await getFavorites(app, sids.b)
  assert.deepEqual(
    forB.items.map((item) => item.text),
    ['乙说的话']
  )
})

test('收藏列表按收藏时间倒序，游标翻页不重不漏', async () => {
  const { app, repos, users, sids, group } = await createHarness()
  const ids: string[] = []
  for (let index = 1; index <= 3; index += 1) {
    const id = await append(repos, group.id, users.a.id, `第 ${index} 条`, index)
    ids.push(id)
    await addFavorite(repos, { userId: users.a.id, messageId: id })
    await tick()
  }

  const firstPage = await getFavorites(app, sids.a, '?limit=2')
  assert.deepEqual(
    firstPage.items.map((item) => item.text),
    ['第 3 条', '第 2 条'],
    '最新的收藏排在最前面'
  )
  assert.ok(firstPage.nextBefore !== null)

  const secondPage = await getFavorites(
    app,
    sids.a,
    `?limit=2&before=${encodeURIComponent(firstPage.nextBefore ?? '')}`
  )
  assert.deepEqual(
    secondPage.items.map((item) => item.text),
    ['第 1 条']
  )
  assert.equal(secondPage.nextBefore, null, '最后一页不再给游标')
})

test('按会话过滤：只返回该会话的收藏', async () => {
  const { app, repos, users, sids, group } = await createHarness()
  const direct = await repos.conversations.createDirect(users.a.id, users.b.id)

  const inGroup = await append(repos, group.id, users.a.id, '群里的', 1)
  const inDirect = await append(repos, direct.id, users.a.id, '私聊里的', 2)
  await addFavorite(repos, { userId: users.a.id, messageId: inGroup })
  await addFavorite(repos, { userId: users.a.id, messageId: inDirect })

  const list = await getFavorites(app, sids.a, `?conversationId=${group.id}`)
  assert.deepEqual(
    list.items.map((item) => item.text),
    ['群里的']
  )
})

test('备注超过 200 字返回 400；空白备注存成 null', async () => {
  const { repos, users, group } = await createHarness()
  const messageId = await append(repos, group.id, users.a.id, '有备注的消息', 1)

  await expectChatError(
    () =>
      addFavorite(repos, {
        userId: users.a.id,
        messageId,
        note: '备'.repeat(FAVORITE_NOTE_MAX_LENGTH + 1)
      }),
    400
  )

  const favorite = await addFavorite(repos, {
    userId: users.a.id,
    messageId,
    note: '   '
  })
  assert.equal(favorite.note, null, '只有空白等于没写备注')

  assert.equal(normalizeFavoriteNote(' 结论 '), '结论', '备注去掉首尾空白')
})

test('取消收藏幂等：删两次都成功，之后列表为空', async () => {
  const { app, repos, users, sids, group } = await createHarness()
  const messageId = await append(repos, group.id, users.a.id, '待取消', 1)
  await addFavorite(repos, { userId: users.a.id, messageId })

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/favorites/${messageId}`,
      cookies: { im_sid: sids.a }
    })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.json(), { ok: true })
  }

  const list = await getFavorites(app, sids.a)
  assert.equal(list.items.length, 0)
})

test('取消收藏只影响自己：别人的收藏不会被删掉', async () => {
  const { repos, users, group } = await createHarness()
  const messageId = await append(repos, group.id, users.a.id, '都收藏了', 1)
  await addFavorite(repos, { userId: users.a.id, messageId })
  await addFavorite(repos, { userId: users.b.id, messageId })

  await removeFavorite(repos, { userId: users.a.id, messageId })

  const forB = await listFavorites(repos, { userId: users.b.id })
  assert.equal(forB.items.length, 1)
  const forA = await listFavorites(repos, { userId: users.a.id })
  assert.equal(forA.items.length, 0)
})

test('正文快照截断到 200 字：收藏列表不会因为一条超长消息变臃肿', async () => {
  const { repos, users, group } = await createHarness()
  const messageId = await append(repos, group.id, users.a.id, '长'.repeat(300), 1)
  const favorite = await addFavorite(repos, { userId: users.a.id, messageId })

  const chars = Array.from(favorite.text)
  assert.equal(chars.length, 201, '200 字 + 省略号')
  assert.ok(favorite.text.endsWith('…'))
})

test('游标解析：脏参数按「未提供」处理，不炸整个列表', async () => {
  assert.equal(parseFavoriteCursor('garbage'), undefined)
  assert.equal(parseFavoriteCursor(''), undefined)
  assert.equal(parseFavoriteCursor(undefined), undefined)
  assert.equal(parseFavoriteCursor('2026-12-01T00:00:00.000Z'), undefined, '缺 id 也算脏')

  const cursor = parseFavoriteCursor('2026-12-01T00:00:00.000Z|fav-1')
  assert.ok(cursor !== undefined)
  assert.equal(cursor?.id, 'fav-1')
  assert.equal(cursor?.createdAt.toISOString(), '2026-12-01T00:00:00.000Z')
})
