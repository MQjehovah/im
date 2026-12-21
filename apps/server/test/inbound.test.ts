import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { createRateLimiter, type RateLimitStore } from '../src/lib/ratelimit.ts'
import {
  createCallbackTokenCodec,
  type CallbackTokenCodec
} from '../src/lib/callbackToken.ts'
import { generateAppKey, hashAppKey, keyPrefixOf } from '../src/inbound/appKeys.ts'
import type { AppRow, BotRow, Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// 流程入口：全部使用内存仓储 + 假限流存储，不连数据库 / Redis / 业务系统。

const baseConfig = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48),
  CARD_CALLBACK_ALLOWED_HOSTS: 'biz.test',
  CARD_CALLBACK_SECRET: 'callback-secret'
} as NodeJS.ProcessEnv)

interface SeedUser {
  ssoSub: string
  name: string
  isAdmin?: boolean
}

async function seedUser(repos: Repos, seed: SeedUser): Promise<UserRow> {
  return repos.users.upsertBySsoSub({
    ssoSub: seed.ssoSub,
    name: seed.name,
    dept: '',
    status: 'active',
    isAdmin: seed.isAdmin ?? false
  })
}

async function seedBot(repos: Repos, name = '推送机器人'): Promise<{ user: UserRow; bot: BotRow }> {
  const user = await repos.users.upsertBySsoSub({
    ssoSub: `bot:${randomUUID()}`,
    name,
    dept: 'AI',
    status: 'active',
    isAdmin: false,
    type: 'bot'
  })
  const bot = await repos.bots.create({
    userId: user.id,
    name,
    systemPrompt: '仅用于推送',
    model: 'test-model'
  })
  return { user, bot }
}

/** 直接落一个应用（不走管理接口），返回明文 key；用于入站接口测试 */
async function seedApp(repos: Repos, name: string, createdBy = 'admin'): Promise<{ app: AppRow; key: string }> {
  const key = generateAppKey()
  const app = await repos.apps.create({
    name,
    keyHash: hashAppKey(key),
    keyPrefix: keyPrefixOf(key),
    createdBy
  })
  return { app, key }
}

async function createGroup(repos: Repos, owner: UserRow, memberIds: string[]) {
  return repos.groups.createGroup({ ownerId: owner.id, name: '流程群', memberIds })
}

function authHeader(key: string) {
  return { authorization: `Bearer ${key}` }
}

/** 简单假限流存储：只实现 incr / pexpire，窗口桶由 createRateLimiter 算 */
function createFakeStore(): RateLimitStore {
  const counts = new Map<string, number>()
  return {
    async incr(key: string): Promise<number> {
      const next = (counts.get(key) ?? 0) + 1
      counts.set(key, next)
      return next
    },
    async pexpire(): Promise<unknown> {
      return 1
    }
  }
}

test('管理接口：创建只返回一次 key，列表不含 key / keyHash，仓储存的是哈希', async () => {
  const repos = createFakeRepos()
  const admin = await seedUser(repos, { ssoSub: 'ADMIN', name: '管理员', isAdmin: true })
  const app = buildApp({ config: baseConfig, repos })
  await app.ready()
  try {
    const sid = await repos.sessions.create(admin.id, 60_000)
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/apps',
      cookies: { im_sid: sid },
      payload: { name: 'OA 系统' }
    })
    assert.equal(created.statusCode, 200)
    const body = created.json() as { app: Record<string, unknown>; key: string }
    assert.match(body.key, /^im_[A-Za-z0-9_-]{43}$/)
    assert.equal(body.app.name, 'OA 系统')
    assert.equal(body.app.enabled, true)
    assert.equal(body.app.keyPrefix, body.key.slice(0, 12))
    // 响应里的 app 绝不含密钥本体或哈希
    assert.equal('key' in body.app, false)
    assert.equal('keyHash' in body.app, false)

    const list = await app.inject({
      method: 'GET',
      url: '/api/admin/apps',
      cookies: { im_sid: sid }
    })
    assert.equal(list.statusCode, 200)
    const listed = list.json() as { apps: Array<Record<string, unknown>> }
    assert.equal(listed.apps.length, 1)
    assert.equal('key' in listed.apps[0]!, false)
    assert.equal('keyHash' in listed.apps[0]!, false)

    // 直接查仓储：存的是 sha256，不是明文
    const stored = await repos.apps.findByKeyHash(hashAppKey(body.key))
    assert.notEqual(stored, null)
    assert.equal(stored?.keyHash, hashAppKey(body.key))
    assert.notEqual(stored?.keyHash, body.key)
  } finally {
    await app.close()
  }
})

