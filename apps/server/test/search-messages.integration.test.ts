import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { PrismaClient } from '@prisma/client'
import { searchMessages } from '../src/chat/search.ts'
import { createPrismaRepos } from '../src/repos/prisma.ts'
import type { Repos } from '../src/repos/types.ts'

// 消息搜索的**真实数据库**集成测试。
// fake 用内存 includes 实现匹配，天然「对」；这里要验证的是真实 SQL：
// join ConversationMember 的权限边界、ILIKE 对中文的行为、附件 EXISTS 子查询、
// 以及上限/排序。没设置 TEST_DATABASE_URL 时整文件跳过（CI 无库也能跑完整单测）：
//   PowerShell: $env:TEST_DATABASE_URL = "<DATABASE_URL 的值>"; pnpm --filter @im/server test
// 跑之前先 `prisma migrate deploy`，确保 search_trgm 迁移（扩展 + 索引）已应用。

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL

/** 本文件造的数据都带这个前缀，清理时只删前缀命中的行 */
const TEST_PREFIX = 'it-search-'

if (TEST_DATABASE_URL === undefined) {
  test('消息搜索集成测试（未设置 TEST_DATABASE_URL，整文件跳过）', { skip: true }, () => {})
} else {
  const prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } })
  const repos: Repos = createPrismaRepos(prisma)
  const deps = {
    conversations: repos.conversations,
    messages: repos.messages,
    users: repos.users,
    attachments: repos.attachments,
    reactions: repos.reactions
  }

  async function cleanup(): Promise<void> {
    // 附件外键是 Restrict：先删本文件造的附件行（objectKey 带前缀），再删会话
    await prisma.attachment.deleteMany({ where: { objectKey: { startsWith: TEST_PREFIX } } })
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

  test('pg_trgm 扩展与三元组索引：装了就用，没装也只告警（不失败）', async () => {
    const extensions = await prisma.$queryRaw<Array<{ extname: string }>>`
      SELECT extname FROM pg_extension WHERE extname = 'pg_trgm'
    `
    const indexes = await prisma.$queryRaw<Array<{ indexname: string }>>`
      SELECT indexname FROM pg_indexes WHERE indexname = 'Message_content_text_trgm_idx'
    `
    // 这里不强制断言「必须装上」：迁移的设计允许权限不足时降级。
    // 但把结论打出来，报告里能据此说明当前环境的真实状态。
    console.log(
      `[search] pg_trgm=${extensions.length > 0 ? '已安装' : '未安装（降级为顺序扫描）'}，` +
        `正文三元组索引=${indexes.length > 0 ? '已建立' : '未建立'}`
    )
    if (extensions.length > 0) {
      assert.equal(indexes.length, 1, '扩展装了就应该建出正文表达式索引')
    }
  })

  test('真实 SQL：只返回成员的会话，中文 ILIKE 可命中，撤回的不返回', async () => {
    const a = `${TEST_PREFIX}a`
    const b = `${TEST_PREFIX}b`
    const c = `${TEST_PREFIX}c`
    await repos.users.upsertBySsoSub({
      ssoSub: a,
      name: '搜索甲',
      dept: '',
      status: 'active',
      isAdmin: false
    })
    await repos.users.upsertBySsoSub({
      ssoSub: b,
      name: '搜索乙',
      dept: '',
      status: 'active',
      isAdmin: false
    })
    await repos.users.upsertBySsoSub({
      ssoSub: c,
      name: '搜索丙',
      dept: '',
      status: 'active',
      isAdmin: false
    })
    // 成员表里的 userId 是 User.id，不是 ssoSub：先取回来
    const [userA, userB, userC] = await Promise.all([
      repos.users.findBySsoSub(a),
      repos.users.findBySsoSub(b),
      repos.users.findBySsoSub(c)
    ])
    assert.ok(userA !== null && userB !== null && userC !== null)

    const ab = await repos.conversations.createDirect(userA.id, userB.id)
    const bc = await repos.conversations.createDirect(userB.id, userC.id)

    const visible = await repos.messages.append({
      conversationId: ab.id,
      senderId: userB.id,
      clientMsgId: 'visible',
      type: 'text',
      content: { text: '下周三的产品发布会安排在三点' }
    })
    const revoked = await repos.messages.append({
      conversationId: ab.id,
      senderId: userB.id,
      clientMsgId: 'revoked',
      type: 'text',
      content: { text: '发布会改期到周五' }
    })
    await repos.messages.append({
      conversationId: bc.id,
      senderId: userC.id,
      clientMsgId: 'foreign',
      type: 'text',
      content: { text: '发布会物料准备一下' }
    })
    await repos.messages.revoke({
      messageId: revoked.message.id,
      senderId: userB.id,
      now: new Date(),
      windowMs: 5 * 60 * 1000
    })

    const { results } = await searchMessages(deps, { userId: userA.id, q: '发布会' })
    assert.deepEqual(
      results.map((row) => row.messageId),
      [visible.message.id],
      'A 只能搜到自己参与的会话，且撤回的消息不返回'
    )
    assert.equal(results[0]?.conversationName, '搜索乙', '单聊标题用对方姓名')
    assert.equal(results[0]?.senderName, '搜索乙')
    assert.match(results[0]?.text ?? '', /发布会/)
  })

  test('真实 SQL：附件文件名可搜，摘要不返回整条长消息，limit 生效', async () => {
    const a = `${TEST_PREFIX}file-a`
    const b = `${TEST_PREFIX}file-b`
    await repos.users.upsertBySsoSub({
      ssoSub: a,
      name: '文件甲',
      dept: '',
      status: 'active',
      isAdmin: false
    })
    await repos.users.upsertBySsoSub({
      ssoSub: b,
      name: '文件乙',
      dept: '',
      status: 'active',
      isAdmin: false
    })
    const userA = await repos.users.findBySsoSub(a)
    const userB = await repos.users.findBySsoSub(b)
    assert.ok(userA !== null && userB !== null)

    const conversation = await repos.conversations.createDirect(userA.id, userB.id)
    const fileMessage = await repos.messages.append({
      conversationId: conversation.id,
      senderId: userA.id,
      clientMsgId: 'file',
      type: 'file',
      content: { text: '' }
    })
    await repos.attachments.create({
      messageId: fileMessage.message.id,
      uploaderId: userA.id,
      kind: 'file',
      objectKey: `${TEST_PREFIX}obj-${randomUUID()}`,
      name: '季度预算表.xlsx',
      size: 2048,
      mime: 'application/vnd.ms-excel',
      width: null,
      height: null,
      duration: null
    })

    const { results: byName } = await searchMessages(deps, { userId: userB.id, q: '预算表' })
    assert.deepEqual(byName.map((row) => row.messageId), [fileMessage.message.id])
    assert.equal(byName[0]?.attachmentName, '季度预算表.xlsx')

    // 长正文：摘要必须是 ±30 字，而不是整条 4000 字
    const longText = `${'甲'.repeat(200)}关键字段${'乙'.repeat(200)}`
    await repos.messages.append({
      conversationId: conversation.id,
      senderId: userA.id,
      clientMsgId: 'long',
      type: 'text',
      content: { text: longText }
    })
    const { results: longHit } = await searchMessages(deps, { userId: userB.id, q: '关键字段' })
    assert.equal(longHit.length, 1)
    assert.ok((longHit[0]?.text.length ?? 0) < 100, '摘要远短于原文')
    assert.match(longHit[0]?.text ?? '', /关键字段/)

    // limit：库里有 3 条命中（文件、长文、以及下面两条），限 2 条
    for (const index of [1, 2]) {
      await repos.messages.append({
        conversationId: conversation.id,
        senderId: userA.id,
        clientMsgId: `budget-${index}`,
        type: 'text',
        content: { text: `预算表 第 ${index} 版` }
      })
    }
    const { results: limited } = await searchMessages(deps, {
      userId: userB.id,
      q: '预算表',
      limit: 2
    })
    assert.equal(limited.length, 2, 'limit 生效')
  })
}
