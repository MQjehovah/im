import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { createBusStub } from '../src/chat/bus.ts'
import {
  callDurationSeconds,
  encodeCallCursor,
  isMissedForMe,
  listCallHistory,
  markMissedCallsSeen,
  parseCallCursor,
  sweepExpiredRingingCalls,
  type CallDeps
} from '../src/calls/service.ts'
import type { CallRow, Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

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
    name: '张三',
    dept: '研发部',
    status: 'active',
    isAdmin: false
  })
  const b = await repos.users.upsertBySsoSub({
    ssoSub: 'B002',
    name: '李四',
    dept: '产品部',
    status: 'active',
    isAdmin: false
  })
  const c = await repos.users.upsertBySsoSub({
    ssoSub: 'C003',
    name: '王五',
    dept: '测试部',
    status: 'active',
    isAdmin: false
  })
  const direct = await repos.conversations.createDirect(a.id, b.id)
  return { repos, a, b, c, direct }
}

function makeDeps(repos: Repos, clock: { now: Date }): {
  deps: CallDeps
  published: Array<{ userId: string; payload: unknown }>
  messages: unknown[]
} {
  const published: Array<{ userId: string; payload: unknown }> = []
  const messages: unknown[] = []
  const deps: CallDeps = {
    repos,
    rtc: { active: null, get: () => null },
    joinUrlBase: 'https://ai.xzrobot.com/im/?call=',
    publish: (userId, payload) => {
      published.push({ userId, payload })
    },
    publishMessage: (_conversationId, message) => {
      messages.push(message)
    },
    log: () => undefined,
    now: () => clock.now
  }
  return { deps, published, messages }
}

async function createCall(
  repos: Repos,
  input: {
    id: string
    kind: 'direct' | 'meeting'
    status?: CallRow['status']
    creatorId: string
    calleeId?: string | null
    conversationId?: string | null
    mode?: 'voice' | 'video'
    title?: string
    participants?: Array<{ userId: string; role: 'host' | 'member' }>
  }
): Promise<CallRow> {
  return repos.calls.create({
    id: input.id,
    provider: 'livekit',
    kind: input.kind,
    mode: input.mode ?? 'voice',
    status: input.status ?? 'ended',
    conversationId: input.conversationId ?? null,
    creatorId: input.creatorId,
    calleeId: input.calleeId ?? null,
    title: input.title ?? '',
    roomName: `call-${input.id}`,
    maxParticipants: input.kind === 'meeting' ? 100 : 2,
    participants:
      input.participants ??
      (input.kind === 'direct'
        ? [
            { userId: input.creatorId, role: 'host' },
            ...(input.calleeId ? [{ userId: input.calleeId, role: 'member' as const }] : [])
          ]
        : [{ userId: input.creatorId, role: 'host' }])
  })
}

test('isMissedForMe truth table', () => {
  const base = { kind: 'direct' as const, calleeId: 'b' }
  assert.equal(isMissedForMe({ ...base, status: 'missed' }, 'b'), true)
  assert.equal(isMissedForMe({ ...base, status: 'cancelled' }, 'b'), true)
  assert.equal(isMissedForMe({ ...base, status: 'rejected' }, 'b'), false)
  assert.equal(isMissedForMe({ ...base, status: 'missed' }, 'a'), false)
  assert.equal(isMissedForMe({ ...base, status: 'cancelled' }, 'a'), false)
  assert.equal(isMissedForMe({ kind: 'meeting', calleeId: 'b', status: 'missed' }, 'b'), false)
})

