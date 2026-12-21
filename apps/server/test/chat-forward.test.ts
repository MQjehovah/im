import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFakeRepos } from './fakes.ts'
import { ChatError } from '../src/chat/errors.ts'
import {
  CHAT_RECORD_TITLE,
  listMessages,
  recallMessage,
  sendMessage,
  validateCard,
  type MessageContent
} from '../src/chat/messages.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'

// 转发（单条 + 合并）的业务层测试：只跑内存 fake，不连数据库。
//
// 最关键的一条：转发是「内容快照」，不是引用。被转发方只能看到复制过去的正文与
// 「来自 XX 的转发」两个名字，拿不到原消息 id / 原会话 id，因此不可能顺着转发跳回原消息。
// 附件消息另外复制一条附件行（共享 objectKey）绑到新消息，原行与原会话鉴权不受影响。

async function seedUser(
  repos: Repos,
  ssoSub: string,
  name: string,
  dept: string
): Promise<UserRow> {
  return repos.users.upsertBySsoSub({
    ssoSub,
    name,
    dept,
    status: 'active',
    isAdmin: false
  })
}

/** 源群（甲、丙）+ 目标群（甲、乙）：甲把源群里的消息转发到目标群 */
async function seedConversations() {
  const repos = createFakeRepos()
  const a = await seedUser(repos, 'A001', '员工甲', '研发部')
  const b = await seedUser(repos, 'B002', '员工乙', '产品部')
  const c = await seedUser(repos, 'C003', '员工丙', '运营部')

  const source = await repos.groups.createGroup({
    ownerId: a.id,
    name: '对账项目组',
    memberIds: [c.id]
  })
  const target = await repos.groups.createGroup({
    ownerId: a.id,
    name: '财务同步群',
    memberIds: [b.id]
  })
  return { repos, a, b, c, source, target }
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

/** 转发一条文字消息；target 与来源都由调用方给出 */
async function forwardText(
  repos: Repos,
  params: {
    targetConversationId: string
    senderId: string
    text: string
    conversationName: string
    senderName: string
    clientMsgId: string
  }
) {
  return sendMessage(repos, {
    conversationId: params.targetConversationId,
    userId: params.senderId,
    clientMsgId: params.clientMsgId,
    text: params.text,
    forwardFrom: {
      conversationName: params.conversationName,
      senderName: params.senderName
    }
  })
}

test('单条转发：正文快照与来源名字落库，且不保留原消息 id', async () => {
  const { repos, a, source, target } = await seedConversations()
  const original = await sendMessage(repos, {
    conversationId: source.id,
    userId: a.id,
    clientMsgId: 'source-1',
    text: '今天的对账结果：全部通过'
  })

  const forwarded = await forwardText(repos, {
    targetConversationId: target.id,
    senderId: a.id,
    text: '今天的对账结果：全部通过',
    conversationName: '对账项目组',
    senderName: '员工甲',
    clientMsgId: 'forward-1'
  })

  const content = forwarded.message.content as MessageContent
  assert.equal(content.text, '今天的对账结果：全部通过', '正文逐字复制')
  assert.deepEqual(content.forwardFrom, {
    conversationName: '对账项目组',
    senderName: '员工甲'
  })

  // 只保留两个展示用的名字，不允许出现任何可跳回原消息的定位字段
  assert.deepEqual(Object.keys(content.forwardFrom ?? {}).sort(), [
    'conversationName',
    'senderName'
  ])
  assert.equal('messageId' in (content.forwardFrom ?? {}), false)
  assert.equal(JSON.stringify(forwarded.message).includes(original.message.id), false)
  assert.equal(JSON.stringify(forwarded.message).includes(source.id), false)
})

test('转发到别的会话后，接收方拉到的消息里没有原会话标识', async () => {
  const { repos, a, b, source, target } = await seedConversations()
  await sendMessage(repos, {
    conversationId: source.id,
    userId: a.id,
    clientMsgId: 'source-2',
    text: '只给项目组看的结论'
  })

  await forwardText(repos, {
    targetConversationId: target.id,
    senderId: a.id,
    text: '只给项目组看的结论',
    conversationName: '对账项目组',
    senderName: '员工甲',
    clientMsgId: 'forward-2'
  })

  const visible = await listMessages(repos, {
    conversationId: target.id,
    userId: b.id,
    limit: 30
  })
  const forwarded = visible[visible.length - 1]
  assert.ok(forwarded !== undefined)

  const content = forwarded.content as MessageContent
  assert.equal(content.text, '只给项目组看的结论')
  // 只有名字是字符串；原会话 id 与源消息 id 都不得出现在接收方能拿到的任何字段里
  assert.deepEqual(content.forwardFrom, {
    conversationName: '对账项目组',
    senderName: '员工甲'
  })
  assert.equal('replyTo' in content, false)
  assert.equal(JSON.stringify(forwarded).includes(source.id), false)
})

test('合并转发：聊天记录卡片最多 20 条，第 21 条被拒', async () => {
  const { repos, a, target } = await seedConversations()

  const field = (index: number) => ({ label: `员工甲 14:${String(index).padStart(2, '0')}`, value: `第 ${index} 条` })
  const twentyFields = Array.from({ length: 20 }, (_, index) => field(index))

  const sent = await sendMessage(repos, {
    conversationId: target.id,
    userId: a.id,
    clientMsgId: 'record-20',
    type: 'card',
    card: { title: CHAT_RECORD_TITLE, fields: twentyFields }
  })
  const card = (sent.message.content as MessageContent).card
  assert.ok(card !== undefined)
  assert.equal(card.title, '聊天记录')
  assert.equal(card.fields?.length, 20)
  assert.deepEqual(card.fields?.[0], { label: '员工甲 14:00', value: '第 0 条' })

  const tooMany = await expectChatError(
    () =>
      sendMessage(repos, {
        conversationId: target.id,
        userId: a.id,
        clientMsgId: 'record-21',
        type: 'card',
        card: { title: CHAT_RECORD_TITLE, fields: Array.from({ length: 21 }, (_, i) => field(i)) }
      }),
    400
  )
  assert.ok(tooMany.message.includes('20'), `原因应说明 20 条上限：${tooMany.message}`)

  // 普通业务卡片仍然是 8 条上限，不被「聊天记录」的放宽影响
  const businessCard = validateCard({
    title: '对账提醒',
    fields: Array.from({ length: 9 }, () => ({ label: '金额', value: '¥1' }))
  })
  assert.equal(businessCard.ok, false)
  if (!businessCard.ok) assert.ok(businessCard.reason.includes('8'))
})

test('撤回原消息后，转发副本仍完整可读', async () => {
  const { repos, a, b, source, target } = await seedConversations()
  const original = await sendMessage(repos, {
    conversationId: source.id,
    userId: a.id,
    clientMsgId: 'source-3',
    text: '明天十点评审'
  })

  await forwardText(repos, {
    targetConversationId: target.id,
    senderId: a.id,
    text: '明天十点评审',
    conversationName: '对账项目组',
    senderName: '员工甲',
    clientMsgId: 'forward-3'
  })

  // 原消息在 5 分钟内撤回
  await recallMessage(repos, {
    conversationId: source.id,
    messageId: original.message.id,
    userId: a.id
  })

  const targetView = await listMessages(repos, {
    conversationId: target.id,
    userId: b.id,
    limit: 30
  })
  const copy = targetView[targetView.length - 1]
  assert.ok(copy !== undefined)
  assert.equal(copy.revokedAt, null, '副本是独立消息，不受原消息撤回影响')
  assert.equal((copy.content as MessageContent).text, '明天十点评审')
  assert.deepEqual((copy.content as MessageContent).forwardFrom, {
    conversationName: '对账项目组',
    senderName: '员工甲'
  })

  // 源会话里原消息已经变成撤回占位（正文清空）
  const sourceView = await listMessages(repos, {
    conversationId: source.id,
    userId: a.id,
    limit: 30
  })
  const recalled = sourceView.find((item) => item.id === original.message.id)
  assert.ok(recalled !== undefined)
  assert.notEqual(recalled.revokedAt, null)
  assert.equal((recalled.content as MessageContent).text, '')
})

// 附件转发的业务层用例：对象不复制，新建一条附件行（uploaderId=转发者）绑到新消息。
// 下载鉴权、撤回与孤儿清理在 test/forward-attachments.test.ts 用路由 + 假对象存储覆盖。

async function seedImage(
  repos: Repos,
  params: { conversationId: string; uploaderId: string; clientMsgId: string; objectKey: string }
) {
  const attachment = await repos.attachments.create({
    messageId: null,
    uploaderId: params.uploaderId,
    kind: 'image',
    objectKey: params.objectKey,
    name: '截图.png',
    size: 1024,
    mime: 'image/png',
    width: 800,
    height: 600,
    duration: null
  })
  const sent = await sendMessage(repos, {
    conversationId: params.conversationId,
    userId: params.uploaderId,
    clientMsgId: params.clientMsgId,
    type: 'image',
    attachmentId: attachment.id
  })
  return { attachment, message: sent.message }
}

test('附件转发：新建一条附件行共享 objectKey，原行与其绑定完全不动', async () => {
  const { repos, a, source, target } = await seedConversations()
  const original = await seedImage(repos, {
    conversationId: source.id,
    uploaderId: a.id,
    clientMsgId: 'source-image',
    objectKey: '2026/12/shared-image'
  })

  const forwarded = await sendMessage(repos, {
    conversationId: target.id,
    userId: a.id,
    clientMsgId: 'forward-image',
    type: 'image',
    forwardAttachmentId: original.attachment.id,
    forwardFrom: { conversationName: '对账项目组', senderName: '员工甲' }
  })

  const copy = forwarded.message.attachment
  assert.ok(copy !== null && copy !== undefined)
  assert.notEqual(copy.id, original.attachment.id, '副本必须是新行，不能复用原行')
  assert.equal(copy.objectKey, original.attachment.objectKey, '存储对象不复制，共享 objectKey')
  assert.equal(copy.messageId, forwarded.message.id, '副本绑定到新消息')
  assert.equal(copy.uploaderId, a.id, '上传者记转发者')
  assert.equal(copy.kind, 'image')
  assert.equal(copy.name, '截图.png')
  assert.equal(copy.width, 800)

  // content 与普通附件消息一致：用 attachmentId 指向**副本**
  const content = forwarded.message.content as MessageContent
  assert.equal(content.attachmentId, copy.id)
  assert.deepEqual(content.forwardFrom, {
    conversationName: '对账项目组',
    senderName: '员工甲'
  })

  // 原附件行仍属于原消息、上传者仍是原发送者（下载鉴权不能被副本改写）
  const stillOriginal = await repos.attachments.findById(original.attachment.id)
  assert.ok(stillOriginal)
  assert.equal(stillOriginal.messageId, original.message.id)
  assert.equal(stillOriginal.uploaderId, a.id)
})

test('附件转发：非原会话成员一律 404，不创建副本行', async () => {
  const { repos, a, b, source, target } = await seedConversations()
  const original = await seedImage(repos, {
    conversationId: source.id,
    uploaderId: a.id,
    clientMsgId: 'source-image-2',
    objectKey: '2026/12/private-image'
  })

  // B 是目标群成员，但不在源群：看不到原消息，也就不能转发它的附件
  await expectChatError(
    () =>
      sendMessage(repos, {
        conversationId: target.id,
        userId: b.id,
        clientMsgId: 'forward-by-outsider',
        type: 'image',
        forwardAttachmentId: original.attachment.id,
        forwardFrom: { conversationName: '对账项目组', senderName: '员工甲' }
      }),
    404
  )

  // 目标会话没有新消息，也没有多出附件行
  const targetRows = await listMessages(repos, {
    conversationId: target.id,
    userId: b.id,
    limit: 30
  })
  assert.deepEqual(targetRows, [])
  assert.equal(
    (await repos.attachments.findById(original.attachment.id))?.messageId,
    original.message.id
  )
})

test('附件转发：原消息撤回后不可再转发（404）', async () => {
  const { repos, a, source, target } = await seedConversations()
  const original = await seedImage(repos, {
    conversationId: source.id,
    uploaderId: a.id,
    clientMsgId: 'source-image-3',
    objectKey: '2026/12/revoked-image'
  })
  await recallMessage(repos, {
    conversationId: source.id,
    messageId: original.message.id,
    userId: a.id
  })

  await expectChatError(
    () =>
      sendMessage(repos, {
        conversationId: target.id,
        userId: a.id,
        clientMsgId: 'forward-revoked',
        type: 'image',
        forwardAttachmentId: original.attachment.id,
        forwardFrom: { conversationName: '对账项目组', senderName: '员工甲' }
      }),
    404
  )
})
