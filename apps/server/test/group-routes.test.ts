import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import type { ChatRouteHooks } from '../src/chat/routes.ts'
import type { MessageWithAttachment } from '../src/chat/messages.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// 群聊 HTTP 接口测试：只跑内存 fake，不连数据库、不发网络请求。
// 两条铁律：
// 1. 非成员访问任何群接口一律 404（不是 403，也不因请求体畸形而变成 400）。
// 2. 在群里的普通成员做管理操作是 403，并且群状态不能被改动。
// 另外覆盖：建群后会话列表可见、消息带发送者、成员列表带角色。

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

interface Harness {
  app: FastifyInstance
  repos: Repos
  users: { owner: UserRow; member: UserRow; outsider: UserRow }
  sids: { owner: string; member: string; outsider: string }
  /** 记录 onMessage 收到的消息：WS `message` 事件发的就是它 */
  pushed: Array<{ conversationId: string; message: MessageWithAttachment }>
}

async function seedUser(repos: Repos, label: string, name: string, dept: string): Promise<UserRow> {
  return repos.users.upsertBySsoSub({
    ssoSub: label,
    name,
    dept,
    status: 'active',
    isAdmin: false
  })
}

/** 装配 app：群主 / 普通成员 / 非成员三个账号 + 各自的会话 cookie */
async function createHarness(overrides: ChatRouteHooks = {}): Promise<Harness> {
  const repos = createFakeRepos()
  const owner = await seedUser(repos, 'OWNER', '群主甲', '研发部')
  const member = await seedUser(repos, 'MEMBER', '员工乙', '产品部')
  const outsider = await seedUser(repos, 'OUTSIDER', '员工丙', '运营部')

  const pushed: Harness['pushed'] = []
  const app = buildApp({
    config,
    repos,
    chatHooks: {
      onMessage: (conversationId, message) => {
        pushed.push({ conversationId, message })
      },
      ...overrides
    }
  })

  const ttlMs = 60 * 60 * 1000
  const sids = {
    owner: await repos.sessions.create(owner.id, ttlMs),
    member: await repos.sessions.create(member.id, ttlMs),
    outsider: await repos.sessions.create(outsider.id, ttlMs)
  }

  return { app, repos, users: { owner, member, outsider }, sids, pushed }
}

/** 通过 HTTP 建群，返回 conversationId */
async function createGroup(
  app: FastifyInstance,
  sid: string,
  name: string,
  memberIds: string[]
): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations/group',
    cookies: { im_sid: sid },
    payload: { name, memberIds }
  })
  assert.equal(res.statusCode, 200, res.body)
  return (res.json() as { conversation: { id: string } }).conversation.id
}

/** 以某用户身份调用群管理接口；payload 缺省表示不带请求体 */
function call(
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  sid: string | undefined,
  payload?: object
) {
  return app.inject({
    method,
    url,
    ...(sid === undefined ? {} : { cookies: { im_sid: sid } }),
    ...(payload === undefined ? {} : { payload })
  })
}

test('六个群接口未登录一律 401', async () => {
  const { app } = await createHarness()
  try {
    const cases: Array<['GET' | 'POST' | 'PATCH' | 'DELETE', string, object?]> = [
      ['POST', '/api/conversations/group', { name: '群', memberIds: [] }],
      ['POST', '/api/conversations/whatever/members', { userIds: [] }],
      ['DELETE', '/api/conversations/whatever/members/u1'],
      ['POST', '/api/conversations/whatever/leave'],
      ['PATCH', '/api/conversations/whatever', { name: '新名字' }],
      ['GET', '/api/conversations/whatever/members']
    ]

    for (const [method, url, payload] of cases) {
      const res = await call(app, method, url, undefined, payload)
      assert.equal(res.statusCode, 401, `${method} ${url}`)
      assert.deepEqual(res.json(), { error: '未登录' }, `${method} ${url}`)
    }
  } finally {
    await app.close()
  }
})

