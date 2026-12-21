import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AttachmentBindError } from '../src/repos/errors.ts'
import type { AttachmentKind, AttachmentRow, Repos } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// 会话与消息仓储的契约测试：全部跑内存 fake，不连数据库、不发网络请求。
// 真实 Prisma 实现必须与这里断言的行为一致。

const A = 'user-a'
const B = 'user-b'
const C = 'user-c'

/** 造一条已存在的单聊会话，省掉每个用例的重复代码 */
async function seedDirect() {
  const repos = createFakeRepos()
  const conversation = await repos.conversations.createDirect(A, B)
  return { repos, conversation }
}

test('createDirect 同一对用户只建一个会话，参数顺序颠倒也相同', async () => {
  const repos = createFakeRepos()

  const first = await repos.conversations.createDirect(A, B)
  const second = await repos.conversations.createDirect(A, B)
  const reversed = await repos.conversations.createDirect(B, A)

  assert.equal(first.id, second.id)
  assert.equal(first.id, reversed.id, '排序后拼 directKey，顺序不影响结果')
  assert.equal(first.type, 'direct')
  assert.equal(first.lastSeq, 0, '新会话尚未分配任何 seq')
  assert.ok(first.createdAt instanceof Date)
})

test('createDirect 建立的双向成员关系可查', async () => {
  const { repos, conversation } = await seedDirect()

  assert.equal(await repos.conversations.isMember(conversation.id, A), true)
  assert.equal(await repos.conversations.isMember(conversation.id, B), true)
  assert.equal(await repos.conversations.isMember(conversation.id, C), false)
  assert.deepEqual(
    (await repos.conversations.memberIds(conversation.id)).sort(),
    [A, B].sort()
  )
  assert.equal(await repos.conversations.findById(conversation.id).then((row) => row?.id), conversation.id)
  assert.equal(await repos.conversations.findById('不存在的会话'), null)
})

test('append 三次产生 seq 1,2,3，并推进会话 lastSeq', async () => {
  const { repos, conversation } = await seedDirect()

  const results = []
  for (let i = 0; i < 3; i += 1) {
    results.push(
      await repos.messages.append({
        conversationId: conversation.id,
        senderId: A,
        clientMsgId: `m-${i}`,
        type: 'text',
        content: { text: `第 ${i} 条` }
      })
    )
  }

  assert.deepEqual(
    results.map((item) => item.message.seq),
    [1, 2, 3]
  )
  assert.deepEqual(
    results.map((item) => item.duplicate),
    [false, false, false]
  )
  assert.equal((await repos.conversations.findById(conversation.id))?.lastSeq, 3)
})

test('append 用同一个 clientMsgId 重发返回同一条消息，不消耗 seq', async () => {
  const { repos, conversation } = await seedDirect()
  const input = {
    conversationId: conversation.id,
    senderId: A,
    clientMsgId: 'client-msg-1',
    type: 'text',
    content: { text: '只应存在一条' }
  }

  const first = await repos.messages.append(input)
  const again = await repos.messages.append(input)

  assert.equal(again.duplicate, true)
  assert.equal(again.message.id, first.message.id, 'id 不变')
  assert.equal(again.message.seq, first.message.seq, 'seq 不变')
  assert.equal((await repos.conversations.findById(conversation.id))?.lastSeq, 1, '重复发送不能推进 lastSeq')
  assert.equal((await repos.messages.list({ conversationId: conversation.id, limit: 10 })).length, 1)
})

test('并发 append 20 条，seq 恰好是 1..20 且无重复', async () => {
  const { repos, conversation } = await seedDirect()

  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      repos.messages.append({
        conversationId: conversation.id,
        senderId: i % 2 === 0 ? A : B,
        clientMsgId: `concurrent-${i}`,
        type: 'text',
        content: { text: `并发 ${i}` }
      })
    )
  )

  const seqs = results.map((item) => item.message.seq).sort((x, y) => x - y)
  assert.deepEqual(
    seqs,
    Array.from({ length: 20 }, (_, i) => i + 1),
    'seq 必须连续且不重复'
  )
  assert.equal(new Set(results.map((item) => item.message.id)).size, 20)
  assert.equal((await repos.conversations.findById(conversation.id))?.lastSeq, 20)
})

test('并发 append 同一个 clientMsgId 只落一条消息', async () => {
  const { repos, conversation } = await seedDirect()
  const input = {
    conversationId: conversation.id,
    senderId: A,
    clientMsgId: 'same-client-msg',
    type: 'text',
    content: { text: '并发重发' }
  }

  const results = await Promise.all(
    Array.from({ length: 5 }, () => repos.messages.append(input))
  )

  assert.equal(
    results.filter((item) => item.duplicate === false).length,
    1,
    '只有一次真正写入'
  )
  assert.equal(new Set(results.map((item) => item.message.id)).size, 1)
  assert.equal((await repos.messages.list({ conversationId: conversation.id, limit: 10 })).length, 1)
})

