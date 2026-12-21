import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { listConversations, updateConversationPrefs } from '../src/chat/conversations.ts'
import { ChatError } from '../src/chat/errors.ts'
import { createFakeRepos } from './fakes.ts'

// 批次 6：置顶 / 免打扰 / 标记未读。
// 重点覆盖两条最容易写错的规则：
// 1. 偏好写在 ConversationMember 上——A 的偏好不能影响同群其他人；
// 2. 排序链固定：置顶（按置顶时间倒序）→ @ → 未读 → 最近消息时间。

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

const HOUR_MS = 60 * 60 * 1000

test('部分更新：只改传了的字段，其它偏好原样保留', async () => {
  const { repos, a, b } = await seed()
  const conversation = await repos.conversations.createDirect(a.id, b.id)
  const now = new Date('2026-12-02T10:00:00.000Z')

  await updateConversationPrefs(repos, {
    conversationId: conversation.id,
    userId: a.id,
    pinned: true,
    muted: '1h',
    now
  })

  const afterMark = await updateConversationPrefs(repos, {
    conversationId: conversation.id,
    userId: a.id,
    markUnread: true,
    now
  })
  assert.equal(afterMark.pinned, true, '没传 pinned 不能被清掉')
  assert.equal(afterMark.muted, true, '没传 muted 不能被清掉')
  assert.equal(afterMark.marked, true)
  assert.equal(afterMark.pinnedAt?.getTime(), now.getTime())
  assert.equal(afterMark.mutedUntil?.getTime(), now.getTime() + HOUR_MS)

  const afterUnpin = await updateConversationPrefs(repos, {
    conversationId: conversation.id,
    userId: a.id,
    pinned: false,
    now
  })
  assert.equal(afterUnpin.pinned, false)
  assert.equal(afterUnpin.pinnedAt, null)
  assert.equal(afterUnpin.muted, true, '取消置顶不能顺手取消免打扰')
})

test('pinned: true 两次 → pinnedAt 不变（幂等，不会被顶到更前）', async () => {
  const { repos, a, b } = await seed()
  const conversation = await repos.conversations.createDirect(a.id, b.id)
  const first = new Date('2026-12-02T10:00:00.000Z')
  const second = new Date('2026-12-02T11:00:00.000Z')

  const once = await updateConversationPrefs(repos, {
    conversationId: conversation.id,
    userId: a.id,
    pinned: true,
    now: first
  })
  const twice = await updateConversationPrefs(repos, {
    conversationId: conversation.id,
    userId: a.id,
    pinned: true,
    now: second
  })

  assert.equal(once.pinnedAt?.getTime(), first.getTime())
  assert.equal(twice.pinnedAt?.getTime(), first.getTime(), '重复置顶必须保留第一次的时间')
})

test('muted 三种映射：off → null，1h/8h → now + 时长，forever → now + 100 年', async () => {
  const { repos, a, b } = await seed()
  const conversation = await repos.conversations.createDirect(a.id, b.id)
  const now = new Date('2026-12-02T10:00:00.000Z')
  const base = { conversationId: conversation.id, userId: a.id, now }

  const oneHour = await updateConversationPrefs(repos, { ...base, muted: '1h' })
  assert.equal(oneHour.muted, true)
  assert.equal(oneHour.mutedUntil?.getTime(), now.getTime() + HOUR_MS)

  const eightHours = await updateConversationPrefs(repos, { ...base, muted: '8h' })
  assert.equal(eightHours.mutedUntil?.getTime(), now.getTime() + 8 * HOUR_MS)

  const forever = await updateConversationPrefs(repos, { ...base, muted: 'forever' })
  assert.ok(forever.muted, '永久静音必须处于静音状态')
  const lifetime = (forever.mutedUntil?.getTime() ?? 0) - now.getTime()
  assert.ok(lifetime > 99 * 365 * 24 * HOUR_MS, '永久静音用 100 年的极大值表示')

  const off = await updateConversationPrefs(repos, { ...base, muted: 'off' })
  assert.equal(off.muted, false)
  assert.equal(off.mutedUntil, null)
})

test('muted 按当前时间计算：截止时间已过就不再算静音', async () => {
  const { repos, a, b } = await seed()
  const conversation = await repos.conversations.createDirect(a.id, b.id)
  const setAt = new Date('2026-12-02T10:00:00.000Z')

  const atSet = await updateConversationPrefs(repos, {
    conversationId: conversation.id,
    userId: a.id,
    muted: '1h',
    now: setAt
  })
  assert.equal(atSet.muted, true, '刚设置完必须在静音期内')

  // 只推进「当前时间」、不再传 muted：同一个截止时间在 2 小时后已过期。
  // 免打扰是按截止时间实时比较的，不依赖某个「过期任务」把字段清掉。
  const later = await updateConversationPrefs(repos, {
    conversationId: conversation.id,
    userId: a.id,
    now: new Date(setAt.getTime() + 2 * HOUR_MS)
  })
  assert.equal(later.muted, false, '截止时间已过就不再算静音')
  assert.equal(
    later.mutedUntil?.getTime(),
    setAt.getTime() + HOUR_MS,
    '部分更新没传 muted，截止时间字段原样保留'
  )
})

