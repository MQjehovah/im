import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { createBusStub, type BusStub } from '../src/chat/bus.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// 群成员变更的系统消息 + 实时同步：
// 1. 每个动作成功后写一条 type='system' 的消息，seq 与普通消息同源、连续；
// 2. 广播 conversation_updated（当前成员 + 被踢的人）与 conversation_removed（仅被踢的人）；
// 3. 系统消息不能被撤回。全部跑内存 fake + 假总线，不连数据库/Redis。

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
  bus: BusStub
  users: {
    owner: UserRow
    b: UserRow
    c: UserRow
    d: UserRow
    e: UserRow
    outsider: UserRow
  }
  sids: {
    owner: string
    b: string
    c: string
    d: string
    e: string
    outsider: string
  }
  dispose: () => Promise<void>
}

async function seed(repos: Repos, ssoSub: string, name: string, dept: string) {
  return repos.users.upsertBySsoSub({
    ssoSub,
    name,
    dept,
    status: 'active',
    isAdmin: false
  })
}

/** 装配 app：6 个在职用户 + 各自的会话 cookie + 内存总线替身 */
async function createHarness(): Promise<Harness> {
  const repos = createFakeRepos()
  const owner = await seed(repos, 'OWNER', '群主甲', '研发部')
  const b = await seed(repos, 'B', '员工乙', '产品部')
  const c = await seed(repos, 'C', '员工丙', '运营部')
  const d = await seed(repos, 'D', '员工丁', '设计部')
  const e = await seed(repos, 'E', '员工戊', '测试部')
  const outsider = await seed(repos, 'OUT', '员工外', '财务部')

  const bus = createBusStub()
  const app = buildApp({ config, repos, bus })

  const ttlMs = 60 * 60 * 1000
  const sids = {
    owner: await repos.sessions.create(owner.id, ttlMs),
    b: await repos.sessions.create(b.id, ttlMs),
    c: await repos.sessions.create(c.id, ttlMs),
    d: await repos.sessions.create(d.id, ttlMs),
    e: await repos.sessions.create(e.id, ttlMs),
    outsider: await repos.sessions.create(outsider.id, ttlMs)
  }

  return {
    app,
    repos,
    bus,
    users: { owner, b, c, d, e, outsider },
    sids,
    dispose: async () => {
      await app.close()
    }
  }
}

function call(
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  sid: string,
  payload?: object
) {
  return app.inject({
    method,
    url,
    cookies: { im_sid: sid },
    ...(payload === undefined ? {} : { payload })
  })
}

/** 通过 HTTP 建群，返回 conversationId */
async function createGroup(
  app: FastifyInstance,
  sid: string,
  name: string,
  memberIds: string[]
): Promise<string> {
  const res = await call(app, 'POST', '/api/conversations/group', sid, { name, memberIds })
  assert.equal(res.statusCode, 200, res.body)
  return (res.json() as { conversation: { id: string } }).conversation.id
}

/** 该会话的全部系统消息（按 seq 升序） */
async function systemMessages(repos: Repos, conversationId: string) {
  const rows = await repos.messages.list({ conversationId, limit: 100 })
  return rows.filter((row) => row.type === 'system')
}

/** 把 bus.published 里的某类事件取出来 */
function eventsOf(bus: BusStub, type: string): Array<{ userId: string; payload: unknown }> {
  return bus.published.filter((item) => (item.payload as { type?: unknown }).type === type)
}

test('建群写一条 system 消息，与后续普通消息的 seq 连续', async () => {
  const h = await createHarness()
  try {
    const conversationId = await createGroup(h.app, h.sids.owner, '系统消息群', [
      h.users.b.id
    ])

    const systems = await systemMessages(h.repos, conversationId)
    assert.equal(systems.length, 1)
    assert.equal(systems[0]?.seq, 1)
    assert.deepEqual(systems[0]?.content, { text: '群主甲 创建了群聊' })
    assert.equal(systems[0]?.senderId, h.users.owner.id)

    const sent = await call(
      h.app,
      'POST',
      `/api/conversations/${conversationId}/messages`,
      h.sids.b,
      { clientMsgId: 'm-1', text: '大家好' }
    )
    assert.equal(sent.statusCode, 200)
    assert.equal((sent.json() as { message: { seq: number } }).message.seq, 2, '系统消息占用了 seq 1')

    const seqs = (await h.repos.messages.list({ conversationId, limit: 100 })).map(
      (row) => row.seq
    )
    assert.deepEqual(seqs, [1, 2], 'seq 必须连续，前端缺口检测才不会误判')
  } finally {
    await h.dispose()
  }
})

