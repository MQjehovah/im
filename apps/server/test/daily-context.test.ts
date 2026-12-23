import { test } from 'node:test'
import assert from 'node:assert/strict'
import { collectDailyFacts } from '../src/plugins/daily/context.ts'
import { createFakeRepos } from './fakes.ts'

test('collectDailyFacts 聚合未读 @、未读置顶公告、未接来电与今日完成数', async () => {
  const repos = createFakeRepos()
  const me = await repos.users.upsertBySsoSub({
    ssoSub: 'A001',
    name: '张三',
    dept: '研发部',
    status: 'active',
    isAdmin: false
  })
  const peer = await repos.users.upsertBySsoSub({
    ssoSub: 'B002',
    name: '李四',
    dept: '产品部',
    status: 'active',
    isAdmin: false
  })
  const group = await repos.groups.createGroup({
    ownerId: peer.id,
    name: '项目群',
    memberIds: [me.id]
  })

  // 一条未读 @ 我的消息
  await repos.messages.append({
    conversationId: group.id,
    senderId: peer.id,
    clientMsgId: 'm1',
    type: 'text',
    content: { text: '请确认灰度时间 @张三', mentions: [me.id] }
  })

  // 置顶已发布公告且我未读
  await repos.announcements.create({
    conversationId: group.id,
    authorId: peer.id,
    content: '周五晚机房维护，请提前保存工作',
    status: 'published',
    publishAt: null,
    publishedAt: new Date(),
    pinned: true
  })

  // 今日待办 + 今日已完成待办
  const pending = await repos.todos.create({
    conversationId: group.id,
    creatorId: peer.id,
    text: '准备发布清单',
    assigneeId: me.id
  })
  const done = await repos.todos.create({
    conversationId: group.id,
    creatorId: peer.id,
    text: '提交周报',
    assigneeId: me.id
  })
  await repos.todos.setDone({
    id: done.id,
    done: true,
    doneBy: me.id,
    doneAt: new Date()
  })

  // 今日未接来电（我是被叫）
  await repos.calls.create({
    id: 'call-missed',
    provider: 'livekit',
    kind: 'direct',
    mode: 'voice',
    status: 'missed',
    conversationId: null,
    creatorId: peer.id,
    calleeId: me.id,
    title: '',
    roomName: 'call-call-missed',
    maxParticipants: 2,
    participants: [{ userId: peer.id, role: 'host' }]
  })

  const facts = await collectDailyFacts(repos, me.id, new Date())
  assert.equal(facts.user.name, '张三')
  assert.deepEqual(facts.todos.map((item) => item.id), [pending.id])
  assert.equal(facts.todos[0]?.role, 'assignee')
  assert.equal(facts.doneToday.length, 1)
  assert.equal(facts.doneToday[0]?.text, '提交周报')

  const types = facts.events.map((item) => item.type).sort()
  assert.deepEqual(types, ['announcement', 'mention', 'missed_call'])
  const mention = facts.events.find((item) => item.type === 'mention')
  assert.match(mention!.title, /李四.*项目群/)
  assert.match(mention!.detail, /灰度时间/)
  const announcement = facts.events.find((item) => item.type === 'announcement')
  assert.match(announcement!.detail, /机房维护/)
  const missed = facts.events.find((item) => item.type === 'missed_call')
  assert.equal(missed!.callId, 'call-missed')
  assert.equal(facts.unreadConversations, 1)
})

test('collectDailyFacts 空数据用户返回空集合而不是抛错', async () => {
  const repos = createFakeRepos()
  const me = await repos.users.upsertBySsoSub({
    ssoSub: 'A001',
    name: '张三',
    dept: '',
    status: 'active',
    isAdmin: false
  })
  const facts = await collectDailyFacts(repos, me.id, new Date())
  assert.equal(facts.todos.length, 0)
  assert.equal(facts.events.length, 0)
  assert.equal(facts.meetings.length, 0)
  assert.equal(facts.doneToday.length, 0)
  assert.equal(facts.unreadConversations, 0)
})
