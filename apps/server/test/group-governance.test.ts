import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { createBusStub, type BusStub } from '../src/chat/bus.ts'
import { loadConfig } from '../src/config.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// 组织协同（群公告 / 群文件 / 群待办）HTTP 接口测试：只跑内存 fake + 内存总线。
// 三条铁律与群管理一致：
// 1. 未登录一律 401；
// 2. 非成员一律 404（不泄露群是否存在）；
// 3. 成员但权限不足 403（公告只有 owner/admin、勾选只有创建者/被指派人）。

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
  users: { owner: UserRow; member: UserRow; other: UserRow; outsider: UserRow }
  sids: { owner: string; member: string; other: string; outsider: string }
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

async function createHarness(): Promise<Harness> {
  const repos = createFakeRepos()
  const owner = await seedUser(repos, 'OWNER', '群主甲', '研发部')
  const member = await seedUser(repos, 'MEMBER', '员工乙', '产品部')
  const other = await seedUser(repos, 'OTHER', '员工丁', '测试部')
  const outsider = await seedUser(repos, 'OUTSIDER', '员工丙', '运营部')

  const bus = createBusStub()
  const app = buildApp({ config, repos, bus })

  const ttlMs = 60 * 60 * 1000
  const sids = {
    owner: await repos.sessions.create(owner.id, ttlMs),
    member: await repos.sessions.create(member.id, ttlMs),
    other: await repos.sessions.create(other.id, ttlMs),
    outsider: await repos.sessions.create(outsider.id, ttlMs)
  }
  return { app, repos, bus, users: { owner, member, other, outsider }, sids }
}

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

/** 造一条「带附件的消息」：附件已绑定、消息未撤回，等价于真实发文件流程的落库结果 */
async function seedAttachmentMessage(
  repos: Repos,
  input: {
    conversationId: string
    senderId: string
    name: string
    kind: 'image' | 'file' | 'voice'
  }
): Promise<{ attachmentId: string; messageId: string }> {
  const attachment = await repos.attachments.create({
    messageId: null,
    uploaderId: input.senderId,
    kind: input.kind,
    objectKey: randomUUID(),
    name: input.name,
    size: 1024,
    mime: input.kind === 'image' ? 'image/png' : 'application/octet-stream',
    width: null,
    height: null,
    duration: input.kind === 'voice' ? 3 : null
  })
  const { message } = await repos.messages.appendWithAttachment({
    conversationId: input.conversationId,
    senderId: input.senderId,
    clientMsgId: randomUUID(),
    type: input.kind,
    content: { text: '' },
    attachmentId: attachment.id
  })
  return { attachmentId: attachment.id, messageId: message.id }
}

/** 总线里某类事件的载荷（同一事件会按成员各发一条，测试按 type 过滤） */
function eventsOf(bus: BusStub, type: string): Array<Record<string, unknown>> {
  return bus.published
    .map((entry) => entry.payload)
    .filter(
      (payload): payload is Record<string, unknown> =>
        typeof payload === 'object' && payload !== null && (payload as { type?: unknown }).type === type
    )
}

test('六个组织协同接口未登录一律 401', async () => {
  const { app } = await createHarness()
  try {
    const cases: Array<['GET' | 'POST' | 'PATCH' | 'DELETE', string, object?]> = [
      ['PATCH', '/api/conversations/x/announcement', { text: '公告' }],
      ['GET', '/api/conversations/x/files'],
      ['POST', '/api/conversations/x/todos', { text: '待办' }],
      ['GET', '/api/conversations/x/todos'],
      ['PATCH', '/api/conversations/x/todos/t1', { done: true }],
      ['DELETE', '/api/conversations/x/todos/t1']
    ]

    for (const [method, url, payload] of cases) {
      const res = await call(app, method, url, undefined, payload)
      assert.equal(res.statusCode, 401, `${method} ${url}`)
      assert.deepEqual(res.json(), { error: '未登录' })
    }
  } finally {
    await app.close()
  }
})

