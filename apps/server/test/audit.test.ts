import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import type { OidcPort } from '../src/auth/routes.ts'
import { createAuditLogger, type AuditLogger } from '../src/audit.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import type { ObjectStore } from '../src/storage/s3.ts'
import { createFakeRepos } from './fakes.ts'

// 审计日志测试：内存 fake 仓储 + 假对象存储/假 OIDC，不连数据库、不连 MinIO。
// 覆盖：关键操作确实落表、管理员可查（非管理员 403）、写失败不影响主流程、
// 以及 detail 里绝不出现消息正文。

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

/** 假对象存储：上传什么都接住，下载返回一小段流 */
function createFakeStore(): ObjectStore {
  return {
    async ensureBucket(): Promise<void> {},
    async put(): Promise<void> {},
    async get(): Promise<NodeJS.ReadableStream> {
      return Readable.from([Buffer.from('file-bytes')])
    },
    async remove(): Promise<void> {}
  }
}

function createFakeOidc(): OidcPort {
  return {
    createPkce: () => ({ verifier: 'verifier-1', challenge: 'challenge-1' }),
    createStateNonce: () => ({ state: 'state-1', nonce: 'nonce-1' }),
    buildAuthorizeUrl: (p) =>
      `https://auth.example/authorize?state=${p.state}&nonce=${p.nonce}&code_challenge=${p.challenge}`,
    exchangeCode: async () => ({ idToken: 'id-token', accessToken: 'access-token' }),
    verifyIdToken: async () => ({ sub: 'ADMIN01', name: '管理员', dept: '平台组', roles: ['admin'] })
  }
}

interface AuditRow {
  id: string
  actorId: string
  action: string
  targetType: string
  targetId: string | null
  detail: unknown
  ip: string
  createdAt: string
}

interface Harness {
  app: FastifyInstance
  repos: Repos
  users: { admin: UserRow; b: UserRow; c: UserRow; d: UserRow }
  sids: { admin: string; b: string; c: string; d: string }
  groupId: string
}

async function createHarness(audit?: AuditLogger): Promise<Harness> {
  const repos = createFakeRepos()
  const admin = await repos.users.upsertBySsoSub({
    ssoSub: 'ADMIN01',
    name: '管理员',
    dept: '平台组',
    status: 'active',
    isAdmin: true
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
    dept: '研发部',
    status: 'active',
    isAdmin: false
  })
  const d = await repos.users.upsertBySsoSub({
    ssoSub: 'D004',
    name: '员工丁',
    dept: '运营部',
    status: 'active',
    isAdmin: false
  })

  const app = buildApp({
    config,
    repos,
    oidc: createFakeOidc(),
    objectStore: createFakeStore(),
    ...(audit === undefined ? {} : { audit })
  })

  const ttl = 60 * 60 * 1000
  const sids = {
    admin: await repos.sessions.create(admin.id, ttl),
    b: await repos.sessions.create(b.id, ttl),
    c: await repos.sessions.create(c.id, ttl),
    d: await repos.sessions.create(d.id, ttl)
  }

  // 建一个群，管理员是群主，乙和丙是成员
  const created = await app.inject({
    method: 'POST',
    url: '/api/conversations/group',
    cookies: { im_sid: sids.admin },
    payload: { name: '审计测试群', memberIds: [b.id, c.id] }
  })
  assert.equal(created.statusCode, 200)
  const groupId = (JSON.parse(created.body) as { conversation: { id: string } }).conversation.id

  return { app, repos, users: { admin, b, c, d }, sids, groupId }
}

/** 以管理员身份查审计 */
async function queryAudit(
  h: Harness,
  query = ''
): Promise<{ statusCode: number; logs: AuditRow[]; nextCursor: string | null }> {
  const res = await h.app.inject({
    method: 'GET',
    url: `/api/admin/audit${query}`,
    cookies: { im_sid: h.sids.admin }
  })
  if (res.statusCode !== 200) return { statusCode: res.statusCode, logs: [], nextCursor: null }
  const body = JSON.parse(res.body) as { logs: AuditRow[]; nextCursor: string | null }
  return { statusCode: res.statusCode, logs: body.logs, nextCursor: body.nextCursor }
}

