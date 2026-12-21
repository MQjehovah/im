import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { createBusStub, type BusStub } from '../src/chat/bus.ts'
import { loadConfig } from '../src/config.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// Phase 1-D：群公告 HTTP 路由、sweeper preHandler/timer 与 WS 广播测试。
// 使用内存 fake + 内存总线；覆盖发布/定时/取消/置顶/已读/统计/权限/校验与旧接口回归。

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

interface AnnouncementDto {
  id: string
  conversationId: string
  authorId: string
  content: string
  status: 'scheduled' | 'published' | 'canceled'
  publishAt: string | null
  publishedAt: string | null
  pinned: boolean
  createdAt: string
  updatedAt: string
}

interface AnnouncementViewDto extends AnnouncementDto {
  read: boolean
}

interface AnnouncementListDto {
  announcements: AnnouncementViewDto[]
  nextCursor: string | null
  current: {
    id: string
    content: string
    publishedAt: string | null
    read: boolean
  } | null
}

interface MutationDto {
  announcement: AnnouncementDto
  current: string | null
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

/** 从指定下标起筛选 conversation_updated 事件（公告类事件体带 announcement 字段） */
function conversationUpdates(bus: BusStub, since = 0): Array<Record<string, unknown>> {
  return bus.published
    .slice(since)
    .map((entry) => entry.payload)
    .filter(
      (payload): payload is Record<string, unknown> =>
        typeof payload === 'object' &&
        payload !== null &&
        (payload as { type?: unknown }).type === 'conversation_updated'
    )
}

/** 公告变更广播的接收者 id（同一条事件会按成员各发一份） */
function updateRecipients(bus: BusStub, since = 0): string[] {
  return bus.published
    .slice(since)
    .filter(
      (entry) =>
        typeof entry.payload === 'object' &&
        entry.payload !== null &&
        (entry.payload as { type?: unknown }).type === 'conversation_updated'
    )
    .map((entry) => entry.userId)
}

test('管理员立即发布公告：200 响应、广播成员、成员列表与已读确认', async () => {
  const { app, repos, bus, users, sids } = await createHarness()
  try {
    const groupId = await createGroup(app, sids.owner, '公告群', [users.member.id])

    const created = await call(
      app,
      'POST',
      `/api/conversations/${groupId}/announcements`,
      sids.owner,
      { content: '  每周五 18:00 前提交周报  ' }
    )
    assert.equal(created.statusCode, 200, created.body)
    const createdBody = created.json() as MutationDto
    const announcementId = createdBody.announcement.id
    assert.equal(createdBody.announcement.status, 'published')
    assert.equal(createdBody.announcement.pinned, true)
    assert.equal(createdBody.announcement.content, '每周五 18:00 前提交周报')
    assert.equal(createdBody.current, '每周五 18:00 前提交周报')
    assert.equal(
      (await repos.conversations.findById(groupId))?.announcement,
      '每周五 18:00 前提交周报'
    )

    // 广播给群内每个成员
    const updates = conversationUpdates(bus)
    assert.equal(updates.length, 2, '群主与成员各收到一条公告变更事件')
    assert.deepEqual(new Set(updateRecipients(bus)), new Set([users.owner.id, users.member.id]))
    for (const update of updates) {
      assert.equal(update.type, 'conversation_updated')
      assert.equal(update.conversationId, groupId)
      assert.equal(update.announcement, '每周五 18:00 前提交周报')
    }

    // 成员首次查看：未读，当前置顶也未读
    const firstList = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/announcements`,
      sids.member
    )
    assert.equal(firstList.statusCode, 200, firstList.body)
    const firstBody = firstList.json() as AnnouncementListDto
    assert.equal(firstBody.announcements.length, 1)
    assert.equal(firstBody.announcements[0]?.id, announcementId)
    assert.equal(firstBody.announcements[0]?.read, false)
    assert.equal(firstBody.current?.content, '每周五 18:00 前提交周报')
    assert.equal(firstBody.current?.read, false)
    assert.equal(firstBody.nextCursor, null)

    // 确认已读
    const read = await call(
      app,
      'POST',
      `/api/conversations/${groupId}/announcements/${announcementId}/read`,
      sids.member
    )
    assert.equal(read.statusCode, 200, read.body)
    const readBody = read.json() as { ok: boolean; readAt: string }
    assert.equal(readBody.ok, true)
    assert.equal(Number.isNaN(new Date(readBody.readAt).getTime()), false)

    // 再次查看：公告与当前置顶都已读
    const secondList = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/announcements`,
      sids.member
    )
    const secondBody = secondList.json() as AnnouncementListDto
    assert.equal(secondBody.announcements[0]?.read, true)
    assert.equal(secondBody.current?.read, true)
  } finally {
    await app.close()
  }
})