test('公告：owner/admin 可改，member 403、非成员 404、超 2000 字 400，成功后广播', async () => {
  const { app, repos, bus, users, sids } = await createHarness()
  try {
    const groupId = await createGroup(app, sids.owner, '公告群', [users.member.id])

    const ok = await call(app, 'PATCH', `/api/conversations/${groupId}/announcement`, sids.owner, {
      text: '  每周五 18:00 前提交周报  '
    })
    assert.equal(ok.statusCode, 200, ok.body)
    const okBody = ok.json() as { conversationId: string; announcement: string | null }
    assert.equal(okBody.conversationId, groupId)
    assert.equal(okBody.announcement, '每周五 18:00 前提交周报', '两端空白必须去掉')

    // 会话列表带上公告：前端进群前就能显示公告条
    const list = (await call(app, 'GET', '/api/conversations', sids.member)).json() as {
      conversations: Array<{ id: string; announcement: string | null }>
    }
    assert.equal(
      list.conversations.find((row) => row.id === groupId)?.announcement,
      '每周五 18:00 前提交周报'
    )

    // 公告变更广播给每个成员（owner + member），事件体带 conversationId 与 announcement
    const updates = eventsOf(bus, 'conversation_updated')
    assert.ok(updates.length >= 2, '两个群成员都应收到公告事件')
    assert.deepEqual(
      new Set(bus.published.filter((e) => (e.payload as { type?: string }).type === 'conversation_updated').map((e) => e.userId)),
      new Set([users.owner.id, users.member.id])
    )
    assert.equal(updates[0]?.conversationId, groupId)
    assert.equal(updates[0]?.announcement, '每周五 18:00 前提交周报')

    // 普通成员不能改
    const denied = await call(
      app,
      'PATCH',
      `/api/conversations/${groupId}/announcement`,
      sids.member,
      { text: '成员改的公告' }
    )
    assert.equal(denied.statusCode, 403)
    assert.match((denied.json() as { error: string }).error, /[\u4e00-\u9fa5]/)
    assert.equal((await repos.groups.roleOf(groupId, users.member.id)), 'member')
    assert.equal(
      (await repos.conversations.findById(groupId))?.announcement,
      '每周五 18:00 前提交周报',
      '越权请求不能产生任何副作用'
    )

    // 非成员：即使请求体畸形也必须先撞 404
    for (const payload of [{ text: '外人写的' }, {}]) {
      const res = await call(
        app,
        'PATCH',
        `/api/conversations/${groupId}/announcement`,
        sids.outsider,
        payload
      )
      assert.equal(res.statusCode, 404)
      assert.deepEqual(res.json(), { error: '会话不存在' })
    }

    // 超长：400，且不静默截断
    const tooLong = await call(
      app,
      'PATCH',
      `/api/conversations/${groupId}/announcement`,
      sids.owner,
      { text: '字'.repeat(2001) }
    )
    assert.equal(tooLong.statusCode, 400)
    assert.match((tooLong.json() as { error: string }).error, /2000/)
    assert.equal(
      (await repos.conversations.findById(groupId))?.announcement,
      '每周五 18:00 前提交周报'
    )

    // 空串 = 清空（落库 null）
    const cleared = await call(
      app,
      'PATCH',
      `/api/conversations/${groupId}/announcement`,
      sids.owner,
      { text: '   ' }
    )
    assert.equal(cleared.statusCode, 200)
    assert.equal((cleared.json() as { announcement: string | null }).announcement, null)
    assert.equal((await repos.conversations.findById(groupId))?.announcement, null)
  } finally {
    await app.close()
  }
})