test('审计：成员增删/退群/改名都落表，且可按 action 过滤', async () => {
  const h = await createHarness()
  try {
    const add = await h.app.inject({
      method: 'POST',
      url: `/api/conversations/${h.groupId}/members`,
      cookies: { im_sid: h.sids.admin },
      payload: { userIds: [h.users.d.id] }
    })
    assert.equal(add.statusCode, 200)

    const rename = await h.app.inject({
      method: 'PATCH',
      url: `/api/conversations/${h.groupId}`,
      cookies: { im_sid: h.sids.admin },
      payload: { name: '改过名的群' }
    })
    assert.equal(rename.statusCode, 200)

    // 乙主动退群
    const leave = await h.app.inject({
      method: 'POST',
      url: `/api/conversations/${h.groupId}/leave`,
      cookies: { im_sid: h.sids.b }
    })
    assert.equal(leave.statusCode, 200)

    // 把丙踢出群
    const remove = await h.app.inject({
      method: 'DELETE',
      url: `/api/conversations/${h.groupId}/members/${h.users.c.id}`,
      cookies: { im_sid: h.sids.admin }
    })
    assert.equal(remove.statusCode, 200)

    const all = await queryAudit(h)
    assert.equal(all.statusCode, 200)
    assert.deepEqual(
      all.logs.map((row) => row.action).sort(),
      [
        'conversation.leave',
        'conversation.member_add',
        'conversation.member_remove',
        'conversation.rename'
      ].sort()
    )
    // 全部来自本机注入，IP 必须是 127.0.0.1
    assert.ok(all.logs.every((row) => row.ip === '127.0.0.1'))

    const added = all.logs.find((row) => row.action === 'conversation.member_add')
    assert.equal(added?.actorId, h.users.admin.id)
    assert.equal(added?.targetType, 'conversation')
    assert.equal(added?.targetId, h.groupId)
    assert.deepEqual(added?.detail, { userIds: [h.users.d.id], added: 1, skipped: 0 })

    const renamed = all.logs.find((row) => row.action === 'conversation.rename')
    assert.deepEqual(renamed?.detail, { name: '改过名的群' })

    const removed = all.logs.find((row) => row.action === 'conversation.member_remove')
    assert.deepEqual(removed?.detail, { targetUserId: h.users.c.id })

    const left = all.logs.find((row) => row.action === 'conversation.leave')
    assert.equal(left?.actorId, h.users.b.id)
    assert.deepEqual(left?.detail, { transferredTo: null })

    // 按 action + actorId 双重过滤
    const onlyRename = await queryAudit(h, '?action=conversation.rename')
    assert.equal(onlyRename.logs.length, 1)

    const onlyAdmin = await queryAudit(h, `?actorId=${h.users.admin.id}`)
    assert.equal(onlyAdmin.logs.length, 3, '管理员做了 add/remove/rename 三次操作')
  } finally {
    await h.app.close()
  }
})

test('审计：附件下载记录文件名等元数据', async () => {
  const h = await createHarness()
  try {
    const boundary = `----imtest${randomUUID()}`
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\nfile\r\n`),
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="合同.pdf"\r\n` +
          `Content-Type: application/pdf\r\n\r\npdf-bytes\r\n`
      ),
      Buffer.from(`--${boundary}--\r\n`)
    ])
    const upload = await h.app.inject({
      method: 'POST',
      url: '/api/attachments',
      cookies: { im_sid: h.sids.admin },
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload
    })
    assert.equal(upload.statusCode, 200)
    const attachmentId = (JSON.parse(upload.body) as { attachmentId: string }).attachmentId

    // 上传本身不产生审计（只有下载留痕），先确认这一点
    assert.equal((await queryAudit(h)).logs.length, 0)

    const download = await h.app.inject({
      method: 'GET',
      url: `/api/attachments/${attachmentId}`,
      cookies: { im_sid: h.sids.admin }
    })
    assert.equal(download.statusCode, 200)

    const { logs } = await queryAudit(h, '?action=attachment.download')
    assert.equal(logs.length, 1)
    const row = logs[0]
    assert.equal(row?.actorId, h.users.admin.id)
    assert.equal(row?.targetType, 'attachment')
    assert.equal(row?.targetId, attachmentId)
    assert.deepEqual(row?.detail, {
      name: '合同.pdf',
      size: Buffer.byteLength('pdf-bytes'),
      mime: 'application/pdf',
      kind: 'file'
    })
  } finally {
    await h.app.close()
  }
})

test('审计：管理员目录同步记录计数；detail 不含任何人员明细', async () => {
  const repos = createFakeRepos()
  const admin = await repos.users.upsertBySsoSub({
    ssoSub: 'ADMIN01',
    name: '管理员',
    dept: '平台组',
    status: 'active',
    isAdmin: true
  })
  const app = buildApp({
    config,
    repos,
    oidc: createFakeOidc(),
    objectStore: createFakeStore(),
    directorySync: async () => ({ total: 316, created: 2, updated: 314, deactivated: 0 })
  })
  const sid = await repos.sessions.create(admin.id, 60 * 60 * 1000)

  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/sync',
      cookies: { im_sid: sid },
      payload: { force: true }
    })
    assert.equal(res.statusCode, 200)

    const list = await app.inject({
      method: 'GET',
      url: '/api/admin/audit',
      cookies: { im_sid: sid }
    })
    const logs = (JSON.parse(list.body) as { logs: AuditRow[] }).logs
    assert.equal(logs.length, 1)
    assert.equal(logs[0]?.action, 'admin.sync')
    assert.equal(logs[0]?.targetType, 'directory')
    assert.deepEqual(logs[0]?.detail, {
      force: true,
      total: 316,
      created: 2,
      updated: 314,
      deactivated: 0
    })
  } finally {
    await app.close()
  }
})

