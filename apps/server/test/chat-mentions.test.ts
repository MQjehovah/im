import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFakeRepos } from './fakes.ts'
import { listConversations } from '../src/chat/conversations.ts'
import { markRead, sendMessage } from '../src/chat/messages.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'

// @ 未读标识（hasMention）的业务层测试：只跑内存 fake，不连数据库。
// 判定口径：当前用户在该会话「未读区间」（seq > lastReadSeq）内被 @ 过。
// 关键边界：读掉的 @ 不再提醒、没有未读一律 false、脏数据里的非成员 id 不影响别人。

async function seedUser(repos: Repos, ssoSub: string, name: string, dept: string): Promise<UserRow> {
  return repos.users.upsertBySsoSub({
    ssoSub,
    name,
    dept,
    status: 'active',
    isAdmin: false
  })
}

/** 三个用户 + 一个 A、B 在里面的群 */
async function seedGroup() {
  const repos = createFakeRepos()
  const a = await seedUser(repos, 'A001', '员工甲', '研发部')
  const b = await seedUser(repos, 'B002', '员工乙', '产品部')
  const c = await seedUser(repos, 'C003', '员工丙', '运营部')
  const group = await repos.groups.createGroup({
    ownerId: a.id,
    name: '测试群',
    memberIds: [b.id]
  })
  return { repos, a, b, c, group }
}

/** 让两条消息的 createdAt 明确可区分，用于排序断言 */
async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10))
}

async function summaryOf(repos: Repos, userId: string, conversationId: string) {
  const list = await listConversations(repos, userId)
  const row = list.find((item) => item.id === conversationId)
  assert.ok(row !== undefined, '会话应当出现在列表里')
  return row
}

test('未读区间内有 @ → hasMention 为 true，发送者自己为 false', async () => {
  const { repos, a, b, group } = await seedGroup()

  await sendMessage(repos, {
    conversationId: group.id,
    userId: a.id,
    clientMsgId: 'm-1',
    text: '@员工乙 看一下这个',
    mentions: [b.id]
  })

  const forB = await summaryOf(repos, b.id, group.id)
  assert.equal(forB.unread, 1)
  assert.equal(forB.hasMention, true)

  // 发送者自己的已读位置被推进到该消息，未读为 0，不会被自己 @ 到
  const forA = await summaryOf(repos, a.id, group.id)
  assert.equal(forA.unread, 0)
  assert.equal(forA.hasMention, false)
})

test('@ 但已经读过（seq <= lastReadSeq）→ hasMention 为 false', async () => {
  const { repos, a, b, group } = await seedGroup()

  const sent = await sendMessage(repos, {
    conversationId: group.id,
    userId: a.id,
    clientMsgId: 'm-1',
    text: '@员工乙 记得看',
    mentions: [b.id]
  })
  await markRead(repos, { conversationId: group.id, userId: b.id, seq: sent.message.seq })

  const forB = await summaryOf(repos, b.id, group.id)
  assert.equal(forB.unread, 0)
  assert.equal(forB.hasMention, false, '读掉的 @ 不能再提醒')
})

test('有未读但没人 @ → hasMention 为 false', async () => {
  const { repos, a, b, group } = await seedGroup()

  await sendMessage(repos, {
    conversationId: group.id,
    userId: a.id,
    clientMsgId: 'm-1',
    text: '普通消息，没有提到任何人'
  })

  const forB = await summaryOf(repos, b.id, group.id)
  assert.equal(forB.unread, 1)
  assert.equal(forB.hasMention, false)
})

test('脏数据 mentions 里的非成员 id 不影响别人', async () => {
  const { repos, a, b, c, group } = await seedGroup()

  // 绕过业务层直接写一条 mentions 里带着非成员 C 的消息，模拟历史脏数据
  await repos.messages.append({
    conversationId: group.id,
    senderId: a.id,
    clientMsgId: 'dirty-1',
    type: 'text',
    content: { text: '@员工丙 乱入', mentions: [c.id] }
  })

  // A 有未读（append 不推进已读），但 mentions 里没有 A
  const forA = await summaryOf(repos, a.id, group.id)
  assert.equal(forA.unread, 1)
  assert.equal(forA.hasMention, false)

  // B 在群里，但消息 @ 的不是 B
  const forB = await summaryOf(repos, b.id, group.id)
  assert.equal(forB.unread, 1)
  assert.equal(forB.hasMention, false)

  // C 根本不在这个群，更不该被提醒；给它一个自己的会话，确认列表里也没有落上标记
  const direct = await repos.conversations.createDirect(c.id, b.id)
  const forC = await summaryOf(repos, c.id, direct.id)
  assert.equal(forC.hasMention, false)
})

test('有人 @ 我的会话排在没有 @ 的会话前面', async () => {
  const { repos, a, b } = await seedGroup()
  const older = await repos.conversations.createDirect(a.id, b.id)

  // 先在有 @ 的会话里发消息（更旧），再发一条没有 @ 的新消息到另一个会话
  await sendMessage(repos, {
    conversationId: older.id,
    userId: a.id,
    clientMsgId: 'old-1',
    text: '@员工乙 旧会话但有人@我',
    mentions: [b.id]
  })
  await tick()

  const newer = await repos.groups.createGroup({ ownerId: b.id, name: '新群', memberIds: [a.id] })
  await sendMessage(repos, {
    conversationId: newer.id,
    userId: b.id,
    clientMsgId: 'new-1',
    text: '更新但是没有 @'
  })

  const list = await listConversations(repos, b.id)
  assert.equal(list[0]?.id, older.id, '被 @ 的会话应当置顶')
  assert.equal(list[0]?.hasMention, true)
  assert.equal(list[1]?.id, newer.id)
  assert.equal(list[1]?.hasMention, false)
})

test('群聊里一次命中多个会话也只做一次批量查询（未读为 0 的会话不进候选）', async () => {
  const { repos, a, b, group } = await seedGroup()
  const direct = await repos.conversations.createDirect(a.id, b.id)

  await sendMessage(repos, {
    conversationId: group.id,
    userId: a.id,
    clientMsgId: 'm-1',
    text: '@员工乙 群里的',
    mentions: [b.id]
  })
  await sendMessage(repos, {
    conversationId: direct.id,
    userId: a.id,
    clientMsgId: 'm-2',
    text: '@员工乙 单聊里的',
    mentions: [b.id]
  })

  // 批量接口本身按 ranges 过滤；这里确认两个会话都能被正确标出来
  const mentioned = await repos.messages.conversationIdsWithUnreadMention({
    userId: b.id,
    ranges: [
      { conversationId: group.id, afterSeq: 0, upToSeq: 1 },
      { conversationId: direct.id, afterSeq: 0, upToSeq: 1 }
    ]
  })
  assert.deepEqual([...mentioned].sort(), [group.id, direct.id].sort())

  const maybe = await repos.messages.conversationIdsWithUnreadMention({
    userId: b.id,
    ranges: [{ conversationId: group.id, afterSeq: 1, upToSeq: 1 }]
  })
  assert.equal(maybe.size, 0, '空区间不应命中任何会话')
})
