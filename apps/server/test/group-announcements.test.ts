import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AnnouncementCreateInput } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// Phase 1-D：群公告仓储契约测试（fake 与 Prisma 实现共用同一套语义）。
// 覆盖：列表过滤/排序/keyset 翻页、编辑正文清空已读、取消置顶只影响已发布置顶行、
// 定时发布的条件更新、已读幂等与批量查询、到期定时公告筛选。

function tick(): Promise<void> {
  // 让相邻创建的 createdAt 落在不同毫秒上，倒序断言才稳定
  return new Promise((resolve) => setTimeout(resolve, 3))
}

function input(
  conversationId: string,
  overrides: Partial<AnnouncementCreateInput> = {}
): AnnouncementCreateInput {
  return {
    conversationId,
    authorId: 'author-1',
    content: '默认公告',
    status: 'published',
    publishAt: null,
    publishedAt: new Date(),
    pinned: false,
    ...overrides
  }
}

test('announcement create update list and clear reads', async () => {
  const repos = createFakeRepos()
  const conversationId = 'conv-1'

  const pinned = await repos.announcements.create(
    input(conversationId, { content: '置顶公告', pinned: true })
  )
  await tick()
  const normal = await repos.announcements.create(
    input(conversationId, { content: '普通公告', pinned: false })
  )
  await tick()
  const scheduled = await repos.announcements.create(
    input(conversationId, {
      content: '定时公告',
      status: 'scheduled',
      publishAt: new Date(Date.now() + 60_000),
      publishedAt: null,
      pinned: true
    })
  )
  await tick()
  // 其他会话的公告不能混进当前会话列表
  await repos.announcements.create(input('conv-2', { content: '别群公告' }))

  const publishedList = await repos.announcements.listForConversation({
    conversationId,
    includeScheduled: false,
    limit: 10
  })
  assert.deepEqual(
    publishedList.map((row) => row.id),
    [normal.id, pinned.id],
    'includeScheduled=false 只返回已发布公告且按时间倒序'
  )

  const allList = await repos.announcements.listForConversation({
    conversationId,
    includeScheduled: true,
    limit: 10
  })
  assert.deepEqual(
    allList.map((row) => row.id),
    [scheduled.id, normal.id, pinned.id],
    'includeScheduled=true 返回全部状态且按时间倒序'
  )

  // keyset 游标翻页：每页 2 条，不重复、不遗漏
  const firstPage = await repos.announcements.listForConversation({
    conversationId,
    includeScheduled: true,
    limit: 2
  })
  assert.deepEqual(
    firstPage.map((row) => row.id),
    [scheduled.id, normal.id]
  )
  const last = firstPage[firstPage.length - 1]
  assert.ok(last)
  const secondPage = await repos.announcements.listForConversation({
    conversationId,
    includeScheduled: true,
    limit: 2,
    before: { createdAt: last.createdAt, id: last.id }
  })
  assert.deepEqual(
    secondPage.map((row) => row.id),
    [pinned.id]
  )

  // 已取消公告对普通列表不可见，但 includeScheduled=true 仍能看到
  const canceled = await repos.announcements.update(scheduled.id, { status: 'canceled' })
  assert.equal(canceled?.status, 'canceled')
  const afterCancel = await repos.announcements.listForConversation({
    conversationId,
    includeScheduled: false,
    limit: 10
  })
  assert.deepEqual(
    afterCancel.map((row) => row.id),
    [normal.id, pinned.id]
  )
  const allAfterCancel = await repos.announcements.listForConversation({
    conversationId,
    includeScheduled: true,
    limit: 10
  })
  assert.deepEqual(
    allAfterCancel.map((row) => row.id),
    [scheduled.id, normal.id, pinned.id]
  )

  // 编辑正文并 clearReads：已读回执全部清空，正文更新
  await repos.announcements.markRead(pinned.id, 'user-a', new Date())
  await repos.announcements.markRead(pinned.id, 'user-b', new Date())
  assert.equal((await repos.announcements.listReads(pinned.id)).length, 2)

  const updated = await repos.announcements.update(pinned.id, {
    content: '新正文',
    clearReads: true
  })
  assert.equal(updated?.content, '新正文')
  assert.deepEqual(await repos.announcements.listReads(pinned.id), [])
  assert.equal((await repos.announcements.findById(pinned.id))?.content, '新正文')
})

test('unpinPublished only unpins published pinned rows except given id', async () => {
  const repos = createFakeRepos()
  const conversationId = 'conv-1'

  const keep = await repos.announcements.create(
    input(conversationId, { content: '保留置顶', pinned: true })
  )
  await tick()
  const other = await repos.announcements.create(
    input(conversationId, { content: '另一条已发布置顶', pinned: true })
  )
  await tick()
  const scheduledPinned = await repos.announcements.create(
    input(conversationId, {
      content: '定时置顶',
      status: 'scheduled',
      publishAt: new Date(Date.now() + 60_000),
      publishedAt: null,
      pinned: true
    })
  )
  const otherConversation = await repos.announcements.create(
    input('conv-2', { content: '别群置顶', pinned: true })
  )

  // findPinnedPublished 取该会话最新一条已发布置顶公告
  assert.equal((await repos.announcements.findPinnedPublished(conversationId))?.id, other.id)

  await repos.announcements.unpinPublished(conversationId, keep.id)

  assert.equal((await repos.announcements.findById(keep.id))?.pinned, true)
  assert.equal((await repos.announcements.findById(other.id))?.pinned, false)
  // scheduled 的 pinned 只是发布后意愿，不参与 unpinPublished
  assert.equal((await repos.announcements.findById(scheduledPinned.id))?.pinned, true)
  // 其他会话不受影响
  assert.equal((await repos.announcements.findById(otherConversation.id))?.pinned, true)
  assert.equal((await repos.announcements.findPinnedPublished(conversationId))?.id, keep.id)

  // 不传 exceptId 时取消该会话所有已发布置顶
  await repos.announcements.unpinPublished(conversationId)
  assert.equal((await repos.announcements.findById(keep.id))?.pinned, false)
  assert.equal(await repos.announcements.findPinnedPublished(conversationId), null)
})

