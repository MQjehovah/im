import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import type { OidcPort } from '../src/auth/routes.ts'
import type { Repos, UserRepo } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'
import { SCIM_ENTERPRISE_SCHEMA, type ScimUserResource } from '../src/directory/scim.ts'
import { mapScimResource } from '../src/directory/map.ts'
import { fetchScimUsers } from '../src/directory/scim.ts'
import { createSerializedSync, syncDirectory } from '../src/directory/sync.ts'

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

/** 管理员与普通用户的声明；登录流程会先把他们写进 fake 仓储 */
const adminClaims = { sub: 'P202504000042', name: '冯佳瑞', dept: '平台组', roles: ['admin'] }
const memberClaims = { sub: 'P202504000043', name: '李小明', dept: '销售部', roles: ['employee'] }

/** 构造一条 SCIM 用户资源，缺省是「在职 + 平台组」 */
function scimUser(userName: string, overrides: Partial<ScimUserResource> = {}): ScimUserResource {
  return {
    userName,
    active: true,
    name: { formatted: `姓名-${userName}` },
    [SCIM_ENTERPRISE_SCHEMA]: { department: '平台组' },
    ...overrides
  }
}

/** 极简 OIDC 假实现：只回放固定声明，不联网 */
function createFakeOidc(claims: {
  sub: string
  name: string
  dept: string
  roles: string[]
}): OidcPort {
  return {
    createPkce: () => ({ verifier: 'verifier-1', challenge: 'challenge-1' }),
    createStateNonce: () => ({ state: 'state-1', nonce: 'nonce-1' }),
    buildAuthorizeUrl: (p) => `https://sso.test/authorize?state=${p.state}`,
    exchangeCode: async () => ({ idToken: 'id-token', accessToken: 'access-token' }),
    verifyIdToken: async () => claims
  }
}

/** 取出 Set-Cookie 里指定名字的值 */
function cookieValue(headers: Record<string, string | string[] | number | undefined>, name: string): string {
  const raw = headers['set-cookie']
  const all = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw.map(String) : []
  const hit = all.find((cookie) => cookie.startsWith(`${name}=`))
  assert.ok(hit, `响应里没有 ${name} cookie：${all.join(' | ') || '(空)'}`)
  const start = hit.indexOf('=') + 1
  const end = hit.indexOf(';')
  return hit.slice(start, end === -1 ? undefined : end)
}

/** 走一遍登录流程，返回 im_sid 的值 */
async function loginAs(app: FastifyInstance): Promise<string> {
  const login = await app.inject({ method: 'GET', url: '/api/auth/login' })
  const transaction = cookieValue(login.headers, 'im_oidc')
  const callback = await app.inject({
    method: 'GET',
    url: '/api/auth/oidc/callback?code=c&state=state-1',
    cookies: { im_oidc: transaction }
  })
  return cookieValue(callback.headers, 'im_sid')
}

/** 装配只含 fake 依赖的 app；directorySync 可注入以免测试触网 */
async function createTestApp(options: {
  claims?: { sub: string; name: string; dept: string; roles: string[] }
  directorySync?: (options?: { force?: boolean }) => Promise<{
    total: number
    created: number
    updated: number
    deactivated: number
  }>
  seed?: Array<{ ssoSub: string; name: string; dept?: string }>
} = {}): Promise<{ app: FastifyInstance; repos: Repos }> {
  const repos = createFakeRepos()
  for (const row of options.seed ?? []) {
    await repos.users.upsertBySsoSub({
      ssoSub: row.ssoSub,
      name: row.name,
      dept: row.dept ?? '平台组',
      status: 'active',
      isAdmin: false
    })
  }
  const app = buildApp({
    config,
    repos,
    oidc: createFakeOidc(options.claims ?? adminClaims),
    directorySync: options.directorySync
  })
  return { app, repos }
}

/** 往仓储里塞 count 个在职用户（P000、P001…），用于骤降闸门用例 */
async function seedActiveUsers(users: UserRepo, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await users.upsertBySsoSub({
      ssoSub: `P${String(index).padStart(3, '0')}`,
      name: `用户${index}`,
      dept: '平台组',
      status: 'active',
      isAdmin: false
    })
  }
}

