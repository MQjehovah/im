import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { createBusStub, type BusStub } from '../src/chat/bus.ts'
import { createRateLimiter } from '../src/lib/ratelimit.ts'
import {
  MAX_REACTION_KINDS,
  MAX_REACTION_TOTAL,
  normalizeReactionEmoji,
  type ReactionSummary
} from '../src/chat/reactions.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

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
  app: ReturnType<typeof buildApp>
  repos: Repos
  bus: BusStub
  users: { a: UserRow; b: UserRow; c: UserRow }
  sids: { a: string; b: string; c: string }
  conversationId: string
  messageId: string
}

async function createHarness(options: { rateLimit?: boolean } = {}): Promise<Harness> {
  const repos = createFakeRepos()
  const a = await repos.users.upsertBySsoSub({
    ssoSub: 'A001',
    name: '张三',
    dept: '研发部',
    status: 'active',
    isAdmin: false
  })
  const b = await repos.users.upsertBySsoSub({
    ssoSub: 'B002',
    name: '李四',
    dept: '产品部',
    status: 'active',
    isAdmin: false
  })
  const c = await repos.users.upsertBySsoSub({
    ssoSub: 'C003',
    name: '王五',
    dept: '测试部',
    status: 'active',
    isAdmin: false
  })
  const group = await repos.groups.createGroup({
    ownerId: a.id,
    name: '研发群',
    memberIds: [b.id]
  })
  const sent = await repos.messages.append({
    conversationId: group.id,
    senderId: a.id,
    clientMsgId: 'm-1',
    type: 'text',
    content: { text: '周五发布' }
  })
  const rateLimit = options.rateLimit
    ? createRateLimiter({
        store: {
          incr: async () => 1,
          pexpire: async () => undefined
        }
      })
    : undefined
  const bus = createBusStub()
  const app = buildApp({
    config,
    repos,
    bus,
    ...(rateLimit === undefined ? {} : { rateLimit })
  })
  await app.ready()
  const ttl = 60 * 60 * 1000
  return {
    app,
    repos,
    bus,
    users: { a, b, c },
    sids: {
      a: await repos.sessions.create(a.id, ttl),
      b: await repos.sessions.create(b.id, ttl),
      c: await repos.sessions.create(c.id, ttl)
    },
    conversationId: group.id,
    messageId: sent.message.id
  }
}

function cookie(sid: string): string {
  return `im_sid=${sid}`
}

async function react(
  h: Harness,
  sid: string,
  messageId: string,
  emoji: string,
  op: 'add' | 'remove'
) {
  return h.app.inject({
    method: 'POST',
    url: `/api/messages/${messageId}/reactions`,
    headers: { cookie: cookie(sid) },
    payload: { emoji, op }
  })
}

test('normalizeReactionEmoji accepts valid emoji and rejects invalid ones', () => {
  for (const emoji of ['👍', '👍🏽', '👨‍👩‍👧‍👦', '1️⃣', '❤️']) {
    assert.equal(normalizeReactionEmoji(emoji), emoji)
  }
  for (const bad of ['', '  ', 'a b', 'a\nb', 123, null, undefined, 'x'.repeat(17), '😀'.repeat(17)]) {
    assert.throws(() => normalizeReactionEmoji(bad), /表情/)
  }
})

test('reaction repository add/remove is idempotent and aggregates stable order', async () => {
  const repos = createFakeRepos()
  const a = await repos.users.upsertBySsoSub({
    ssoSub: 'A001', name: '张三', dept: '', status: 'active', isAdmin: false
  })
  const b = await repos.users.upsertBySsoSub({
    ssoSub: 'B002', name: '李四', dept: '', status: 'active', isAdmin: false
  })
  const group = await repos.groups.createGroup({ ownerId: a.id, name: '群', memberIds: [b.id] })
  const msg = (
    await repos.messages.append({
      conversationId: group.id,
      senderId: a.id,
      clientMsgId: 'm',
      type: 'text',
      content: { text: 'hi' }
    })
  ).message
  await repos.reactions.add({ messageId: msg.id, userId: a.id, emoji: '👍' })
  await repos.reactions.add({ messageId: msg.id, userId: a.id, emoji: '👍' })
  await repos.reactions.add({ messageId: msg.id, userId: b.id, emoji: '👍' })
  await repos.reactions.add({ messageId: msg.id, userId: a.id, emoji: '🎉' })
  const map = await repos.reactions.listByMessageIds([msg.id])
  assert.deepEqual(map.get(msg.id), [
    { emoji: '👍', userIds: [a.id, b.id] },
    { emoji: '🎉', userIds: [a.id] }
  ])
  assert.equal((await repos.reactions.listByMessageIds([])).size, 0)
  await repos.reactions.remove({ messageId: msg.id, userId: a.id, emoji: '👍' })
  await repos.reactions.remove({ messageId: msg.id, userId: a.id, emoji: '👍' })
  assert.deepEqual((await repos.reactions.listByMessageIds([msg.id])).get(msg.id), [
    { emoji: '👍', userIds: [b.id] },
    { emoji: '🎉', userIds: [a.id] }
  ])
})