test('建群后会话列表里能看到该群，type 是 group 且带群名', async () => {
  const { app, users, sids } = await createHarness()
  try {
    const conversationId = await createGroup(app, sids.owner, '  产品讨论群  ', [users.member.id])

    for (const sid of [sids.owner, sids.member]) {
      const res = await call(app, 'GET', '/api/conversations', sid)
      assert.equal(res.statusCode, 200)
      const body = res.json() as {
        conversations: Array<{ id: string; type: string; name: string; peer?: unknown }>
      }
      const group = body.conversations.find((row) => row.id === conversationId)
      assert.ok(group !== undefined, '群成员必须能在会话列表里看到这个群')
      assert.equal(group.type, 'group')
      assert.equal(group.name, '产品讨论群', '群名两端空白必须去掉')
      assert.equal(group.peer, undefined, '群聊不出单聊的 peer 字段')
    }

    // 非成员看不到这个群
    const outsiderList = await call(app, 'GET', '/api/conversations', sids.outsider)
    assert.deepEqual((outsiderList.json() as { conversations: unknown[] }).conversations, [])
  } finally {
    await app.close()
  }
})

test('member 调改名 / 加人 / 踢人都是 403，且群状态不变', async () => {
  const { app, users, sids } = await createHarness()
  try {
    const conversationId = await createGroup(app, sids.owner, '权限群', [users.member.id])

    const rename = await call(app, 'PATCH', `/api/conversations/${conversationId}`, sids.member, {
      name: '成员改的名字'
    })
    assert.equal(rename.statusCode, 403)
    assert.match((rename.json() as { error: string }).error, /[\u4e00-\u9fa5]/)

    const add = await call(app, 'POST', `/api/conversations/${conversationId}/members`, sids.member, {
      userIds: [users.outsider.id]
    })
    assert.equal(add.statusCode, 403)

    const kick = await call(
      app,
      'DELETE',
      `/api/conversations/${conversationId}/members/${users.outsider.id}`,
      sids.member
    )
    assert.equal(kick.statusCode, 403)

    // 群名没被改、外人没被拉进来：越权请求不能产生任何副作用
    const group = (await call(app, 'GET', '/api/conversations', sids.owner)).json() as {
      conversations: Array<{ id: string; name: string }>
    }
    assert.equal(group.conversations.find((row) => row.id === conversationId)?.name, '权限群')

    const members = (await call(
      app,
      'GET',
      `/api/conversations/${conversationId}/members`,
      sids.owner
    )).json() as { members: Array<{ id: string }> }
    assert.deepEqual(
      members.members.map((row) => row.id).sort(),
      [users.owner.id, users.member.id].sort()
    )

    // member 退自己的群是允许的（不是管理操作）
    const leave = await call(app, 'POST', `/api/conversations/${conversationId}/leave`, sids.member)
    assert.equal(leave.statusCode, 200)
    assert.deepEqual(leave.json(), { ok: true })
  } finally {
    await app.close()
  }
})

test('非成员调任意群接口都是 404（含畸形请求体，不泄露群是否存在）', async () => {
  const { app, users, sids } = await createHarness()
  try {
    const conversationId = await createGroup(app, sids.owner, '私密群', [users.member.id])

    const cases: Array<['GET' | 'POST' | 'PATCH' | 'DELETE', string, object?]> = [
      ['GET', `/api/conversations/${conversationId}/members`],
      ['PATCH', `/api/conversations/${conversationId}`, { name: '新名字' }],
      ['POST', `/api/conversations/${conversationId}/members`, { userIds: [users.outsider.id] }],
      ['DELETE', `/api/conversations/${conversationId}/members/${users.member.id}`],
      ['POST', `/api/conversations/${conversationId}/leave`],
      // 畸形请求体同样必须先撞上「不是成员」，不能返回 400
      ['PATCH', `/api/conversations/${conversationId}`, {}],
      ['POST', `/api/conversations/${conversationId}/members`, { userIds: 'not-an-array' }]
    ]

    for (const [method, url, payload] of cases) {
      const res = await call(app, method, url, sids.outsider, payload)
      assert.equal(res.statusCode, 404, `${method} ${url} ${JSON.stringify(payload)}`)
      assert.deepEqual(res.json(), { error: '会话不存在' })
    }

    // 群还在、成员没被动过
    const members = (await call(
      app,
      'GET',
      `/api/conversations/${conversationId}/members`,
      sids.owner
    )).json() as { members: Array<{ id: string }> }
    assert.deepEqual(
      members.members.map((row) => row.id).sort(),
      [users.owner.id, users.member.id].sort()
    )
  } finally {
    await app.close()
  }
})