/** 生成 n 条与 seedActiveUsers 工号对应的 SCIM 资源 */
function directoryUsers(n: number): ScimUserResource[] {
  return Array.from({ length: n }, (_, index) => scimUser(`P${String(index).padStart(3, '0')}`))
}

// ---------- mapScimResource ----------

test('mapScimResource 原样保留带前导空格的工号，不做 trim', () => {
  const mapped = mapScimResource(scimUser(' P202504000042', { name: { formatted: '冯佳瑞' } }))

  assert.equal(mapped.ssoSub, ' P202504000042')
  assert.equal(mapped.ssoSub.length, 14, '前导空格必须保留')
  assert.equal(mapped.name, '冯佳瑞')
  assert.equal(mapped.dept, '平台组')
  assert.equal(mapped.status, 'active')
})

test('mapScimResource 把 active: false 映射为 inactive', () => {
  assert.equal(mapScimResource(scimUser('P1', { active: false })).status, 'inactive')
})

test('mapScimResource 缺 active 字段时按在职处理', () => {
  const resource = scimUser('P1')
  delete resource.active
  assert.equal(mapScimResource(resource).status, 'active')
})

test('mapScimResource 姓名回落到 displayName，再回落到 userName', () => {
  assert.equal(
    mapScimResource(scimUser('P1', { name: undefined, displayName: '显示名' })).name,
    '显示名'
  )
  assert.equal(mapScimResource(scimUser('P2', { name: undefined })).name, 'P2')
  // 空白 formatted 视为缺失，继续回落，避免通讯录里出现纯空格的名字
  assert.equal(
    mapScimResource(scimUser('P3', { name: { formatted: '   ' }, displayName: '显示名' })).name,
    '显示名'
  )
})

test('mapScimResource 缺少 enterprise 扩展里的 department 时返回空串', () => {
  assert.equal(mapScimResource(scimUser('P1', { name: { formatted: '张三' } })).dept, '平台组')

  const missing = scimUser('P1')
  delete missing[SCIM_ENTERPRISE_SCHEMA]
  assert.equal(mapScimResource(missing).dept, '')

  const empty = scimUser('P1', { [SCIM_ENTERPRISE_SCHEMA]: {} })
  assert.equal(mapScimResource(empty).dept, '')
})

// ---------- fetchScimUsers ----------

test('fetchScimUsers 按 totalResults 翻页，并带 Authorization: Bearer', async () => {
  const calls: Array<{ url: string; auth: string | null }> = []
  const pages = [
    { totalResults: 3, Resources: [scimUser('a'), scimUser('b')] },
    { totalResults: 3, Resources: [scimUser('c')] }
  ]

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    calls.push({ url: url.toString(), auth: new Headers(init?.headers).get('authorization') })
    const startIndex = Number(url.searchParams.get('startIndex'))
    const page = startIndex === 1 ? pages[0] : pages[1]
    return new Response(JSON.stringify(page), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }) as typeof fetch

  const users = await fetchScimUsers({
    baseUrl: 'https://sso.test',
    token: 'secret-token',
    pageSize: 2,
    fetchImpl
  })

  assert.equal(users.length, 3)
  assert.deepEqual(
    users.map((user) => user.userName),
    ['a', 'b', 'c']
  )
  assert.equal(calls.length, 2)
  assert.equal(calls[0]?.auth, 'Bearer secret-token')
  assert.equal(calls[1]?.auth, 'Bearer secret-token')
  assert.match(calls[0]?.url ?? '', /\/scim\/v2\/Users\?startIndex=1&count=2$/)
  assert.match(calls[1]?.url ?? '', /\/scim\/v2\/Users\?startIndex=3&count=2$/)
})

test('fetchScimUsers 在非 2xx 时抛中文错误，且错误体截断到 500 字符以内', async () => {
  const fetchImpl = (async () =>
    new Response(`上游报错 ${'x'.repeat(2000)}`, { status: 401 })) as typeof fetch

  await assert.rejects(
    fetchScimUsers({ baseUrl: 'https://sso.test', token: 'bad', fetchImpl }),
    (error: Error) => {
      assert.match(error.message, /SCIM/)
      assert.match(error.message, /401/)
      assert.ok(error.message.length < 600, `错误信息过长：${error.message.length}`)
      return true
    }
  )
})

