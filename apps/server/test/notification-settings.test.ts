import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// Phase 1-B：通知与免打扰设置中心（服务端）。
// 覆盖：默认值不落库、部分更新合并、跨用户隔离、严格校验、未登录 401 与仓储 upsert 契约。

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

/** 未落库用户的默认设置（与 DEFAULT_NOTIFICATION_SETTINGS 同口径） */
const DEFAULTS = {
  desktopEnabled: true,
  soundEnabled: true,
  mentionOnly: false,
  previewEnabled: true,
  dndEnabled: false,
  dndStart: '22:00',
  dndEnd: '08:00',
  dndAllowMentions: true,
  updatedAt: null
} as const

interface SettingsBody {
  settings: {
    desktopEnabled: boolean
    soundEnabled: boolean
    mentionOnly: boolean
    previewEnabled: boolean
    dndEnabled: boolean
    dndStart: string
    dndEnd: string
    dndAllowMentions: boolean
    updatedAt: string | null
  }
}

interface Harness {
  app: FastifyInstance
  repos: Repos
  users: { a: UserRow; b: UserRow }
  sids: { a: string; b: string }
}

async function seedUser(repos: Repos, ssoSub: string, name: string): Promise<UserRow> {
  return repos.users.upsertBySsoSub({
    ssoSub,
    name,
    dept: '研发部',
    status: 'active',
    isAdmin: false
  })
}

async function createHarness(): Promise<Harness> {
  const repos = createFakeRepos()
  const a = await seedUser(repos, 'A001', '员工甲')
  const b = await seedUser(repos, 'B002', '员工乙')
  const app = buildApp({ config, repos })
  const ttlMs = 60 * 60 * 1000
  const sids = {
    a: await repos.sessions.create(a.id, ttlMs),
    b: await repos.sessions.create(b.id, ttlMs)
  }
  return { app, repos, users: { a, b }, sids }
}

async function getSettings(
  app: FastifyInstance,
  sid: string | undefined
): Promise<{ statusCode: number; body: SettingsBody & { error?: string } }> {
  const res = await app.inject({
    method: 'GET',
    url: '/api/me/notification-settings',
    ...(sid === undefined ? {} : { cookies: { im_sid: sid } })
  })
  return { statusCode: res.statusCode, body: JSON.parse(res.body) as SettingsBody & { error?: string } }
}

async function patchSettings(
  app: FastifyInstance,
  sid: string | undefined,
  payload: unknown
): Promise<{ statusCode: number; body: SettingsBody & { error?: string } }> {
  const res = await app.inject({
    method: 'PATCH',
    url: '/api/me/notification-settings',
    ...(sid === undefined ? {} : { cookies: { im_sid: sid } }),
    payload: payload as Record<string, unknown>
  })
  return { statusCode: res.statusCode, body: JSON.parse(res.body) as SettingsBody & { error?: string } }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('GET returns defaults for new user without creating row', async () => {
  const { app, repos, users, sids } = await createHarness()
  try {
    const res = await getSettings(app, sids.a)
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.body.settings, DEFAULTS)
    assert.equal(
      await repos.notificationSettings.get(users.a.id),
      null,
      'GET 读取默认值不能顺手往库里写一行'
    )
  } finally {
    await app.close()
  }
})

test('PATCH persists partial settings and leaves others unchanged', async () => {
  const { app, repos, users, sids } = await createHarness()
  try {
    const patch = {
      desktopEnabled: false,
      dndEnabled: true,
      dndStart: '21:30',
      dndEnd: '07:15',
      dndAllowMentions: false
    }
    const patched = await patchSettings(app, sids.a, patch)
    assert.equal(patched.statusCode, 200)
    const { updatedAt, ...fields } = patched.body.settings
    assert.deepEqual(fields, {
      desktopEnabled: false,
      soundEnabled: true,
      mentionOnly: false,
      previewEnabled: true,
      dndEnabled: true,
      dndStart: '21:30',
      dndEnd: '07:15',
      dndAllowMentions: false
    })
    assert.equal(typeof updatedAt, 'string', 'PATCH 返回的 updatedAt 应为 ISO 字符串')
    assert.ok(!Number.isNaN(Date.parse(updatedAt ?? '')), 'updatedAt 必须是合法时间')

    const reread = await getSettings(app, sids.a)
    assert.equal(reread.statusCode, 200)
    assert.deepEqual(reread.body.settings, patched.body.settings, '再次 GET 应返回同样的值')

    const other = await getSettings(app, sids.b)
    assert.equal(other.statusCode, 200)
    assert.deepEqual(other.body.settings, DEFAULTS, '另一用户不能被写入别人的设置')
    assert.equal(await repos.notificationSettings.get(users.b.id), null)
  } finally {
    await app.close()
  }
})

