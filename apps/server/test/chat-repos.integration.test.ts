import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { PrismaClient } from '@prisma/client'
import { AttachmentBindError } from '../src/repos/errors.ts'
import { createPrismaRepos } from '../src/repos/prisma.ts'
import type { Repos } from '../src/repos/types.ts'

// Prisma 聊天仓储的**真实数据库**集成测试。
// 单测里的 fake 用 Promise 链模拟 append、用内存比较实现 markRead，
// 恰恰绕开了 Prisma 实现里最容易写错的三处：并发取号的行锁、P2002 回滚、
// createDirect 的 directKey 竞态。这里连真库，验证这些语义确实成立。
//
// 未设置 TEST_DATABASE_URL 时整个文件跳过（CI/本地无库也能跑完整单测）：
//   PowerShell: $env:TEST_DATABASE_URL = "<DATABASE_URL 的值>"; pnpm --filter @im/server test
// 跑之前先 `prisma migrate deploy` 确保表结构最新。
// 测试数据按固定前缀清理，不会触碰开发库里的真实用户与会话。

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL

/** 本文件造出的所有 userId 都带这个前缀，清理时只删前缀命中的数据 */
const TEST_PREFIX = 'it-chat-repos-'

if (TEST_DATABASE_URL === undefined) {
  test('Prisma 聊天仓储集成测试（未设置 TEST_DATABASE_URL，整文件跳过）', { skip: true }, () => {})
} else {
  const prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } })
  const repos: Repos = createPrismaRepos(prisma)

  /**
   * 清理本文件造出的数据。
   * ConversationMember.userId 没有外键，按前缀找到会话后删除会话即可级联删成员与消息；
   * 再按 directKey 前缀兜底删一次，最后清掉可能存在的同名测试用户。
   */
  async function cleanup(): Promise<void> {
    // 附件外键是 Restrict：必须先删本文件造的附件行（按 objectKey 前缀识别），再删会话
    await prisma.attachment.deleteMany({ where: { objectKey: { startsWith: TEST_PREFIX } } })
    // 收藏表对外键无依赖（快照可独立存在），按测试前缀单独清理
    await prisma.favorite.deleteMany({ where: { userId: { startsWith: TEST_PREFIX } } })
    const conversations = await prisma.conversation.findMany({
      where: { members: { some: { userId: { startsWith: TEST_PREFIX } } } },
      select: { id: true }
    })
    if (conversations.length > 0) {
      await prisma.conversation.deleteMany({
        where: { id: { in: conversations.map((row) => row.id) } }
      })
    }
    await prisma.conversation.deleteMany({ where: { directKey: { startsWith: TEST_PREFIX } } })
    await prisma.user.deleteMany({ where: { ssoSub: { startsWith: TEST_PREFIX } } })
  }

  before(cleanup)
  after(async () => {
    await cleanup()
    await prisma.$disconnect()
  })

  test('并发 append 20 条：seq 恰好是 1..20，无重复，lastSeq 同步推进', async () => {
    const a = `${TEST_PREFIX}append-a`
    const b = `${TEST_PREFIX}append-b`
    const conversation = await repos.conversations.createDirect(a, b)

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        repos.messages.append({
          conversationId: conversation.id,
          senderId: i % 2 === 0 ? a : b,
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
      '行锁取号必须让并发写入拿到连续且不重复的 seq'
    )
    assert.equal(new Set(results.map((item) => item.message.id)).size, 20, '20 条都是独立消息')
    assert.equal(results.filter((item) => item.duplicate).length, 0, '不同 clientMsgId 不应命中去重')

    const row = await repos.conversations.findById(conversation.id)
    assert.equal(row?.lastSeq, 20, 'lastSeq 必须等于已分配的最大 seq')

    const listed = await repos.messages.list({ conversationId: conversation.id, limit: 50 })
    assert.deepEqual(
      listed.map((item) => item.seq),
      Array.from({ length: 20 }, (_, i) => i + 1),
      '真实落库的消息与返回结果一致'
    )
  })

  test('并发 5 条相同 clientMsgId：只落一条，P2002 回滚不消耗 seq', async () => {
    const a = `${TEST_PREFIX}dup-a`
    const b = `${TEST_PREFIX}dup-b`
    const conversation = await repos.conversations.createDirect(a, b)
    const input = {
      conversationId: conversation.id,
      senderId: a,
      clientMsgId: 'same-client-msg',
      type: 'text',
      content: { text: '并发重发' }
    }

    const results = await Promise.all(Array.from({ length: 5 }, () => repos.messages.append(input)))

    assert.equal(
      results.filter((item) => item.duplicate === false).length,
      1,
      '只有一次真正写入'
    )
    assert.equal(new Set(results.map((item) => item.message.id)).size, 1, '五次返回同一条消息')
    assert.equal(new Set(results.map((item) => item.message.seq)).size, 1, '重复发送不分配新 seq')

    const row = await repos.conversations.findById(conversation.id)
    assert.equal(row?.lastSeq, 1, '唯一键冲突必须回滚自增，lastSeq 只涨 1')
    assert.equal(
      (await repos.messages.list({ conversationId: conversation.id, limit: 10 })).length,
      1
    )
  })

  test('并发 createDirect(a,b) 与 createDirect(b,a)：只建一个会话', async () => {
    const a = `${TEST_PREFIX}direct-a`
    const b = `${TEST_PREFIX}direct-b`

    const [forward, backward] = await Promise.all([
      repos.conversations.createDirect(a, b),
      repos.conversations.createDirect(b, a)
    ])

    assert.equal(forward.id, backward.id, 'directKey 撞车后必须重查并返回既有会话')

    const directKey = [a, b].sort().join(':')
    const count = await prisma.conversation.count({ where: { directKey } })
    assert.equal(count, 1, '数据库里这一对用户只能有一个会话')

    const members = await repos.conversations.memberIds(forward.id)
    assert.deepEqual(members.sort(), [a, b].sort(), '失败的那次创建不能留下半个会话')
  })

  test('markRead 只前进：markRead(3) 后 markRead(1) 仍是 3', async () => {
    const a = `${TEST_PREFIX}read-a`
    const b = `${TEST_PREFIX}read-b`
    const conversation = await repos.conversations.createDirect(a, b)

    assert.equal(await repos.conversations.markRead(conversation.id, a, 3), 3)
    assert.equal(
      await repos.conversations.markRead(conversation.id, a, 1),
      3,
      '旧 seq 不能把已读位置拉回去'
    )

    const row = await prisma.conversationMember.findUnique({
      where: { conversationId_userId: { conversationId: conversation.id, userId: a } }
    })
    assert.equal(row?.lastReadSeq, 3, '数据库里的值也不能被回退')
  })

  test('createGroup 落库：owner 角色正确，addMembers 写入当时的 lastSeq', async () => {
    const owner = `${TEST_PREFIX}group-owner`
    const member = `${TEST_PREFIX}group-member`
    const late = `${TEST_PREFIX}group-late`

    const conversation = await repos.groups.createGroup({
      ownerId: owner,
      name: '集成测试群',
      memberIds: [owner, member]
    })
    assert.equal(conversation.type, 'group')
    assert.equal(conversation.status, 'active')
    assert.equal(await repos.groups.roleOf(conversation.id, owner), 'owner')
    assert.equal(await repos.groups.roleOf(conversation.id, member), 'member')
    assert.deepEqual(
      (await repos.groups.listMembers(conversation.id)).map((row) => row.joinedSeq),
      [0, 0]
    )

    for (let i = 0; i < 7; i += 1) {
      await repos.messages.append({
        conversationId: conversation.id,
        senderId: owner,
        clientMsgId: `group-history-${i}`,
        type: 'text',
        content: { text: `第 ${i} 条` }
      })
    }

    assert.deepEqual(await repos.groups.addMembers(conversation.id, [late, member]), {
      added: 1,
      skipped: 1
    })

    const lateRow = await prisma.conversationMember.findUnique({
      where: { conversationId_userId: { conversationId: conversation.id, userId: late } }
    })
    assert.equal(lateRow?.joinedSeq, 7, '入群时写入的是当时的 lastSeq（7），不是 0')
    assert.equal(lateRow?.role, 'member')
  })

  test('并发 addMembers 同一批人：只插一次，joinedSeq 全为当前 lastSeq', async () => {
    const owner = `${TEST_PREFIX}race-owner`
    const conversation = await repos.groups.createGroup({
      ownerId: owner,
      name: '并发入群',
      memberIds: []
    })
    for (let i = 0; i < 3; i += 1) {
      await repos.messages.append({
        conversationId: conversation.id,
        senderId: owner,
        clientMsgId: `race-history-${i}`,
        type: 'text',
        content: { text: `第 ${i} 条` }
      })
    }

    const newcomers = [`${TEST_PREFIX}race-a`, `${TEST_PREFIX}race-b`]
    const results = await Promise.all(
      Array.from({ length: 5 }, () => repos.groups.addMembers(conversation.id, newcomers))
    )

    assert.equal(
      results.reduce((sum, item) => sum + item.added, 0),
      2,
      '并发重复拉人，真正插入的只有两人'
    )
    const members = await repos.groups.listMembers(conversation.id)
    assert.equal(members.length, 3, '不能重复插行')
    for (const row of members) {
      if (row.userId === owner) continue
      assert.equal(row.joinedSeq, 3, '并发入群也必须写入当时的 lastSeq')
    }
  })

  /** 造一条「刚上传、未绑定消息」的附件；objectKey 带测试前缀，便于清理 */
  function newAttachment(uploaderId: string, kind: 'image' | 'voice' = 'image') {
    return repos.attachments.create({
      messageId: null,
      uploaderId,
      kind,
      objectKey: `${TEST_PREFIX}obj-${randomUUID()}`,
      name: '集成.png',
      size: 128,
      mime: kind === 'image' ? 'image/png' : 'audio/webm',
      width: null,
      height: null,
      duration: null
    })
  }

  test('appendWithAttachment：消息与附件同一事务落库，返回绑定后的附件', async () => {
    const a = `${TEST_PREFIX}bind-ok-a`
    const b = `${TEST_PREFIX}bind-ok-b`
    const conversation = await repos.conversations.createDirect(a, b)
    const attachment = await newAttachment(a)

    const result = await repos.messages.appendWithAttachment({
      conversationId: conversation.id,
      senderId: a,
      clientMsgId: 'bind-ok',
      type: 'image',
      content: { text: '' },
      attachmentId: attachment.id
    })

    assert.equal(result.duplicate, false)
    assert.equal(result.message.seq, 1)
    assert.equal(result.attachment?.id, attachment.id)
    assert.equal(result.attachment?.messageId, result.message.id)
    assert.equal((await repos.attachments.findById(attachment.id))?.messageId, result.message.id)
    assert.equal((await repos.conversations.findById(conversation.id))?.lastSeq, 1)
  })

  test('appendWithAttachment 绑定失败：真实事务回滚（消息、lastSeq、唯一键都不留痕）', async () => {
    const a = `${TEST_PREFIX}bind-fail-a`
    const b = `${TEST_PREFIX}bind-fail-b`
    const conversation = await repos.conversations.createDirect(a, b)
    // B 的附件：A 绑不上，updateMany 影响行数为 0
    const foreign = await newAttachment(b)

    await assert.rejects(
      () =>
        repos.messages.appendWithAttachment({
          conversationId: conversation.id,
          senderId: a,
          clientMsgId: 'bind-fail',
          type: 'image',
          content: { text: '' },
          attachmentId: foreign.id
        }),
      (error: unknown) => error instanceof AttachmentBindError
    )

    assert.equal(
      (await repos.conversations.findById(conversation.id))?.lastSeq,
      0,
      '自增的 lastSeq 必须随事务回滚'
    )
    assert.deepEqual(await repos.messages.list({ conversationId: conversation.id, limit: 10 }), [])
    assert.equal((await repos.attachments.findById(foreign.id))?.messageId, null)

    // 唯一键行确实回滚了：同一个 clientMsgId 换成自己的附件可以成功（seq 必须是 1）
    const mine = await newAttachment(a)
    const retried = await repos.messages.appendWithAttachment({
      conversationId: conversation.id,
      senderId: a,
      clientMsgId: 'bind-fail',
      type: 'image',
      content: { text: '' },
      attachmentId: mine.id
    })
    assert.equal(retried.duplicate, false, '失败那笔不能占住幂等键')
    assert.equal(retried.message.seq, 1)
    assert.equal(retried.attachment?.id, mine.id)
  })

  test('appendWithAttachment 幂等重发：duplicate=true 且不重新绑定附件', async () => {
    const a = `${TEST_PREFIX}bind-dup-a`
    const b = `${TEST_PREFIX}bind-dup-b`
    const conversation = await repos.conversations.createDirect(a, b)
    const attachment = await newAttachment(a)
    const other = await newAttachment(a)
    const input = {
      conversationId: conversation.id,
      senderId: a,
      clientMsgId: 'bind-dup',
      type: 'image',
      content: { text: '' },
      attachmentId: attachment.id
    }

    const first = await repos.messages.appendWithAttachment(input)
    const again = await repos.messages.appendWithAttachment(input)
    // 重发带了另一条附件：也只读不重绑
    const withOther = await repos.messages.appendWithAttachment({ ...input, attachmentId: other.id })

    assert.equal(again.duplicate, true)
    assert.equal(again.message.id, first.message.id)
    assert.equal(again.attachment?.id, attachment.id)
    assert.equal(withOther.duplicate, true)
    assert.equal(withOther.attachment?.id, attachment.id)
    assert.equal((await repos.attachments.findById(other.id))?.messageId, null, '新附件保持未绑定')
    assert.equal((await repos.attachments.listByMessage(first.message.id)).length, 1)
    assert.equal((await repos.conversations.findById(conversation.id))?.lastSeq, 1)
  })

  test('revoke：本人且窗口内命中一次，重复/越权/超窗都返回 null', async () => {
    const a = `${TEST_PREFIX}revoke-a`
    const b = `${TEST_PREFIX}revoke-b`
    const conversation = await repos.conversations.createDirect(a, b)
    const windowMs = 5 * 60 * 1000
    const sent = await repos.messages.append({
      conversationId: conversation.id,
      senderId: a,
      clientMsgId: 'revoke-1',
      type: 'text',
      content: { text: '原文' }
    })

    const now = new Date()
    const revoked = await repos.messages.revoke({
      messageId: sent.message.id,
      senderId: a,
      now,
      windowMs
    })
    assert.equal(revoked?.id, sent.message.id)
    assert.equal(revoked?.seq, sent.message.seq, '撤回不改 seq')
    assert.notEqual(revoked?.revokedAt, null)
    assert.deepEqual(revoked?.content, { text: '原文' }, '仓储保留原文，读取时才清空')

    // 重复撤回、不是本人：条件更新都落空
    assert.equal(
      await repos.messages.revoke({ messageId: sent.message.id, senderId: a, now, windowMs }),
      null
    )
    assert.equal(
      await repos.messages.revoke({ messageId: sent.message.id, senderId: b, now, windowMs }),
      null
    )

    // 超出窗口（createdAt < now - windowMs）同样落空
    const second = await repos.messages.append({
      conversationId: conversation.id,
      senderId: a,
      clientMsgId: 'revoke-2',
      type: 'text',
      content: { text: '第二条' }
    })
    const late = new Date(second.message.createdAt.getTime() + windowMs + 1)
    assert.equal(
      await repos.messages.revoke({
        messageId: second.message.id,
        senderId: a,
        now: late,
        windowMs
      }),
      null
    )
  })

  /**
   * 收藏是**快照**，而且要求「重复收藏幂等」与「列表按收藏时间倒序」。
   * 这三件事都靠数据库语义（唯一键冲突、@default(now())、keyset 比较），
   * fake 实现验证不了，所以在真实库上过一遍。
   */
  test('favorites：重复收藏幂等（不覆盖快照）+ keyset 分页 + 按人隔离', async () => {
    const userId = `${TEST_PREFIX}fav-user`
    const otherId = `${TEST_PREFIX}fav-other`
    const conversationId = `${TEST_PREFIX}fav-conv`

    const first = await repos.favorites.create({
      userId,
      messageId: `${TEST_PREFIX}fav-msg-1`,
      conversationId,
      note: '第一次的备注',
      text: '第一次的快照',
      type: 'text',
      senderName: '员工甲',
      conversationName: '知识库项目组',
      seq: 1,
      messageCreatedAt: new Date()
    })

    // 同一 (userId, messageId) 再来一次：返回已有那条，快照与备注都不被覆盖
    const again = await repos.favorites.create({
      userId,
      messageId: `${TEST_PREFIX}fav-msg-1`,
      conversationId,
      note: '后来改的备注',
      text: '后来改的快照',
      type: 'text',
      senderName: '员工乙',
      conversationName: '另一个会话',
      seq: 9,
      messageCreatedAt: new Date()
    })
    assert.equal(again.id, first.id, '重复收藏命中唯一键，返回已有行')
    assert.equal(again.note, '第一次的备注')
    assert.equal(again.text, '第一次的快照')
    assert.equal(again.conversationName, '知识库项目组')

    // 再收藏两条（同一用户），按收藏时间倒序取页
    await new Promise((resolve) => setTimeout(resolve, 5))
    const second = await repos.favorites.create({
      userId,
      messageId: `${TEST_PREFIX}fav-msg-2`,
      conversationId,
      note: null,
      text: '第二条',
      type: 'text',
      senderName: '员工甲',
      conversationName: '知识库项目组',
      seq: 2,
      messageCreatedAt: new Date()
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    const third = await repos.favorites.create({
      userId,
      messageId: `${TEST_PREFIX}fav-msg-3`,
      conversationId,
      note: null,
      text: '第三条',
      type: 'text',
      senderName: '员工甲',
      conversationName: '知识库项目组',
      seq: 3,
      messageCreatedAt: new Date()
    })
    // 别人的收藏绝不能出现在这个人的列表里
    await repos.favorites.create({
      userId: otherId,
      messageId: `${TEST_PREFIX}fav-msg-2`,
      conversationId,
      note: null,
      text: '别人的',
      type: 'text',
      senderName: '员工乙',
      conversationName: '知识库项目组',
      seq: 2,
      messageCreatedAt: new Date()
    })

    const page = await repos.favorites.list({ userId, limit: 2 })
    assert.deepEqual(
      page.map((row) => row.id),
      [third.id, second.id],
      '按收藏时间倒序'
    )

    const rest = await repos.favorites.list({
      userId,
      limit: 2,
      before: { createdAt: second.createdAt, id: second.id }
    })
    assert.deepEqual(
      rest.map((row) => row.id),
      [first.id],
      'keyset 翻页不漏不重'
    )

    const byConversation = await repos.favorites.list({
      userId,
      conversationId: `${TEST_PREFIX}no-such-conversation`,
      limit: 10
    })
    assert.equal(byConversation.length, 0)

    assert.equal(await repos.favorites.delete(userId, `${TEST_PREFIX}fav-msg-3`), true)
    assert.equal(await repos.favorites.delete(userId, `${TEST_PREFIX}fav-msg-3`), false, '删除幂等')
    assert.equal(await repos.favorites.findByUserAndMessage(userId, `${TEST_PREFIX}fav-msg-3`), null)
  })

  /** 导出用的批量取消息：一次取齐、按 id 去重、缺失的 id 不出现在结果里 */
  test('findByIds：批量取消息，缺失 id 跳过', async () => {
    const a = `${TEST_PREFIX}batch-a`
    const b = `${TEST_PREFIX}batch-b`
    const conversation = await repos.conversations.createDirect(a, b)
    const one = await repos.messages.append({
      conversationId: conversation.id,
      senderId: a,
      clientMsgId: 'batch-1',
      type: 'text',
      content: { text: '第一条' }
    })
    const two = await repos.messages.append({
      conversationId: conversation.id,
      senderId: a,
      clientMsgId: 'batch-2',
      type: 'text',
      content: { text: '第二条' }
    })

    const rows = await repos.messages.findByIds([
      one.message.id,
      two.message.id,
      one.message.id,
      `${TEST_PREFIX}missing`
    ])
    assert.deepEqual(
      rows.map((row) => row.seq).sort((x, y) => x - y),
      [1, 2]
    )
    assert.equal(await repos.messages.findByIds([]).then((list) => list.length), 0)
  })
}