test('定时公告：未来时间创建为 scheduled 不广播、成员不可见、管理员可见、可取消', async () => {
  const { app, bus, users, sids } = await createHarness()
  try {
    const groupId = await createGroup(app, sids.owner, '定时群', [users.member.id])
    const future = new Date(Date.now() + 60 * 60 * 1000)

    const created = await call(
      app,
      'POST',
      `/api/conversations/${groupId}/announcements`,
      sids.owner,
      { content: '明天上午的定时公告', publishAt: future.toISOString() }
    )
    assert.equal(created.statusCode, 200, created.body)
    const createdBody = created.json() as MutationDto
    const announcementId = createdBody.announcement.id
    assert.equal(createdBody.announcement.status, 'scheduled')
    assert.equal(createdBody.current, null)
    assert.equal(conversationUpdates(bus).length, 0, '定时创建不应触发广播')

    // 成员看不到定时公告
    const memberList = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/announcements`,
      sids.member
    )
    assert.equal(memberList.statusCode, 200, memberList.body)
    const memberBody = memberList.json() as AnnouncementListDto
    assert.equal(memberBody.announcements.length, 0)
    assert.equal(memberBody.current, null)

    // 管理员可以看到定时公告
    const ownerList = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/announcements`,
      sids.owner
    )
    assert.equal(ownerList.statusCode, 200, ownerList.body)
    const ownerBody = ownerList.json() as AnnouncementListDto
    assert.equal(ownerBody.announcements.length, 1)
    assert.equal(ownerBody.announcements[0]?.id, announcementId)
    assert.equal(ownerBody.announcements[0]?.status, 'scheduled')

    // 取消定时公告
    const canceled = await call(
      app,
      'PATCH',
      `/api/conversations/${groupId}/announcements/${announcementId}`,
      sids.owner,
      { cancel: true }
    )
    assert.equal(canceled.statusCode, 200, canceled.body)
    const canceledBody = canceled.json() as MutationDto
    assert.equal(canceledBody.announcement.status, 'canceled')
    assert.equal(canceledBody.current, null)
    assert.equal(conversationUpdates(bus).length, 0, '取消定时不应触发广播')

    const afterCancel = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/announcements`,
      sids.owner
    )
    const afterCancelBody = afterCancel.json() as AnnouncementListDto
    assert.equal(afterCancelBody.announcements[0]?.status, 'canceled')

    // 成员仍然看不到已取消公告
    const memberAfter = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/announcements`,
      sids.member
    )
    assert.equal((memberAfter.json() as AnnouncementListDto).announcements.length, 0)
  } finally {
    await app.close()
  }
})