test('加人文案：3 人以内逐一点名，超过 3 人用「等 N 人」，并广播给新成员', async () => {
  const h = await createHarness()
  try {
    const two = await createGroup(h.app, h.sids.owner, '两人群', [h.users.b.id])
    assert.equal(
      (
        await call(h.app, 'POST', `/api/conversations/${two}/members`, h.sids.owner, {
          userIds: [h.users.c.id, h.users.d.id]
        })
      ).statusCode,
      200
    )
    const twoSystems = await systemMessages(h.repos, two)
    assert.deepEqual(
      twoSystems.map((row) => (row.content as { text: string }).text),
      ['群主甲 创建了群聊', '群主甲 邀请 员工丙、员工丁 加入了群聊']
    )

    // 4 个人一起拉进来：只点名前三个，用总人数收尾
    const many = await createGroup(h.app, h.sids.owner, '多人群', [h.users.b.id])
    h.bus.published.length = 0
    assert.equal(
      (
        await call(h.app, 'POST', `/api/conversations/${many}/members`, h.sids.owner, {
          userIds: [h.users.c.id, h.users.d.id, h.users.e.id, h.users.outsider.id]
        })
      ).statusCode,
      200
    )
    const manySystems = await systemMessages(h.repos, many)
    assert.equal(
      (manySystems.at(-1)?.content as { text: string }).text,
      '群主甲 邀请 员工丙、员工丁、员工戊 等 4 人 加入了群聊'
    )

    const updates = eventsOf(h.bus, 'conversation_updated')
    assert.deepEqual(
      new Set(updates.map((item) => item.userId)),
      new Set([
        h.users.owner.id,
        h.users.b.id,
        h.users.c.id,
        h.users.d.id,
        h.users.e.id,
        h.users.outsider.id
      ]),
      '被加的人也必须收到 conversation_updated'
    )
    assert.deepEqual(updates[0]?.payload, {
      type: 'conversation_updated',
      conversationId: many,
      conversation: { name: '多人群', memberCount: 6, type: 'group' }
    })
  } finally {
    await h.dispose()
  }
})

test('踢人：被踢者不在成员列表、收到 conversation_removed，其他成员收到人数更新', async () => {
  const h = await createHarness()
  try {
    const conversationId = await createGroup(h.app, h.sids.owner, '踢人群', [
      h.users.b.id,
      h.users.c.id
    ])
    h.bus.published.length = 0

    const res = await call(
      h.app,
      'DELETE',
      `/api/conversations/${conversationId}/members/${h.users.c.id}`,
      h.sids.owner
    )
    assert.equal(res.statusCode, 200)

    const systems = await systemMessages(h.repos, conversationId)
    assert.equal(
      (systems.at(-1)?.content as { text: string }).text,
      '群主甲 将 员工丙 移出了群聊'
    )

    // 被踢的人已经不在成员列表
    const members = (
      await call(h.app, 'GET', `/api/conversations/${conversationId}/members`, h.sids.owner)
    ).json() as { members: Array<{ id: string }> }
    assert.deepEqual(
      members.members.map((row) => row.id).sort(),
      [h.users.owner.id, h.users.b.id].sort()
    )

    const updates = eventsOf(h.bus, 'conversation_updated')
    assert.deepEqual(
      new Set(updates.map((item) => item.userId)),
      new Set([h.users.owner.id, h.users.b.id, h.users.c.id]),
      '当前成员各一份；被踢的人也要收到（让他先看到人数变化）'
    )
    assert.deepEqual(updates[0]?.payload, {
      type: 'conversation_updated',
      conversationId,
      conversation: { name: '踢人群', memberCount: 2, type: 'group' }
    })

    const removed = eventsOf(h.bus, 'conversation_removed')
    assert.deepEqual(
      removed.map((item) => item.userId),
      [h.users.c.id],
      'conversation_removed 只发给被踢的人'
    )
    assert.deepEqual(removed[0]?.payload, {
      type: 'conversation_removed',
      conversationId
    })
  } finally {
    await h.dispose()
  }
})