test('GET members 返回 id / 姓名 / 工号 / 部门 / 角色 / 已读位置，非成员 404', async () => {
  const { app, users, sids } = await createHarness()
  try {
    const conversationId = await createGroup(app, sids.owner, '成员群', [users.member.id])

    const res = await call(app, 'GET', `/api/conversations/${conversationId}/members`, sids.member)
    assert.equal(res.statusCode, 200)
    const body = res.json() as {
      members: Array<{
        id: string
        name: string
        ssoSub: string
        dept: string
        role: string
        lastReadSeq: number
      }>
    }
    assert.equal(body.members.length, 2)

    const owner = body.members.find((row) => row.id === users.owner.id)
    assert.deepEqual(owner, {
      id: users.owner.id,
      name: '群主甲',
      ssoSub: 'OWNER',
      dept: '研发部',
      role: 'owner',
      // 建群会写一条「XX 创建了群聊」系统消息，群主是触发者，已读位置被推进到 1；
      // 其余成员还没读过，仍是 0
      lastReadSeq: 1
    })

    const member = body.members.find((row) => row.id === users.member.id)
    assert.equal(member?.name, '员工乙')
    assert.equal(member?.dept, '产品部')
    assert.equal(member?.role, 'member')

    const outsider = await call(
      app,
      'GET',
      `/api/conversations/${conversationId}/members`,
      sids.outsider
    )
    assert.equal(outsider.statusCode, 404)
    assert.deepEqual(outsider.json(), { error: '会话不存在' })
  } finally {
    await app.close()
  }
})

test('群消息带 sender{id,name}：历史列表与 WS message 事件都有，单聊消息也有', async () => {
  const { app, users, sids, pushed } = await createHarness()
  try {
    const groupId = await createGroup(app, sids.owner, '发送者群', [users.member.id])

    const sent = await call(app, 'POST', `/api/conversations/${groupId}/messages`, sids.owner, {
      clientMsgId: 'g-1',
      text: '群里第一条'
    })
    assert.equal(sent.statusCode, 200)
    const sentBody = sent.json() as {
      message: { sender: { id: string; name: string } }
    }
    assert.deepEqual(sentBody.message.sender, { id: users.owner.id, name: '群主甲' })

    // 两个人各发一条：列表要按发送者分别标注（一次批量取用户，不是全部算成同一个人）
    const fromMember = await call(
      app,
      'POST',
      `/api/conversations/${groupId}/messages`,
      sids.member,
      { clientMsgId: 'g-2', text: '群里第二条' }
    )
    assert.equal(fromMember.statusCode, 200)

    const list = await call(app, 'GET', `/api/conversations/${groupId}/messages`, sids.member)
    assert.equal(list.statusCode, 200)
    const messages = (list.json() as {
      messages: Array<{ seq: number; type: string; sender: { id: string; name: string } }>
    }).messages.filter((row) => row.type !== 'system')
    assert.deepEqual(
      messages.map((row) => row.sender),
      [
        { id: users.owner.id, name: '群主甲' },
        { id: users.member.id, name: '员工乙' }
      ]
    )
    assert.ok(
      messages.every((row) => row.sender.name !== ''),
      '群消息必须带非空发送者姓名'
    )

    // WS `message` 事件推送的就是带 sender 的同一条消息（系统消息另有自己的断言）
    const chatPushes = pushed.filter((item) => item.message.type !== 'system')
    assert.equal(chatPushes.length, 2)
    assert.deepEqual(chatPushes[0]?.message.sender, { id: users.owner.id, name: '群主甲' })
    assert.equal(chatPushes[0]?.message.conversationId, groupId)

    // 单聊消息同样返回 sender（前端按需使用）
    const direct = await call(app, 'POST', '/api/conversations/direct', sids.owner, {
      userId: users.member.id
    })
    const directId = (direct.json() as { conversation: { id: string } }).conversation.id
    await call(app, 'POST', `/api/conversations/${directId}/messages`, sids.member, {
      clientMsgId: 'd-1',
      text: '单聊消息'
    })
    const directList = await call(
      app,
      'GET',
      `/api/conversations/${directId}/messages`,
      sids.owner
    )
    const directMessages = (directList.json() as {
      messages: Array<{ sender: { id: string; name: string } }>
    }).messages
    assert.deepEqual(directMessages[0]?.sender, { id: users.member.id, name: '员工乙' })
  } finally {
    await app.close()
  }
})