test('审计：登录与登出各记一条（登出用登出前的身份）', async () => {
  const h = await createHarness()
  try {
    // 走一遍真实登录链路：先拿登录事务 cookie，再回调
    const loginStart = await h.app.inject({ method: 'GET', url: '/api/auth/login' })
    assert.equal(loginStart.statusCode, 302)
    const setCookie = loginStart.headers['set-cookie']
    const raw = Array.isArray(setCookie) ? setCookie.join(';') : String(setCookie ?? '')
    const oidcCookie = raw
      .split(';')
      .map((item) => item.trim())
      .find((item) => item.startsWith('im_oidc='))
    assert.ok(oidcCookie !== undefined, '登录必须下发 im_oidc cookie')
    const oidcValue = oidcCookie.slice('im_oidc='.length)

    const callback = await h.app.inject({
      method: 'GET',
      url: '/api/auth/oidc/callback?state=state-1&code=code-1',
      cookies: { im_oidc: oidcValue }
    })
    assert.equal(callback.statusCode, 302)

    // 回调成功后会下发新的 im_sid：取它来做登出
    const callbackCookies = callback.headers['set-cookie']
    const callbackRaw = Array.isArray(callbackCookies)
      ? callbackCookies.join(';')
      : String(callbackCookies ?? '')
    const sidCookie = callbackRaw
      .split(';')
      .map((item) => item.trim())
      .find((item) => item.startsWith('im_sid='))
    assert.ok(sidCookie !== undefined, '登录回调必须下发 im_sid')
    const sidValue = sidCookie.slice('im_sid='.length)

    const logout = await h.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      cookies: { im_sid: sidValue }
    })
    assert.equal(logout.statusCode, 204)

    const { logs } = await queryAudit(h)
    assert.deepEqual(logs.map((row) => row.action).sort(), ['auth.login', 'auth.logout'])
    // 登录时 fallback 出的是 SSO 工号 ADMIN01 对应的用户
    const login = logs.find((row) => row.action === 'auth.login')
    assert.equal(login?.detail !== null && typeof login?.detail === 'object', true)
    assert.equal(
      (login?.detail as { ssoSub: string }).ssoSub,
      'ADMIN01',
      '登录审计只放工号，不放 claim 全文'
    )
  } finally {
    await h.app.close()
  }
})

test('审计写失败不影响主流程（改名照常成功）', async () => {
  const brokenAudit: AuditLogger = {
    async record(): Promise<void> {
      throw new Error('审计存储不可用')
    }
  }
  const h = await createHarness(brokenAudit)
  try {
    const res = await h.app.inject({
      method: 'PATCH',
      url: `/api/conversations/${h.groupId}`,
      cookies: { im_sid: h.sids.admin },
      payload: { name: '审计挂了也要能改名' }
    })
    assert.equal(res.statusCode, 200, '审计异常不能让主操作变成 500')
    const body = JSON.parse(res.body) as { conversation: { name: string } }
    assert.equal(body.conversation.name, '审计挂了也要能改名')

    // 仓储里确实没有留下记录（异常在 recordAudit 里被吞掉）
    assert.equal((await h.repos.audit.list({ limit: 50 })).length, 0)
  } finally {
    await h.app.close()
  }
})

test('审计查询：未登录 401，非管理员 403', async () => {
  const h = await createHarness()
  try {
    const anonymous = await h.app.inject({ method: 'GET', url: '/api/admin/audit' })
    assert.equal(anonymous.statusCode, 401)

    const member = await h.app.inject({
      method: 'GET',
      url: '/api/admin/audit',
      cookies: { im_sid: h.sids.b }
    })
    assert.equal(member.statusCode, 403)
    assert.deepEqual(JSON.parse(member.body), { error: '需要管理员权限' })
  } finally {
    await h.app.close()
  }
})