/** 记录退避时长的假 sleep：测试不真的等 1s / 2s */
function createFakeSleep(): { sleep: (ms: number) => Promise<void>; delays: number[] } {
  const delays: number[] = []
  return {
    delays,
    sleep: async (ms) => {
      delays.push(ms)
    }
  }
}

test('fetchScimUsers 遇到 429 时退避 1s 后重试并成功', async () => {
  let calls = 0
  const { sleep, delays } = createFakeSleep()
  const fetchImpl = (async () => {
    calls += 1
    if (calls === 1) {
      return new Response(JSON.stringify({ schemas: [], totalResults: 0, Resources: [] }), {
        status: 429
      })
    }
    return new Response(JSON.stringify({ totalResults: 1, Resources: [scimUser('a')] }), {
      status: 200
    })
  }) as typeof fetch

  const users = await fetchScimUsers({
    baseUrl: 'https://sso.test',
    token: 'tok',
    fetchImpl,
    sleep
  })

  assert.equal(calls, 2, '429 后应重试一次')
  assert.deepEqual(delays, [1000], '第一次重试前退避 1s')
  assert.equal(users.length, 1)
})

test('fetchScimUsers 遇到 401 不重试，直接失败', async () => {
  let calls = 0
  const { sleep, delays } = createFakeSleep()
  const fetchImpl = (async () => {
    calls += 1
    return new Response('unauthorized', { status: 401 })
  }) as typeof fetch

  await assert.rejects(
    fetchScimUsers({ baseUrl: 'https://sso.test', token: 'bad', fetchImpl, sleep }),
    /401/
  )
  // 配置错了重试只会拖长故障发现时间
  assert.equal(calls, 1)
  assert.deepEqual(delays, [])
})

test('fetchScimUsers 对 5xx 最多尝试 3 次，退避 1s / 2s 后抛最后一次错误', async () => {
  let calls = 0
  const { sleep, delays } = createFakeSleep()
  const fetchImpl = (async () => {
    calls += 1
    return new Response('boom', { status: 503 })
  }) as typeof fetch

  await assert.rejects(
    fetchScimUsers({ baseUrl: 'https://sso.test', token: 'tok', fetchImpl, sleep }),
    /503/
  )
  assert.equal(calls, 3, '最多 3 次尝试')
  assert.deepEqual(delays, [1000, 2000])
})

test('fetchScimUsers 分页未取满 totalResults 时抛错，不返回残缺快照', async () => {
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    if (calls === 1) {
      return new Response(
        JSON.stringify({ totalResults: 3, itemsPerPage: 2, startIndex: 1, Resources: [scimUser('a'), scimUser('b')] }),
        { status: 200 }
      )
    }
    // 第二页 200 但一条都没有：上游分页异常，不能当成「已经取完」
    return new Response(JSON.stringify({ totalResults: 3, itemsPerPage: 2, startIndex: 3, Resources: [] }), {
      status: 200
    })
  }) as typeof fetch

  await assert.rejects(
    fetchScimUsers({ baseUrl: 'https://sso.test', token: 'tok', pageSize: 2, fetchImpl }),
    /不完整.*2.*\/.*3/
  )
  assert.equal(calls, 2)
})

test('fetchScimUsers 在去重后不足 totalResults 时抛错（上游重复返回同一人）', async () => {
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    if (calls === 1) {
      return new Response(
        JSON.stringify({ totalResults: 3, itemsPerPage: 2, Resources: [scimUser('a'), scimUser('b')] }),
        { status: 200 }
      )
    }
    // 第三「条」其实是第一页的 a，去重后只有 2 个人
    return new Response(JSON.stringify({ totalResults: 3, itemsPerPage: 2, Resources: [scimUser('a')] }), {
      status: 200
    })
  }) as typeof fetch

  await assert.rejects(
    fetchScimUsers({ baseUrl: 'https://sso.test', token: 'tok', pageSize: 2, fetchImpl }),
    /重复/
  )
})

