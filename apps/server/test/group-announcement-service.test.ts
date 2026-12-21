import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFakeRepos } from './fakes.ts'
import {
  ANNOUNCEMENT_MAX_PAGE_LIMIT,
  ANNOUNCEMENT_PAGE_LIMIT,
  createAnnouncement,
  getAnnouncementReads,
  listAnnouncements,
  markAnnouncementRead,
  sweepScheduledAnnouncements,
  updateAnnouncement
} from '../src/chat/announcementHistory.ts'
import { setGroupAnnouncement } from '../src/chat/announcements.ts'
import { ChatError } from '../src/chat/errors.ts'
import type { Repos } from '../src/repos/types.ts'

// Phase 1-D：群公告业务层测试（直接调用业务函数 + 内存 fake，注入固定时间）。
// 覆盖 CRUD 权限/校验、置顶联动、定时发布 sweep、已读与统计、列表分页、旧 PATCH 兼容。

function tick(): Promise<void> {
  // 让相邻创建的 createdAt 落在不同毫秒上，倒序翻页断言才稳定
  return new Promise((resolve) => setTimeout(resolve, 3))
}

async function seedGroup(repos: Repos, name = '公告群'): Promise<string> {
  const conversation = await repos.groups.createGroup({
    ownerId: 'owner',
    name,
    memberIds: ['member', 'other']
  })
  return conversation.id
}

async function expectChatError(
  run: () => Promise<unknown>,
  status: number,
  expected: string | RegExp
): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof ChatError, `应抛出 ChatError，实际为 ${String(error)}`)
    assert.equal(error.status, status)
    if (typeof expected === 'string') {
      assert.equal(error.message, expected)
    } else {
      assert.match(error.message, expected)
    }
    return true
  })
}

test('createAnnouncement publishes immediately and unpins previous pinned', async () => {
  const repos = createFakeRepos()
  const conversationId = await seedGroup(repos)
  const now = new Date('2026-12-22T08:00:00.000Z')

  const first = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '  旧公告  ',
    now
  })
  assert.equal(first.announcement.status, 'published')
  assert.equal(first.announcement.pinned, true)
  assert.equal(first.announcement.content, '旧公告')
  assert.equal(first.announcement.publishedAt?.getTime(), now.getTime())
  assert.equal(first.announcement.publishAt, null)
  assert.equal(first.conversationAnnouncement, '旧公告')
  assert.equal(first.conversationChanged, true)
  assert.equal((await repos.conversations.findById(conversationId))?.announcement, '旧公告')

  // 不置顶的新公告发布后不影响当前会话公告
  const unpinned = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '不置顶公告',
    pinned: false,
    now
  })
  assert.equal(unpinned.announcement.status, 'published')
  assert.equal(unpinned.announcement.pinned, false)
  assert.equal(unpinned.conversationAnnouncement, '旧公告')
  assert.equal(unpinned.conversationChanged, false)
  assert.equal((await repos.announcements.findById(first.announcement.id))?.pinned, true)

  const later = new Date('2026-12-22T08:05:00.000Z')
  const second = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '新公告',
    now: later
  })
  assert.equal(second.announcement.status, 'published')
  assert.equal(second.announcement.pinned, true)
  assert.equal(second.announcement.content, '新公告')
  assert.equal(second.announcement.publishedAt?.getTime(), later.getTime())
  assert.equal(second.conversationAnnouncement, '新公告')
  assert.equal(second.conversationChanged, true)
  assert.equal(
    (await repos.announcements.findById(first.announcement.id))?.pinned,
    false,
    '旧的置顶公告必须被取消置顶'
  )
  assert.equal((await repos.announcements.findById(second.announcement.id))?.pinned, true)
  assert.equal((await repos.conversations.findById(conversationId))?.announcement, '新公告')
})