test('入站：正确 key 落库并以机器人身份发送；审计有记录且不含正文', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'U1', name: '张三' })
  const { user: botUser, bot } = await seedBot(repos)
  const group = await createGroup(repos, human, [botUser.id])
  const { app: appRow, key } = await seedApp(repos, 'OA 系统')

  const server = buildApp({ config: baseConfig, repos })
  await server.ready()
  try {
    const text = '这是一条业务系统正文'
    const res = await server.inject({
      method: 'POST',
      url: '/api/inbound/messages',
      headers: authHeader(key),
      payload: {
        target: { conversationId: group.id },
        senderBotId: bot.userId,
        type: 'text',
        text
      }
    })
    assert.equal(res.statusCode, 200)
    const body = res.json() as { messageIds: string[] }
    assert.equal(body.messageIds.length, 1)

    const stored = await repos.messages.findById(body.messageIds[0]!)
    assert.equal(stored?.senderId, botUser.id)
    assert.equal(stored?.conversationId, group.id)
    assert.equal((stored?.content as { text: string }).text, text)

    // lastUsedAt 在鉴权成功时刷新
    assert.notEqual((await repos.apps.findById(appRow.id))?.lastUsedAt, null)

    const audits = await repos.audit.list({ action: 'inbound.message', limit: 10 })
    assert.equal(audits.length, 1)
    const detail = JSON.stringify(audits[0]?.detail)
    assert.match(detail, new RegExp(appRow.id))
    assert.match(detail, new RegExp(group.id))
    assert.match(detail, new RegExp(body.messageIds[0]!))
    assert.equal(detail.includes(text), false, '审计 detail 绝不能包含消息正文')
  } finally {
    await server.close()
  }
})

test('入站：错误 key / 停用应用一律 401', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'U1', name: '张三' })
  const { user: botUser, bot } = await seedBot(repos)
  const group = await createGroup(repos, human, [botUser.id])
  const { app: appRow, key } = await seedApp(repos, '监控')

  const server = buildApp({ config: baseConfig, repos })
  await server.ready()
  try {
    const payload = {
      target: { conversationId: group.id },
      senderBotId: bot.userId,
      type: 'text',
      text: 'hi'
    }
    const wrong = await server.inject({
      method: 'POST',
      url: '/api/inbound/messages',
      headers: authHeader(`${key}x`),
      payload
    })
    assert.equal(wrong.statusCode, 401)

    const missing = await server.inject({
      method: 'POST',
      url: '/api/inbound/messages',
      payload
    })
    assert.equal(missing.statusCode, 401)

    await repos.apps.update(appRow.id, { enabled: false })
    const disabled = await server.inject({
      method: 'POST',
      url: '/api/inbound/messages',
      headers: authHeader(key),
      payload
    })
    assert.equal(disabled.statusCode, 401)
  } finally {
    await server.close()
  }
})