test('fetchScimUsers 首页 totalResults 与后续页不一致时抛错（分页结果不稳定）', async () => {
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    if (calls === 1) {
      return new Response(
        JSON.stringify({ totalResults: 5, itemsPerPage: 2, startIndex: 1, Resources: [scimUser('a'), scimUser('b')] }),
        { status: 200 }
      )
    }
    // 第二页突然报 total=0 却还带着数据：旧实现只校验「是否取满」，会把它当全量放过
    return new Response(
      JSON.stringify({ totalResults: 0, itemsPerPage: 2, startIndex: 3, Resources: [scimUser('c'), scimUser('d')] }),
      { status: 200 }
    )
  }) as typeof fetch

  await assert.rejects(
    fetchScimUsers({ baseUrl: 'https://sso.test', token: 'tok', pageSize: 2, fetchImpl }),
    /分页结果不稳定/
  )
  assert.equal(calls, 2)
})

test('fetchScimUsers 响应缺少 totalResults 时抛错（无法校验完整性）', async () => {
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ Resources: [scimUser('a')] }), { status: 200 })) as typeof fetch

  await assert.rejects(
    fetchScimUsers({ baseUrl: 'https://sso.test', token: 'tok', fetchImpl }),
    /totalResults/
  )
})

// ---------- syncDirectory ----------

test('syncDirectory 新增、更新、停用并统计数据', async () => {
  const repos = createFakeRepos()
  // a 已存在（会被更新），c 是目录里已消失的旧账号（应被停用）
  await repos.users.upsertBySsoSub({
    ssoSub: 'a',
    name: '旧名字',
    dept: '旧部门',
    status: 'active',
    isAdmin: true
  })
  await repos.users.upsertBySsoSub({
    ssoSub: 'c',
    name: '离职的人',
    dept: '旧部门',
    status: 'active',
    isAdmin: false
  })

  const result = await syncDirectory({
    users: repos.users,
    fetchUsers: async () => [scimUser('a'), scimUser('b')]
  })

  assert.deepEqual(result, { total: 2, created: 1, updated: 1, deactivated: 1 })

  const a = await repos.users.findBySsoSub('a')
  assert.equal(a?.name, '姓名-a')
  assert.equal(a?.dept, '平台组')
  assert.equal(a?.status, 'active')
  // 目录里没有角色信息，同步不能把人工授予的管理员身份抹掉
  assert.equal(a?.isAdmin, true, '同步应保留已有的 isAdmin')

  const b = await repos.users.findBySsoSub('b')
  assert.equal(b?.status, 'active')
  assert.equal(b?.isAdmin, false)

  const c = await repos.users.findBySsoSub('c')
  assert.equal(c?.status, 'inactive', '目录里消失的用户应被停用而不是删除')
  assert.equal(await repos.users.count(), 3, '停用不能删除用户')
})

test('syncDirectory 在 fetchUsers 抛错时不停用任何人、不写库', async () => {
  const repos = createFakeRepos()
  await repos.users.upsertBySsoSub({
    ssoSub: 'c',
    name: '在职的人',
    dept: '平台组',
    status: 'active',
    isAdmin: false
  })

  await assert.rejects(
    syncDirectory({
      users: repos.users,
      fetchUsers: async () => {
        throw new Error('SCIM 目录接口返回 503')
      }
    }),
    /503/
  )

  const c = await repos.users.findBySsoSub('c')
  assert.equal(c?.status, 'active', '拉取失败时不能把所有人误停用')
  assert.equal(await repos.users.count(), 1)
})

test('syncDirectory 跳过重复工号并统计去重后的人数', async () => {
  const repos = createFakeRepos()
  const result = await syncDirectory({
    users: repos.users,
    fetchUsers: async () => [scimUser('a'), scimUser('a', { name: { formatted: '后来的' } })]
  })

  assert.deepEqual(result, { total: 1, created: 1, updated: 0, deactivated: 0 })
  assert.equal((await repos.users.findBySsoSub('a'))?.name, '后来的')
})