test('排序：置顶在前，多个置顶按置顶时间倒序', async () => {
  const { repos, a, b, c } = await seed()
  // 三个单聊；创建时间先后不参与置顶组内的排序
  const first = await repos.conversations.createDirect(a.id, b.id)
  const second = await repos.conversations.createDirect(a.id, c.id)
  const third = await repos.groups.createGroup({
    ownerId: a.id,
    name: '临时群',
    memberIds: [b.id, c.id]
  })

  const base = new Date('2026-12-02T10:00:00.000Z')
  await updateConversationPrefs(repos, {
    conversationId: first.id,
    userId: a.id,
    pinned: true,
    now: base
  })
  await updateConversationPrefs(repos, {
    conversationId: second.id,
    userId: a.id,
    pinned: true,
    now: new Date(base.getTime() + 60_000)
  })

  const list = await listConversations(repos, a.id)
  assert.deepEqual(
    list.map((row) => row.id),
    [second.id, first.id, third.id]
  )
  assert.equal(list[0]?.pinned, true)
  assert.equal(list[2]?.pinned, false)
})

test('A 的偏好不影响同群其他成员（偏好是每人每会话一份）', async () => {
  const { repos, a, b, c } = await seed()
  const group = await repos.groups.createGroup({
    ownerId: a.id,
    name: '产品群',
    memberIds: [b.id, c.id]
  })

  await updateConversationPrefs(repos, {
    conversationId: group.id,
    userId: a.id,
    pinned: true,
    muted: 'forever',
    markUnread: true,
    now: new Date('2026-12-02T10:00:00.000Z')
  })

  const listA = await listConversations(repos, a.id)
  const rowA = listA.find((item) => item.id === group.id)
  assert.equal(rowA?.pinned, true, 'A 自己置顶了')
  assert.equal(rowA?.muted, true, 'A 自己静音了')
  assert.equal(rowA?.marked, true, 'A 自己标记了未读')

  const listB = await listConversations(repos, b.id)
  const rowB = listB.find((item) => item.id === group.id)
  assert.equal(rowB?.pinned, false, 'B 不能被 A 的置顶带走')
  assert.equal(rowB?.muted, false, 'B 不能被 A 的静音带走')
  assert.equal(rowB?.marked, false, 'B 不能被 A 的标记未读带走')

  const listC = await listConversations(repos, c.id)
  assert.equal(listC.find((item) => item.id === group.id)?.pinned, false, 'C 同样不受影响')
})

test('非成员更新偏好 → 404', async () => {
  const { repos, a, b, c } = await seed()
  const direct = await repos.conversations.createDirect(a.id, b.id)

  await assert.rejects(
    () =>
      updateConversationPrefs(repos, {
        conversationId: direct.id,
        userId: c.id,
        pinned: true
      }),
    (error: unknown) => error instanceof ChatError && error.status === 404
  )
})

test('PATCH /api/conversations/:id/prefs 落库并原样下发；非成员 404', async () => {
  const { repos, a, b, c } = await seed()
  const app: FastifyInstance = buildApp({ config, repos })
  try {
    const ttlMs = HOUR_MS
    const sidA = await repos.sessions.create(a.id, ttlMs)
    const sidC = await repos.sessions.create(c.id, ttlMs)
    const conversation = await repos.conversations.createDirect(a.id, b.id)

    const ok = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${conversation.id}/prefs`,
      cookies: { im_sid: sidA },
      payload: { pinned: true, muted: '1h', markUnread: true }
    })
    assert.equal(ok.statusCode, 200)
    const body = ok.json() as {
      pinned: boolean
      muted: boolean
      mutedUntil: string | null
      marked: boolean
      markedAt: string | null
    }
    assert.equal(body.pinned, true)
    assert.equal(body.muted, true)
    assert.equal(body.marked, true)
    assert.equal(typeof body.mutedUntil, 'string', 'Date 经 JSON 序列化成 ISO 串')
    assert.equal(typeof body.markedAt, 'string')

    const list = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      cookies: { im_sid: sidA }
    })
    const row = (list.json() as { conversations: Array<Record<string, unknown>> }).conversations.find(
      (item) => item.id === conversation.id
    )
    assert.equal(row?.pinned, true)
    assert.equal(row?.muted, true)
    assert.equal(row?.marked, true)

    const forbidden = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${conversation.id}/prefs`,
      cookies: { im_sid: sidC },
      payload: { pinned: true }
    })
    assert.equal(forbidden.statusCode, 404, '非成员是 404，不是 403')
  } finally {
    await app.close()
  }
})