test('callDurationSeconds follows direct and meeting rules', () => {
  const t0 = new Date('2026-12-21T10:00:00Z')
  const t1 = new Date('2026-12-21T10:00:05Z')
  const t2 = new Date('2026-12-21T10:00:35Z')
  assert.equal(
    callDurationSeconds({ kind: 'direct', createdAt: t0, acceptedAt: t1, endedAt: t2 }),
    30
  )
  assert.equal(
    callDurationSeconds({ kind: 'direct', createdAt: t0, acceptedAt: null, endedAt: t2 }),
    null
  )
  assert.equal(
    callDurationSeconds({ kind: 'meeting', createdAt: t0, acceptedAt: null, endedAt: t2 }),
    35
  )
  assert.equal(
    callDurationSeconds({ kind: 'meeting', createdAt: t0, acceptedAt: t1, endedAt: t2 }),
    30
  )
  assert.equal(
    callDurationSeconds({ kind: 'meeting', createdAt: t0, acceptedAt: t1, endedAt: null }),
    null
  )
  assert.equal(
    callDurationSeconds({ kind: 'direct', createdAt: t2, acceptedAt: t2, endedAt: t0 }),
    0
  )
})

test('call cursor encode/parse is tolerant of garbage', () => {
  const at = new Date('2026-12-21T10:00:00.000Z')
  const raw = encodeCallCursor({ createdAt: at, id: 'call-1' })
  assert.deepEqual(parseCallCursor(raw), { createdAt: at, id: 'call-1' })
  assert.equal(parseCallCursor('garbage'), undefined)
  assert.equal(parseCallCursor('not-a-date|call-1'), undefined)
  assert.equal(parseCallCursor(`${at.toISOString()}|`), undefined)
  assert.equal(parseCallCursor(123), undefined)
})

test('CallRepo history queries isolate users, filter missed, cursor paginate and mark seen', async () => {
  const { repos, a, b, c } = await seed()
  await createCall(repos, {
    id: 'call-ab-ended',
    kind: 'direct',
    creatorId: a.id,
    calleeId: b.id,
    status: 'ended',
    conversationId: 'conv-ab'
  })
  await repos.calls.updateStatus('call-ab-ended', {
    status: 'ended',
    acceptedAt: new Date(Date.now() - 30_000),
    endedAt: new Date()
  })
  await createCall(repos, {
    id: 'call-ba-missed',
    kind: 'direct',
    creatorId: b.id,
    calleeId: a.id,
    status: 'missed'
  })
  await createCall(repos, {
    id: 'call-bc-cancelled',
    kind: 'direct',
    creatorId: b.id,
    calleeId: c.id,
    status: 'cancelled'
  })
  await createCall(repos, {
    id: 'meet-a',
    kind: 'meeting',
    creatorId: a.id,
    status: 'ended',
    title: '周会',
    participants: [{ userId: a.id, role: 'host' }]
  })
  await createCall(repos, {
    id: 'meet-bc',
    kind: 'meeting',
    creatorId: b.id,
    status: 'ended',
    title: 'BC 会议',
    participants: [
      { userId: b.id, role: 'host' },
      { userId: c.id, role: 'member' }
    ]
  })

  const aAll = await repos.calls.listHistoryForUser({ userId: a.id, limit: 20 })
  const aIds = aAll.map((row) => row.id).sort()
  assert.deepEqual(aIds, ['call-ab-ended', 'call-ba-missed', 'meet-a'])

  const bAll = await repos.calls.listHistoryForUser({ userId: b.id, limit: 20 })
  assert.equal(bAll.some((row) => row.id === 'call-ab-ended'), true)
  assert.equal(bAll.some((row) => row.id === 'call-bc-cancelled'), true)
  assert.equal(bAll.some((row) => row.id === 'meet-bc'), true)
  assert.equal(bAll.some((row) => row.id === 'meet-a'), false)

  const aMissed = await repos.calls.listHistoryForUser({
    userId: a.id,
    filter: 'missed',
    limit: 20
  })
  assert.deepEqual(
    aMissed.map((row) => row.id),
    ['call-ba-missed']
  )
  const bMissed = await repos.calls.listHistoryForUser({
    userId: b.id,
    filter: 'missed',
    limit: 20
  })
  assert.equal(bMissed.length, 0)

  assert.equal(await repos.calls.countUnseenMissed(a.id), 1)
  assert.equal(await repos.calls.countUnseenMissed(b.id), 0)
  assert.equal(await repos.calls.countUnseenMissed(c.id), 1)
  const marked = await repos.calls.markMissedSeen(a.id, new Date())
  assert.equal(marked, 1)
  assert.equal(await repos.calls.countUnseenMissed(a.id), 0)
  // 其他用户不受影响
  assert.equal(await repos.calls.countUnseenMissed(c.id), 1)
  assert.equal(await repos.calls.markMissedSeen(a.id, new Date()), 0)

  // 分页：limit=1 翻页拼接不重不漏
  const seen: string[] = []
  let before: { createdAt: Date; id: string } | undefined
  for (let i = 0; i < 10; i += 1) {
    const page = await repos.calls.listHistoryForUser({ userId: a.id, before, limit: 1 })
    const first = page[0]
    if (first === undefined) break
    seen.push(first.id)
    before = { createdAt: first.createdAt, id: first.id }
  }
  assert.deepEqual(seen.sort(), aIds)
})