test('syncDirectory 命中管理员白名单的用户同步后即为管理员，且不清掉他人的管理员身份', async () => {
  const repos = createFakeRepos()
  // 已存在的管理员：不在白名单、目录里也没有角色信息 —— 必须在同步后仍是管理员
  await repos.users.upsertBySsoSub({
    ssoSub: 'existing-admin',
    name: '旧管理员',
    dept: '',
    status: 'active',
    isAdmin: true
  })

  const result = await syncDirectory({
    users: repos.users,
    fetchUsers: async () => [
      scimUser('202202100024'),
      scimUser('existing-admin'),
      scimUser('normal-user')
    ],
    adminSubs: ['202202100024']
  })

  assert.deepEqual(result, { total: 3, created: 2, updated: 1, deactivated: 0 })
  // 不必等他先登录一次：同步阶段就应当是管理员
  assert.equal((await repos.users.findBySsoSub('202202100024'))?.isAdmin, true)
  assert.equal((await repos.users.findBySsoSub('existing-admin'))?.isAdmin, true, '只加不减')
  assert.equal((await repos.users.findBySsoSub('normal-user'))?.isAdmin, false)
})

test('syncDirectory 白名单为空时不改变既有行为：新用户都不是管理员', async () => {
  const repos = createFakeRepos()
  await syncDirectory({
    users: repos.users,
    fetchUsers: async () => [scimUser('202202100024')],
    adminSubs: []
  })
  assert.equal((await repos.users.findBySsoSub('202202100024'))?.isAdmin, false)
})

// ---------- 残缺快照闸门 ----------

test('syncDirectory 目录为空时拒绝同步，且不调用 markInactiveExcept', async () => {
  const base = createFakeRepos().users
  let markCalls = 0
  const users: UserRepo = {
    ...base,
    async markInactiveExcept(activeSsoSubs: string[]): Promise<number> {
      markCalls += 1
      return base.markInactiveExcept(activeSsoSubs)
    }
  }
  await seedActiveUsers(users, 5)

  await assert.rejects(syncDirectory({ users, fetchUsers: async () => [] }), /目录返回 0 人/)

  assert.equal(markCalls, 0, '空目录时不能调用停用')
  assert.equal(await users.countActive(), 5, '一个人都不能被改')
})

test('syncDirectory 在职人数骤降过半时拒绝，force 可强制覆盖', async () => {
  const repos = createFakeRepos()
  await seedActiveUsers(repos.users, 30)
  const incoming = directoryUsers(10)

  await assert.rejects(
    syncDirectory({ users: repos.users, fetchUsers: async () => incoming }),
    /从 30 降到 10.*force/
  )
  // 闸门在任何写入之前触发
  assert.equal(await repos.users.countActive(), 30)

  const result = await syncDirectory({
    users: repos.users,
    fetchUsers: async () => incoming,
    force: true
  })
  assert.deepEqual(result, { total: 10, created: 0, updated: 10, deactivated: 20 })
  assert.equal(await repos.users.countActive(), 10)
})

test('syncDirectory 在职人数降到一半但未过半时正常执行', async () => {
  const repos = createFakeRepos()
  await seedActiveUsers(repos.users, 30)

  const result = await syncDirectory({
    users: repos.users,
    fetchUsers: async () => directoryUsers(20)
  })

  assert.deepEqual(result, { total: 20, created: 0, updated: 20, deactivated: 10 })
  assert.equal(await repos.users.countActive(), 20)
})

// ---------- 进程内串行（createSerializedSync） ----------

test('createSerializedSync 让并发同步排队：第二次等第一次结束后再完整跑一遍', async () => {
  const base = createFakeRepos().users
  let releaseFirst: () => void = () => {}
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })

  let fetchCalls = 0
  let inFlight = 0
  let maxInFlight = 0
  const events: string[] = []

  // 用真实仓储包一层记录：停用阶段是否被两次同步交叉执行
  const users: UserRepo = {
    ...base,
    async markInactiveExcept(activeSsoSubs: string[]): Promise<number> {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      events.push('开始')
      try {
        // 主动让出事件循环，给「并发」留出交叉的机会
        await new Promise((resolve) => setImmediate(resolve))
        return await base.markInactiveExcept(activeSsoSubs)
      } finally {
        inFlight -= 1
        events.push('结束')
      }
    }
  }

  const runSync = createSerializedSync(async () => {
    fetchCalls += 1
    const call = fetchCalls
    if (call === 1) await firstGate
    return syncDirectory({ users, fetchUsers: async () => [scimUser('a')] })
  })

  const first = runSync()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(fetchCalls, 1, '第一次同步应已开始')

  const second = runSync()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(fetchCalls, 1, '第二次同步必须排队，不能并发拉目录')

  releaseFirst()
  const [firstResult, secondResult] = await Promise.all([first, second])

  assert.equal(fetchCalls, 2, '排队的第二次在第一次结束后真的再跑了一遍')
  assert.equal(maxInFlight, 1, '两次同步的停用阶段不能交叉')
  assert.deepEqual(events, ['开始', '结束', '开始', '结束'])
  assert.deepEqual(firstResult, { total: 1, created: 1, updated: 0, deactivated: 0 })
  // 第二次把第一次建的用户算成更新，证明它读到了第一次写库后的快照
  assert.deepEqual(secondResult, { total: 1, created: 0, updated: 1, deactivated: 0 })
})

