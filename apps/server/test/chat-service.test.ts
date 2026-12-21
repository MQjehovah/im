import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFakeRepos } from './fakes.ts'
import { listConversations, openDirect } from '../src/chat/conversations.ts'
import { ChatError } from '../src/chat/errors.ts'
import { listMessages, markRead, sendMessage } from '../src/chat/messages.ts'

// 会话与消息业务层测试：只跑内存 fake，不连数据库、不发网络请求、不碰 HTTP/WS。
// 覆盖计划要求的越权 404、文本校验、未读语义与已读上限夹取。

/** 造三个在职用户，返回真实 userId（不是工号） */
async function seedUsers() {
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
  return { repos, a, b, c }
}

/** 断言函数抛出指定 HTTP 状态的 ChatError */
async function expectChatError(fn: () => Promise<unknown>, status: number): Promise<void> {
  await assert.rejects(fn, (error: unknown) => {
    assert.ok(error instanceof ChatError, `应抛 ChatError，实际是 ${String(error)}`)
    assert.equal(error.status, status)
    return true
  })
}

/** 让两次操作的时间戳明确可区分，用于「最近活动」排序断言 */
async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10))
}

test('openDirect 与自己建立会话返回 400', async () => {
  const { repos, a } = await seedUsers()

  await expectChatError(() => openDirect(repos, a.id, a.id), 400)
})

test('openDirect 对不存在的用户返回 404', async () => {
  const { repos, a } = await seedUsers()

  await expectChatError(() => openDirect(repos, a.id, '不存在的用户'), 404)
})

test('openDirect 正常建立单聊，重复调用返回同一会话', async () => {
  const { repos, a, b } = await seedUsers()

  const first = await openDirect(repos, a.id, b.id)
  const second = await openDirect(repos, b.id, a.id)

  assert.equal(first.type, 'direct')
  assert.equal(first.id, second.id, '同一对用户只应有一个单聊会话')
  assert.equal(await repos.conversations.isMember(first.id, a.id), true)
  assert.equal(await repos.conversations.isMember(first.id, b.id), true)
})

test('非成员 sendMessage / listMessages / markRead 一律 404', async () => {
  const { repos, a, b, c } = await seedUsers()
  const conversation = await openDirect(repos, a.id, b.id)

  await expectChatError(
    () =>
      sendMessage(repos, {
        conversationId: conversation.id,
        userId: c.id,
        clientMsgId: 'c-1',
        type: 'text',
        text: '我不在这个会话里'
      }),
    404
  )
  await expectChatError(
    () => listMessages(repos, { conversationId: conversation.id, userId: c.id, limit: 30 }),
    404
  )
  await expectChatError(
    () => markRead(repos, { conversationId: conversation.id, userId: c.id, seq: 1 }),
    404
  )
})

test('sendMessage 空文本与全空白文本返回 400', async () => {
  const { repos, a, b } = await seedUsers()
  const conversation = await openDirect(repos, a.id, b.id)

  for (const text of ['', '   ', '\n\t  ']) {
    await expectChatError(
      () =>
        sendMessage(repos, {
          conversationId: conversation.id,
          userId: a.id,
          clientMsgId: `blank-${text.length}`,
          type: 'text',
          text
        }),
      400
    )
  }

  assert.deepEqual(await repos.messages.list({ conversationId: conversation.id, limit: 10 }), [])
})

test('sendMessage 文本长度上限是 4000 字：4000 可发，4001 返回 400', async () => {
  const { repos, a, b } = await seedUsers()
  const conversation = await openDirect(repos, a.id, b.id)

  const ok = await sendMessage(repos, {
    conversationId: conversation.id,
    userId: a.id,
    clientMsgId: 'len-ok',
    type: 'text',
    text: 'a'.repeat(4000)
  })
  assert.equal(ok.message.seq, 1)

  await expectChatError(
    () =>
      sendMessage(repos, {
        conversationId: conversation.id,
        userId: a.id,
        clientMsgId: 'len-too-long',
        type: 'text',
        text: 'a'.repeat(4001)
      }),
    400
  )

  const messages = await repos.messages.list({ conversationId: conversation.id, limit: 10 })
  assert.equal(messages.length, 1, '超长消息不应落库')
})

