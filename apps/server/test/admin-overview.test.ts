import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { generateAppKey, hashAppKey, keyPrefixOf } from '../src/inbound/appKeys.ts'
import type { AppRow, Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// 管理后台概览：内存 fake 仓储 + buildApp，不连数据库 / Redis / MinIO。

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

interface SeedUser {
  ssoSub: string
  name: string
  status?: 'active' | 'inactive'
  isAdmin?: boolean
  type?: 'human' | 'bot'
}

async function seedUser(repos: Repos, seed: SeedUser): Promise<UserRow> {
  return repos.users.upsertBySsoSub({
    ssoSub: seed.ssoSub,
    name: seed.name,
    dept: '',
    status: seed.status ?? 'active',
    isAdmin: seed.isAdmin ?? false,
    ...(seed.type === undefined ? {} : { type: seed.type })
  })
}

async function seedApp(repos: Repos, name: string, createdBy: string): Promise<AppRow> {
  const key = generateAppKey()
  return repos.apps.create({
    name,
    keyHash: hashAppKey(key),
    keyPrefix: keyPrefixOf(key),
    createdBy
  })
}

/** 拉开毫秒级时间差，避免同一毫秒内写入让「取最大 syncedAt」断言失去区分度 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('仓储 latestSyncedAt：空集返回 null，多用户取最大 syncedAt', async () => {
  const repos = createFakeRepos()
  assert.equal(await repos.users.latestSyncedAt(), null)

  const first = await seedUser(repos, { ssoSub: 'U001', name: '员工甲' })
  await delay(8)
  const second = await seedUser(repos, { ssoSub: 'U002', name: '员工乙' })
  assert.ok(second.syncedAt.getTime() > first.syncedAt.getTime())
  assert.equal((await repos.users.latestSyncedAt())?.getTime(), second.syncedAt.getTime())

  // 再次同步较早的工号后，最新同步时间应更新为这一次
  await delay(8)
  const refreshed = await seedUser(repos, { ssoSub: 'U001', name: '员工甲' })
  assert.ok(refreshed.syncedAt.getTime() > second.syncedAt.getTime())
  assert.equal((await repos.users.latestSyncedAt())?.getTime(), refreshed.syncedAt.getTime())
})

test('overview returns active counts and latest syncedAt for admin', async () => {
  const repos = createFakeRepos()
  const admin = await seedUser(repos, { ssoSub: 'ADMIN01', name: '管理员', isAdmin: true })
  await delay(8)
  const activeUser = await seedUser(repos, { ssoSub: 'U002', name: '员工乙' })
  await delay(8)
  const inactiveUser = await seedUser(repos, {
    ssoSub: 'U003',
    name: '离职员工',
    status: 'inactive'
  })
  await delay(8)
  const botUser = await seedUser(repos, {
    ssoSub: 'bot:helper',
    name: '小智',
    type: 'bot'
  })
  const bot = await repos.bots.create({
    userId: botUser.id,
    name: '小智',
    systemPrompt: '测试机器人',
    model: 'test-model'
  })
  // 停用的机器人同样计入总数（列表口径，不做 enabled 过滤）
  await repos.bots.update(bot.id, { enabled: false })

  await seedApp(repos, 'OA 系统', admin.id)
  const disabledApp = await seedApp(repos, '旧系统', admin.id)
  // 停用的应用同样计入总数
  await repos.apps.update(disabledApp.id, { enabled: false })

  // 期望值取实际落库用户行的最大 syncedAt（当前最新应为最后写入的机器人用户）
  const storedUsers = await Promise.all(
    [admin, activeUser, inactiveUser, botUser].map((user) =>
      repos.users.findBySsoSub(user.ssoSub)
    )
  )
  const expectedLatest = Math.max(
    ...storedUsers.map((row) => {
      assert.notEqual(row, null)
      return row!.syncedAt.getTime()
    })
  )
  assert.ok(expectedLatest > admin.syncedAt.getTime(), 'syncedAt 应有区分度')

  const app = buildApp({ config, repos })
  await app.ready()
  try {
    const sid = await repos.sessions.create(admin.id, 60_000)
    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/overview',
      cookies: { im_sid: sid }
    })
    assert.equal(res.statusCode, 200)
    const body = res.json() as {
      activeUsers: number
      bots: number
      apps: number
      lastSyncedAt: string | null
    }
    // 2 名在职人类用户（含管理员）+ 1 名在职机器人用户；停用用户不计入
    assert.equal(body.activeUsers, 3)
    assert.equal(body.activeUsers, await repos.users.countActive())
    assert.equal(body.bots, 1)
    assert.equal(body.apps, 2)
    assert.equal(typeof body.lastSyncedAt, 'string')
    assert.ok(!Number.isNaN(Date.parse(body.lastSyncedAt ?? '')), 'lastSyncedAt 应为合法 ISO 时间')
    assert.equal(body.lastSyncedAt, new Date(expectedLatest).toISOString())
  } finally {
    await app.close()
  }
})

test('overview returns the only user syncedAt when no extra data exists', async () => {
  const repos = createFakeRepos()
  const admin = await seedUser(repos, { ssoSub: 'ADMIN01', name: '管理员', isAdmin: true })

  const app = buildApp({ config, repos })
  await app.ready()
  try {
    const sid = await repos.sessions.create(admin.id, 60_000)
    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/overview',
      cookies: { im_sid: sid }
    })
    assert.equal(res.statusCode, 200)
    const body = res.json() as {
      activeUsers: number
      bots: number
      apps: number
      lastSyncedAt: string | null
    }
    assert.equal(body.activeUsers, 1)
    assert.equal(body.bots, 0)
    assert.equal(body.apps, 0)
    assert.equal(body.lastSyncedAt, admin.syncedAt.toISOString())
  } finally {
    await app.close()
  }
})

test('overview returns null lastSyncedAt when repo reports no sync time', async () => {
  const base = createFakeRepos()
  const admin = await seedUser(base, { ssoSub: 'ADMIN01', name: '管理员', isAdmin: true })
  // 仓储返回 null 时路由应原样序列化为 JSON null
  const repos: Repos = {
    ...base,
    users: { ...base.users, latestSyncedAt: async () => null }
  }

  const app = buildApp({ config, repos })
  await app.ready()
  try {
    const sid = await base.sessions.create(admin.id, 60_000)
    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/overview',
      cookies: { im_sid: sid }
    })
    assert.equal(res.statusCode, 200)
    const body = res.json() as { lastSyncedAt: string | null }
    assert.equal(body.lastSyncedAt, null)
  } finally {
    await app.close()
  }
})

test('overview rejects non admin and unauthenticated', async () => {
  const repos = createFakeRepos()
  await seedUser(repos, { ssoSub: 'ADMIN01', name: '管理员', isAdmin: true })
  const user = await seedUser(repos, { ssoSub: 'U002', name: '普通员工' })

  const app = buildApp({ config, repos })
  await app.ready()
  try {
    const sid = await repos.sessions.create(user.id, 60_000)
    const forbidden = await app.inject({
      method: 'GET',
      url: '/api/admin/overview',
      cookies: { im_sid: sid }
    })
    assert.equal(forbidden.statusCode, 403)
    assert.deepEqual(forbidden.json(), { error: '需要管理员权限' })

    const anonymous = await app.inject({ method: 'GET', url: '/api/admin/overview' })
    assert.equal(anonymous.statusCode, 401)
    assert.deepEqual(anonymous.json(), { error: '未登录' })
  } finally {
    await app.close()
  }
})

test('overview returns 500 Chinese error when repo throws', async () => {
  const base = createFakeRepos()
  const admin = await seedUser(base, { ssoSub: 'ADMIN01', name: '管理员', isAdmin: true })
  const repos: Repos = {
    ...base,
    users: {
      ...base.users,
      countActive: async () => {
        throw new Error('数据库连接失败')
      }
    }
  }

  const app = buildApp({ config, repos })
  await app.ready()
  try {
    const sid = await base.sessions.create(admin.id, 60_000)
    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/overview',
      cookies: { im_sid: sid }
    })
    assert.equal(res.statusCode, 500)
    assert.deepEqual(res.json(), { error: '服务器内部错误，请稍后重试' })
  } finally {
    await app.close()
  }
})