test('入站：机器人不是会话成员 / 机器人已停用 → 400', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'U1', name: '张三' })
  const { user: botUser, bot } = await seedBot(repos)
  // 群里有张三和另一个普通用户，没有机器人
  const stranger = await seedUser(repos, { ssoSub: 'U2', name: '李四' })
  const group = await createGroup(repos, human, [stranger.id])
  const { key } = await seedApp(repos, 'OA')

  const server = buildApp({ config: baseConfig, repos })
  await server.ready()
  try {
    const notMember = await server.inject({
      method: 'POST',
      url: '/api/inbound/messages',
      headers: authHeader(key),
      payload: {
        target: { conversationId: group.id },
        senderBotId: bot.userId,
        type: 'text',
        text: '越权推送'
      }
    })
    assert.equal(notMember.statusCode, 400)
    assert.match((notMember.json() as { error: string }).error, /不在目标会话/)

    const direct = await repos.conversations.createDirect(human.id, botUser.id)
    await repos.bots.update(bot.id, { enabled: false })
    const disabledBot = await server.inject({
      method: 'POST',
      url: '/api/inbound/messages',
      headers: authHeader(key),
      payload: {
        target: { conversationId: direct.id },
        senderBotId: bot.userId,
        type: 'text',
        text: '停用'
      }
    })
    assert.equal(disabledBot.statusCode, 400)
    assert.match((disabledBot.json() as { error: string }).error, /停用/)
  } finally {
    await server.close()
  }
})

test('入站：userIds 目标第二次调用复用同一个单聊', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'U1', name: '张三' })
  const { user: botUser, bot } = await seedBot(repos)
  const { key } = await seedApp(repos, 'OA')

  const server = buildApp({ config: baseConfig, repos })
  await server.ready()
  try {
    const payload = {
      target: { userIds: [human.id] },
      senderBotId: bot.userId,
      type: 'text',
      text: '你好'
    }
    const first = await server.inject({
      method: 'POST',
      url: '/api/inbound/messages',
      headers: authHeader(key),
      payload
    })
    assert.equal(first.statusCode, 200)
    assert.equal((first.json() as { messageIds: string[] }).messageIds.length, 1)

    const second = await server.inject({
      method: 'POST',
      url: '/api/inbound/messages',
      headers: authHeader(key),
      payload
    })
    assert.equal(second.statusCode, 200)

    // 两次调用后，机器人名下只有 1 个与张三的单聊，且张三会话列表也没有重复
    const botConversations = await repos.conversations.listForUser(botUser.id)
    const humanConversations = await repos.conversations.listForUser(human.id)
    assert.equal(botConversations.length, 1)
    assert.equal(humanConversations.length, 1)
    assert.equal(botConversations[0]?.id, humanConversations[0]?.id)
  } finally {
    await server.close()
  }
})

