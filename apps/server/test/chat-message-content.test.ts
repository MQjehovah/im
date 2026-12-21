import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFakeRepos } from './fakes.ts'
import { openDirect } from '../src/chat/conversations.ts'
import { ChatError } from '../src/chat/errors.ts'
import {
  filterMentions,
  parseMentions,
  sendMessage,
  truncatePreview,
  validateCard,
  type MessageContent
} from '../src/chat/messages.ts'

// content 扩展（mentions / replyTo / forwardFrom / card）的纯函数与业务层测试。
// 只跑内存 fake，不连数据库：重点验证「可疑内容静默剔除而不是让发送失败」，
// 以及卡片的硬性上限会明确返回 400。

/** 造三个在职用户 + 记录日志的 spy */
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

  const logs: Array<{ detail: Record<string, unknown>; message: string }> = []
  const log = (detail: Record<string, unknown>, message: string): void => {
    logs.push({ detail, message })
  }
  return { repos, a, b, c, logs, log }
}

/** 断言函数抛出指定 HTTP 状态的 ChatError */
async function expectChatError(fn: () => Promise<unknown>, status: number): Promise<void> {
  await assert.rejects(fn, (error: unknown) => {
    assert.ok(error instanceof ChatError, `应抛 ChatError，实际是 ${String(error)}`)
    assert.equal(error.status, status)
    return true
  })
}

test('filterMentions：只保留本会话成员，按首次出现顺序去重', () => {
  assert.deepEqual(filterMentions(['b', 'x', 'a', 'b', ''], ['a', 'b']), ['b', 'a'])
  assert.deepEqual(filterMentions([], ['a']), [])
  assert.deepEqual(filterMentions(undefined, ['a']), [])
  // 运行时可能混进非字符串：安静丢弃，不抛错
  assert.deepEqual(filterMentions(['a', 42, null, 'a'], ['a']), ['a'])
})

test('parseMentions：本期是占位，不从正文解析', () => {
  assert.deepEqual(parseMentions('@员工乙 看一下', ['user-b']), [])
  assert.deepEqual(parseMentions('', []), [])
})

test('truncatePreview：按字符截断，超出补省略号', () => {
  assert.equal(truncatePreview('短文本', 60), '短文本')
  assert.equal(truncatePreview('a'.repeat(60), 60), 'a'.repeat(60), '正好等于上限不截')
  assert.equal(truncatePreview('a'.repeat(61), 60), `${'a'.repeat(60)}…`)
  // 代理对按一个字算：不能把 emoji 劈成半个
  assert.equal(truncatePreview('😀'.repeat(61), 60), `${'😀'.repeat(60)}…`)
  assert.equal(truncatePreview('abc', 0), '')
  assert.equal(truncatePreview('abc', Number.NaN), '')
})

test('validateCard：合法卡片通过，并丢弃未知字段', () => {
  const result = validateCard({
    title: '  对账提醒  ',
    text: '请核对本月账单',
    fields: [{ label: '金额', value: '¥1,200' }],
    actions: [{ id: 'view', label: '查看', kind: 'url', url: 'https://biz.example.com/1' }],
    // 业务系统多塞的字段不能原样进 jsonb
    extra: '不该保留'
  })

  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.card, {
    title: '对账提醒',
    text: '请核对本月账单',
    fields: [{ label: '金额', value: '¥1,200' }],
    actions: [{ id: 'view', label: '查看', kind: 'url', url: 'https://biz.example.com/1' }]
  })
  assert.deepEqual(validateCard({ title: '只有标题' }), {
    ok: true,
    card: { title: '只有标题' }
  })
})

test('validateCard：标题、字段与动作的上限一律拒绝并给出中文原因', () => {
  const cases: Array<{ card: unknown; keyword: string }> = [
    { card: null, keyword: '对象' },
    { card: { title: '   ' }, keyword: '标题' },
    { card: { title: '标'.repeat(201) }, keyword: '200' },
    { card: { title: 't', fields: '不是数组' }, keyword: '数组' },
    {
      card: { title: 't', fields: Array.from({ length: 9 }, () => ({ label: 'l', value: 'v' })) },
      keyword: '8'
    },
    { card: { title: 't', fields: [{ label: '标'.repeat(21), value: 'v' }] }, keyword: '20' },
    { card: { title: 't', fields: [{ label: 'l', value: '值'.repeat(201) }] }, keyword: '200' },
    {
      card: {
        title: 't',
        actions: Array.from({ length: 4 }, (_, index) => ({
          id: `a${index}`,
          label: 'l',
          kind: 'url',
          url: 'https://biz.example.com'
        }))
      },
      keyword: '3'
    },
    {
      card: { title: 't', actions: [{ id: 'a', label: '', kind: 'url', url: 'https://e.com' }] },
      keyword: '动作'
    }
  ]

  for (const { card, keyword } of cases) {
    const result = validateCard(card)
    assert.equal(result.ok, false, `应拒绝：${JSON.stringify(card)?.slice(0, 80)}`)
    if (result.ok) continue
    assert.ok(result.reason.includes(keyword), `原因应包含「${keyword}」：${result.reason}`)
  }
})