test('sweepExpiredRingingCalls transitions once, logs system message and pushes call:ended', async () => {
  const { repos, a, b, direct } = await seed()
  const clock = { now: new Date('2026-12-21T10:00:00Z') }
  const { deps, published, messages } = makeDeps(repos, clock)
  const ringing = await createCall(repos, {
    id: 'call-ring',
    kind: 'direct',
    status: 'ringing',
    creatorId: a.id,
    calleeId: b.id,
    conversationId: direct.id
  })
  assert.equal(ringing.missedSeenAt, null)

  // 未过 60 秒不处理
  clock.now = new Date(Date.now() + 30_000)
  assert.equal(await sweepExpiredRingingCalls(deps), 0)
  const stillRinging = await repos.calls.findById('call-ring')
  assert.equal(stillRinging?.status, 'ringing')
  // 超过 60 秒后处理一次
  clock.now = new Date(Date.now() + 61_000)
  assert.equal(await sweepExpiredRingingCalls(deps), 1)
  const after = await repos.calls.findById('call-ring')
  assert.ok(after)
  assert.equal(after?.status, 'missed')
  assert.equal(after?.missedSeenAt, null)
  assert.equal(messages.length, 1)
  const ended = published.filter(
    (item) => (item.payload as { type?: string }).type === 'call:ended'
  )
  assert.equal(ended.length, 2)
  assert.equal(ended.some((item) => item.userId === a.id), true)
  assert.equal(ended.some((item) => item.userId === b.id), true)
  // 再次 sweep 不重复写
  assert.equal(await sweepExpiredRingingCalls(deps), 0)
  assert.equal(messages.length, 1)
})