test('sendMessage 返回 seq 递增的消息，重复 clientMsgId 命中幂等', async () => {
  const { repos, a, b } = await seedUsers()
  const conversation = await openDirect(repos, a.id, b.id)

  const first = await sendMessage(repos, {
    conversationId: conversation.id,
    userId: a.id,
    clientMsgId: 'client-1',
    type: 'text',
    text: '你好'
  })
  const second = await sendMessage(repos, {
    conversationId: conversation.id,
    userId: a.id,
    clientMsgId: 'client-1',
    type: 'text',
    text: '你好'
  })
  const third = await sendMessage(repos, {
    conversationId: conversation.id,
    userId: a.id,
    clientMsgId: 'client-2',
    type: 'text',
    text: '在吗'
  })

  assert.equal(first.message.seq, 1)
  assert.equal(first.duplicate, false)
  assert.equal(second.duplicate, true)
  assert.equal(second.message.id, first.message.id, '重发返回同一条消息')
  assert.equal(second.message.seq, first.message.seq)
  assert.equal(third.message.seq, 2)
  assert.deepEqual(first.message.content, { text: '你好' })
})

test('A 发消息后 A 自己的未读为 0，B 仍为 1', async () => {
  const { repos, a, b } = await seedUsers()
  const conversation = await openDirect(repos, a.id, b.id)

  await sendMessage(repos, {
    conversationId: conversation.id,
    userId: a.id,
    clientMsgId: 'self-read',
    type: 'text',
    text: '我先说一句'
  })

  const forA = await listConversations(repos, a.id)
  const forB = await listConversations(repos, b.id)
  const convA = forA.find((row) => row.id === conversation.id)
  const convB = forB.find((row) => row.id === conversation.id)

  assert.ok(convA)
  assert.ok(convB)
  assert.equal(convA.unread, 0, '发送者自己的未读数必须归零')
  assert.equal(convA.lastReadSeq, 1)
  assert.equal(convB.unread, 1)
  assert.equal(convB.lastReadSeq, 0)
})

test('listConversations 只含自己参与的会话，并带 peer 姓名与部门', async () => {
  const { repos, a, b, c } = await seedUsers()
  const ab = await openDirect(repos, a.id, b.id)
  const bc = await openDirect(repos, b.id, c.id)

  const forA = await listConversations(repos, a.id)
  const forB = await listConversations(repos, b.id)
  const forC = await listConversations(repos, c.id)

  assert.deepEqual(
    forA.map((row) => row.id),
    [ab.id],
    'A 不应看到 B 与 C 的会话'
  )
  assert.equal(forA[0]?.peer?.id, b.id)
  assert.equal(forA[0]?.peer?.name, '员工乙')
  assert.equal(forA[0]?.peer?.dept, '产品部')

  assert.deepEqual(
    forB.map((row) => row.id).sort(),
    [ab.id, bc.id].sort()
  )
  assert.deepEqual(
    forC.map((row) => row.id),
    [bc.id]
  )
})

test('listConversations 按最近活动（最后一条消息时间）降序', async () => {
  const { repos, a, b, c } = await seedUsers()
  const ab = await openDirect(repos, a.id, b.id)
  const ac = await openDirect(repos, a.id, c.id)

  await sendMessage(repos, {
    conversationId: ab.id,
    userId: a.id,
    clientMsgId: 'ab-1',
    type: 'text',
    text: '先和乙说'
  })
  await tick()
  await sendMessage(repos, {
    conversationId: ac.id,
    userId: a.id,
    clientMsgId: 'ac-1',
    type: 'text',
    text: '再和丙说'
  })

  let list = await listConversations(repos, a.id)
  assert.deepEqual(
    list.map((row) => row.id),
    [ac.id, ab.id],
    '最近有消息的会话应排在前面'
  )

  await tick()
  await sendMessage(repos, {
    conversationId: ab.id,
    userId: b.id,
    clientMsgId: 'ab-2',
    type: 'text',
    text: '乙回一句'
  })

  list = await listConversations(repos, a.id)
  assert.deepEqual(
    list.map((row) => row.id),
    [ab.id, ac.id],
    '有新消息的会话应重新回到最前'
  )
  assert.ok(list[0]?.lastActivity instanceof Date)
})

test('没有消息的会话按创建时间参与最近活动排序', async () => {
  const { repos, a, b, c } = await seedUsers()
  const ab = await openDirect(repos, a.id, b.id)
  await tick()
  const ac = await openDirect(repos, a.id, c.id)

  const list = await listConversations(repos, a.id)
  assert.deepEqual(
    list.map((row) => row.id),
    [ac.id, ab.id]
  )
})