test('createAnnouncement schedules future and does not change current announcement', async () => {
  const repos = createFakeRepos()
  const conversationId = await seedGroup(repos)
  const now = new Date('2026-12-22T08:00:00.000Z')

  await createAnnouncement(repos, { conversationId, userId: 'owner', content: '当前公告', now })
  const future = new Date(now.getTime() + 60 * 60 * 1000)
  const scheduled = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '定时公告',
    publishAt: future.toISOString(),
    pinned: false,
    now
  })
  assert.equal(scheduled.announcement.status, 'scheduled')
  assert.equal(scheduled.announcement.pinned, false)
  assert.equal(scheduled.announcement.publishedAt, null)
  assert.equal(scheduled.announcement.publishAt?.getTime(), future.getTime())
  assert.equal(scheduled.conversationAnnouncement, '当前公告')
  assert.equal(scheduled.conversationChanged, false)
  assert.equal((await repos.conversations.findById(conversationId))?.announcement, '当前公告')

  // 未传 pinned 默认保存 true（发布后置顶的意愿）
  const scheduledPinned = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '默认置顶的定时公告',
    publishAt: future.toISOString(),
    now
  })
  assert.equal(scheduledPinned.announcement.status, 'scheduled')
  assert.equal(scheduledPinned.announcement.pinned, true)

  // publishAt <= now 立即发布（含恰好等于 now）
  const immediate = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '立即公告',
    publishAt: now.toISOString(),
    now
  })
  assert.equal(immediate.announcement.status, 'published')
  assert.equal(immediate.announcement.publishedAt?.getTime(), now.getTime())
  assert.equal(immediate.announcement.publishAt?.getTime(), now.getTime())
  assert.equal(immediate.announcement.pinned, true)
  assert.equal(immediate.conversationChanged, true)
  assert.equal(immediate.conversationAnnouncement, '立即公告')

  await expectChatError(
    () => createAnnouncement(repos, { conversationId, userId: 'outsider', content: '越权', now }),
    404,
    '会话不存在'
  )
  await expectChatError(
    () => createAnnouncement(repos, { conversationId, userId: 'member', content: '越权', now }),
    403,
    '只有群主或管理员可以管理群公告'
  )
  await expectChatError(
    () => createAnnouncement(repos, { conversationId, userId: 'owner', content: '   ', now }),
    400,
    '公告内容不能为空'
  )
  await expectChatError(
    () =>
      createAnnouncement(repos, {
        conversationId,
        userId: 'owner',
        content: '字'.repeat(2001),
        now
      }),
    400,
    /2000/
  )
  await expectChatError(
    () =>
      createAnnouncement(repos, {
        conversationId,
        userId: 'owner',
        content: '非法时间',
        publishAt: 'not-a-date',
        now
      }),
    400,
    '定时发布时间无效'
  )
  await expectChatError(
    () =>
      createAnnouncement(repos, {
        conversationId,
        userId: 'owner',
        content: '非法数字时间',
        publishAt: 1734854400000,
        now
      }),
    400,
    '定时发布时间无效'
  )
})

test('sweep publishes due scheduled once and unpins previous', async () => {
  const repos = createFakeRepos()
  const conversationId = await seedGroup(repos, '定时群')
  const quietConversationId = await seedGroup(repos, '不置顶定时群')
  const now = new Date('2026-12-22T08:00:00.000Z')

  await createAnnouncement(repos, { conversationId, userId: 'owner', content: '原置顶', now })
  const pinnedAnnouncement = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '到期定时公告',
    publishAt: new Date(now.getTime() + 60_000).toISOString(),
    pinned: true,
    now
  })
  const farFuture = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '很久以后的公告',
    publishAt: new Date(now.getTime() + 2 * 60 * 60 * 1000).toISOString(),
    pinned: true,
    now
  })

  // 另一个群：定时公告 pinned=false，发布后不能改会话公告
  const quietOld = await createAnnouncement(repos, {
    conversationId: quietConversationId,
    userId: 'owner',
    content: '安静群原公告',
    now
  })
  const quietScheduled = await createAnnouncement(repos, {
    conversationId: quietConversationId,
    userId: 'owner',
    content: '安静群定时公告',
    publishAt: new Date(now.getTime() + 60_000).toISOString(),
    pinned: false,
    now
  })

  const hookCalls: Array<{ conversationId: string; announcement: string | null }> = []
  const hooks = {
    onConversationUpdated: (id: string, announcement: string | null) => {
      hookCalls.push({ conversationId: id, announcement })
    }
  }

  // 未到期不发布
  const beforeDue = await sweepScheduledAnnouncements({
    repos,
    hooks,
    now: new Date(now.getTime() + 59_000)
  })
  assert.deepEqual(beforeDue, [])
  assert.equal(
    (await repos.announcements.findById(pinnedAnnouncement.announcement.id))?.status,
    'scheduled'
  )
  assert.equal(hookCalls.length, 0)

  const dueNow = new Date(now.getTime() + 60_000)
  const firstSweep = await sweepScheduledAnnouncements({ repos, hooks, now: dueNow })
  assert.deepEqual(
    firstSweep.map((row) => row.id).sort(),
    [pinnedAnnouncement.announcement.id, quietScheduled.announcement.id].sort()
  )
  const publishedPinned = await repos.announcements.findById(pinnedAnnouncement.announcement.id)
  assert.equal(publishedPinned?.status, 'published')
  assert.equal(publishedPinned?.publishedAt?.getTime(), dueNow.getTime())
  assert.equal(publishedPinned?.pinned, true)
  assert.equal((await repos.announcements.findById(farFuture.announcement.id))?.status, 'scheduled')
  const oldRows = await repos.announcements.listForConversation({
    conversationId,
    includeScheduled: true,
    limit: 10
  })
  const oldPinned = oldRows.find((row) => row.content === '原置顶')
  assert.equal(oldPinned?.pinned, false)
  assert.equal(
    (await repos.announcements.findById(quietOld.announcement.id))?.pinned,
    true,
    '另一个群的置顶不受影响'
  )
  assert.equal((await repos.conversations.findById(conversationId))?.announcement, '到期定时公告')
  assert.equal(
    (await repos.conversations.findById(quietConversationId))?.announcement,
    '安静群原公告',
    'pinned=false 发布不改会话公告'
  )
  assert.deepEqual(hookCalls, [{ conversationId, announcement: '到期定时公告' }])

  // 再次 sweep 不重复发布/广播
  const secondSweep = await sweepScheduledAnnouncements({ repos, hooks, now: dueNow })
  assert.deepEqual(secondSweep, [])
  assert.equal(hookCalls.length, 1)

  // 到点后后续 sweep 发布剩余的置顶公告并覆盖会话公告
  const farNow = new Date(now.getTime() + 2 * 60 * 60 * 1000)
  const thirdSweep = await sweepScheduledAnnouncements({ repos, hooks, now: farNow })
  assert.deepEqual(
    thirdSweep.map((row) => row.id),
    [farFuture.announcement.id]
  )
  assert.equal((await repos.conversations.findById(conversationId))?.announcement, '很久以后的公告')
  assert.deepEqual(hookCalls[1], { conversationId, announcement: '很久以后的公告' })
})