test('mentions：非成员被静默剔除并记日志，消息照常发出', async () => {
  const { repos, a, b, c, logs, log } = await seedUsers()
  const conversation = await repos.groups.createGroup({
    ownerId: a.id,
    name: '项目组',
    memberIds: [b.id]
  })

  const { message } = await sendMessage(repos, {
    conversationId: conversation.id,
    userId: a.id,
    clientMsgId: 'mention-1',
    type: 'text',
    text: '请 @员工乙 确认',
    mentions: [b.id, c.id, b.id],
    log
  })

  const content = message.content as MessageContent
  assert.deepEqual(content.mentions, [b.id], '非成员剔除、重复去重')
  assert.equal(content.text, '请 @员工乙 确认')
  assert.equal(logs.length, 1)
  assert.deepEqual(logs[0]?.detail.droppedMentions, [c.id])
  assert.match(logs[0]?.message ?? '', /@/)
})

test('replyTo：seq 与 senderName 以原消息为准，preview 截断到 60 字', async () => {
  const { repos, a, b } = await seedUsers()
  const conversation = await openDirect(repos, a.id, b.id)
  const first = await sendMessage(repos, {
    conversationId: conversation.id,
    userId: a.id,
    clientMsgId: 'origin-1',
    type: 'text',
    text: '这是一条被引用的原文'
  })

  const reply = await sendMessage(repos, {
    conversationId: conversation.id,
    userId: b.id,
    clientMsgId: 'reply-1',
    type: 'text',
    text: '收到',
    replyTo: {
      messageId: first.message.id,
      // 客户端伪造的 seq / 发送者全部不采信
      seq: 999,
      senderName: '伪造的人',
      preview: '引'.repeat(80)
    }
  })

  const content = reply.message.content as MessageContent
  assert.equal(content.replyTo?.messageId, first.message.id)
  assert.equal(content.replyTo?.seq, first.message.seq)
  assert.equal(content.replyTo?.senderName, '员工甲')
  assert.equal(content.replyTo?.preview, `${'引'.repeat(60)}…`)
})

test('replyTo：跨会话引用整段剔除，不报错也不泄露原文', async () => {
  const { repos, a, b, c } = await seedUsers()
  const ab = await openDirect(repos, a.id, b.id)
  const ac = await openDirect(repos, a.id, c.id)
  const inAb = await sendMessage(repos, {
    conversationId: ab.id,
    userId: a.id,
    clientMsgId: 'ab-origin',
    type: 'text',
    text: '乙才看得到这句'
  })

  const sent = await sendMessage(repos, {
    conversationId: ac.id,
    userId: a.id,
    clientMsgId: 'ac-reply',
    type: 'text',
    text: '想引用另一边的消息',
    replyTo: { messageId: inAb.message.id, seq: 1, senderName: '员工甲', preview: '乙才看得到这句' }
  })

  const content = sent.message.content as MessageContent
  assert.equal(content.replyTo, undefined, '跨会话引用必须整段剔除')
  assert.equal(content.text, '想引用另一边的消息', '消息本身照常发出')
})

test('forwardFrom：合法快照保存，空值整段丢弃', async () => {
  const { repos, a, b } = await seedUsers()
  const conversation = await openDirect(repos, a.id, b.id)

  const forwarded = await sendMessage(repos, {
    conversationId: conversation.id,
    userId: a.id,
    clientMsgId: 'forward-1',
    type: 'text',
    text: '转给你看',
    forwardFrom: { conversationName: ' 项目组 ', senderName: ' 员工丙 ' }
  })
  assert.deepEqual((forwarded.message.content as MessageContent).forwardFrom, {
    conversationName: '项目组',
    senderName: '员工丙'
  })

  const empty = await sendMessage(repos, {
    conversationId: conversation.id,
    userId: a.id,
    clientMsgId: 'forward-2',
    type: 'text',
    text: '没有来源',
    forwardFrom: { conversationName: '', senderName: '员工丙' }
  })
  assert.equal((empty.message.content as MessageContent).forwardFrom, undefined)
})

test('type=card：必须有卡片，合法卡片落库', async () => {
  const { repos, a, b } = await seedUsers()
  const conversation = await openDirect(repos, a.id, b.id)

  await expectChatError(
    () =>
      sendMessage(repos, {
        conversationId: conversation.id,
        userId: a.id,
        clientMsgId: 'card-missing',
        type: 'card',
        text: '没有 card 字段'
      }),
    400
  )
  assert.deepEqual(await repos.messages.list({ conversationId: conversation.id, limit: 10 }), [])

  const sent = await sendMessage(repos, {
    conversationId: conversation.id,
    userId: a.id,
    clientMsgId: 'card-ok',
    type: 'card',
    card: {
      title: '审批通过',
      text: '报销单已通过',
      fields: [{ label: '金额', value: '¥200' }],
      actions: [{ id: 'detail', label: '查看详情', kind: 'url', url: 'https://biz.example.com/1' }]
    }
  })

  assert.equal(sent.message.type, 'card')
  assert.deepEqual((sent.message.content as MessageContent).card, {
    title: '审批通过',
    text: '报销单已通过',
    fields: [{ label: '金额', value: '¥200' }],
    actions: [{ id: 'detail', label: '查看详情', kind: 'url', url: 'https://biz.example.com/1' }]
  })
})

test('type=card：字段超限返回 400，不落库', async () => {
  const { repos, a, b } = await seedUsers()
  const conversation = await openDirect(repos, a.id, b.id)

  await expectChatError(
    () =>
      sendMessage(repos, {
        conversationId: conversation.id,
        userId: a.id,
        clientMsgId: 'card-too-many-fields',
        type: 'card',
        card: {
          title: '字段太多',
          fields: Array.from({ length: 9 }, () => ({ label: 'l', value: 'v' }))
        }
      }),
    400
  )
  assert.deepEqual(await repos.messages.list({ conversationId: conversation.id, limit: 10 }), [])
})
