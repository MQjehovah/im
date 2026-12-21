import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { LAST_MESSAGE_TEXT_MAX_LENGTH } from '../src/repos/summary.ts'
import { listConversations } from '../src/chat/conversations.ts'
import { listGroupMembers } from '../src/chat/groups.ts'
import { createFakeRepos } from './fakes.ts'

// 会话列表摘要与已读回执数据：
// 1. `listForUser` 必须一条查询就带回来每个会话的最后一条消息（截断 / 占位 / 空会话）；
// 2. 单聊带对方已读位置（peerLastReadSeq），群聊为 null；
// 3. 成员接口带每个成员的 lastReadSeq，前端批量算「N 人已读」。
// 全部跑内存 fake，不连数据库。

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

async function seed() {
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

/** 直接用仓储追加一条消息（跳过业务层校验，方便造图片/文件等类型） */
async function append(
  repos: Repos,
  conversationId: string,
  senderId: string,
  type: string,
  content: Record<string, unknown> = { text: '' }
): Promise<void> {
  await repos.messages.append({
    conversationId,
    senderId,
    clientMsgId: `${type}-${Math.random().toString(36).slice(2)}`,
    type,
    content
  })
}

async function rowOf(repos: Repos, userId: string, conversationId: string) {
  const rows = await repos.conversations.listForUser(userId)
  const row = rows.find((item) => item.id === conversationId)
  assert.ok(row !== undefined, '会话必须出现在列表里')
  return row
}

test('listForUser 带最后一条消息摘要：取 seq 最大的那条，并截断到 60 字', async () => {
  const { repos, a, b } = await seed()
  const conversation = await repos.conversations.createDirect(a.id, b.id)

  await append(repos, conversation.id, a.id, 'text', { text: '第一条' })
  await append(repos, conversation.id, b.id, 'text', { text: '字'.repeat(80) })

  const row = await rowOf(repos, a.id, conversation.id)
  assert.equal(row.lastMessage?.seq, 2)
  assert.equal(row.lastMessage?.senderId, b.id)
  assert.equal(row.lastMessage?.type, 'text')
  assert.equal(
    row.lastMessage?.text,
    `${'字'.repeat(LAST_MESSAGE_TEXT_MAX_LENGTH)}…`,
    '超长正文截断到 60 字并补省略号'
  )
  assert.equal(row.lastMessage?.createdAt instanceof Date, true)
})

test('空会话（没有消息）的 lastMessage 为 null，lastActivity 回落到创建时间', async () => {
  const { repos, a, b } = await seed()
  const conversation = await repos.conversations.createDirect(a.id, b.id)

  const row = await rowOf(repos, a.id, conversation.id)
  assert.equal(row.lastMessage, null)

  const summary = await listConversations(repos, a.id)
  assert.equal(summary[0]?.lastActivity.getTime(), conversation.createdAt.getTime())
})

test('非 text 类型给中文占位；撤回的摘要不露出原文', async () => {
  const { repos, a, b } = await seed()
  const conversation = await repos.conversations.createDirect(a.id, b.id)

  const cases: Array<[string, string]> = [
    ['image', '[图片]'],
    ['file', '[文件]'],
    ['voice', '[语音]'],
    ['card', '[卡片]']
  ]
  for (const [type, placeholder] of cases) {
    await append(repos, conversation.id, a.id, type)
    const row = await rowOf(repos, a.id, conversation.id)
    assert.equal(row.lastMessage?.text, placeholder, `${type} 的占位文案`)
  }

  // 撤回：库里 content 仍保留原文，列表摘要必须显示占位
  await append(repos, conversation.id, a.id, 'text', { text: '说错话了' })
  const messages = await repos.messages.list({ conversationId: conversation.id, limit: 1 })
  const target = messages[0]
  assert.ok(target !== undefined)
  await repos.messages.revoke({
    messageId: target.id,
    senderId: a.id,
    now: new Date(),
    windowMs: 5 * 60 * 1000
  })

  const row = await rowOf(repos, a.id, conversation.id)
  assert.equal(row.lastMessage?.text, '[已撤回]')
})

test('单聊带 peerLastReadSeq 且随对方已读前进；群聊为 null', async () => {
  const { repos, a, b, c } = await seed()
  const direct = await repos.conversations.createDirect(a.id, b.id)
  await append(repos, direct.id, a.id, 'text', { text: '在吗' })

  let row = await rowOf(repos, a.id, direct.id)
  assert.equal(row.peerId, b.id)
  assert.equal(row.peerLastReadSeq, 0, '对方还没读')

  await repos.conversations.markRead(direct.id, b.id, 1)
  row = await rowOf(repos, a.id, direct.id)
  assert.equal(row.peerLastReadSeq, 1, '对方读过之后必须是 1')

  const group = await repos.groups.createGroup({
    ownerId: a.id,
    name: '小群',
    memberIds: [b.id, c.id]
  })
  const groupRow = await rowOf(repos, a.id, group.id)
  assert.equal(groupRow.type, 'group')
  assert.equal(groupRow.peerId, null)
  assert.equal(groupRow.peerLastReadSeq, null, '群聊的已读位置走成员接口')
})

test('listGroupMembers 带每个成员的 lastReadSeq', async () => {
  const { repos, a, b, c } = await seed()
  const group = await repos.groups.createGroup({
    ownerId: a.id,
    name: '小群',
    memberIds: [b.id, c.id]
  })
  await append(repos, group.id, a.id, 'text', { text: '大家好' })
  await append(repos, group.id, a.id, 'text', { text: '看得到吗' })
  await repos.conversations.markRead(group.id, b.id, 2)

  const members = await listGroupMembers(repos, { conversationId: group.id, userId: a.id })
  const byId = new Map(members.map((member) => [member.id, member]))
  assert.equal(byId.get(b.id)?.lastReadSeq, 2)
  assert.equal(byId.get(c.id)?.lastReadSeq, 0)
  assert.equal(byId.get(a.id)?.lastReadSeq, 0)
})

test('GET /api/conversations 下发 lastMessage 与 peerLastReadSeq；GET members 下发 lastReadSeq', async () => {
  const repos = createFakeRepos()
  const users: Record<'a' | 'b' | 'c', UserRow> = {
    a: await repos.users.upsertBySsoSub({
      ssoSub: 'A001',
      name: '员工甲',
      dept: '研发部',
      status: 'active',
      isAdmin: false
    }),
    b: await repos.users.upsertBySsoSub({
      ssoSub: 'B002',
      name: '员工乙',
      dept: '产品部',
      status: 'active',
      isAdmin: false
    }),
    c: await repos.users.upsertBySsoSub({
      ssoSub: 'C003',
      name: '员工丙',
      dept: '运营部',
      status: 'active',
      isAdmin: false
    })
  }
  const app: FastifyInstance = buildApp({ config, repos })
  try {
    const ttlMs = 60 * 60 * 1000
    const sids = {
      a: await repos.sessions.create(users.a.id, ttlMs),
      b: await repos.sessions.create(users.b.id, ttlMs),
      c: await repos.sessions.create(users.c.id, ttlMs)
    }

    const direct = await app.inject({
      method: 'POST',
      url: '/api/conversations/direct',
      cookies: { im_sid: sids.a },
      payload: { userId: users.b.id }
    })
    const directId = (direct.json() as { conversation: { id: string } }).conversation.id

    const sent = await app.inject({
      method: 'POST',
      url: `/api/conversations/${directId}/messages`,
      cookies: { im_sid: sids.a },
      payload: { clientMsgId: 'c-1', text: '你好' }
    })
    assert.equal(sent.statusCode, 200)

    // B 读到第 1 条
    const read = await app.inject({
      method: 'POST',
      url: `/api/conversations/${directId}/read`,
      cookies: { im_sid: sids.b },
      payload: { seq: 1 }
    })
    assert.equal(read.statusCode, 200)

    const list = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      cookies: { im_sid: sids.a }
    })
    assert.equal(list.statusCode, 200)
    const body = list.json() as {
      conversations: Array<{
        id: string
        peerLastReadSeq: number | null
        lastMessage: {
          seq: number
          text: string
          senderId: string
          type: string
          createdAt: string
        } | null
      }>
    }
    const row = body.conversations.find((item) => item.id === directId)
    assert.ok(row !== undefined)
    assert.equal(row.lastMessage?.seq, 1)
    assert.equal(row.lastMessage?.text, '你好')
    assert.equal(row.lastMessage?.senderId, users.a.id)
    assert.equal(row.lastMessage?.type, 'text')
    assert.equal(typeof row.lastMessage?.createdAt, 'string', 'Date 经 JSON 序列化成 ISO 串')
    assert.equal(row.peerLastReadSeq, 1)

    // 群：成员接口带每个成员的已读位置
    const created = await app.inject({
      method: 'POST',
      url: '/api/conversations/group',
      cookies: { im_sid: sids.a },
      payload: { name: '产品群', memberIds: [users.b.id, users.c.id] }
    })
    const groupId = (created.json() as { conversation: { id: string } }).conversation.id
    for (const clientMsgId of ['g-1', 'g-2']) {
      await app.inject({
        method: 'POST',
        url: `/api/conversations/${groupId}/messages`,
        cookies: { im_sid: sids.a },
        payload: { clientMsgId, text: clientMsgId }
      })
    }
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${groupId}/read`,
      cookies: { im_sid: sids.b },
      payload: { seq: 2 }
    })

    const members = await app.inject({
      method: 'GET',
      url: `/api/conversations/${groupId}/members`,
      cookies: { im_sid: sids.a }
    })
    assert.equal(members.statusCode, 200)
    const memberRows = (members.json() as {
      members: Array<{ id: string; lastReadSeq: number }>
    }).members
    const byId = new Map(memberRows.map((item) => [item.id, item]))
    assert.equal(byId.get(users.b.id)?.lastReadSeq, 2, 'B 已读完两条')
    assert.equal(byId.get(users.c.id)?.lastReadSeq, 0)

    const groupList = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      cookies: { im_sid: sids.a }
    })
    const groupRow = (
      groupList.json() as { conversations: Array<{ id: string; peerLastReadSeq: number | null }> }
    ).conversations.find((item) => item.id === groupId)
    assert.equal(groupRow?.peerLastReadSeq, null, '群聊的 peerLastReadSeq 必须是 null')
  } finally {
    await app.close()
  }
})