test('sweep continues when conversation update hook throws', async () => {
  const repos = createFakeRepos()
  const firstGroup = await seedGroup(repos, '回调失败群一')
  const secondGroup = await seedGroup(repos, '回调失败群二')
  const now = new Date('2026-12-22T08:00:00.000Z')

  for (const [conversationId, content] of [
    [firstGroup, '群一定时'],
    [secondGroup, '群二定时']
  ] as const) {
    await createAnnouncement(repos, {
      conversationId,
      userId: 'owner',
      content,
      publishAt: new Date(now.getTime() + 60_000).toISOString(),
      now
    })
  }

  const calls: string[] = []
  const published = await sweepScheduledAnnouncements({
    repos,
    now: new Date(now.getTime() + 60_000),
    hooks: {
      onConversationUpdated: (conversationId) => {
        calls.push(conversationId)
        throw new Error('广播失败')
      }
    }
  })
  assert.equal(published.length, 2)
  assert.equal(calls.length, 2, '回调抛错不能中断后续公告发布')
  assert.equal((await repos.conversations.findById(firstGroup))?.announcement, '群一定时')
  assert.equal((await repos.conversations.findById(secondGroup))?.announcement, '群二定时')
})

test('updateAnnouncement edits content clears reads and syncs current announcement', async () => {
  const repos = createFakeRepos()
  const conversationId = await seedGroup(repos)
  const now = new Date('2026-12-22T08:00:00.000Z')

  const created = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '原始公告',
    now
  })
  const announcementId = created.announcement.id
  await markAnnouncementRead(repos, {
    conversationId,
    announcementId,
    userId: 'member',
    now: new Date(now.getTime() + 1000)
  })
  await markAnnouncementRead(repos, {
    conversationId,
    announcementId,
    userId: 'other',
    now: new Date(now.getTime() + 2000)
  })
  assert.equal((await repos.announcements.listReads(announcementId)).length, 2)

  const updated = await updateAnnouncement(repos, {
    conversationId,
    announcementId,
    userId: 'owner',
    content: '  修改后的公告  ',
    now: new Date(now.getTime() + 3000)
  })
  assert.equal(updated.announcement.content, '修改后的公告')
  assert.equal(updated.announcement.status, 'published')
  assert.equal(updated.announcement.pinned, true)
  assert.equal(updated.conversationAnnouncement, '修改后的公告')
  assert.equal(updated.conversationChanged, true)
  assert.deepEqual(
    await repos.announcements.listReads(announcementId),
    [],
    '编辑已发布公告正文必须清空已读回执'
  )
  assert.equal((await repos.conversations.findById(conversationId))?.announcement, '修改后的公告')

  // 成员重新确认已读
  await markAnnouncementRead(repos, {
    conversationId,
    announcementId,
    userId: 'member',
    now: new Date(now.getTime() + 4000)
  })
  assert.equal((await repos.announcements.listReads(announcementId)).length, 1)

  // 再次提交相同正文：不视为变化，不清已读、不广播
  const same = await updateAnnouncement(repos, {
    conversationId,
    announcementId,
    userId: 'owner',
    content: '修改后的公告',
    now: new Date(now.getTime() + 5000)
  })
  assert.equal(same.conversationChanged, false)
  assert.equal(same.conversationAnnouncement, '修改后的公告')
  assert.equal(
    (await repos.announcements.listReads(announcementId)).length,
    1,
    '正文未变化时不能清空已读'
  )
  assert.equal((await repos.announcements.findById(announcementId))?.content, '修改后的公告')
})