test('群文件：只返回本会话可见附件，撤回/未绑定不出现，kind 过滤生效，非成员 404', async () => {
  const { app, repos, users, sids } = await createHarness()
  try {
    const groupId = await createGroup(app, sids.owner, '文件群', [users.member.id])
    const otherGroupId = await createGroup(app, sids.owner, '另一个群', [users.member.id])

    const file = await seedAttachmentMessage(repos, {
      conversationId: groupId,
      senderId: users.member.id,
      name: '需求文档.pdf',
      kind: 'file'
    })
    const image = await seedAttachmentMessage(repos, {
      conversationId: groupId,
      senderId: users.owner.id,
      name: '架构图.png',
      kind: 'image'
    })
    const revoked = await seedAttachmentMessage(repos, {
      conversationId: groupId,
      senderId: users.owner.id,
      name: '已撤回.png',
      kind: 'image'
    })
    // 别的群的附件不能混进来
    await seedAttachmentMessage(repos, {
      conversationId: otherGroupId,
      senderId: users.owner.id,
      name: '别的群.pdf',
      kind: 'file'
    })
    // 刚上传、还没随消息发出的附件不是「群文件」
    await repos.attachments.create({
      messageId: null,
      uploaderId: users.owner.id,
      kind: 'file',
      objectKey: randomUUID(),
      name: '孤儿文件.bin',
      size: 10,
      mime: 'application/octet-stream',
      width: null,
      height: null,
      duration: null
    })

    const revokedRow = await repos.messages.revoke({
      messageId: revoked.messageId,
      senderId: users.owner.id,
      now: new Date(),
      windowMs: 5 * 60 * 1000
    })
    assert.ok(revokedRow !== null, '测试前置：撤回必须成功')

    const res = await call(app, 'GET', `/api/conversations/${groupId}/files`, sids.member)
    assert.equal(res.statusCode, 200, res.body)
    const body = res.json() as {
      files: Array<{
        attachmentId: string
        name: string
        size: number
        mime: string
        kind: string
        uploaderName: string
        messageId: string
        createdAt: string
      }>
    }
    const names = body.files.map((row) => row.name).sort()
    assert.deepEqual(names, ['架构图.png', '需求文档.pdf'])

    const pdf = body.files.find((row) => row.name === '需求文档.pdf')
    assert.deepEqual(pdf, {
      attachmentId: file.attachmentId,
      name: '需求文档.pdf',
      size: 1024,
      mime: 'application/octet-stream',
      kind: 'file',
      uploaderName: '员工乙',
      messageId: file.messageId,
      createdAt: pdf?.createdAt
    })
    assert.equal(typeof pdf?.createdAt, 'string', 'Date 经 JSON 序列化成 ISO 串')

    // kind 过滤
    const images = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/files?kind=image`,
      sids.member
    )
    assert.equal(images.statusCode, 200)
    assert.deepEqual(
      (images.json() as { files: Array<{ name: string }> }).files.map((row) => row.name),
      ['架构图.png'],
      '已撤回的图片不能因为过滤条件而复活'
    )

    const voices = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/files?kind=voice`,
      sids.member
    )
    assert.deepEqual((voices.json() as { files: unknown[] }).files, [])

    // 非成员一律 404
    const outsider = await call(app, 'GET', `/api/conversations/${groupId}/files`, sids.outsider)
    assert.equal(outsider.statusCode, 404)
    assert.deepEqual(outsider.json(), { error: '会话不存在' })
    assert.equal(image.messageId.length > 0, true)
  } finally {
    await app.close()
  }
})