test('owner 能加人 / 踢人 / 改名；退群时把群主转给剩下的成员', async () => {
  const { app, users, sids } = await createHarness()
  try {
    const conversationId = await createGroup(app, sids.owner, '管理群', [users.member.id])

    // 加人：已经在群里的计入 skipped，不重复插行
    const added = await call(
      app,
      'POST',
      `/api/conversations/${conversationId}/members`,
      sids.owner,
      { userIds: [users.outsider.id, users.member.id] }
    )
    assert.equal(added.statusCode, 200)
    assert.deepEqual(added.json(), { added: 1, skipped: 1 })

    // 改名返回更新后的会话行
    const renamed = await call(app, 'PATCH', `/api/conversations/${conversationId}`, sids.owner, {
      name: '  管理群（改名）  '
    })
    assert.equal(renamed.statusCode, 200)
    const renamedBody = renamed.json() as {
      conversation: { id: string; type: string; name: string }
    }
    assert.equal(renamedBody.conversation.name, '管理群（改名）')
    assert.equal(renamedBody.conversation.type, 'group')

    // 踢人：只剩 owner + outsider 时，owner 退群把群主转给 outsider
    const kick = await call(
      app,
      'DELETE',
      `/api/conversations/${conversationId}/members/${users.member.id}`,
      sids.owner
    )
    assert.equal(kick.statusCode, 200)
    assert.deepEqual(kick.json(), { ok: true })

    const leave = await call(
      app,
      'POST',
      `/api/conversations/${conversationId}/leave`,
      sids.owner
    )
    assert.equal(leave.statusCode, 200)
    assert.deepEqual(leave.json(), { ok: true, transferredTo: users.outsider.id })

    // 转让生效：outsider 现在是群主，被踢的 member 已看不到群
    const members = (await call(
      app,
      'GET',
      `/api/conversations/${conversationId}/members`,
      sids.outsider
    )).json() as {
      members: Array<{
        id: string
        name: string
        dept: string
        role: string
        lastReadSeq: number
      }>
    }
    assert.deepEqual(members.members, [
      {
        id: users.outsider.id,
        name: '员工丙',
        ssoSub: 'OUTSIDER',
        dept: '运营部',
        role: 'owner',
        lastReadSeq: 0
      }
    ])

    const kicked = await call(
      app,
      'GET',
      `/api/conversations/${conversationId}/members`,
      sids.member
    )
    assert.equal(kicked.statusCode, 404, '被踢的人立刻失去该群访问权')
  } finally {
    await app.close()
  }
})

test('建群参数校验：空群名 400、成员不存在 404、memberIds 非数组 400', async () => {
  const { app, sids } = await createHarness()
  try {
    for (const payload of [
      { name: '   ', memberIds: [] },
      { name: 123, memberIds: [] },
      { name: '群', memberIds: 'not-an-array' },
      { name: '群' }
    ]) {
      const res = await call(app, 'POST', '/api/conversations/group', sids.owner, payload)
      assert.equal(res.statusCode, 400, JSON.stringify(payload))
      assert.match((res.json() as { error: string }).error, /[\u4e00-\u9fa5]/)
    }

    const missing = await call(app, 'POST', '/api/conversations/group', sids.owner, {
      name: '群',
      memberIds: ['no-such-user']
    })
    assert.equal(missing.statusCode, 404)
    assert.deepEqual(missing.json(), { error: '成员不存在' })

    // 失败请求不能留下半个群
    const list = (await call(app, 'GET', '/api/conversations', sids.owner)).json() as {
      conversations: unknown[]
    }
    assert.deepEqual(list.conversations, [])
  } finally {
    await app.close()
  }
})