test('退群：普通成员一条记录；群主退群先写转让、再写退出，均广播给留下的人', async () => {
  const h = await createHarness()
  try {
    const group = await createGroup(h.app, h.sids.owner, '退群群', [
      h.users.b.id,
      h.users.c.id
    ])
    h.bus.published.length = 0

    assert.equal(
      (await call(h.app, 'POST', `/api/conversations/${group}/leave`, h.sids.c)).statusCode,
      200
    )
    const afterMemberLeave = await systemMessages(h.repos, group)
    assert.equal(
      (afterMemberLeave.at(-1)?.content as { text: string }).text,
      '员工丙 退出了群聊'
    )
    assert.deepEqual(
      new Set(eventsOf(h.bus, 'conversation_updated').map((item) => item.userId)),
      new Set([h.users.owner.id, h.users.b.id])
    )

    h.bus.published.length = 0
    const leave = await call(h.app, 'POST', `/api/conversations/${group}/leave`, h.sids.owner)
    assert.equal(leave.statusCode, 200)
    assert.deepEqual((leave.json() as { transferredTo: string }).transferredTo, h.users.b.id)

    const systems = await systemMessages(h.repos, group)
    assert.deepEqual(
      systems.slice(-2).map((row) => (row.content as { text: string }).text),
      ['群主甲 将群主转让给了 员工乙', '群主甲 退出了群聊'],
      '两条记录按发生顺序写入，历史读起来连贯'
    )
    // seq 始终连续：最后两条系统消息与之前的消息没有空洞
    const seqs = (await h.repos.messages.list({ conversationId: group, limit: 100 })).map(
      (row) => row.seq
    )
    assert.deepEqual(seqs, seqs.map((_seq, index) => index + 1))
  } finally {
    await h.dispose()
  }
})

test('改名：写「群名已改为…」并广播新的名字与人数', async () => {
  const h = await createHarness()
  try {
    const group = await createGroup(h.app, h.sids.owner, '旧名字', [h.users.b.id])
    h.bus.published.length = 0

    const res = await call(h.app, 'PATCH', `/api/conversations/${group}`, h.sids.owner, {
      name: '新名字'
    })
    assert.equal(res.statusCode, 200)

    assert.equal(
      ((await systemMessages(h.repos, group)).at(-1)?.content as { text: string }).text,
      '群名已改为「新名字」'
    )
    const updates = eventsOf(h.bus, 'conversation_updated')
    assert.deepEqual(
      new Set(updates.map((item) => item.userId)),
      new Set([h.users.owner.id, h.users.b.id])
    )
    assert.deepEqual(updates[0]?.payload, {
      type: 'conversation_updated',
      conversationId: group,
      conversation: { name: '新名字', memberCount: 2, type: 'group' }
    })
  } finally {
    await h.dispose()
  }
})

test('系统消息不能被撤回：触发者自己调撤回接口也是 403', async () => {
  const h = await createHarness()
  try {
    const group = await createGroup(h.app, h.sids.owner, '撤回测试群', [h.users.b.id])
    const system = (await systemMessages(h.repos, group))[0]
    assert.ok(system !== undefined)

    const res = await call(
      h.app,
      'POST',
      `/api/conversations/${group}/messages/${system.id}/revoke`,
      h.sids.owner
    )
    assert.equal(res.statusCode, 403, '系统消息是群审计记录，不能被本人抹掉')
    assert.deepEqual(res.json(), { error: '系统消息不能撤回' })

    // 库里仍是未撤回状态
    assert.equal((await h.repos.messages.findById(system.id))?.revokedAt, null)
  } finally {
    await h.dispose()
  }
})