test('群待办：成员可建；勾选仅创建者/被指派人；删除仅创建者或 owner/admin；非成员 404', async () => {
  const { app, repos, bus, users, sids } = await createHarness()
  try {
    const groupId = await createGroup(app, sids.owner, '待办群', [
      users.member.id,
      users.other.id
    ])

    // member 创建并指派给 owner
    const created = await call(app, 'POST', `/api/conversations/${groupId}/todos`, sids.member, {
      text: '  更新部署文档  ',
      assigneeId: users.owner.id
    })
    assert.equal(created.statusCode, 200, created.body)
    const todo = (created.json() as {
      todo: {
        id: string
        conversationId: string
        creatorId: string
        text: string
        assigneeId: string | null
        done: boolean
        doneBy: string | null
        doneAt: string | null
      }
    }).todo
    assert.equal(todo.conversationId, groupId)
    assert.equal(todo.creatorId, users.member.id)
    assert.equal(todo.text, '更新部署文档')
    assert.equal(todo.assigneeId, users.owner.id)
    assert.equal(todo.done, false)
    assert.equal(todo.doneBy, null)

    // 创建成功广播 todo_updated
    const createdEvents = eventsOf(bus, 'todo_updated')
    assert.ok(createdEvents.length >= 3, '三个群成员都应收到待办事件')
    assert.equal(createdEvents[0]?.conversationId, groupId)
    assert.equal((createdEvents[0]?.todo as { id: string }).id, todo.id)

    // 列表：成员都能看
    const list = await call(app, 'GET', `/api/conversations/${groupId}/todos`, sids.other)
    assert.equal(list.statusCode, 200)
    assert.deepEqual(
      (list.json() as { todos: Array<{ id: string }> }).todos.map((row) => row.id),
      [todo.id]
    )

    // other 既不是创建者也不是被指派人 → 403
    const forbidden = await call(
      app,
      'PATCH',
      `/api/conversations/${groupId}/todos/${todo.id}`,
      sids.other,
      { done: true }
    )
    assert.equal(forbidden.statusCode, 403)
    assert.match((forbidden.json() as { error: string }).error, /[\u4e00-\u9fa5]/)

    // 被指派人可以勾选完成
    const done = await call(
      app,
      'PATCH',
      `/api/conversations/${groupId}/todos/${todo.id}`,
      sids.owner,
      { done: true }
    )
    assert.equal(done.statusCode, 200)
    const doneTodo = (done.json() as { todo: { done: boolean; doneBy: string | null; doneAt: string | null } })
      .todo
    assert.equal(doneTodo.done, true)
    assert.equal(doneTodo.doneBy, users.owner.id)
    assert.equal(typeof doneTodo.doneAt, 'string')

    // ?done=false 过滤掉已完成
    const pending = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/todos?done=false`,
      sids.member
    )
    assert.deepEqual((pending.json() as { todos: unknown[] }).todos, [])
    const completed = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/todos?done=true`,
      sids.member
    )
    assert.equal((completed.json() as { todos: unknown[] }).todos.length, 1)

    // 删除：普通成员 other 不是创建者 → 403；创建者 member 可删
    const deniedDelete = await call(
      app,
      'DELETE',
      `/api/conversations/${groupId}/todos/${todo.id}`,
      sids.other
    )
    assert.equal(deniedDelete.statusCode, 403)

    const deleted = await call(
      app,
      'DELETE',
      `/api/conversations/${groupId}/todos/${todo.id}`,
      sids.member
    )
    assert.equal(deleted.statusCode, 200)
    assert.deepEqual(deleted.json(), { ok: true })
    assert.equal(await repos.todos.findById(todo.id), null)

    // owner（群主）可以删别人创建的待办
    const byOwner = await call(app, 'POST', `/api/conversations/${groupId}/todos`, sids.member, {
      text: '群主可删的待办'
    })
    const ownerTodoId = (byOwner.json() as { todo: { id: string } }).todo.id
    const removedByOwner = await call(
      app,
      'DELETE',
      `/api/conversations/${groupId}/todos/${ownerTodoId}`,
      sids.owner
    )
    assert.equal(removedByOwner.statusCode, 200)

    // 非成员：列表/创建/勾选/删除全是 404
    const outsiderCases: Array<['GET' | 'POST' | 'PATCH' | 'DELETE', string, object?]> = [
      ['GET', `/api/conversations/${groupId}/todos`],
      ['POST', `/api/conversations/${groupId}/todos`, { text: '外人建的' }],
      ['PATCH', `/api/conversations/${groupId}/todos/${todo.id}`, { done: true }],
      ['DELETE', `/api/conversations/${groupId}/todos/${todo.id}`]
    ]
    for (const [method, url, payload] of outsiderCases) {
      const res = await call(app, method, url, sids.outsider, payload)
      assert.equal(res.statusCode, 404, `${method} ${url}`)
      assert.deepEqual(res.json(), { error: '会话不存在' })
    }

    // 待办内容和指派校验
    for (const payload of [
      { text: '   ' },
      { text: 123 },
      { text: '指派给外人', assigneeId: users.outsider.id }
    ]) {
      const res = await call(app, 'POST', `/api/conversations/${groupId}/todos`, sids.member, payload)
      assert.equal(res.statusCode, 400, JSON.stringify(payload))
    }
    const tooLong = await call(
      app,
      'POST',
      `/api/conversations/${groupId}/todos`,
      sids.member,
      { text: '字'.repeat(501) }
    )
    assert.equal(tooLong.statusCode, 400)

    // 待办 id 不属于该会话 → 404（不能借别的群 id 越权）
    const otherGroupId = await createGroup(app, sids.owner, '另一个待办群', [users.member.id])
    const stray = await call(
      app,
      'PATCH',
      `/api/conversations/${otherGroupId}/todos/${todo.id}`,
      sids.member,
      { done: true }
    )
    assert.equal(stray.statusCode, 404)
    assert.deepEqual(stray.json(), { error: '待办不存在' })
  } finally {
    await app.close()
  }
})