test('updateAnnouncement toggles pin handles unpin and cancel', async () => {
  const repos = createFakeRepos()
  const conversationId = await seedGroup(repos)
  const now = new Date('2026-12-22T08:00:00.000Z')

  const first = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '当前置顶',
    now
  })
  const firstId = first.announcement.id
  await markAnnouncementRead(repos, { conversationId, announcementId: firstId, userId: 'member', now })

  const history = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '历史公告',
    pinned: false,
    now: new Date(now.getTime() + 1000)
  })
  const historyId = history.announcement.id

  // 取消置顶当前公告 → 会话公告变 null，已读保留
  const unpinned = await updateAnnouncement(repos, {
    conversationId,
    announcementId: firstId,
    userId: 'owner',
    pinned: false,
    now: new Date(now.getTime() + 2000)
  })
  assert.equal(unpinned.announcement.pinned, false)
  assert.equal(unpinned.announcement.status, 'published')
  assert.equal(unpinned.conversationAnnouncement, null)
  assert.equal(unpinned.conversationChanged, true)
  assert.equal((await repos.conversations.findById(conversationId))?.announcement, null)
  assert.equal((await repos.announcements.listReads(firstId)).length, 1, '只改 pinned 不清已读')

  // 置顶历史 published 公告 → 会话公告变为该正文
  const pinnedHistory = await updateAnnouncement(repos, {
    conversationId,
    announcementId: historyId,
    userId: 'owner',
    pinned: true,
    now: new Date(now.getTime() + 3000)
  })
  assert.equal(pinnedHistory.announcement.pinned, true)
  assert.equal(pinnedHistory.conversationAnnouncement, '历史公告')
  assert.equal(pinnedHistory.conversationChanged, true)
  assert.equal((await repos.conversations.findById(conversationId))?.announcement, '历史公告')

  // 再置顶 first → 其它 pinned 被取消
  const repinnedFirst = await updateAnnouncement(repos, {
    conversationId,
    announcementId: firstId,
    userId: 'owner',
    pinned: true,
    now: new Date(now.getTime() + 4000)
  })
  assert.equal(repinnedFirst.announcement.pinned, true)
  assert.equal(repinnedFirst.conversationAnnouncement, '当前置顶')
  assert.equal(repinnedFirst.conversationChanged, true)
  assert.equal(
    (await repos.announcements.findById(historyId))?.pinned,
    false,
    '置顶一条时必须取消其它 published 置顶'
  )
  assert.equal((await repos.conversations.findById(conversationId))?.announcement, '当前置顶')

  // 创建定时公告（置顶意愿），取消 → canceled，sweep 不再发布
  const scheduled = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '将被取消的定时公告',
    publishAt: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
    pinned: true,
    now: new Date(now.getTime() + 5000)
  })
  const canceled = await updateAnnouncement(repos, {
    conversationId,
    announcementId: scheduled.announcement.id,
    userId: 'owner',
    cancel: true,
    now: new Date(now.getTime() + 6000)
  })
  assert.equal(canceled.announcement.status, 'canceled')
  assert.equal(canceled.conversationAnnouncement, '当前置顶')
  assert.equal(canceled.conversationChanged, false)
  const afterCancelSweep = await sweepScheduledAnnouncements({
    repos,
    now: new Date(now.getTime() + 2 * 60 * 60 * 1000)
  })
  assert.equal(
    afterCancelSweep.some((row) => row.id === scheduled.announcement.id),
    false,
    '已取消的定时公告不能再被发布'
  )
  assert.equal((await repos.announcements.findById(scheduled.announcement.id))?.status, 'canceled')

  // scheduled 改 publishAt 到过去 → 立即发布并置顶生效
  const dueScheduled = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '提前发布的定时公告',
    publishAt: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
    pinned: true,
    now: new Date(now.getTime() + 7000)
  })
  const publishAtPast = new Date(now.getTime() + 8000)
  // 注入的 now 必须晚于 publishAtPast
  const publishNow = new Date(now.getTime() + 9000)
  const publishedEarly = await updateAnnouncement(repos, {
    conversationId,
    announcementId: dueScheduled.announcement.id,
    userId: 'owner',
    publishAt: publishAtPast.toISOString(),
    now: publishNow
  })
  assert.equal(publishedEarly.announcement.status, 'published')
  assert.equal(publishedEarly.announcement.pinned, true)
  assert.equal(publishedEarly.announcement.publishAt?.getTime(), publishAtPast.getTime())
  assert.equal(publishedEarly.announcement.publishedAt?.getTime(), publishNow.getTime())
  assert.equal(publishedEarly.conversationAnnouncement, '提前发布的定时公告')
  assert.equal(publishedEarly.conversationChanged, true)
  assert.equal(
    (await repos.announcements.findById(firstId))?.pinned,
    false,
    '定时公告发布后旧置顶被取消'
  )
  assert.equal(
    (await repos.conversations.findById(conversationId))?.announcement,
    '提前发布的定时公告'
  )

  // canceled 重新定时到未来恢复 scheduled；scheduled 只改 pinned 不动会话公告
  const rescheduled = await updateAnnouncement(repos, {
    conversationId,
    announcementId: scheduled.announcement.id,
    userId: 'owner',
    publishAt: new Date(publishNow.getTime() + 60 * 60 * 1000).toISOString(),
    now: publishNow
  })
  assert.equal(rescheduled.announcement.status, 'scheduled')
  assert.equal(rescheduled.conversationChanged, false)
  const scheduledUnpin = await updateAnnouncement(repos, {
    conversationId,
    announcementId: scheduled.announcement.id,
    userId: 'owner',
    pinned: false,
    now: publishNow
  })
  assert.equal(scheduledUnpin.announcement.status, 'scheduled')
  assert.equal(scheduledUnpin.announcement.pinned, false)
  assert.equal(scheduledUnpin.conversationChanged, false)
  assert.equal(scheduledUnpin.conversationAnnouncement, '提前发布的定时公告')

  // 定时 pinned=false 改到过去：发布但不改会话公告
  const quietScheduled = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '不置顶的到期公告',
    publishAt: new Date(publishNow.getTime() + 60 * 60 * 1000).toISOString(),
    pinned: false,
    now: publishNow
  })
  const quietPublished = await updateAnnouncement(repos, {
    conversationId,
    announcementId: quietScheduled.announcement.id,
    userId: 'owner',
    publishAt: new Date(publishNow.getTime() - 1000).toISOString(),
    now: publishNow
  })
  assert.equal(quietPublished.announcement.status, 'published')
  assert.equal(quietPublished.announcement.pinned, false)
  assert.equal(quietPublished.conversationAnnouncement, '提前发布的定时公告')
  assert.equal(quietPublished.conversationChanged, false)

  // 已发布公告不能改定时时间 / 取消
  await expectChatError(
    () =>
      updateAnnouncement(repos, {
        conversationId,
        announcementId: firstId,
        userId: 'owner',
        publishAt: new Date(publishNow.getTime() + 60_000).toISOString(),
        now: publishNow
      }),
    400,
    '已发布公告不能修改定时时间'
  )
  await expectChatError(
    () =>
      updateAnnouncement(repos, {
        conversationId,
        announcementId: firstId,
        userId: 'owner',
        cancel: true,
        now: publishNow
      }),
    400,
    '只有定时公告可以取消'
  )

  // 定时时间 null / 非法
  await expectChatError(
    () =>
      updateAnnouncement(repos, {
        conversationId,
        announcementId: scheduled.announcement.id,
        userId: 'owner',
        publishAt: null,
        now: publishNow
      }),
    400,
    '定时发布时间无效'
  )
  await expectChatError(
    () =>
      updateAnnouncement(repos, {
        conversationId,
        announcementId: scheduled.announcement.id,
        userId: 'owner',
        publishAt: 'bad-time',
        now: publishNow
      }),
    400,
    '定时发布时间无效'
  )

  // 内容为空 / 权限 / 公告不存在或不属于会话
  await expectChatError(
    () =>
      updateAnnouncement(repos, {
        conversationId,
        announcementId: firstId,
        userId: 'owner',
        content: '   ',
        now: publishNow
      }),
    400,
    '公告内容不能为空'
  )
  await expectChatError(
    () =>
      updateAnnouncement(repos, {
        conversationId,
        announcementId: firstId,
        userId: 'member',
        content: '成员改的',
        now: publishNow
      }),
    403,
    '只有群主或管理员可以管理群公告'
  )
  await expectChatError(
    () =>
      updateAnnouncement(repos, {
        conversationId,
        announcementId: firstId,
        userId: 'outsider',
        content: '外人改的',
        now: publishNow
      }),
    404,
    '会话不存在'
  )
  const otherConversationId = await seedGroup(repos, '另一个群')
  await expectChatError(
    () =>
      updateAnnouncement(repos, {
        conversationId: otherConversationId,
        announcementId: firstId,
        userId: 'owner',
        content: '跨群改',
        now: publishNow
      }),
    404,
    '公告不存在'
  )
  await expectChatError(
    () =>
      updateAnnouncement(repos, {
        conversationId,
        announcementId: 'missing-id',
        userId: 'owner',
        content: '不存在',
        now: publishNow
      }),
    404,
    '公告不存在'
  )
})