test('定时到点：GET /api/conversations 触发 sweep 发布并只广播一次', async () => {
  const { app, repos, bus, users, sids } = await createHarness()
  try {
    const groupId = await createGroup(app, sids.owner, '到点群', [users.member.id])
    const due = await repos.announcements.create({
      conversationId: groupId,
      authorId: users.owner.id,
      content: '到点自动发布',
      status: 'scheduled',
      publishAt: new Date(Date.now() - 1000),
      publishedAt: null,
      pinned: true
    })

    // 触发前没有任何广播
    assert.equal(conversationUpdates(bus).length, 0)

    const list = await call(app, 'GET', '/api/conversations', sids.member)
    assert.equal(list.statusCode, 200, list.body)
    const listBody = list.json() as {
      conversations: Array<{ id: string; announcement: string | null }>
    }
    assert.equal(
      listBody.conversations.find((row) => row.id === groupId)?.announcement,
      '到点自动发布'
    )

    const updates = conversationUpdates(bus)
    assert.equal(updates.length, 2, 'sweep 发布后给群主与成员各广播一次')
    assert.deepEqual(new Set(updateRecipients(bus)), new Set([users.owner.id, users.member.id]))
    for (const update of updates) {
      assert.equal(update.conversationId, groupId)
      assert.equal(update.announcement, '到点自动发布')
    }
    const countAfterSweep = conversationUpdates(bus).length

    // 查看公告列表：已发布且成为当前公告；GET announcements 也会触发 preHandler sweep
    const announcements = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/announcements`,
      sids.owner
    )
    assert.equal(announcements.statusCode, 200, announcements.body)
    const body = announcements.json() as AnnouncementListDto
    assert.equal(body.announcements.length, 1)
    assert.equal(body.announcements[0]?.id, due.id)
    assert.equal(body.announcements[0]?.status, 'published')
    assert.equal(body.announcements[0]?.read, false)
    assert.equal(body.current?.content, '到点自动发布')
    assert.equal(body.current?.read, false)
    assert.notEqual(body.announcements[0]?.publishedAt, null)

    // 重复 GET 不应重复广播
    assert.equal((await call(app, 'GET', '/api/conversations', sids.owner)).statusCode, 200)
    assert.equal(
      (
        await call(
          app,
          'GET',
          `/api/conversations/${groupId}/announcements`,
          sids.member
        )
      ).statusCode,
      200
    )
    assert.equal(conversationUpdates(bus).length, countAfterSweep, '重复 sweep 不得重复广播')
  } finally {
    await app.close()
  }
})

test('权限：未登录 401、非成员全 404、成员写 403、成员读统计 403、管理员统计 200、跨会话 404', async () => {
  const { app, users, sids } = await createHarness()
  try {
    const groupId = await createGroup(app, sids.owner, '权限群', [users.member.id])
    const otherGroupId = await createGroup(app, sids.owner, '另一个群', [users.member.id])

    const first = await call(
      app,
      'POST',
      `/api/conversations/${groupId}/announcements`,
      sids.owner,
      { content: '本群公告' }
    )
    assert.equal(first.statusCode, 200, first.body)
    const firstId = (first.json() as MutationDto).announcement.id

    const otherCreated = await call(
      app,
      'POST',
      `/api/conversations/${otherGroupId}/announcements`,
      sids.owner,
      { content: '别群公告' }
    )
    assert.equal(otherCreated.statusCode, 200, otherCreated.body)
    const otherId = (otherCreated.json() as MutationDto).announcement.id

    // 未登录 401
    const unauthCases: Array<['GET' | 'POST' | 'PATCH', string, object?]> = [
      ['GET', `/api/conversations/${groupId}/announcements`],
      ['POST', `/api/conversations/${groupId}/announcements`, { content: 'x' }],
      ['PATCH', `/api/conversations/${groupId}/announcements/${firstId}`, { content: 'x' }],
      ['POST', `/api/conversations/${groupId}/announcements/${firstId}/read`],
      ['GET', `/api/conversations/${groupId}/announcements/${firstId}/reads`]
    ]
    for (const [method, url, payload] of unauthCases) {
      const res = await call(app, method, url, undefined, payload)
      assert.equal(res.statusCode, 401, `${method} ${url}`)
      assert.deepEqual(res.json(), { error: '未登录' })
    }

    // 非成员一律 404「会话不存在」
    const outsiderCases: Array<['GET' | 'POST' | 'PATCH', string, object?]> = [
      ['GET', `/api/conversations/${groupId}/announcements`],
      ['POST', `/api/conversations/${groupId}/announcements`, { content: '外人发公告' }],
      ['PATCH', `/api/conversations/${groupId}/announcements/${firstId}`, { content: '外人改' }],
      ['POST', `/api/conversations/${groupId}/announcements/${firstId}/read`],
      ['GET', `/api/conversations/${groupId}/announcements/${firstId}/reads`]
    ]
    for (const [method, url, payload] of outsiderCases) {
      const res = await call(app, method, url, sids.outsider, payload)
      assert.equal(res.statusCode, 404, `${method} ${url}`)
      assert.deepEqual(res.json(), { error: '会话不存在' })
    }

    // 普通成员：可看列表，写操作 403，读统计 403
    const memberList = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/announcements`,
      sids.member
    )
    assert.equal(memberList.statusCode, 200)

    const memberPost = await call(
      app,
      'POST',
      `/api/conversations/${groupId}/announcements`,
      sids.member,
      { content: '成员发公告' }
    )
    assert.equal(memberPost.statusCode, 403)
    assert.equal(
      (memberPost.json() as { error: string }).error,
      '只有群主或管理员可以管理群公告'
    )

    const memberPatch = await call(
      app,
      'PATCH',
      `/api/conversations/${groupId}/announcements/${firstId}`,
      sids.member,
      { content: '成员改公告' }
    )
    assert.equal(memberPatch.statusCode, 403)

    const memberReads = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/announcements/${firstId}/reads`,
      sids.member
    )
    assert.equal(memberReads.statusCode, 403)
    assert.equal(
      (memberReads.json() as { error: string }).error,
      '只有群主或管理员可以查看公告已读情况'
    )

    // 跨会话的公告 id 一律 404「公告不存在」
    const crossPatch = await call(
      app,
      'PATCH',
      `/api/conversations/${groupId}/announcements/${otherId}`,
      sids.owner,
      { content: '跨群改公告' }
    )
    assert.equal(crossPatch.statusCode, 404)
    assert.deepEqual(crossPatch.json(), { error: '公告不存在' })

    const crossRead = await call(
      app,
      'POST',
      `/api/conversations/${groupId}/announcements/${otherId}/read`,
      sids.member
    )
    assert.equal(crossRead.statusCode, 404)
    assert.deepEqual(crossRead.json(), { error: '公告不存在' })

    const crossReads = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/announcements/${otherId}/reads`,
      sids.owner
    )
    assert.equal(crossReads.statusCode, 404)
    assert.deepEqual(crossReads.json(), { error: '公告不存在' })

    // 已读统计：成员确认后管理员看到完整字段
    const read = await call(
      app,
      'POST',
      `/api/conversations/${groupId}/announcements/${firstId}/read`,
      sids.member
    )
    assert.equal(read.statusCode, 200, read.body)

    const stats = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/announcements/${firstId}/reads`,
      sids.owner
    )
    assert.equal(stats.statusCode, 200, stats.body)
    assert.deepEqual(stats.json(), {
      readCount: 1,
      totalMembers: 2,
      readUserIds: [users.member.id],
      unreadUserIds: [users.owner.id]
    })
  } finally {
    await app.close()
  }
})

test('PATCH 编辑正文清空已读并广播；取消置顶广播 null；取消定时后可重新定时并到点发布', async () => {
  const { app, repos, bus, users, sids } = await createHarness()
  try {
    const groupId = await createGroup(app, sids.owner, '编辑群', [users.member.id])
    const created = await call(
      app,
      'POST',
      `/api/conversations/${groupId}/announcements`,
      sids.owner,
      { content: '初始公告' }
    )
    const announcementId = (created.json() as MutationDto).announcement.id

    // 成员确认已读
    const read = await call(
      app,
      'POST',
      `/api/conversations/${groupId}/announcements/${announcementId}/read`,
      sids.member
    )
    assert.equal(read.statusCode, 200, read.body)
    const beforeList = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/announcements`,
      sids.member
    )
    assert.equal((beforeList.json() as AnnouncementListDto).announcements[0]?.read, true)

    // 编辑正文：清空已读、同步会话公告、广播新正文
    const mark1 = bus.published.length
    const edited = await call(
      app,
      'PATCH',
      `/api/conversations/${groupId}/announcements/${announcementId}`,
      sids.owner,
      { content: '更新后的公告' }
    )
    assert.equal(edited.statusCode, 200, edited.body)
    const editedBody = edited.json() as MutationDto
    assert.equal(editedBody.announcement.content, '更新后的公告')
    assert.equal(editedBody.current, '更新后的公告')
    assert.equal((await repos.conversations.findById(groupId))?.announcement, '更新后的公告')

    const editUpdates = conversationUpdates(bus, mark1)
    assert.equal(editUpdates.length, 2)
    assert.deepEqual(new Set(updateRecipients(bus, mark1)), new Set([users.owner.id, users.member.id]))
    for (const update of editUpdates) {
      assert.equal(update.announcement, '更新后的公告')
    }

    const afterEdit = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/announcements`,
      sids.member
    )
    const afterEditBody = afterEdit.json() as AnnouncementListDto
    assert.equal(afterEditBody.announcements[0]?.read, false, '编辑正文后已读回执必须清空')
    assert.equal(afterEditBody.current?.read, false)

    // 取消置顶：当前公告变 null 并广播 null
    const mark2 = bus.published.length
    const unpinned = await call(
      app,
      'PATCH',
      `/api/conversations/${groupId}/announcements/${announcementId}`,
      sids.owner,
      { pinned: false }
    )
    assert.equal(unpinned.statusCode, 200, unpinned.body)
    const unpinnedBody = unpinned.json() as MutationDto
    assert.equal(unpinnedBody.announcement.pinned, false)
    assert.equal(unpinnedBody.current, null)
    assert.equal((await repos.conversations.findById(groupId))?.announcement, null)

    const unpinUpdates = conversationUpdates(bus, mark2)
    assert.equal(unpinUpdates.length, 2)
    for (const update of unpinUpdates) {
      assert.equal(update.conversationId, groupId)
      assert.equal(update.announcement, null)
    }

    // 未来时间：创建为定时 → 取消 → 重新定时 → 改到过去立即发布
    const mark3 = bus.published.length
    const future = new Date(Date.now() + 60 * 60 * 1000)
    const scheduledRes = await call(
      app,
      'POST',
      `/api/conversations/${groupId}/announcements`,
      sids.owner,
      { content: '定时公告', publishAt: future.toISOString() }
    )
    assert.equal(scheduledRes.statusCode, 200, scheduledRes.body)
    const scheduledBody = scheduledRes.json() as MutationDto
    const scheduledId = scheduledBody.announcement.id
    assert.equal(scheduledBody.announcement.status, 'scheduled')

    const canceled = await call(
      app,
      'PATCH',
      `/api/conversations/${groupId}/announcements/${scheduledId}`,
      sids.owner,
      { cancel: true }
    )
    assert.equal(canceled.statusCode, 200, canceled.body)
    assert.equal((canceled.json() as MutationDto).announcement.status, 'canceled')

    const future2 = new Date(Date.now() + 2 * 60 * 60 * 1000)
    const rescheduled = await call(
      app,
      'PATCH',
      `/api/conversations/${groupId}/announcements/${scheduledId}`,
      sids.owner,
      { publishAt: future2.toISOString() }
    )
    assert.equal(rescheduled.statusCode, 200, rescheduled.body)
    const rescheduledBody = rescheduled.json() as MutationDto
    assert.equal(rescheduledBody.announcement.status, 'scheduled')
    assert.equal(rescheduledBody.announcement.publishAt, future2.toISOString())
    assert.equal(rescheduledBody.current, null)
    assert.equal(conversationUpdates(bus, mark3).length, 0)

    const past = new Date(Date.now() - 1000).toISOString()
    const published = await call(
      app,
      'PATCH',
      `/api/conversations/${groupId}/announcements/${scheduledId}`,
      sids.owner,
      { publishAt: past }
    )
    assert.equal(published.statusCode, 200, published.body)
    const publishedBody = published.json() as MutationDto
    assert.equal(publishedBody.announcement.status, 'published')
    assert.equal(publishedBody.announcement.pinned, true)
    assert.equal(publishedBody.current, '定时公告')
    const publishUpdates = conversationUpdates(bus, mark3)
    assert.equal(publishUpdates.length, 2)
    for (const update of publishUpdates) {
      assert.equal(update.announcement, '定时公告')
    }
  } finally {
    await app.close()
  }
})

test('参数校验：POST 空 content 400、PATCH 空 body 400、非法 cursor 400', async () => {
  const { app, users, sids } = await createHarness()
  try {
    const groupId = await createGroup(app, sids.owner, '校验群', [users.member.id])
    const base = `/api/conversations/${groupId}/announcements`
    const created = await call(app, 'POST', base, sids.owner, { content: '校验用公告' })
    assert.equal(created.statusCode, 200, created.body)
    const announcementId = (created.json() as MutationDto).announcement.id

    const emptyContent = await call(app, 'POST', base, sids.owner, { content: '   ' })
    assert.equal(emptyContent.statusCode, 400)

    const nonStringContent = await call(app, 'POST', base, sids.owner, { content: 123 })
    assert.equal(nonStringContent.statusCode, 400)
    assert.equal((nonStringContent.json() as { error: string }).error, '请求参数有误')

    const missingContent = await call(app, 'POST', base, sids.owner)
    assert.equal(missingContent.statusCode, 400)
    assert.equal((missingContent.json() as { error: string }).error, '请求参数有误')

    const badPublishAt = await call(app, 'POST', base, sids.owner, {
      content: '公告',
      publishAt: '不是时间'
    })
    assert.equal(badPublishAt.statusCode, 400)

    const badPinned = await call(app, 'POST', base, sids.owner, {
      content: '公告',
      pinned: 'yes'
    })
    assert.equal(badPinned.statusCode, 400)
    assert.equal((badPinned.json() as { error: string }).error, '请求参数有误')

    const emptyPatch = await call(
      app,
      'PATCH',
      `${base}/${announcementId}`,
      sids.owner,
      {}
    )
    assert.equal(emptyPatch.statusCode, 400)
    assert.equal(
      (emptyPatch.json() as { error: string }).error,
      '请求参数有误：至少需要一个字段'
    )

    const noBodyPatch = await call(app, 'PATCH', `${base}/${announcementId}`, sids.owner)
    assert.equal(noBodyPatch.statusCode, 400)
    assert.equal(
      (noBodyPatch.json() as { error: string }).error,
      '请求参数有误：至少需要一个字段'
    )

    const invalidCursor = await call(app, 'GET', `${base}?cursor=not-a-cursor`, sids.owner)
    assert.equal(invalidCursor.statusCode, 400)
    assert.equal((invalidCursor.json() as { error: string }).error, 'cursor 参数无效')
  } finally {
    await app.close()
  }
})

test('旧 PATCH /announcement 回归：非空发布广播、空串清空广播 null、返回含 conversation', async () => {
  const { app, repos, bus, users, sids } = await createHarness()
  try {
    const groupId = await createGroup(app, sids.owner, '旧接口群', [users.member.id])
    const url = `/api/conversations/${groupId}/announcement`

    const published = await call(app, 'PATCH', url, sids.owner, { text: '旧接口公告' })
    assert.equal(published.statusCode, 200, published.body)
    const publishedBody = published.json() as {
      conversationId: string
      announcement: string | null
      conversation: { id: string; announcement: string | null }
    }
    assert.equal(publishedBody.conversationId, groupId)
    assert.equal(publishedBody.announcement, '旧接口公告')
    assert.equal(publishedBody.conversation.id, groupId)
    assert.equal(publishedBody.conversation.announcement, '旧接口公告')

    const publishUpdates = conversationUpdates(bus)
    assert.equal(publishUpdates.length, 2)
    assert.deepEqual(new Set(updateRecipients(bus)), new Set([users.owner.id, users.member.id]))
    for (const update of publishUpdates) {
      assert.equal(update.conversationId, groupId)
      assert.equal(update.announcement, '旧接口公告')
    }

    // 新接口能看到旧接口建立的公告，且当前置顶与历史一致
    const list = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/announcements`,
      sids.member
    )
    assert.equal(list.statusCode, 200, list.body)
    const listBody = list.json() as AnnouncementListDto
    assert.equal(listBody.announcements.length, 1)
    const row = listBody.announcements[0]
    assert.ok(row !== undefined)
    assert.equal(row.content, '旧接口公告')
    assert.equal(row.status, 'published')
    assert.equal(row.pinned, true)
    assert.equal(row.read, false)
    assert.equal(listBody.current?.content, '旧接口公告')

    // 成员确认已读，随后旧接口空串清空：保留历史与已读，仅取消置顶
    const read = await call(
      app,
      'POST',
      `/api/conversations/${groupId}/announcements/${row.id}/read`,
      sids.member
    )
    assert.equal(read.statusCode, 200, read.body)

    const mark = bus.published.length
    const cleared = await call(app, 'PATCH', url, sids.owner, { text: '   ' })
    assert.equal(cleared.statusCode, 200, cleared.body)
    const clearedBody = cleared.json() as {
      conversationId: string
      announcement: string | null
      conversation: { id: string; announcement: string | null }
    }
    assert.equal(clearedBody.announcement, null)
    assert.equal(clearedBody.conversation.id, groupId)
    assert.equal(clearedBody.conversation.announcement, null)
    assert.equal((await repos.conversations.findById(groupId))?.announcement, null)

    const clearUpdates = conversationUpdates(bus, mark)
    assert.equal(clearUpdates.length, 2)
    for (const update of clearUpdates) {
      assert.equal(update.conversationId, groupId)
      assert.equal(update.announcement, null)
    }

    const afterClear = await call(
      app,
      'GET',
      `/api/conversations/${groupId}/announcements`,
      sids.member
    )
    const afterClearBody = afterClear.json() as AnnouncementListDto
    assert.equal(afterClearBody.current, null)
    assert.equal(afterClearBody.announcements.length, 1, '清空公告必须保留历史行')
    assert.equal(afterClearBody.announcements[0]?.id, row.id)
    assert.equal(afterClearBody.announcements[0]?.pinned, false)
    assert.equal(afterClearBody.announcements[0]?.read, true, '旧接口清空保留已读回执')
  } finally {
    await app.close()
  }
})