test('createSerializedSync 在前一次失败后仍会执行下一次（不会被拒绝链卡死）', async () => {
  let calls = 0
  const run = createSerializedSync(async () => {
    calls += 1
    if (calls === 1) throw new Error('第一次失败')
    return 'ok'
  })

  await assert.rejects(run(), /第一次失败/)
  assert.equal(await run(), 'ok')
})

// ---------- 路由 ----------

test('/api/users 与 /api/departments 口径一致：默认不含已停用（离职）同事', async () => {
  // 316 个在职同事 + 1 个已停用：出现第一个离职者时，两个数字不能对不上
  const seed = Array.from({ length: 316 }, (_, index) => ({
    ssoSub: `P${String(index).padStart(3, '0')}`,
    name: `用户${String(index).padStart(3, '0')}`
  }))
  const { app, repos } = await createTestApp({ seed })
  try {
    await repos.users.upsertBySsoSub({
      ssoSub: 'P999',
      name: '离职的同事',
      dept: '平台组',
      status: 'inactive',
      isAdmin: false
    })

    const sid = await loginAs(app)
    const request = async (url: string) => {
      const res = await app.inject({ method: 'GET', url, cookies: { im_sid: sid } })
      assert.equal(res.statusCode, 200)
      return res
    }

    const list = (await request('/api/users?limit=500')).json() as {
      users: Array<{ ssoSub: string; status: string }>
    }
    assert.equal(list.users.length, 317, '316 个种子 + 登录进来的管理员，且不含停用用户')
    assert.equal(
      list.users.filter((user) => user.status !== 'active').length,
      0,
      '列表里不能出现停用用户'
    )
    assert.ok(
      !list.users.some((user) => user.ssoSub === 'P999'),
      '离职同事不能被搜到'
    )

    // 用他的名字搜索也必须搜不到
    const searched = (await request(`/api/users?q=${encodeURIComponent('离职')}`)).json() as {
      users: unknown[]
    }
    assert.deepEqual(searched.users, [])

    // 与左栏人数统计对账：两处必须同时只算在职
    const departments = (await request('/api/departments')).json() as {
      departments: Array<{ count: number }>
    }
    const total = departments.departments.reduce((sum, dept) => sum + dept.count, 0)
    assert.equal(list.users.length, total, '/api/users 条数必须等于各部门人数之和')
    assert.equal(total, 317)
  } finally {
    await app.close()
  }
})

test('GET /api/users 未登录返回 401', async () => {
  const { app } = await createTestApp()
  try {
    const res = await app.inject({ method: 'GET', url: '/api/users?q=张' })
    assert.equal(res.statusCode, 401)
  } finally {
    await app.close()
  }
})

test('登录后 GET /api/users?q=张 只返回匹配的用户', async () => {
  const { app } = await createTestApp({
    seed: [
      { ssoSub: 'P1', name: '张三', dept: '销售部' },
      { ssoSub: 'P2', name: '李四', dept: '平台组' },
      { ssoSub: 'P3', name: '张伟', dept: '平台组' }
    ]
  })
  try {
    const sid = await loginAs(app)
    const res = await app.inject({
      method: 'GET',
      url: '/api/users?q=张',
      cookies: { im_sid: sid }
    })

    assert.equal(res.statusCode, 200)
    const body = res.json() as { users: Array<{ name: string }> }
    assert.deepEqual(
      body.users.map((user) => user.name),
      ['张三', '张伟']
    )
  } finally {
    await app.close()
  }
})