test('入站：三个内置模板产出的卡片逐字段正确', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'U1', name: '张三' })
  const { user: botUser, bot } = await seedBot(repos)
  const group = await createGroup(repos, human, [botUser.id])
  const { key } = await seedApp(repos, 'OA 系统')

  const server = buildApp({ config: baseConfig, repos })
  await server.ready()
  try {
    async function push(template: string, data: unknown) {
      const res = await server.inject({
        method: 'POST',
        url: '/api/inbound/cards',
        headers: authHeader(key),
        payload: { target: { conversationId: group.id }, senderBotId: bot.userId, template, data }
      })
      assert.equal(res.statusCode, 200, res.body)
      const { messageIds } = res.json() as { messageIds: string[] }
      const message = await repos.messages.findById(messageIds[0]!)
      return (message?.content as { card: Record<string, unknown> }).card
    }

    // 日报
    const daily = await push('daily_report', {
      author: '张三',
      date: '2026-12-02',
      summary: '完成了流程入口',
      items: ['写接口', '补测试'],
      link: 'https://im.test/reports/1'
    })
    assert.equal(daily.title, '日报 · 2026-12-02')
    assert.deepEqual(daily.fields, [
      { label: '作者', value: '张三' },
      { label: '摘要', value: '完成了流程入口' },
      { label: '条目', value: '1. 写接口\n2. 补测试' }
    ])
    assert.deepEqual(daily.actions, [
      { id: 'view', label: '查看详情', kind: 'url', url: 'https://im.test/reports/1' }
    ])
    assert.equal(daily.source, 'OA 系统')

    // 审批：两个 callback 动作的 payload 原样透传
    const approval = await push('approval', {
      title: '报销审批 · ¥1,280.00',
      applicant: '张三',
      reason: '差旅',
      amount: 1280,
      callbackUrl: 'https://biz.test/im/approval',
      approvePayload: { ticketId: 'BX-1', decision: 'approve' },
      rejectPayload: { ticketId: 'BX-1', decision: 'reject' }
    })
    assert.equal(approval.title, '报销审批 · ¥1,280.00')
    assert.equal(approval.callbackUrl, 'https://biz.test/im/approval')
    assert.deepEqual(approval.fields, [
      { label: '申请人', value: '张三' },
      { label: '事由', value: '差旅' },
      { label: '金额', value: '1280' }
    ])
    assert.deepEqual(approval.actions, [
      {
        id: 'approve',
        label: '同意',
        kind: 'callback',
        payload: { ticketId: 'BX-1', decision: 'approve' }
      },
      {
        id: 'reject',
        label: '拒绝',
        kind: 'callback',
        payload: { ticketId: 'BX-1', decision: 'reject' }
      }
    ])

    // 告警：level 映射成标题前缀
    const alert = await push('alert', {
      level: 'critical',
      title: '数据库连接数过高',
      detail: '当前 92%，请立即处理',
      link: 'https://im.test/alerts/1'
    })
    assert.equal(alert.title, '[严重]数据库连接数过高')
    assert.equal(alert.text, '当前 92%，请立即处理')
    assert.deepEqual(alert.actions, [
      { id: 'view', label: '查看', kind: 'url', url: 'https://im.test/alerts/1' }
    ])
  } finally {
    await server.close()
  }
})

test('入站模板：callbackUrl 不在白名单 → 400 且不落消息', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'U1', name: '张三' })
  const { user: botUser, bot } = await seedBot(repos)
  const group = await createGroup(repos, human, [botUser.id])
  const { key } = await seedApp(repos, 'OA')

  const server = buildApp({ config: baseConfig, repos })
  await server.ready()
  try {
    const res = await server.inject({
      method: 'POST',
      url: '/api/inbound/cards',
      headers: authHeader(key),
      payload: {
        target: { conversationId: group.id },
        senderBotId: bot.userId,
        template: 'approval',
        data: {
          title: '审批',
          applicant: '张三',
          reason: '测试',
          callbackUrl: 'https://evil.test/hook',
          approvePayload: {},
          rejectPayload: {}
        }
      }
    })
    assert.equal(res.statusCode, 400)
    assert.match((res.json() as { error: string }).error, /白名单/)
    assert.deepEqual(await repos.messages.list({ conversationId: group.id, limit: 10 }), [])
  } finally {
    await server.close()
  }
})

test('入站：第 121 次调用返回 429', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'U1', name: '张三' })
  const { user: botUser, bot } = await seedBot(repos)
  const group = await createGroup(repos, human, [botUser.id])
  const { key } = await seedApp(repos, '监控')

  const clock = { now: 1_700_000_000_000 }
  const rateLimit = createRateLimiter({ store: createFakeStore(), now: () => clock.now })
  const server = buildApp({ config: baseConfig, repos, rateLimit })
  await server.ready()
  try {
    const payload = {
      target: { conversationId: group.id },
      senderBotId: bot.userId,
      type: 'text',
      text: 'ping'
    }
    for (let i = 1; i <= 120; i += 1) {
      const res = await server.inject({
        method: 'POST',
        url: '/api/inbound/messages',
        headers: authHeader(key),
        payload
      })
      assert.equal(res.statusCode, 200, `第 ${i} 次应当成功，实际 ${res.statusCode}`)
    }
    const blocked = await server.inject({
      method: 'POST',
      url: '/api/inbound/messages',
      headers: authHeader(key),
      payload
    })
    assert.equal(blocked.statusCode, 429)
    assert.ok(blocked.headers['retry-after'] !== undefined)
  } finally {
    await server.close()
  }
})