test('PATCH with only one field preserves the rest', async () => {
  const { app, sids } = await createHarness()
  try {
    const first = await patchSettings(app, sids.a, { desktopEnabled: false })
    assert.equal(first.statusCode, 200)
    assert.equal(first.body.settings.desktopEnabled, false)
    assert.equal(first.body.settings.soundEnabled, true)

    const second = await patchSettings(app, sids.a, { soundEnabled: false })
    assert.equal(second.statusCode, 200)
    assert.equal(second.body.settings.desktopEnabled, false, '只改提示音不能顺手改回桌面通知')
    assert.equal(second.body.settings.soundEnabled, false)
    assert.equal(second.body.settings.previewEnabled, true)
    assert.equal(second.body.settings.dndStart, '22:00')
  } finally {
    await app.close()
  }
})

test('PATCH rejects invalid time empty patch unknown fields and wrong types', async () => {
  const { app, repos, users, sids } = await createHarness()
  try {
    const invalidBodies: Array<{ label: string; body: unknown }> = [
      { label: '小时越界', body: { dndStart: '25:00' } },
      { label: '缺前导零', body: { dndStart: '8:00' } },
      { label: '小时越界（结束）', body: { dndEnd: '24:00' } },
      { label: '分钟越界', body: { dndEnd: '23:60' } },
      { label: '空 patch', body: {} },
      { label: '未知字段', body: { foo: true } },
      { label: '试图携带 userId', body: { userId: users.b.id } },
      { label: '错误布尔值', body: { desktopEnabled: 'yes' } },
      { label: '数字冒充布尔值', body: { mentionOnly: 1 } },
      { label: '合法字段夹带未知字段', body: { dndEnabled: true, extra: 1 } },
      { label: '非对象 body', body: [] }
    ]

    for (const item of invalidBodies) {
      const res = await patchSettings(app, sids.a, item.body)
      assert.equal(res.statusCode, 400, `${item.label} 应返回 400`)
      assert.equal(res.body.error, '请求参数有误：通知设置项不合法')
    }

    assert.equal(
      await repos.notificationSettings.get(users.a.id),
      null,
      '非法 PATCH 不能写入任何设置'
    )
    const after = await getSettings(app, sids.a)
    assert.deepEqual(after.body.settings, DEFAULTS)
  } finally {
    await app.close()
  }
})

test('requires login for settings endpoints', async () => {
  const { app } = await createHarness()
  try {
    const get = await getSettings(app, undefined)
    assert.equal(get.statusCode, 401)
    assert.equal(get.body.error, '未登录')

    const patch = await patchSettings(app, undefined, { soundEnabled: false })
    assert.equal(patch.statusCode, 401)
    assert.equal(patch.body.error, '未登录')

    const badCookie = await getSettings(app, 'not-a-valid-session')
    assert.equal(badCookie.statusCode, 401)
  } finally {
    await app.close()
  }
})

test('仓储契约：重复 upsert 同一 userId 只有一行且 updatedAt 更新', async () => {
  const { repos, users } = await createHarness()
  const first = await repos.notificationSettings.upsert(users.a.id, { desktopEnabled: false })
  assert.equal(first.userId, users.a.id)
  assert.equal(first.desktopEnabled, false)
  assert.equal(first.soundEnabled, true)
  assert.equal(first.dndStart, '22:00')

  await delay(5)
  const second = await repos.notificationSettings.upsert(users.a.id, { soundEnabled: false })
  assert.equal(second.desktopEnabled, false, '重复 upsert 应保留上次写入的字段')
  assert.equal(second.soundEnabled, false)
  assert.ok(
    second.updatedAt.getTime() > first.updatedAt.getTime(),
    '重复 upsert 必须刷新 updatedAt'
  )

  const row = await repos.notificationSettings.get(users.a.id)
  assert.deepEqual(row, second, '同一 userId 只保留一条合并后的设置行')
})