test('markPublishedIfScheduled is conditional', async () => {
  const repos = createFakeRepos()
  const conversationId = 'conv-1'
  const dueAt = new Date('2026-12-22T10:00:00.000Z')
  const scheduled = await repos.announcements.create(
    input(conversationId, {
      content: '定时公告',
      status: 'scheduled',
      publishAt: dueAt,
      publishedAt: null,
      pinned: true
    })
  )
  const published = await repos.announcements.create(
    input('conv-1', { id: 'announcement-fixed', content: '已发布', publishedAt: dueAt })
  )
  assert.equal((await repos.announcements.findById('announcement-fixed'))?.id, published.id)
  const canceled = await repos.announcements.create(
    input(conversationId, { content: '已取消', status: 'canceled', publishedAt: null })
  )

  const now = new Date('2026-12-22T10:00:01.000Z')
  const marked = await repos.announcements.markPublishedIfScheduled(scheduled.id, now)
  assert.equal(marked?.status, 'published')
  assert.equal(marked?.publishedAt?.getTime(), now.getTime())
  assert.equal((await repos.announcements.findById(scheduled.id))?.status, 'published')

  // 再次调用不重复发布，也不覆盖 publishedAt
  const later = new Date('2026-12-22T10:05:00.000Z')
  assert.equal(await repos.announcements.markPublishedIfScheduled(scheduled.id, later), null)
  assert.equal(
    (await repos.announcements.findById(scheduled.id))?.publishedAt?.getTime(),
    now.getTime()
  )

  // published / canceled / 不存在的行都返回 null
  assert.equal(await repos.announcements.markPublishedIfScheduled(published.id, later), null)
  assert.equal(await repos.announcements.markPublishedIfScheduled(canceled.id, later), null)
  assert.equal(await repos.announcements.markPublishedIfScheduled('missing', later), null)
})

test('markRead is idempotent', async () => {
  const repos = createFakeRepos()
  const conversationId = 'conv-1'
  const now = new Date('2026-12-22T09:00:00.000Z')

  const due = await repos.announcements.create(
    input(conversationId, {
      content: '到点定时',
      status: 'scheduled',
      publishAt: new Date(now.getTime() - 1000),
      publishedAt: null
    })
  )
  const boundary = await repos.announcements.create(
    input(conversationId, {
      content: '正好到点',
      status: 'scheduled',
      publishAt: now,
      publishedAt: null
    })
  )
  await repos.announcements.create(
    input(conversationId, {
      content: '未到点定时',
      status: 'scheduled',
      publishAt: new Date(now.getTime() + 60_000),
      publishedAt: null
    })
  )
  await repos.announcements.create(
    input(conversationId, {
      content: '没有发布时间',
      status: 'scheduled',
      publishAt: null,
      publishedAt: null
    })
  )
  await repos.announcements.create(
    input(conversationId, {
      content: '已发布但 publishAt 已到',
      status: 'published',
      publishAt: new Date(now.getTime() - 5000),
      publishedAt: new Date(now.getTime() - 5000)
    })
  )
  await repos.announcements.create(
    input(conversationId, {
      content: '已取消但 publishAt 已到',
      status: 'canceled',
      publishAt: new Date(now.getTime() - 5000),
      publishedAt: null
    })
  )

  const dueRows = await repos.announcements.listDueScheduled(now)
  assert.deepEqual(
    dueRows.map((row) => row.id).sort(),
    [due.id, boundary.id].sort(),
    'listDueScheduled 只返回到点的 scheduled 公告'
  )

  const a1 = await repos.announcements.create(input(conversationId, { content: '公告一' }))
  const a2 = await repos.announcements.create(input(conversationId, { content: '公告二' }))

  const firstReadAt = new Date('2026-12-22T11:00:00.000Z')
  const secondReadAt = new Date('2026-12-22T11:05:00.000Z')
  await repos.announcements.markRead(a1.id, 'user-a', firstReadAt)
  await repos.announcements.markRead(a1.id, 'user-a', secondReadAt)
  await repos.announcements.markRead(a1.id, 'user-b', secondReadAt)
  await repos.announcements.markRead(a2.id, 'user-b', secondReadAt)

  const reads = await repos.announcements.listReads(a1.id)
  assert.equal(reads.length, 2)
  const readA = reads.find((row) => row.userId === 'user-a')
  assert.ok(readA)
  assert.equal(readA.readAt.getTime(), firstReadAt.getTime(), '重复 markRead 不覆盖首次 readAt')
  const readB = reads.find((row) => row.userId === 'user-b')
  assert.ok(readB)
  assert.equal(readB.readAt.getTime(), secondReadAt.getTime())

  assert.deepEqual(
    await repos.announcements.listReadAnnouncementIds('user-a', [a1.id, a2.id, 'missing']),
    new Set([a1.id])
  )
  assert.deepEqual(
    await repos.announcements.listReadAnnouncementIds('user-b', [a1.id, a2.id]),
    new Set([a1.id, a2.id])
  )
  assert.deepEqual(await repos.announcements.listReadAnnouncementIds('user-a', []), new Set())
})