test('管理接口：非管理员访问 /api/admin/apps 返回 403，未登录 401', async () => {
  const repos = createFakeRepos()
  const user = await seedUser(repos, { ssoSub: 'U1', name: '普通员工' })
  const server = buildApp({ config: baseConfig, repos })
  await server.ready()
  try {
    const sid = await repos.sessions.create(user.id, 60_000)
    const forbidden = await server.inject({
      method: 'GET',
      url: '/api/admin/apps',
      cookies: { im_sid: sid }
    })
    assert.equal(forbidden.statusCode, 403)

    const anonymous = await server.inject({ method: 'GET', url: '/api/admin/apps' })
    assert.equal(anonymous.statusCode, 401)
  } finally {
    await server.close()
  }
})

// ---------------------------------------------------------------------------
// 一次性回调令牌分支：agent 平台回复时带 `Authorization: Bearer imcb_...`
// ---------------------------------------------------------------------------

const CALLBACK_SECRET = 's'.repeat(48)

function issueCallback(
  codec: CallbackTokenCodec,
  p: { botId: string; conversationId: string; messageId?: string }
): string {
  return codec.issue({
    botId: p.botId,
    conversationId: p.conversationId,
    messageId: p.messageId ?? randomUUID(),
    ttlSec: 60
  })
}

test('入站回调令牌：绑定正确时 200 且消息落库（审计标记为 callback）', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'U1', name: '张三' })
  const { user: botUser, bot } = await seedBot(repos)
  const group = await createGroup(repos, human, [botUser.id])
  const codec = createCallbackTokenCodec({ secret: CALLBACK_SECRET })
  const token = issueCallback(codec, {
    botId: botUser.id,
    conversationId: group.id
  })

  const server = buildApp({ config: baseConfig, repos })
  await server.ready()
  try {
    const text = '这是 agent 平台的回答'
    const res = await server.inject({
      method: 'POST',
      url: '/api/inbound/messages',
      headers: authHeader(token),
      payload: {
        target: { conversationId: group.id },
        senderBotId: botUser.id,
        type: 'text',
        text
      }
    })
    assert.equal(res.statusCode, 200, res.body)
    const { messageIds } = res.json() as { messageIds: string[] }
    assert.equal(messageIds.length, 1)

    const stored = await repos.messages.findById(messageIds[0]!)
    assert.equal(stored?.senderId, botUser.id)
    assert.equal(stored?.conversationId, group.id)
    assert.equal((stored?.content as { text: string }).text, text)

    const audits = await repos.audit.list({ action: 'inbound.message', limit: 10 })
    assert.equal(audits.length, 1)
    assert.equal((audits[0]?.detail as { authSource?: string }).authSource, 'callback')
    assert.equal((audits[0]?.detail as { actorId?: string }).actorId, botUser.id)
    // 机器人本身仍存在（令牌不会反向影响 bot 配置）
    assert.equal((await repos.bots.findById(bot.id))?.enabled, true)
  } finally {
    await server.close()
  }
})

test('入站回调令牌：令牌 botId 与请求体 senderBotId 不一致 → 401 且不落消息', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'U1', name: '张三' })
  const { user: botUser } = await seedBot(repos)
  const otherBot = await seedBot(repos, '另一个机器人')
  const group = await createGroup(repos, human, [botUser.id, otherBot.user.id])
  const codec = createCallbackTokenCodec({ secret: CALLBACK_SECRET })
  // 令牌是给 botUser 的，但请求体冒充 otherBot
  const token = issueCallback(codec, {
    botId: botUser.id,
    conversationId: group.id
  })

  const server = buildApp({ config: baseConfig, repos })
  await server.ready()
  try {
    const res = await server.inject({
      method: 'POST',
      url: '/api/inbound/messages',
      headers: authHeader(token),
      payload: {
        target: { conversationId: group.id },
        senderBotId: otherBot.user.id,
        type: 'text',
        text: '越权'
      }
    })
    assert.equal(res.statusCode, 401)
    assert.deepEqual(await repos.messages.list({ conversationId: group.id, limit: 10 }), [])
  } finally {
    await server.close()
  }
})