test('GET /api/users 的 limit 非法时回落默认值、超限时截到 500', async () => {
  // 种 520 人：要多于上限 500，才能证明「夹到上限」而不是「凑巧全都返回」
  const seed = Array.from({ length: 520 }, (_, index) => ({
    ssoSub: `P${index}`,
    name: `用户${String(index).padStart(3, '0')}`
  }))
  const { app } = await createTestApp({ seed })
  try {
    const sid = await loginAs(app)
    const request = (url: string) =>
      app.inject({ method: 'GET', url, cookies: { im_sid: sid } }).then((res) => {
        assert.equal(res.statusCode, 200)
        return (res.json() as { users: unknown[] }).users
      })

    assert.equal((await request('/api/users')).length, 50, '缺省 50 条')
    assert.equal((await request('/api/users?limit=abc')).length, 50, '非数字回落默认值')
    assert.equal((await request('/api/users?limit=0')).length, 50, '非正整数回落默认值')
    assert.equal((await request('/api/users?limit=999')).length, 500, '上限 500 条')
    assert.equal((await request('/api/users?limit=1000')).length, 500, '超出上限同样夹到 500')
    assert.equal((await request('/api/users?limit=3')).length, 3)
  } finally {
    await app.close()
  }
})

test('GET /api/departments 未登录返回 401，登录后返回在职部门统计', async () => {
  const { app } = await createTestApp({
    seed: [
      { ssoSub: 'P1', name: '张三', dept: '销售部' },
      { ssoSub: 'P2', name: '李四', dept: '销售部' },
      { ssoSub: 'P3', name: '王五', dept: '平台组' }
    ]
  })
  try {
    const anonymous = await app.inject({ method: 'GET', url: '/api/departments' })
    assert.equal(anonymous.statusCode, 401)

    const sid = await loginAs(app)
    // 登录会新增一个平台组用户，所以平台组是 2 人
    const res = await app.inject({
      method: 'GET',
      url: '/api/departments',
      cookies: { im_sid: sid }
    })
    assert.equal(res.statusCode, 200)
    const body = res.json() as { departments: Array<{ dept: string; count: number }> }
    const byDept = new Map(body.departments.map((row) => [row.dept, row.count]))
    assert.equal(byDept.get('销售部'), 2)
    assert.equal(byDept.get('平台组'), 2)
  } finally {
    await app.close()
  }
})

test('普通用户 POST /api/admin/sync 返回 403 且不触发同步', async () => {
  let called = 0
  const { app } = await createTestApp({
    claims: memberClaims,
    directorySync: async () => {
      called += 1
      return { total: 0, created: 0, updated: 0, deactivated: 0 }
    }
  })
  try {
    const sid = await loginAs(app)
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/sync',
      cookies: { im_sid: sid }
    })

    assert.equal(res.statusCode, 403)
    assert.deepEqual(res.json(), { error: '需要管理员权限' })
    assert.equal(called, 0, '非管理员不应触发同步')
  } finally {
    await app.close()
  }
})

test('app.runDirectorySync 并发触发时串行执行（启动同步与管理员同步共用同一入口）', async () => {
  let starts = 0
  let inFlight = 0
  let maxInFlight = 0
  let releaseFirst: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })

  const { app } = await createTestApp({
    directorySync: async () => {
      starts += 1
      const call = starts
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        if (call === 1) await gate
        return { total: 1, created: 1, updated: 0, deactivated: 0 }
      } finally {
        inFlight -= 1
      }
    }
  })
  try {
    const first = app.runDirectorySync()
    await new Promise((resolve) => setImmediate(resolve))
    const second = app.runDirectorySync()
    await new Promise((resolve) => setImmediate(resolve))

    assert.equal(starts, 1, '第二次触发应排队等待')
    assert.equal(maxInFlight, 1)

    releaseFirst()
    const results = await Promise.all([first, second])
    assert.equal(starts, 2, '排队的那次在第一次结束后真的再跑一遍')
    assert.equal(maxInFlight, 1)
    assert.deepEqual(results, [
      { total: 1, created: 1, updated: 0, deactivated: 0 },
      { total: 1, created: 1, updated: 0, deactivated: 0 }
    ])
  } finally {
    // 断言失败时也要放行，避免悬挂的 Promise 影响收尾
    releaseFirst()
    await app.close()
  }
})