test('markRead 超过 lastSeq 时夹到 lastSeq', async () => {
  const { repos, a, b } = await seedUsers()
  const conversation = await openDirect(repos, a.id, b.id)
  await sendMessage(repos, {
    conversationId: conversation.id,
    userId: a.id,
    clientMsgId: 'r-1',
    type: 'text',
    text: '第一条'
  })
  await sendMessage(repos, {
    conversationId: conversation.id,
    userId: a.id,
    clientMsgId: 'r-2',
    type: 'text',
    text: '第二条'
  })

  const result = await markRead(repos, { conversationId: conversation.id, userId: b.id, seq: 999 })

  assert.equal(result.lastReadSeq, 2, '999 必须夹到会话当前 lastSeq')
  const forB = await listConversations(repos, b.id)
  assert.equal(forB[0]?.lastReadSeq, 2)
  assert.equal(forB[0]?.unread, 0)
})

test('markRead 只前进，旧 seq 不会把已读位置拉回去', async () => {
  const { repos, a, b } = await seedUsers()
  const conversation = await openDirect(repos, a.id, b.id)
  for (let i = 1; i <= 3; i += 1) {
    await sendMessage(repos, {
      conversationId: conversation.id,
      userId: a.id,
      clientMsgId: `advance-${i}`,
      type: 'text',
      text: `第 ${i} 条`
    })
  }

  const first = await markRead(repos, { conversationId: conversation.id, userId: b.id, seq: 3 })
  const second = await markRead(repos, { conversationId: conversation.id, userId: b.id, seq: 1 })

  assert.equal(first.lastReadSeq, 3)
  assert.equal(second.lastReadSeq, 3, '旧的已读位置不能覆盖新的')
})

test('listMessages 默认返回最近 30 条，limit 上限 100', async () => {
  const { repos, a, b } = await seedUsers()
  const conversation = await openDirect(repos, a.id, b.id)
  for (let i = 1; i <= 105; i += 1) {
    await repos.messages.append({
      conversationId: conversation.id,
      senderId: a.id,
      clientMsgId: `bulk-${i}`,
      type: 'text',
      content: { text: `第 ${i} 条` }
    })
  }

  const byDefault = await listMessages(repos, {
    conversationId: conversation.id,
    userId: a.id,
    limit: undefined
  })
  const capped = await listMessages(repos, {
    conversationId: conversation.id,
    userId: a.id,
    limit: 500
  })

  assert.equal(byDefault.length, 30)
  assert.deepEqual(
    byDefault.map((row) => row.seq),
    Array.from({ length: 30 }, (_, index) => 76 + index),
    '默认取最近 30 条，且按 seq 升序'
  )
  assert.equal(capped.length, 100, 'limit 再大也只返回 100 条')
  assert.equal(capped[0]?.seq, 6)
  assert.equal(capped.at(-1)?.seq, 105)
})

test('listMessages 按 beforeSeq 向前翻页', async () => {
  const { repos, a, b } = await seedUsers()
  const conversation = await openDirect(repos, a.id, b.id)
  for (let i = 1; i <= 5; i += 1) {
    await repos.messages.append({
      conversationId: conversation.id,
      senderId: a.id,
      clientMsgId: `page-${i}`,
      type: 'text',
      content: { text: `第 ${i} 条` }
    })
  }

  const page = await listMessages(repos, {
    conversationId: conversation.id,
    userId: b.id,
    beforeSeq: 4,
    limit: 2
  })

  assert.deepEqual(
    page.map((row) => row.seq),
    [2, 3],
    'beforeSeq 自身不包含在结果里'
  )
})

test('listMessages 空会话返回空数组', async () => {
  const { repos, a, b } = await seedUsers()
  const conversation = await openDirect(repos, a.id, b.id)

  const messages = await listMessages(repos, {
    conversationId: conversation.id,
    userId: a.id,
    limit: 30
  })
  assert.deepEqual(messages, [])
})

test('sendMessage 拒绝非 text 类型', async () => {
  const { repos, a, b } = await seedUsers()
  const conversation = await openDirect(repos, a.id, b.id)

  await expectChatError(
    () =>
      sendMessage(repos, {
        conversationId: conversation.id,
        userId: a.id,
        clientMsgId: 'type-image',
        // 故意用非法类型，验证运行时守卫而不是只靠 TS 类型
        type: 'image' as 'text',
        text: '假装是图片'
      }),
    400
  )
})

test('sendMessage 拒绝空 clientMsgId，避免后续消息被全部去重', async () => {
  const { repos, a, b } = await seedUsers()
  const conversation = await openDirect(repos, a.id, b.id)

  await expectChatError(
    () =>
      sendMessage(repos, {
        conversationId: conversation.id,
        userId: a.id,
        clientMsgId: '   ',
        type: 'text',
        text: '没有幂等键'
      }),
    400
  )

  const messages = await repos.messages.list({ conversationId: conversation.id, limit: 10 })
  assert.deepEqual(messages, [])
})