test('markAnnouncementRead and getAnnouncementReads enforce status and role', async () => {
  const repos = createFakeRepos()
  const conversationId = await seedGroup(repos)
  const now = new Date('2026-12-22T08:00:00.000Z')

  const published = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '已发布公告',
    now
  })
  const publishedId = published.announcement.id
  const scheduled = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '定时公告',
    publishAt: new Date(now.getTime() + 60_000).toISOString(),
    now
  })
  const scheduledId = scheduled.announcement.id

  const firstRead = new Date(now.getTime() + 1000)
  const result1 = await markAnnouncementRead(repos, {
    conversationId,
    announcementId: publishedId,
    userId: 'member',
    now: firstRead
  })
  assert.deepEqual(result1, { ok: true, readAt: firstRead })

  const secondRead = new Date(now.getTime() + 2000)
  const result2 = await markAnnouncementRead(repos, {
    conversationId,
    announcementId: publishedId,
    userId: 'member',
    now: secondRead
  })
  assert.deepEqual(result2, { ok: true, readAt: secondRead })
  const reads = await repos.announcements.listReads(publishedId)
  assert.equal(reads.length, 1, '重复确认已读幂等')
  assert.equal(reads[0]?.userId, 'member')
  assert.equal(reads[0]?.readAt.getTime(), firstRead.getTime(), '重复确认不覆盖首次已读时间')

  await expectChatError(
    () =>
      markAnnouncementRead(repos, {
        conversationId,
        announcementId: scheduledId,
        userId: 'member',
        now
      }),
    400,
    '只有已发布的公告可以确认已读'
  )
  await expectChatError(
    () =>
      markAnnouncementRead(repos, {
        conversationId,
        announcementId: publishedId,
        userId: 'outsider',
        now
      }),
    404,
    '会话不存在'
  )

  // 另一个会话的公告：即使同为 owner 也不能跨会话确认
  const otherConversationId = await seedGroup(repos, '别的群')
  const stray = await repos.announcements.create({
    conversationId: otherConversationId,
    authorId: 'owner',
    content: '别群公告',
    status: 'published',
    publishAt: null,
    publishedAt: now,
    pinned: false
  })
  await expectChatError(
    () => markAnnouncementRead(repos, { conversationId, announcementId: stray.id, userId: 'owner', now }),
    404,
    '公告不存在'
  )
  await expectChatError(
    () => markAnnouncementRead(repos, { conversationId, announcementId: 'missing-id', userId: 'owner', now }),
    404,
    '公告不存在'
  )

  // 已读统计
  await markAnnouncementRead(repos, {
    conversationId,
    announcementId: publishedId,
    userId: 'other',
    now: new Date(now.getTime() + 3000)
  })
  const stats = await getAnnouncementReads(repos, {
    conversationId,
    announcementId: publishedId,
    userId: 'owner'
  })
  assert.equal(stats.totalMembers, 3)
  assert.equal(stats.readCount, 2)
  assert.deepEqual(new Set(stats.readUserIds), new Set(['member', 'other']))
  assert.deepEqual(stats.unreadUserIds, ['owner'])

  // 移出群的成员不算已读，也不在未读名单里
  await repos.groups.removeMember(conversationId, 'other')
  const afterRemove = await getAnnouncementReads(repos, {
    conversationId,
    announcementId: publishedId,
    userId: 'owner'
  })
  assert.equal(afterRemove.totalMembers, 2)
  assert.equal(afterRemove.readCount, 1)
  assert.deepEqual(afterRemove.readUserIds, ['member'])
  assert.deepEqual(afterRemove.unreadUserIds, ['owner'])

  await expectChatError(
    () => getAnnouncementReads(repos, { conversationId, announcementId: publishedId, userId: 'member' }),
    403,
    '只有群主或管理员可以查看公告已读情况'
  )
  await expectChatError(
    () => getAnnouncementReads(repos, { conversationId, announcementId: 'missing-id', userId: 'member' }),
    403,
    '只有群主或管理员可以查看公告已读情况'
  )
  await expectChatError(
    () => getAnnouncementReads(repos, { conversationId, announcementId: publishedId, userId: 'outsider' }),
    404,
    '会话不存在'
  )
  await expectChatError(
    () => getAnnouncementReads(repos, { conversationId, announcementId: stray.id, userId: 'owner' }),
    404,
    '公告不存在'
  )
  await expectChatError(
    () => getAnnouncementReads(repos, { conversationId, announcementId: 'missing-id', userId: 'owner' }),
    404,
    '公告不存在'
  )
})