test('入站回调令牌：令牌 conversationId 与 target 不一致 → 401 且不落消息', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'U1', name: '张三' })
  const { user: botUser } = await seedBot(repos)
  const group = await createGroup(repos, human, [botUser.id])
  const otherGroup = await createGroup(repos, human, [botUser.id])
  const codec = createCallbackTokenCodec({ secret: CALLBACK_SECRET })
  // 令牌绑定 group，但回复投到 otherGroup
  const token = issueCallback(codec, {
    botId: botUser.id,
    conversationId: group.id
  })

  const server = buildApp({ config: baseConfig, repos })
  await server.ready()
  try {
    const res = await server.inject({
      method: 'POST',
      url: '/api/inbound/messages',
      headers: authHeader(token),
      payload: {
        target: { conversationId: otherGroup.id },
        senderBotId: botUser.id,
        type: 'text',
        text: '串会话'
      }
    })
    assert.equal(res.statusCode, 401)
    assert.deepEqual(await repos.messages.list({ conversationId: otherGroup.id, limit: 10 }), [])
  } finally {
    await server.close()
  }
})

test('入站回调令牌：target 用 userIds → 400（令牌只允许回复原会话）', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'U1', name: '张三' })
  const { user: botUser } = await seedBot(repos)
  const group = await createGroup(repos, human, [botUser.id])
  const codec = createCallbackTokenCodec({ secret: CALLBACK_SECRET })
  const token = issueCallback(codec, {
    botId: botUser.id,
    conversationId: group.id
  })

  const server = buildApp({ config: baseConfig, repos })
  await server.ready()
  try {
    const res = await server.inject({
      method: 'POST',
      url: '/api/inbound/messages',
      headers: authHeader(token),
      payload: {
        target: { userIds: [human.id] },
        senderBotId: botUser.id,
        type: 'text',
        text: '扇出'
      }
    })
    assert.equal(res.statusCode, 400)
    assert.match((res.json() as { error: string }).error, /userIds/)
    assert.deepEqual(await repos.messages.list({ conversationId: group.id, limit: 10 }), [])
  } finally {
    await server.close()
  }
})

test('入站回调令牌：过期 / 伪造令牌 → 401', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'U1', name: '张三' })
  const { user: botUser } = await seedBot(repos)
  const group = await createGroup(repos, human, [botUser.id])
  const clock = { now: Date.now() }
  const codec = createCallbackTokenCodec({ secret: CALLBACK_SECRET, now: () => clock.now })
  const token = issueCallback(codec, {
    botId: botUser.id,
    conversationId: group.id
  })
  clock.now += 61 * 1000

  const server = buildApp({ config: baseConfig, repos, callbackTokens: codec })
  await server.ready()
  try {
    const payload = {
      target: { conversationId: group.id },
      senderBotId: botUser.id,
      type: 'text',
      text: '迟到的回答'
    }
    const expired = await server.inject({
      method: 'POST',
      url: '/api/inbound/messages',
      headers: authHeader(token),
      payload
    })
    assert.equal(expired.statusCode, 401)

    const forged = await server.inject({
      method: 'POST',
      url: '/api/inbound/messages',
      headers: authHeader('imcb_forged.signature'),
      payload
    })
    assert.equal(forged.statusCode, 401)
    assert.deepEqual(await repos.messages.list({ conversationId: group.id, limit: 10 }), [])
  } finally {
    await server.close()
  }
})

/** 保持 FastifyInstance 类型被引用，避免 noUnusedLocals 报错 */
const _appType: FastifyInstance | undefined = undefined
void _appType