test('审计查询：默认 50 条、上限 200、非法时间 400', async () => {
  const h = await createHarness()
  try {
    // 直接往仓储里灌 205 条：只测查询边界，不需要真的触发 205 次操作
    for (let i = 0; i < 205; i += 1) {
      await h.repos.audit.append({
        actorId: h.users.admin.id,
        action: 'attachment.download',
        targetType: 'attachment',
        targetId: `att-${i}`,
        detail: { name: `文件-${i}` },
        ip: '127.0.0.1'
      })
    }

    const byDefault = await h.app.inject({
      method: 'GET',
      url: '/api/admin/audit',
      cookies: { im_sid: h.sids.admin }
    })
    const defaultBody = JSON.parse(byDefault.body) as { logs: AuditRow[]; nextCursor: string | null }
    assert.equal(defaultBody.logs.length, 50, '默认一页 50 条')
    assert.ok(defaultBody.nextCursor !== null)

    const capped = await h.app.inject({
      method: 'GET',
      url: '/api/admin/audit?limit=100000',
      cookies: { im_sid: h.sids.admin }
    })
    assert.equal((JSON.parse(capped.body) as { logs: AuditRow[] }).logs.length, 200, '上限 200 条')

    const badFrom = await h.app.inject({
      method: 'GET',
      url: '/api/admin/audit?from=not-a-time',
      cookies: { im_sid: h.sids.admin }
    })
    assert.equal(badFrom.statusCode, 400)

    const inverted = await h.app.inject({
      method: 'GET',
      url: '/api/admin/audit?from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z',
      cookies: { im_sid: h.sids.admin }
    })
    assert.equal(inverted.statusCode, 400)
  } finally {
    await h.app.close()
  }
})

test('审计查询：游标翻页不重复、不遗漏', async () => {
  const h = await createHarness()
  try {
    const created: string[] = []
    for (let i = 0; i < 5; i += 1) {
      const row = await h.repos.audit.append({
        actorId: h.users.admin.id,
        action: 'admin.sync',
        targetType: 'directory',
        detail: { index: i },
        ip: '127.0.0.1'
      })
      created.push(row.id)
    }

    const first = await queryAudit(h, '?limit=2')
    assert.equal(first.logs.length, 2)
    assert.ok(first.nextCursor !== null)

    const second = await queryAudit(
      h,
      `?limit=2&cursor=${encodeURIComponent(first.nextCursor ?? '')}`
    )
    assert.equal(second.logs.length, 2)

    const third = await queryAudit(h, `?limit=2&cursor=${encodeURIComponent(second.nextCursor ?? '')}`)
    assert.equal(third.logs.length, 1)
    assert.equal(third.nextCursor, null, '最后一页必须没有游标')

    const seen = [...first.logs, ...second.logs, ...third.logs].map((row) => row.id)
    assert.equal(new Set(seen).size, 5, '翻页不能重复')
    assert.deepEqual([...seen].sort(), [...created].sort(), '翻页不能漏行')
    // 同一毫秒内写入时按 id 倒序兜底，所以这里只断言整体是倒序（时间不递增）
    const times = [...first.logs, ...second.logs, ...third.logs].map((row) =>
      new Date(row.createdAt).getTime()
    )
    assert.deepEqual(times, [...times].sort((x, y) => y - x))
  } finally {
    await h.app.close()
  }
})

test('审计：消息正文绝不进审计表', async () => {
  const h = await createHarness()
  try {
    const secret = '这是不该出现在审计表里的机密正文'
    const conversation = await h.repos.conversations.createDirect(
      h.users.admin.id,
      h.users.b.id
    )
    const sent = await h.app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/messages`,
      cookies: { im_sid: h.sids.admin },
      payload: { clientMsgId: 'secret-1', type: 'text', text: secret }
    })
    assert.equal(sent.statusCode, 200)

    // 再触发一次真正会记审计的操作，确保审计表里有行
    await h.app.inject({
      method: 'PATCH',
      url: `/api/conversations/${h.groupId}`,
      cookies: { im_sid: h.sids.admin },
      payload: { name: '审计不含正文' }
    })

    const { logs } = await queryAudit(h)
    assert.ok(logs.length > 0)
    assert.ok(
      !JSON.stringify(logs).includes(secret),
      '审计 detail 里出现了消息正文：审计表不能变成第二份聊天记录'
    )
  } finally {
    await h.app.close()
  }
})

test('createAuditLogger：仓储抛错时自己吞掉（不把异常抛给调用方）', async () => {
  const errors: unknown[] = []
  const logger = createAuditLogger({
    repos: {
      audit: {
        async append() {
          throw new Error('数据库连接断开')
        },
        async list() {
          return []
        }
      }
    },
    onError: (error) => errors.push(error)
  })

  await assert.doesNotReject(() =>
    logger.record({
      actorId: 'u1',
      action: 'auth.login',
      targetType: 'user',
      ip: '127.0.0.1'
    })
  )
  assert.equal(errors.length, 1)
})