test('listAnnouncements hides scheduled from members and returns current read state', async () => {
  const repos = createFakeRepos()
  const conversationId = await seedGroup(repos)
  const now = new Date('2026-12-22T08:00:00.000Z')

  const first = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '置顶公告',
    now
  })
  await tick()
  const second = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '普通公告',
    pinned: false,
    now
  })
  await tick()
  const scheduled = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '定时公告',
    publishAt: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
    now
  })
  await tick()
  const toCancel = await createAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    content: '将被取消的公告',
    publishAt: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
    now
  })
  await tick()
  await updateAnnouncement(repos, {
    conversationId,
    announcementId: toCancel.announcement.id,
    userId: 'owner',
    cancel: true,
    now
  })
  await tick()

  const memberList = await listAnnouncements(repos, { conversationId, userId: 'member' })
  assert.deepEqual(
    memberList.announcements.map((row) => row.id),
    [second.announcement.id, first.announcement.id],
    '成员只能看到 published 且按创建时间倒序'
  )
  assert.ok(memberList.announcements.every((row) => row.status === 'published'))
  assert.equal(
    memberList.announcements.some(
      (row) => row.id === scheduled.announcement.id || row.id === toCancel.announcement.id
    ),
    false
  )
  assert.equal(memberList.nextCursor, null)
  assert.deepEqual(memberList.current, {
    id: first.announcement.id,
    content: '置顶公告',
    publishedAt: first.announcement.publishedAt,
    read: false
  })

  await markAnnouncementRead(repos, {
    conversationId,
    announcementId: first.announcement.id,
    userId: 'member',
    now: new Date(now.getTime() + 1000)
  })
  const memberAfterRead = await listAnnouncements(repos, { conversationId, userId: 'member' })
  assert.equal(
    memberAfterRead.announcements.find((row) => row.id === first.announcement.id)?.read,
    true
  )
  assert.equal(
    memberAfterRead.announcements.find((row) => row.id === second.announcement.id)?.read,
    false
  )
  assert.equal(memberAfterRead.current?.read, true)

  // 当前公告不在本页时 read 仍正确
  const pageOneMember = await listAnnouncements(repos, {
    conversationId,
    userId: 'member',
    limit: 1
  })
  assert.deepEqual(
    pageOneMember.announcements.map((row) => row.id),
    [second.announcement.id]
  )
  assert.equal(pageOneMember.current?.id, first.announcement.id)
  assert.equal(pageOneMember.current?.read, true)
  assert.equal(
    pageOneMember.nextCursor,
    `${second.announcement.createdAt.toISOString()}|${second.announcement.id}`
  )

  const adminList = await listAnnouncements(repos, { conversationId, userId: 'owner' })
  assert.equal(adminList.announcements.length, 4)
  assert.deepEqual(
    adminList.announcements.map((row) => row.id),
    [
      toCancel.announcement.id,
      scheduled.announcement.id,
      second.announcement.id,
      first.announcement.id
    ]
  )
  const statusById = new Map(adminList.announcements.map((row) => [row.id, row.status]))
  assert.equal(statusById.get(scheduled.announcement.id), 'scheduled')
  assert.equal(statusById.get(toCancel.announcement.id), 'canceled')
  assert.equal(adminList.current?.read, false)

  // 管理员翻页
  const page1 = await listAnnouncements(repos, { conversationId, userId: 'owner', limit: 3 })
  assert.deepEqual(
    page1.announcements.map((row) => row.id),
    [toCancel.announcement.id, scheduled.announcement.id, second.announcement.id]
  )
  const lastOfPage1 = page1.announcements[2]
  assert.ok(lastOfPage1 !== undefined)
  assert.equal(page1.nextCursor, `${lastOfPage1.createdAt.toISOString()}|${lastOfPage1.id}`)
  const page2 = await listAnnouncements(repos, {
    conversationId,
    userId: 'owner',
    limit: 3,
    cursor: page1.nextCursor
  })
  assert.deepEqual(
    page2.announcements.map((row) => row.id),
    [first.announcement.id]
  )
  assert.equal(page2.nextCursor, null, '不足一页时 nextCursor 为 null')

  // limit 夹取
  assert.equal(ANNOUNCEMENT_PAGE_LIMIT, 20)
  assert.equal(ANNOUNCEMENT_MAX_PAGE_LIMIT, 50)
  const zeroLimit = await listAnnouncements(repos, { conversationId, userId: 'owner', limit: 0 })
  assert.equal(zeroLimit.announcements.length, 1)
  const firstOfZero = zeroLimit.announcements[0]
  assert.ok(firstOfZero !== undefined)
  assert.equal(zeroLimit.nextCursor, `${firstOfZero.createdAt.toISOString()}|${firstOfZero.id}`)
  const hugeLimit = await listAnnouncements(repos, { conversationId, userId: 'owner', limit: 999 })
  assert.equal(hugeLimit.announcements.length, 4)
  assert.equal(hugeLimit.nextCursor, null)

  // 非法 cursor / 非成员
  for (const cursor of ['bad-cursor', 'not-a-date|abc', '|abc', `${now.toISOString()}|`]) {
    await expectChatError(
      () => listAnnouncements(repos, { conversationId, userId: 'owner', cursor }),
      400,
      'cursor 参数无效'
    )
  }
  await expectChatError(
    () => listAnnouncements(repos, { conversationId, userId: 'outsider' }),
    404,
    '会话不存在'
  )
})

