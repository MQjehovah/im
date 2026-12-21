import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBusStub } from '../src/chat/bus.ts'
import {
  TYPING_THROTTLE_MS,
  createTypingBroadcaster,
  parseTypingFrame
} from '../src/chat/typing.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// 「正在输入」的服务端逻辑：不落库、不审计，只做成员校验 + 3 秒节流 + 广播。
// 用假 bus 直接断言 published，不启动 WS，也不需要 Redis。

interface TypingHarness {
  repos: Repos
  bus: ReturnType<typeof createBusStub>
  users: { a: UserRow; b: UserRow; c: UserRow }
  conversationId: string
}

async function createHarness(): Promise<TypingHarness> {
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
  return { repos, bus: createBusStub(), users: { a, b, c }, conversationId: conversation.id }
}

test('非成员发 typing：静默忽略，不广播', async () => {
  const h = await createHarness()
  const typing = createTypingBroadcaster({ conversations: h.repos.conversations, bus: h.bus })

  const broadcast = await typing.broadcast({
    conversationId: h.conversationId,
    userId: h.users.c.id,
    name: h.users.c.name,
    now: 1_000
  })

  assert.equal(broadcast, false)
  assert.deepEqual(h.bus.published, [], '非成员不能触发任何发布')
})

test('3 秒内两次 typing 只广播一次，窗口过后可以再发', async () => {
  const h = await createHarness()
  const typing = createTypingBroadcaster({ conversations: h.repos.conversations, bus: h.bus })

  const first = await typing.broadcast({
    conversationId: h.conversationId,
    userId: h.users.a.id,
    name: h.users.a.name,
    now: 1_000
  })
  const second = await typing.broadcast({
    conversationId: h.conversationId,
    userId: h.users.a.id,
    name: h.users.a.name,
    now: 1_000 + TYPING_THROTTLE_MS - 1
  })

  assert.equal(first, true)
  assert.equal(second, false, '窗口内必须被节流')
  assert.equal(h.bus.published.length, 1, '同一窗口只向 B 广播一次')

  const third = await typing.broadcast({
    conversationId: h.conversationId,
    userId: h.users.a.id,
    name: h.users.a.name,
    now: 1_000 + TYPING_THROTTLE_MS
  })
  assert.equal(third, true, '正好 3 秒可以再发')
  assert.equal(h.bus.published.length, 2)
})

test('广播只发给会话其他成员：发布内容正确，自己不会收到自己的事件', async () => {
  const h = await createHarness()
  const typing = createTypingBroadcaster({ conversations: h.repos.conversations, bus: h.bus })

  await typing.broadcast({
    conversationId: h.conversationId,
    userId: h.users.a.id,
    name: h.users.a.name,
    now: 5_000
  })

  assert.deepEqual(
    h.bus.published.map((item) => item.userId),
    [h.users.b.id],
    '发送者本人不在发布目标里'
  )
  assert.deepEqual(h.bus.published[0]?.payload, {
    type: 'typing',
    conversationId: h.conversationId,
    userId: h.users.a.id,
    name: h.users.a.name
  })
})

test('节流表会清理过期条目，不会随使用时间无限增长', async () => {
  const h = await createHarness()
  const typing = createTypingBroadcaster({ conversations: h.repos.conversations, bus: h.bus })

  await typing.broadcast({
    conversationId: h.conversationId,
    userId: h.users.a.id,
    name: h.users.a.name,
    now: 1_000
  })
  assert.equal(typing.size(), 1)

  // 窗口过后由下一次广播顺手清掉上一条（换成 B 输入，避免节流直接返回）
  await typing.broadcast({
    conversationId: h.conversationId,
    userId: h.users.b.id,
    name: h.users.b.name,
    now: 1_000 + TYPING_THROTTLE_MS
  })
  assert.equal(typing.size(), 1, '旧条目被清理，只留下当前窗口内的一次')
})

test('parseTypingFrame：只认 typing 帧，脏数据静默丢弃', () => {
  const frame = parseTypingFrame(
    Buffer.from(JSON.stringify({ type: 'typing', conversationId: 'c1', text: '忽略' }))
  )
  assert.deepEqual(frame, { type: 'typing', conversationId: 'c1' })

  assert.equal(parseTypingFrame('not json'), null)
  assert.equal(parseTypingFrame(JSON.stringify({ type: 'ping', conversationId: 'c1' })), null)
  assert.equal(parseTypingFrame(JSON.stringify({ type: 'typing', conversationId: '' })), null)
  assert.equal(parseTypingFrame(JSON.stringify({ type: 'typing' })), null)
  assert.equal(parseTypingFrame(42), null)
})