test('markRead 只前进，旧 seq 不会把已读位置拉回去', async () => {
  const { repos, conversation } = await seedDirect()
  for (let i = 0; i < 3; i += 1) {
    await repos.messages.append({
      conversationId: conversation.id,
      senderId: A,
      clientMsgId: `read-${i}`,
      type: 'text',
      content: { text: `第 ${i} 条` }
    })
  }

  assert.equal(await repos.conversations.markRead(conversation.id, A, 3), 3)
  assert.equal(await repos.conversations.markRead(conversation.id, A, 1), 3, '旧值不能覆盖新值')
  assert.equal(await repos.conversations.markRead(conversation.id, A, 2), 3)
})

test('markRead 未读消息后 listForUser 的 unread 对应减少', async () => {
  const { repos, conversation } = await seedDirect()
  for (let i = 0; i < 3; i += 1) {
    await repos.messages.append({
      conversationId: conversation.id,
      senderId: A,
      clientMsgId: `unread-${i}`,
      type: 'text',
      content: { text: `第 ${i} 条` }
    })
  }

  const before = await repos.conversations.listForUser(B)
  assert.equal(before.length, 1)
  assert.equal(before[0]?.lastSeq, 3)
  assert.equal(before[0]?.lastReadSeq, 0)
  assert.equal(before[0]?.unread, 3, 'unread = lastSeq - lastReadSeq')

  await repos.conversations.markRead(conversation.id, B, 2)

  const after = await repos.conversations.listForUser(B)
  assert.equal(after[0]?.lastReadSeq, 2)
  assert.equal(after[0]?.unread, 1)
  // A 尚未读，未读数彼此独立
  assert.equal((await repos.conversations.listForUser(A))[0]?.unread, 3)
  // 非成员不该看到这个会话
  assert.deepEqual(await repos.conversations.listForUser(C), [])
})

test('list 按 seq 升序返回，且不包含 beforeSeq 本身', async () => {
  const { repos, conversation } = await seedDirect()
  for (let i = 0; i < 5; i += 1) {
    await repos.messages.append({
      conversationId: conversation.id,
      senderId: A,
      clientMsgId: `page-${i}`,
      type: 'text',
      content: { text: `第 ${i} 条` }
    })
  }

  const page = await repos.messages.list({
    conversationId: conversation.id,
    beforeSeq: 4,
    limit: 2
  })
  assert.deepEqual(
    page.map((row) => row.seq),
    [2, 3],
    '取 beforeSeq 之前最近的 limit 条，再升序返回'
  )

  const latest = await repos.messages.list({ conversationId: conversation.id, limit: 3 })
  assert.deepEqual(
    latest.map((row) => row.seq),
    [3, 4, 5],
    '不传 beforeSeq 时取最近 limit 条，同样升序'
  )

  assert.deepEqual(
    await repos.messages.list({ conversationId: '不存在的会话', limit: 10 }),
    []
  )
})

test('findLast 返回 seq 最大的消息，空会话返回 null', async () => {
  const { repos, conversation } = await seedDirect()
  assert.equal(await repos.messages.findLast(conversation.id), null)

  await repos.messages.append({
    conversationId: conversation.id,
    senderId: A,
    clientMsgId: 'last-1',
    type: 'text',
    content: { text: '一' }
  })
  await repos.messages.append({
    conversationId: conversation.id,
    senderId: B,
    clientMsgId: 'last-2',
    type: 'text',
    content: { text: '二' }
  })

  assert.equal((await repos.messages.findLast(conversation.id))?.seq, 2)
  assert.equal((await repos.messages.findLast('不存在的会话')), null)
})

test('消息 content 原样保存，类型字段不被改动', async () => {
  const { repos, conversation } = await seedDirect()
  const content = { text: '原文', extra: ['a', 'b'] }
  const { message } = await repos.messages.append({
    conversationId: conversation.id,
    senderId: A,
    clientMsgId: 'content-1',
    type: 'text',
    content
  })

  assert.deepEqual(message.content, content)
  assert.equal(message.type, 'text')
  assert.equal(message.senderId, A)
  assert.equal(message.conversationId, conversation.id)
  assert.ok(message.createdAt instanceof Date)
})

/** 造一条「刚上传、未绑定消息」的附件；objectKey 用传入的 key 保证唯一 */
function uploadAttachment(
  repos: Repos,
  uploaderId: string,
  key: string,
  kind: AttachmentKind = 'image'
): Promise<AttachmentRow> {
  return repos.attachments.create({
    messageId: null,
    uploaderId,
    kind,
    objectKey: `test/${key}`,
    name: `${key}.bin`,
    size: 1024,
    mime: kind === 'image' ? 'image/png' : 'application/octet-stream',
    width: null,
    height: null,
    duration: null
  })
}