test('legacy setGroupAnnouncement updates current row clears reads and empty unpins', async () => {
  const repos = createFakeRepos()
  const conversationId = await seedGroup(repos)

  const firstResult = await setGroupAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    text: '  第一条公告  '
  })
  assert.deepEqual(Object.keys(firstResult).sort(), [
    'announcement',
    'conversation',
    'conversationId'
  ])
  assert.equal(firstResult.conversationId, conversationId)
  assert.equal(firstResult.announcement, '第一条公告')
  assert.equal(firstResult.conversation.id, conversationId)
  assert.equal(firstResult.conversation.announcement, '第一条公告')

  const created = await repos.announcements.findPinnedPublished(conversationId)
  assert.ok(created !== null)
  assert.equal(created.status, 'published')
  assert.equal(created.pinned, true)
  assert.equal(created.content, '第一条公告')
  assert.equal(created.authorId, 'owner')
  assert.ok(created.publishedAt !== null)
  assert.ok(created.publishAt !== null)
  const allFirst = await repos.announcements.listForConversation({
    conversationId,
    includeScheduled: true,
    limit: 10
  })
  assert.equal(allFirst.length, 1)

  await markAnnouncementRead(repos, {
    conversationId,
    announcementId: created.id,
    userId: 'member'
  })
  assert.equal((await repos.announcements.listReads(created.id)).length, 1)

  const secondResult = await setGroupAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    text: '第二条公告'
  })
  assert.equal(secondResult.announcement, '第二条公告')
  assert.equal(secondResult.conversation.announcement, '第二条公告')
  const updatedRow = await repos.announcements.findById(created.id)
  assert.equal(updatedRow?.content, '第二条公告')
  assert.equal(updatedRow?.pinned, true)
  assert.equal(updatedRow?.status, 'published')
  assert.deepEqual(await repos.announcements.listReads(created.id), [], '正文变化清空已读')
  const allSecond = await repos.announcements.listForConversation({
    conversationId,
    includeScheduled: true,
    limit: 10
  })
  assert.equal(allSecond.length, 1, '旧 PATCH 更新当前置顶行，不新建历史')

  // 相同正文再次 PATCH 不清已读
  await markAnnouncementRead(repos, {
    conversationId,
    announcementId: created.id,
    userId: 'member'
  })
  const sameResult = await setGroupAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    text: '第二条公告'
  })
  assert.equal(sameResult.announcement, '第二条公告')
  assert.equal(
    (await repos.announcements.listReads(created.id)).length,
    1,
    '正文未变化不清已读'
  )

  // 空串：只取消置顶并清空会话公告，历史行与已读保留
  const cleared = await setGroupAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    text: '   '
  })
  assert.equal(cleared.conversationId, conversationId)
  assert.equal(cleared.announcement, null)
  assert.equal(cleared.conversation.announcement, null)
  const clearedRow = await repos.announcements.findById(created.id)
  assert.equal(clearedRow?.pinned, false)
  assert.equal(clearedRow?.status, 'published')
  assert.equal(clearedRow?.content, '第二条公告')
  assert.equal((await repos.announcements.listReads(created.id)).length, 1)
  assert.equal(await repos.announcements.findPinnedPublished(conversationId), null)
  assert.equal(
    (
      await repos.announcements.listForConversation({
        conversationId,
        includeScheduled: true,
        limit: 10
      })
    ).length,
    1
  )
  assert.equal((await repos.conversations.findById(conversationId))?.announcement, null)

  // 无当前 pinned 时再次非空 PATCH → 新建立即发布 pinned 行
  const thirdResult = await setGroupAnnouncement(repos, {
    conversationId,
    userId: 'owner',
    text: '第三条公告'
  })
  assert.equal(thirdResult.announcement, '第三条公告')
  const allThird = await repos.announcements.listForConversation({
    conversationId,
    includeScheduled: true,
    limit: 10
  })
  assert.equal(allThird.length, 2)
  const newPinned = allThird.find((row) => row.id !== created.id)
  assert.equal(newPinned?.content, '第三条公告')
  assert.equal(newPinned?.status, 'published')
  assert.equal(newPinned?.pinned, true)
  assert.equal((await repos.conversations.findById(conversationId))?.announcement, '第三条公告')

  // 权限顺序与内容校验
  await expectChatError(
    () => setGroupAnnouncement(repos, { conversationId, userId: 'member', text: '越权' }),
    403,
    '只有群主或管理员可以修改群公告'
  )
  await expectChatError(
    () => setGroupAnnouncement(repos, { conversationId, userId: 'outsider', text: '越权' }),
    404,
    '会话不存在'
  )
  await expectChatError(
    () => setGroupAnnouncement(repos, { conversationId, userId: 'owner', text: '字'.repeat(2001) }),
    400,
    /2000/
  )
})