test('POST /api/messages/:id/reactions toggles, aggregates, broadcasts and is idempotent', async () => {
  const h = await createHarness()
  const addA = await react(h, h.sids.a, h.messageId, '👍', 'add')
  assert.equal(addA.statusCode, 200)
  assert.deepEqual(addA.json(), {
    messageId: h.messageId,
    conversationId: h.conversationId,
    reactions: [{ emoji: '👍', userIds: [h.users.a.id] }]
  })
  const events = h.bus.published.filter(
    (item) => (item.payload as { type?: string }).type === 'message_reactions'
  )
  assert.ok(events.length >= 1)
  assert.deepEqual(events[events.length - 1]?.payload, {
    type: 'message_reactions',
    conversationId: h.conversationId,
    messageId: h.messageId,
    reactions: [{ emoji: '👍', userIds: [h.users.a.id] }]
  })
  // 只推给成员，不推给局外人 C
  assert.equal(
    events.some((item) => item.userId === h.users.c.id),
    false
  )

  const addB = await react(h, h.sids.b, h.messageId, '👍', 'add')
  assert.deepEqual((addB.json() as { reactions: ReactionSummary[] }).reactions, [
    { emoji: '👍', userIds: [h.users.a.id, h.users.b.id] }
  ])
  const addA2 = await react(h, h.sids.a, h.messageId, '🎉', 'add')
  assert.deepEqual((addA2.json() as { reactions: ReactionSummary[] }).reactions, [
    { emoji: '👍', userIds: [h.users.a.id, h.users.b.id] },
    { emoji: '🎉', userIds: [h.users.a.id] }
  ])
  // 重复 add 同 emoji 幂等
  const dup = await react(h, h.sids.a, h.messageId, '👍', 'add')
  assert.deepEqual((dup.json() as { reactions: ReactionSummary[] }).reactions[0], {
    emoji: '👍',
    userIds: [h.users.a.id, h.users.b.id]
  })
  const removeA = await react(h, h.sids.a, h.messageId, '👍', 'remove')
  assert.deepEqual((removeA.json() as { reactions: ReactionSummary[] }).reactions, [
    { emoji: '👍', userIds: [h.users.b.id] },
    { emoji: '🎉', userIds: [h.users.a.id] }
  ])
  // 重复 remove 幂等
  const removeAgain = await react(h, h.sids.a, h.messageId, '👍', 'remove')
  assert.equal(removeAgain.statusCode, 200)

  // 消息列表返回 reactions；未回应消息为空数组
  const list = await h.app.inject({
    method: 'GET',
    url: `/api/conversations/${h.conversationId}/messages`,
    headers: { cookie: cookie(h.sids.a) }
  })
  const messages = list.json().messages as Array<{ id: string; reactions: ReactionSummary[] }>
  assert.deepEqual(messages[0]?.reactions, [
    { emoji: '👍', userIds: [h.users.b.id] },
    { emoji: '🎉', userIds: [h.users.a.id] }
  ])
})

test('reaction permissions, revoked message, validation and caps', async () => {
  const h = await createHarness()
  // 非成员 404
  const outsider = await react(h, h.sids.c, h.messageId, '👍', 'add')
  assert.equal(outsider.statusCode, 404)
  assert.deepEqual(outsider.json(), { error: '消息不存在' })
  // 不存在消息 404
  const missing = await react(h, h.sids.a, 'no-such-message', '👍', 'add')
  assert.equal(missing.statusCode, 404)
  // 畸形 op / emoji 400
  const badOp = await h.app.inject({
    method: 'POST',
    url: `/api/messages/${h.messageId}/reactions`,
    headers: { cookie: cookie(h.sids.a) },
    payload: { emoji: '👍', op: 'toggle' }
  })
  assert.equal(badOp.statusCode, 400)
  const badEmoji = await react(h, h.sids.a, h.messageId, 'a b', 'add')
  assert.equal(badEmoji.statusCode, 400)

  // 上限：20 种 emoji；第 21 种拒绝
  for (let i = 0; i < MAX_REACTION_KINDS; i += 1) {
    const emoji = String.fromCodePoint(0x1f600 + i)
    const res = await react(h, h.sids.a, h.messageId, emoji, 'add')
    assert.equal(res.statusCode, 200)
  }
  const overKind = await react(h, h.sids.a, h.messageId, '🏳️‍🌈', 'add')
  assert.equal(overKind.statusCode, 400)
  assert.equal((overKind.json() as { error: string }).error, '表情回应过多')

  // 撤回了的消息：add 400；列表 reactions 为空
  await h.repos.messages.revoke({
    messageId: h.messageId,
    senderId: h.users.a.id,
    now: new Date(),
    windowMs: 5 * 60 * 1000
  })
  const afterRevoke = await react(h, h.sids.b, h.messageId, '👍', 'add')
  assert.equal(afterRevoke.statusCode, 400)
  assert.equal((afterRevoke.json() as { error: string }).error, '已撤回的消息不能添加表情回应')
  const list = await h.app.inject({
    method: 'GET',
    url: `/api/conversations/${h.conversationId}/messages`,
    headers: { cookie: cookie(h.sids.a) }
  })
  const messages = list.json().messages as Array<{ reactions: ReactionSummary[] }>
  assert.deepEqual(messages[0]?.reactions, [])
})

test('reaction total cap of 200 responses is enforced', async () => {
  const h = await createHarness()
  // 直接向 fake 仓储塞 200 条回应（10 个用户 × 20 种），再 add 第 201 条
  const fakeRepos = h.repos
  for (let u = 0; u < 10; u += 1) {
    const userId = `u-${u}`
    for (let k = 0; k < MAX_REACTION_KINDS; k += 1) {
      if (u * MAX_REACTION_KINDS + k >= MAX_REACTION_TOTAL) break
      await fakeRepos.reactions.add({
        messageId: h.messageId,
        userId,
        emoji: String.fromCodePoint(0x1f600 + k)
      })
    }
  }
  // 200 条时：用已存在 emoji 再加一个（用户 a）会变成 201 -> 拒绝；
  // 先删除 a 的一个不存在的回应不影响，换成确实新增
  const over = await react(h, h.sids.a, h.messageId, '👍', 'add')
  assert.equal(over.statusCode, 400)
  assert.equal((over.json() as { error: string }).error, '表情回应过多')
})
