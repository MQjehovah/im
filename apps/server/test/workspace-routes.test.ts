import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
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

test('工作台工具接口：SSO Bearer 鉴权并按用户隔离日程/云盘/会议', async (t) => {
  const repos = createFakeRepos()
  const alice = await repos.users.upsertBySsoSub({
    ssoSub: 'A001',
    name: '张三',
    dept: '研发部',
    status: 'active',
    isAdmin: false
  })
  const bob = await repos.users.upsertBySsoSub({
    ssoSub: 'B002',
    name: '李四',
    dept: '产品部',
    status: 'active',
    isAdmin: false
  })
  const now = Date.now()
  await repos.calendar.create({
    ownerId: alice.id,
    title: '张三的周会',
    description: '',
    location: '3F',
    startAt: new Date(now + 3600_000),
    endAt: new Date(now + 7200_000),
    allDay: false,
    remindMinutes: 15
  })
  await repos.calendar.create({
    ownerId: bob.id,
    title: '李四的评审',
    description: '',
    location: '',
    startAt: new Date(now + 3600_000),
    endAt: new Date(now + 7200_000),
    allDay: false,
    remindMinutes: null
  })
  const folder = await repos.drive.create({
    ownerId: alice.id,
    parentId: null,
    kind: 'folder',
    name: '项目资料',
    size: 0,
    mime: '',
    objectKey: null
  })
  await repos.drive.create({
    ownerId: alice.id,
    parentId: folder.id,
    kind: 'file',
    name: '方案.pdf',
    size: 1024,
    mime: 'application/pdf',
    objectKey: 'drive/x/1'
  })
  await repos.drive.create({
    ownerId: bob.id,
    parentId: null,
    kind: 'file',
    name: '李四文件.txt',
    size: 10,
    mime: 'text/plain',
    objectKey: 'drive/b/1'
  })
  await repos.calls.create({
    id: 'call-a',
    provider: 'livekit',
    kind: 'meeting',
    mode: 'video',
    status: 'ended',
    conversationId: null,
    creatorId: alice.id,
    calleeId: null,
    title: '项目评审',
    roomName: 'room-a',
    maxParticipants: 10,
    participants: [{ userId: alice.id, role: 'host' }]
  })
  await repos.calls.create({
    id: 'call-b',
    provider: 'livekit',
    kind: 'meeting',
    mode: 'video',
    status: 'ended',
    conversationId: null,
    creatorId: bob.id,
    calleeId: null,
    title: '李四的会议',
    roomName: 'room-b',
    maxParticipants: 10,
    participants: [{ userId: bob.id, role: 'host' }]
  })

  const app = buildApp({
    config,
    repos,
    verifySsoToken: async (token) =>
      token === 'alice-token'
        ? { sub: 'A001', name: '张三', dept: '研发部', roles: [] }
        : token === 'bob-token'
          ? { sub: 'B002', name: '李四', dept: '产品部', roles: [] }
          : null
  })
  await app.ready()
  t.after(() => app.close())

  const unauth = await app.inject({ method: 'GET', url: '/api/workspace/calendar/events' })
  assert.equal(unauth.statusCode, 401)

  const bad = await app.inject({
    method: 'GET',
    url: '/api/workspace/calendar/events',
    headers: { authorization: 'Bearer bad-token' }
  })
  assert.equal(bad.statusCode, 401)

  const calendar = await app.inject({
    method: 'GET',
    url: '/api/workspace/calendar/events',
    headers: { authorization: 'Bearer alice-token' }
  })
  assert.equal(calendar.statusCode, 200)
  const events = calendar.json().events
  assert.equal(events.length, 1)
  assert.equal(events[0].title, '张三的周会')

  const drive = await app.inject({
    method: 'GET',
    url: '/api/workspace/drive/items',
    headers: { authorization: 'Bearer alice-token' }
  })
  assert.equal(drive.statusCode, 200)
  assert.deepEqual(
    drive.json().items.map((item: { name: string }) => item.name),
    ['项目资料']
  )
  const child = await app.inject({
    method: 'GET',
    url: `/api/workspace/drive/items?parentId=${folder.id}`,
    headers: { authorization: 'Bearer alice-token' }
  })
  assert.equal(child.statusCode, 200)
  assert.deepEqual(
    child.json().items.map((item: { name: string }) => item.name),
    ['方案.pdf']
  )

  const meetings = await app.inject({
    method: 'GET',
    url: '/api/workspace/meetings',
    headers: { authorization: 'Bearer alice-token' }
  })
  assert.equal(meetings.statusCode, 200)
  assert.deepEqual(
    meetings.json().meetings.map((m: { title: string }) => m.title),
    ['项目评审']
  )

  const bobMeetings = await app.inject({
    method: 'GET',
    url: '/api/workspace/meetings',
    headers: { authorization: 'Bearer bob-token' }
  })
  assert.equal(bobMeetings.statusCode, 200)
  assert.deepEqual(
    bobMeetings.json().meetings.map((m: { title: string }) => m.title),
    ['李四的会议']
  )
})