test('POST /api/admin/sync 未登录返回 401', async () => {
  const { app } = await createTestApp()
  try {
    const res = await app.inject({ method: 'POST', url: '/api/admin/sync' })
    assert.equal(res.statusCode, 401)
  } finally {
    await app.close()
  }
})

test('POST /api/admin/sync 同步失败时返回 500 且不回显上游细节', async () => {
  const { app } = await createTestApp({
    directorySync: async () => {
      throw new Error('SCIM 目录接口返回 HTTP 503：上游维护中')
    }
  })
  try {
    const sid = await loginAs(app)
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/sync',
      cookies: { im_sid: sid }
    })

    assert.equal(res.statusCode, 500)
    assert.deepEqual(res.json(), { error: '目录同步失败，请稍后重试' })
    assert.ok(!res.body.includes('503'), `不应回显上游细节：${res.body}`)
  } finally {
    await app.close()
  }
})

test('POST /api/admin/sync 被骤降闸门拦下返回 409，带 force 才执行', async () => {
  const repos = createFakeRepos()
  await seedActiveUsers(repos.users, 29)
  const incoming = directoryUsers(10)
  // 登录管理员后在职人数变成 30，目录只有 10 人 → 触发骤降闸门
  const app = buildApp({
    config,
    repos,
    oidc: createFakeOidc(adminClaims),
    directorySync: (options) =>
      syncDirectory({ users: repos.users, fetchUsers: async () => incoming, force: options?.force })
  })
  try {
    const sid = await loginAs(app)

    const blocked = await app.inject({
      method: 'POST',
      url: '/api/admin/sync',
      cookies: { im_sid: sid }
    })
    assert.equal(blocked.statusCode, 409)
    assert.match((blocked.json() as { error: string }).error, /疑似上游异常/)
    assert.equal(await repos.users.countActive(), 30, '被闸门拦下时不能写入')

    const forced = await app.inject({
      method: 'POST',
      url: '/api/admin/sync',
      cookies: { im_sid: sid },
      payload: { force: true }
    })
    assert.equal(forced.statusCode, 200)
    const result = forced.json() as { deactivated: number }
    assert.equal(result.deactivated, 20)
  } finally {
    await app.close()
  }
})

test('POST /api/admin/sync 的 force 只接受布尔值', async () => {
  const { app } = await createTestApp({
    directorySync: async () => ({ total: 0, created: 0, updated: 0, deactivated: 0 })
  })
  try {
    const sid = await loginAs(app)
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/sync',
      cookies: { im_sid: sid },
      payload: { force: 'yes' }
    })
    assert.equal(res.statusCode, 400)
    assert.match((res.json() as { error: string }).error, /force/)
  } finally {
    await app.close()
  }
})

test('管理员 POST /api/admin/sync 返回 200 与同步统计，并真的落库', async () => {
  let called = 0
  const { app, repos } = await createTestApp({
    directorySync: async () => {
      called += 1
      return syncDirectory({
        users: repos.users,
        // 目录里带上管理员自己，避免同步把他判成离职
        fetchUsers: async () => [scimUser(adminClaims.sub), scimUser('P-NEW', {
          name: { formatted: '新人' }
        })]
      })
    }
  })
  try {
    const sid = await loginAs(app)
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/sync',
      cookies: { im_sid: sid }
    })

    assert.equal(res.statusCode, 200)
    const body = res.json() as { total: number; created: number; updated: number; deactivated: number }
    assert.equal(body.total, 2)
    assert.equal(body.created, 1)
    assert.equal(body.updated, 1)
    assert.equal(body.deactivated, 0)
    assert.equal(called, 1)

    const created = await repos.users.findBySsoSub('P-NEW')
    assert.equal(created?.name, '新人')
    assert.equal(created?.dept, '平台组')
  } finally {
    await app.close()
  }
})