test('listCallHistory and markMissedCallsSeen shape results and run sweeper first', async () => {
  const { repos, a, b } = await seed()
  const clock = { now: new Date('2026-12-21T10:00:00Z') }
  const { deps } = makeDeps(repos, clock)
  await createCall(repos, {
    id: 'call-1',
    kind: 'direct',
    status: 'active',
    creatorId: a.id,
    calleeId: b.id,
    conversationId: 'conv-1'
  })
  await repos.calls.updateStatus('call-1', {
    status: 'ended',
    acceptedAt: new Date('2026-12-21T09:59:50Z'),
    endedAt: new Date('2026-12-21T10:00:20Z')
  })
  await createCall(repos, {
    id: 'call-2',
    kind: 'direct',
    status: 'ringing',
    creatorId: b.id,
    calleeId: a.id,
    conversationId: 'conv-1'
  })
  // 第一条 history 查询会把过期 ringing 收口（fake 的 createdAt 是真实当前时间）
  clock.now = new Date(Date.now() + 61_000)
  const history = await listCallHistory(deps, a, {})
  assert.equal(history.unseenMissedCount, 1)
  assert.equal(history.items.length, 2)
  const answered = history.items.find((item) => item.id === 'call-1')
  assert.ok(answered)
  assert.equal(answered?.direction, 'outgoing')
  assert.equal(answered?.peer?.id, b.id)
  assert.equal(answered?.peer?.name, '李四')
  assert.equal(answered?.durationSeconds, 30)
  assert.equal(answered?.missed, false)
  const missed = history.items.find((item) => item.id === 'call-2')
  assert.ok(missed)
  assert.equal(missed?.direction, 'incoming')
  assert.equal(missed?.status, 'missed')
  assert.equal(missed?.missed, true)
  assert.equal(missed?.unseenMissed, true)
  assert.equal(missed?.peer?.id, b.id)

  const seen = await markMissedCallsSeen(deps, a)
  assert.equal(seen.unseenMissedCount, 0)
  const after = await listCallHistory(deps, a, {})
  assert.equal(after.unseenMissedCount, 0)
  const mRow = after.items.find((item) => item.id === 'call-2')
  assert.equal(mRow?.missed, true)
  assert.equal(mRow?.unseenMissed, false)
})

test('HTTP calls history / missed read / incoming include missed count and permissions', async () => {
  const { repos, a, b, c } = await seed()
  const bus = createBusStub()
  const app = buildApp({
    config,
    repos,
    bus,
    rtc: { active: null, get: () => null }
  })
  await app.ready()
  const sidA = await repos.sessions.create(a.id, 60_000)
  const sidB = await repos.sessions.create(b.id, 60_000)
  const sidC = await repos.sessions.create(c.id, 60_000)
  await createCall(repos, {
    id: 'r1',
    kind: 'direct',
    status: 'cancelled',
    creatorId: a.id,
    calleeId: b.id
  })

  const unauth = await app.inject({ method: 'GET', url: '/api/calls/history' })
  assert.equal(unauth.statusCode, 401)

  const listForB = await app.inject({
    method: 'GET',
    url: '/api/calls/history?filter=missed&limit=1',
    headers: { cookie: `im_sid=${sidB}` }
  })
  assert.equal(listForB.statusCode, 200)
  const body = listForB.json() as {
    items: Array<{ id: string; missed: boolean; unseenMissed: boolean }>
    nextCursor: string | null
    unseenMissedCount: number
  }
  assert.equal(body.items.length, 1)
  assert.equal(body.items[0]?.id, 'r1')
  assert.equal(body.items[0]?.missed, true)
  assert.equal(body.items[0]?.unseenMissed, true)
  assert.equal(body.unseenMissedCount, 1)

  const listForC = await app.inject({
    method: 'GET',
    url: '/api/calls/history',
    headers: { cookie: `im_sid=${sidC}` }
  })
  assert.equal(listForC.statusCode, 200)
  assert.deepEqual(listForC.json().items, [])
  assert.equal(listForC.json().unseenMissedCount, 0)

  const listForA = await app.inject({
    method: 'GET',
    url: '/api/calls/history',
    headers: { cookie: `im_sid=${sidA}` }
  })
  assert.equal((listForA.json() as { items: Array<{ missed: boolean }> }).items[0]?.missed, false)

  const read = await app.inject({
    method: 'POST',
    url: '/api/calls/missed/read',
    headers: { cookie: `im_sid=${sidB}` }
  })
  assert.equal(read.statusCode, 200)
  assert.equal((read.json() as { unseenMissedCount: number }).unseenMissedCount, 0)

  const incoming = await app.inject({
    method: 'GET',
    url: '/api/calls/incoming',
    headers: { cookie: `im_sid=${sidB}` }
  })
  assert.equal(incoming.statusCode, 200)
  assert.equal((incoming.json() as { unseenMissedCount: number }).unseenMissedCount, 0)
})