test('appendWithAttachment 落消息与绑附件在同一笔里：返回非空 attachment，lastSeq 只涨 1', async () => {
  const { repos, conversation } = await seedDirect()
  const attachment = await uploadAttachment(repos, A, 'atomic-ok')

  const result = await repos.messages.appendWithAttachment({
    conversationId: conversation.id,
    senderId: A,
    clientMsgId: 'atomic-ok',
    type: 'image',
    content: { text: '' },
    attachmentId: attachment.id
  })

  assert.equal(result.duplicate, false)
  assert.equal(result.message.seq, 1)
  assert.equal(result.attachment?.id, attachment.id, '必须返回绑定后的附件')
  assert.equal(result.attachment?.messageId, result.message.id)
  assert.equal(
    (await repos.attachments.findById(attachment.id))?.messageId,
    result.message.id,
    '附件要真的绑到这条消息上'
  )
  assert.equal((await repos.conversations.findById(conversation.id))?.lastSeq, 1)
  assert.equal((await repos.messages.list({ conversationId: conversation.id, limit: 10 })).length, 1)
})

test('appendWithAttachment 绑定失败整笔回滚：消息不落库、lastSeq 不涨，同一 clientMsgId 重试可成功', async () => {
  const { repos, conversation } = await seedDirect()
  // B 的附件：A 不能绑
  const others = await uploadAttachment(repos, B, 'atomic-others')

  await assert.rejects(
    () =>
      repos.messages.appendWithAttachment({
        conversationId: conversation.id,
        senderId: A,
        clientMsgId: 'atomic-retry',
        type: 'image',
        content: { text: '' },
        attachmentId: others.id
      }),
    (error: unknown) => {
      assert.ok(error instanceof AttachmentBindError, `应抛 AttachmentBindError，实际是 ${String(error)}`)
      return true
    }
  )

  assert.deepEqual(
    await repos.messages.list({ conversationId: conversation.id, limit: 10 }),
    [],
    '绑定失败不能留下半截消息'
  )
  assert.equal(
    (await repos.conversations.findById(conversation.id))?.lastSeq,
    0,
    '绑定失败不能消耗 seq（否则会话会凭空多一条未读）'
  )
  assert.equal((await repos.attachments.findById(others.id))?.messageId, null)

  // 唯一键行已随事务回滚：同一个 clientMsgId 换成自己的附件可以正常发出
  const mine = await uploadAttachment(repos, A, 'atomic-mine')
  const retried = await repos.messages.appendWithAttachment({
    conversationId: conversation.id,
    senderId: A,
    clientMsgId: 'atomic-retry',
    type: 'image',
    content: { text: '' },
    attachmentId: mine.id
  })

  assert.equal(retried.duplicate, false, '失败那笔不能占住幂等键')
  assert.equal(retried.message.seq, 1)
  assert.equal(retried.attachment?.id, mine.id)
  assert.equal((await repos.attachments.findById(mine.id))?.messageId, retried.message.id)
})

test('appendWithAttachment 附件已被别的消息绑定时同样整笔回滚', async () => {
  const { repos, conversation } = await seedDirect()
  const bound = await uploadAttachment(repos, A, 'atomic-bound')
  await repos.attachments.attachToMessage([bound.id], 'old-message', A)

  await assert.rejects(
    () =>
      repos.messages.appendWithAttachment({
        conversationId: conversation.id,
        senderId: A,
        clientMsgId: 'atomic-bound',
        type: 'image',
        content: { text: '' },
        attachmentId: bound.id
      }),
    (error: unknown) => error instanceof AttachmentBindError
  )

  assert.deepEqual(await repos.messages.list({ conversationId: conversation.id, limit: 10 }), [])
  assert.equal((await repos.conversations.findById(conversation.id))?.lastSeq, 0)
  assert.equal((await repos.attachments.findById(bound.id))?.messageId, 'old-message', '原绑定不变')
})

test('appendWithAttachment 幂等重发：duplicate=true、同一条消息、附件不重复绑定', async () => {
  const { repos, conversation } = await seedDirect()
  const attachment = await uploadAttachment(repos, A, 'atomic-dup')
  const other = await uploadAttachment(repos, A, 'atomic-dup-other')
  const input = {
    conversationId: conversation.id,
    senderId: A,
    clientMsgId: 'atomic-dup',
    type: 'image',
    content: { text: '' },
    attachmentId: attachment.id
  }

  const first = await repos.messages.appendWithAttachment(input)
  const again = await repos.messages.appendWithAttachment(input)
  // 即使重发时带的是另一条附件，也只读不重绑
  const withOther = await repos.messages.appendWithAttachment({ ...input, attachmentId: other.id })

  assert.equal(again.duplicate, true)
  assert.equal(again.message.id, first.message.id, '重发返回同一条消息')
  assert.equal(again.message.seq, first.message.seq, '重发不消耗 seq')
  assert.equal(again.attachment?.id, attachment.id, '重发返回已有消息上的附件')
  assert.equal(withOther.duplicate, true)
  assert.equal(withOther.attachment?.id, attachment.id, '不能把新附件绑到已有消息上')
  assert.equal((await repos.attachments.findById(other.id))?.messageId, null, '新附件保持未绑定')
  assert.equal(
    (await repos.attachments.listByMessage(first.message.id)).length,
    1,
    '一条消息只应有一个附件'
  )
  assert.equal((await repos.conversations.findById(conversation.id))?.lastSeq, 1)
})
