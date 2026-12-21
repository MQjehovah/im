import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import {
  BOT_WEBHOOK_TIMEOUT_MS,
  createBotRunner,
  createMemoryBotDispatchGate,
  BOT_REPLY_PLACEHOLDER,
  type BotChannelEnvelope,
  type BotLog,
  type BotRunner
} from '../src/chat/bots.ts'
import {
  CALLBACK_TOKEN_PREFIX,
  createCallbackTokenCodec
} from '../src/lib/callbackToken.ts'
import { hashAppKey, keyPrefixOf } from '../src/inbound/appKeys.ts'
import { sendMessage } from '../src/chat/messages.ts'
import type { AppRow, BotRow, MessageRow, Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// 机器人测试：全部使用内存仓储 + 注入的 fetchImpl，绝不触网 / 连 Redis。

const SESSION_SECRET = 's'.repeat(48)

function testConfig(extra: Record<string, string> = {}) {
  return loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
    SSO_ISSUER: 'https://auth.xzrobot.com',
    SSO_CLIENT_ID: 'im',
    SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
    SSO_SCIM_TOKEN: 'tok',
    SESSION_SECRET,
    ...extra
  } as NodeJS.ProcessEnv)
}

const baseConfig = testConfig()
const webhookConfig = testConfig({ BOT_WEBHOOK_ALLOWED_HOSTS: 'agent.test:9000' })

const WEBHOOK_URL = 'https://agent.test:9000/hooks/mention'
const REPLY_ENDPOINT = 'https://im.test/api/inbound/messages'

interface UserSeed {
  ssoSub: string
  name: string
  isAdmin?: boolean
  type?: 'human' | 'bot'
}

async function seedUser(repos: Repos, seed: UserSeed): Promise<UserRow> {
  return repos.users.upsertBySsoSub({
    ssoSub: seed.ssoSub,
    name: seed.name,
    dept: '',
    status: 'active',
    isAdmin: seed.isAdmin ?? false,
    ...(seed.type === undefined ? {} : { type: seed.type })
  })
}

async function seedApp(repos: Repos, name = '智能体平台'): Promise<AppRow> {
  const key = `im_${randomUUID()}`
  return repos.apps.create({
    name,
    keyHash: hashAppKey(key),
    keyPrefix: keyPrefixOf(key),
    createdBy: 'admin'
  })
}

async function seedBot(
  repos: Repos,
  options: {
    name?: string
    appId?: string | null
    webhookUrl?: string | null
    webhookSecret?: string | null
    mode?: 'external' | 'builtin'
  } = {}
): Promise<{ user: UserRow; bot: BotRow }> {
  const name = options.name ?? '小智'
  const user = await seedUser(repos, {
    ssoSub: `bot:${randomUUID()}`,
    name,
    type: 'bot'
  })
  const bot = await repos.bots.create({
    userId: user.id,
    name,
    systemPrompt: '你是群里的 AI 助手，请用中文简短回答。',
    model: 'test-model',
    mode: options.mode ?? 'external',
    webhookUrl: options.webhookUrl === undefined ? WEBHOOK_URL : options.webhookUrl,
    webhookSecret: options.webhookSecret ?? null,
    appId: options.appId ?? null
  })
  return { user, bot }
}

interface FetchCall {
  url: string
  headers: Record<string, string>
  body: string
}

/** 记录请求的假 fetch；status 非 2xx 时模拟上游失败 */
function createFakeFetch(status = 200) {
  const calls: FetchCall[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString()
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(
      (init?.headers ?? {}) as Record<string, string>
    )) {
      headers[key.toLowerCase()] = value
    }
    calls.push({ url, headers, body: String(init?.body ?? '') })
    return new Response('ok', { status })
  }) as typeof fetch
  return { calls, fetchImpl }
}

function createRunner(
  repos: Repos,
  fetchImpl: typeof fetch,
  overrides: {
    timeoutMs?: number
    log?: BotLog
    gate?: ReturnType<typeof createMemoryBotDispatchGate>
    allowedHosts?: string[]
  } = {}
): BotRunner {
  return createBotRunner({
    repos,
    replyEndpoint: REPLY_ENDPOINT,
    allowedHosts: overrides.allowedHosts ?? ['agent.test:9000'],
    callbackTokens: createCallbackTokenCodec({ secret: SESSION_SECRET }),
    fetchImpl,
    gate: overrides.gate ?? createMemoryBotDispatchGate(),
    timeoutMs: overrides.timeoutMs ?? BOT_WEBHOOK_TIMEOUT_MS,
    log: overrides.log ?? (() => undefined)
  })
}

async function createGroupWith(repos: Repos, owner: UserRow, memberIds: string[]) {
  return repos.groups.createGroup({ ownerId: owner.id, name: '测试群', memberIds })
}

async function botMessages(repos: Repos, conversationId: string, botUserId: string) {
  const rows = await repos.messages.list({ conversationId, limit: 100 })
  return rows.filter((row) => row.senderId === botUserId)
}

/** 发一条消息并交给机器人执行器（模拟路由落库后的触发） */
async function sendAndTrigger(
  repos: Repos,
  runner: BotRunner,
  p: {
    conversationId: string
    senderId: string
    text?: string
    mentions?: string[]
  }
): Promise<MessageRow> {
  const sent = await sendMessage(repos, {
    conversationId: p.conversationId,
    userId: p.senderId,
    clientMsgId: randomUUID(),
    type: 'text',
    text: p.text ?? '你好',
    mentions: p.mentions
  })
  await runner.handle(p.conversationId, sent.message)
  return sent.message
}

function parseBody(call: FetchCall | undefined): BotChannelEnvelope {
  assert.ok(call !== undefined, '必须投递一次 webhook')
  return JSON.parse(call.body) as BotChannelEnvelope
}

test('机器人：群内被 @ 时投递一次完整 mention payload，且不产生机器人消息', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'A', name: '张三' })
  const other = await seedUser(repos, { ssoSub: 'B', name: '李四' })
  const app = await seedApp(repos)
  const { user: botUser, bot } = await seedBot(repos, { appId: app.id })
  const group = await createGroupWith(repos, human, [other.id, botUser.id])

  await sendMessage(repos, {
    conversationId: group.id,
    userId: human.id,
    clientMsgId: randomUUID(),
    type: 'text',
    text: '第一条'
  })
  const fake = createFakeFetch()
  const runner = createRunner(repos, fake.fetchImpl)
  const sent = await sendAndTrigger(repos, runner, {
    conversationId: group.id,
    senderId: human.id,
    text: '@小智 今天天气怎么样',
    mentions: [botUser.id]
  })

  assert.equal(fake.calls.length, 1, '只投递一次 webhook')
  const call = fake.calls[0]
  const payload = parseBody(call)
  assert.equal(call?.url, WEBHOOK_URL)

  // 通用信封：channel / event / text / identity
  assert.equal(payload.channel, 'im')
  assert.equal(payload.event, 'mention')
  assert.equal(payload.text, '@小智 今天天气怎么样')
  assert.deepEqual(payload.identity, { userId: human.id, name: '张三' })

  // context：顺序、字段与时间格式
  assert.deepEqual(
    payload.context.map((entry) => ({
      role: entry.role,
      name: entry.name,
      content: entry.content
    })),
    [
      { role: 'user', name: '张三', content: '第一条' },
      { role: 'user', name: '张三', content: '@小智 今天天气怎么样' }
    ]
  )
  for (const entry of payload.context) {
    assert.equal(entry.role, 'user')
    assert.match(entry.timestamp, /^\d{4}-\d{2}-\d{2}T/)
  }

  // reply：回调模式 + 一次性令牌 + 正文占位符
  assert.equal(payload.reply.mode, 'callback')
  assert.equal(payload.reply.url, REPLY_ENDPOINT)
  assert.equal(payload.reply.method, 'POST')
  assert.deepEqual(
    payload.reply.bodyTemplate,
    {
      target: { conversationId: group.id },
      senderBotId: botUser.id,
      type: 'text',
      text: BOT_REPLY_PLACEHOLDER
    }
  )
  assert.equal(payload.reply.bodyTemplate.text.includes('{{answer}}'), true)
  const auth = payload.reply.headers.Authorization
  assert.ok(auth.startsWith(`Bearer ${CALLBACK_TOKEN_PREFIX}`))
  // 令牌能被同一把 SESSION_SECRET 验证，且绑定本条消息 / 会话 / 机器人
  const verified = createCallbackTokenCodec({ secret: SESSION_SECRET }).verify(
    auth.slice('Bearer '.length)
  )
  assert.equal(verified.ok, true)
  if (verified.ok) {
    assert.equal(verified.botId, botUser.id)
    assert.equal(verified.conversationId, group.id)
    assert.equal(verified.messageId, sent.id)
    assert.ok(verified.exp - Math.floor(Date.now() / 1000) <= 60)
  }

  // metadata：齐全且不含 App Key / 应用信息
  assert.deepEqual(payload.metadata, {
    botId: botUser.id,
    botName: '小智',
    conversationType: 'group',
    conversationName: '测试群',
    messageId: sent.id,
    messageSeq: sent.seq
  })
  const serialized = call?.body ?? ''
  assert.equal(serialized.includes(app.keyPrefix), false, 'payload 不能泄露 App Key 前缀')
  assert.equal('appId' in payload, false)
  assert.equal('keyPrefix' in payload, false)

  // 固定头
  assert.equal(call?.headers['content-type'], 'application/json')
  assert.equal(call?.headers['x-im-event'], 'mention')
  assert.equal(call?.headers['idempotency-key'], `${sent.id}:${bot.id}`)
  assert.match(call?.headers['x-im-timestamp'] ?? '', /^\d+$/)
  assert.equal(call?.headers['x-im-signature'], undefined, '未配置 secret 时不签名')

  assert.equal((await botMessages(repos, group.id, botUser.id)).length, 0)
})

test('机器人：上下文只含本会话最近 30 条，附件写成占位，卡片只取 title', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'A', name: '张三' })
  const { user: botUser } = await seedBot(repos)
  const group = await createGroupWith(repos, human, [botUser.id])
  const otherGroup = await createGroupWith(repos, human, [])

  // 另一个会话的消息绝不能被带出去
  await sendMessage(repos, {
    conversationId: otherGroup.id,
    userId: human.id,
    clientMsgId: randomUUID(),
    type: 'text',
    text: '别的会话内容'
  })

  for (let index = 1; index <= 35; index += 1) {
    await sendMessage(repos, {
      conversationId: group.id,
      userId: human.id,
      clientMsgId: randomUUID(),
      type: 'text',
      text: `第${index}条`
    })
  }

  const image = await repos.attachments.create({
    messageId: null,
    uploaderId: human.id,
    kind: 'image',
    objectKey: '2026/12/pic',
    name: 'pic.png',
    size: 10,
    mime: 'image/png',
    width: null,
    height: null,
    duration: null
  })
  await sendMessage(repos, {
    conversationId: group.id,
    userId: human.id,
    clientMsgId: randomUUID(),
    type: 'image',
    attachmentId: image.id
  })

  const file = await repos.attachments.create({
    messageId: null,
    uploaderId: human.id,
    kind: 'file',
    objectKey: '2026/12/report',
    name: '周报.pdf',
    size: 20,
    mime: 'application/pdf',
    width: null,
    height: null,
    duration: null
  })
  await sendMessage(repos, {
    conversationId: group.id,
    userId: human.id,
    clientMsgId: randomUUID(),
    type: 'file',
    attachmentId: file.id
  })

  await sendMessage(repos, {
    conversationId: group.id,
    userId: human.id,
    clientMsgId: randomUUID(),
    type: 'card',
    card: { title: '审批卡片', text: '卡片正文不应进入上下文' }
  })

  const fake = createFakeFetch()
  const runner = createRunner(repos, fake.fetchImpl)
  await sendAndTrigger(repos, runner, {
    conversationId: group.id,
    senderId: human.id,
    text: '@小智 看一下',
    mentions: [botUser.id]
  })

  const payload = parseBody(fake.calls[0])
  const texts = payload.context.map((entry) => entry.content)
  assert.equal(payload.context.length, 30, '最多 30 条')
  assert.ok(texts.includes('[图片]'), '图片写成占位')
  assert.ok(texts.includes('[文件] 周报.pdf'), '文件只保留文件名')
  assert.ok(texts.includes('审批卡片'), '卡片只取 title')
  assert.ok(!texts.includes('卡片正文不应进入上下文'))
  assert.ok(!texts.join('\n').includes('别的会话内容'))
  // 共 39 条消息，只保留最新 30 条：从第 10 条开始
  assert.ok(!texts.includes('第9条'))
  assert.ok(texts.includes('第10条'))
  assert.equal(texts.at(-1), '@小智 看一下')
})

test('机器人：配置 secret 时 X-IM-Signature 可用 HMAC-SHA256 验证', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'A', name: '张三' })
  const secret = 'shared-secret-123'
  const { user: botUser } = await seedBot(repos, { webhookSecret: secret })
  const group = await createGroupWith(repos, human, [botUser.id])

  const fake = createFakeFetch()
  const runner = createRunner(repos, fake.fetchImpl)
  await sendAndTrigger(repos, runner, {
    conversationId: group.id,
    senderId: human.id,
    text: '@小智 你好',
    mentions: [botUser.id]
  })

  const call = fake.calls[0]
  assert.ok(call !== undefined)
  const timestamp = call.headers['x-im-timestamp'] ?? ''
  const expected = createHmac('sha256', secret)
    .update(`${timestamp}.${call.body}`, 'utf8')
    .digest('hex')
  assert.equal(call.headers['x-im-signature'], `sha256=${expected}`)
})

test('机器人：未被 @（群聊）不投递', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'A', name: '张三' })
  const other = await seedUser(repos, { ssoSub: 'B', name: '李四' })
  const { user: botUser } = await seedBot(repos)
  const group = await createGroupWith(repos, human, [other.id, botUser.id])

  const fake = createFakeFetch()
  const runner = createRunner(repos, fake.fetchImpl)
  await sendAndTrigger(repos, runner, {
    conversationId: group.id,
    senderId: human.id,
    text: '@李四 你好',
    mentions: [other.id]
  })

  assert.equal(fake.calls.length, 0)
})

test('机器人：被禁用后 @ 也不投递', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'A', name: '张三' })
  const { user: botUser, bot } = await seedBot(repos)
  const group = await createGroupWith(repos, human, [botUser.id])
  await repos.bots.update(bot.id, { enabled: false })

  const fake = createFakeFetch()
  const runner = createRunner(repos, fake.fetchImpl)
  await sendAndTrigger(repos, runner, {
    conversationId: group.id,
    senderId: human.id,
    text: '@小智 在吗',
    mentions: [botUser.id]
  })

  assert.equal(fake.calls.length, 0)
})

test('机器人：不是会话成员时不投递', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'A', name: '张三' })
  const { user: botUser } = await seedBot(repos)
  // 群里没有机器人，但消息 content.mentions 仍伪造了它（客户端缓存过期 / 手工构造）
  const group = await createGroupWith(repos, human, [])
  const sent = await sendMessage(repos, {
    conversationId: group.id,
    userId: human.id,
    clientMsgId: randomUUID(),
    type: 'text',
    text: 'hi',
    mentions: [botUser.id]
  })

  const fake = createFakeFetch()
  const runner = createRunner(repos, fake.fetchImpl)
  await runner.handle(group.id, {
    ...sent.message,
    content: { text: '@小智', mentions: [botUser.id] }
  })

  assert.equal(fake.calls.length, 0)
})

test('机器人：webhook 域名不在白名单时不投递并记 warn', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'A', name: '张三' })
  const { user: botUser } = await seedBot(repos, { webhookUrl: 'https://evil.test/hook' })
  const group = await createGroupWith(repos, human, [botUser.id])

  const warns: Array<{ detail: Record<string, unknown>; message: string }> = []
  const fake = createFakeFetch()
  const runner = createRunner(repos, fake.fetchImpl, {
    allowedHosts: ['agent.test:9000'],
    log: (detail, message) => warns.push({ detail, message })
  })
  await sendAndTrigger(repos, runner, {
    conversationId: group.id,
    senderId: human.id,
    text: '@小智 你好',
    mentions: [botUser.id]
  })

  assert.equal(fake.calls.length, 0)
  assert.equal(warns.length, 1)
  assert.match(warns[0]?.message ?? '', /白名单/)
})

test('机器人：builtin 模式已下线，不投递', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'A', name: '张三' })
  const { user: botUser } = await seedBot(repos, { mode: 'builtin' })
  const group = await createGroupWith(repos, human, [botUser.id])

  const fake = createFakeFetch()
  const runner = createRunner(repos, fake.fetchImpl)
  await sendAndTrigger(repos, runner, {
    conversationId: group.id,
    senderId: human.id,
    text: '@小智 你好',
    mentions: [botUser.id]
  })

  assert.equal(fake.calls.length, 0)
})

test('机器人：webhook 返回 500 只记 warn，不给用户发消息', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'A', name: '张三' })
  const { user: botUser } = await seedBot(repos)
  const group = await createGroupWith(repos, human, [botUser.id])

  const warns: Array<{ detail: Record<string, unknown>; message: string }> = []
  const fake = createFakeFetch(500)
  const runner = createRunner(repos, fake.fetchImpl, {
    log: (detail, message) => warns.push({ detail, message })
  })
  await sendAndTrigger(repos, runner, {
    conversationId: group.id,
    senderId: human.id,
    text: '@小智 你好',
    mentions: [botUser.id]
  })

  assert.equal(fake.calls.length, 1)
  assert.equal(warns.length, 1)
  assert.equal(warns[0]?.detail.status, 500)
  assert.equal((await botMessages(repos, group.id, botUser.id)).length, 0)
})

test('机器人：webhook 超时只记 warn，不给用户发消息', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'A', name: '张三' })
  const { user: botUser } = await seedBot(repos)
  const group = await createGroupWith(repos, human, [botUser.id])

  const warns: Array<{ detail: Record<string, unknown>; message: string }> = []
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'))
      })
    })
  }) as typeof fetch
  const runner = createRunner(repos, fetchImpl, {
    timeoutMs: 5,
    log: (detail, message) => warns.push({ detail, message })
  })
  const app = buildApp({ config: baseConfig, repos, bot: runner })
  await app.ready()
  try {
    const sid = await repos.sessions.create(human.id, 60_000)
    const res = await app.inject({
      method: 'POST',
      url: `/api/conversations/${group.id}/messages`,
      cookies: { im_sid: sid },
      payload: {
        clientMsgId: randomUUID(),
        type: 'text',
        text: '@小智 你好',
        mentions: [botUser.id]
      }
    })
    assert.equal(res.statusCode, 200, 'webhook 超时不能影响发消息的 200')
    await runner.idle()
  } finally {
    await app.close()
  }

  assert.equal(warns.length, 1)
  assert.match(warns[0]?.message ?? '', /超时/)
  assert.equal((await botMessages(repos, group.id, botUser.id)).length, 0)
})

test('机器人：同一条消息重复触发只投递一次（messageId + botId 幂等）', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'A', name: '张三' })
  const { user: botUser, bot } = await seedBot(repos)
  const group = await createGroupWith(repos, human, [botUser.id])

  const fake = createFakeFetch()
  const runner = createRunner(repos, fake.fetchImpl)
  const sent = await sendAndTrigger(repos, runner, {
    conversationId: group.id,
    senderId: human.id,
    text: '@小智 第一条',
    mentions: [botUser.id]
  })
  // 模拟消息重发 / 路由重复触发：同一个 messageId + botId
  await runner.handle(group.id, sent)

  assert.equal(fake.calls.length, 1, '重复触发必须被幂等门挡住')
  assert.equal(fake.calls[0]?.headers['idempotency-key'], `${sent.id}:${bot.id}`)

  // 新消息是新的幂等键，会正常投递
  await sendAndTrigger(repos, runner, {
    conversationId: group.id,
    senderId: human.id,
    text: '@小智 第二条',
    mentions: [botUser.id]
  })
  assert.equal(fake.calls.length, 2)
})

test('机器人：单聊里对方是 bot 时无需 @ 也投递', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'A', name: '张三' })
  const { user: botUser } = await seedBot(repos)
  const direct = await repos.conversations.createDirect(human.id, botUser.id)

  const fake = createFakeFetch()
  const runner = createRunner(repos, fake.fetchImpl)
  await sendAndTrigger(repos, runner, {
    conversationId: direct.id,
    senderId: human.id,
    text: '在吗'
  })

  const payload = parseBody(fake.calls[0])
  assert.equal(payload.metadata.conversationType, 'direct')
  assert.equal(payload.reply.bodyTemplate.senderBotId, botUser.id)
})

test('路由触发：发消息接口 200 后异步投递 webhook，不产生机器人消息', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'A', name: '张三' })
  const { user: botUser } = await seedBot(repos)
  const group = await createGroupWith(repos, human, [botUser.id])

  const fake = createFakeFetch()
  const runner = createRunner(repos, fake.fetchImpl)
  const app = buildApp({ config: baseConfig, repos, bot: runner })
  await app.ready()
  try {
    const sid = await repos.sessions.create(human.id, 60_000)
    const res = await app.inject({
      method: 'POST',
      url: `/api/conversations/${group.id}/messages`,
      cookies: { im_sid: sid },
      payload: {
        clientMsgId: randomUUID(),
        type: 'text',
        text: '@小智 你好',
        mentions: [botUser.id]
      }
    })
    assert.equal(res.statusCode, 200)

    await runner.idle()
    assert.equal(fake.calls.length, 1)
    assert.equal((await botMessages(repos, group.id, botUser.id)).length, 0)
  } finally {
    await app.close()
  }
})

test('路由触发：webhook 500 不影响发消息的 200', async () => {
  const repos = createFakeRepos()
  const human = await seedUser(repos, { ssoSub: 'A', name: '张三' })
  const { user: botUser } = await seedBot(repos)
  const group = await createGroupWith(repos, human, [botUser.id])

  const fake = createFakeFetch(500)
  const runner = createRunner(repos, fake.fetchImpl)
  const app = buildApp({ config: baseConfig, repos, bot: runner })
  await app.ready()
  try {
    const sid = await repos.sessions.create(human.id, 60_000)
    const res = await app.inject({
      method: 'POST',
      url: `/api/conversations/${group.id}/messages`,
      cookies: { im_sid: sid },
      payload: {
        clientMsgId: randomUUID(),
        type: 'text',
        text: '@小智 你好',
        mentions: [botUser.id]
      }
    })
    assert.equal(res.statusCode, 200)
    await runner.idle()
    assert.equal(fake.calls.length, 1)
    assert.equal((await botMessages(repos, group.id, botUser.id)).length, 0)
  } finally {
    await app.close()
  }
})

test('管理接口：管理员创建 / 列表 / 修改 / 软删外部机器人，并自动创建同名 App', async () => {
  const repos = createFakeRepos()
  const admin = await seedUser(repos, { ssoSub: 'ADMIN', name: '管理员', isAdmin: true })
  const app = buildApp({ config: webhookConfig, repos })
  await app.ready()
  try {
    const sid = await repos.sessions.create(admin.id, 60_000)
    const headers = { cookies: { im_sid: sid } }

    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/bots',
      cookies: headers.cookies,
      payload: {
        name: '小智',
        webhookUrl: WEBHOOK_URL,
        webhookSecret: 'secret'
      }
    })
    assert.equal(created.statusCode, 200)
    const createdBody = created.json() as {
      bot: {
        id: string
        userId: string
        name: string
        mode: string
        webhookUrl: string
        appId: string
        enabled: boolean
      }
      app: { id: string; keyPrefix: string }
      appKey: string
    }
    assert.equal(createdBody.bot.name, '小智')
    assert.equal(createdBody.bot.mode, 'external')
    assert.equal(createdBody.bot.webhookUrl, WEBHOOK_URL)
    assert.equal(createdBody.bot.enabled, true)
    assert.equal(createdBody.bot.appId, createdBody.app.id)
    assert.match(createdBody.appKey, /^im_/)
    assert.equal(createdBody.app.keyPrefix, createdBody.appKey.slice(0, 12))
    assert.equal(createdBody.appKey.slice(0, 12), keyPrefixOf(createdBody.appKey))

    const botUser = await repos.users.findById(createdBody.bot.userId)
    assert.equal(botUser?.type, 'bot')
    assert.match(botUser?.ssoSub ?? '', /^bot:/)
    assert.equal(botUser?.dept, 'AI')
    assert.equal(botUser?.isAdmin, false)

    const list = await app.inject({
      method: 'GET',
      url: '/api/admin/bots',
      cookies: headers.cookies
    })
    assert.equal(list.statusCode, 200)
    assert.equal((list.json() as { bots: unknown[] }).bots.length, 1)

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/admin/bots/${createdBody.bot.id}`,
      cookies: headers.cookies,
      payload: { name: '小助手', enabled: false }
    })
    assert.equal(patched.statusCode, 200)
    assert.equal((patched.json() as { bot: { name: string; enabled: boolean } }).bot.name, '小助手')
    assert.equal((await repos.users.findById(createdBody.bot.userId))?.name, '小助手')

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/admin/bots/${createdBody.bot.id}`,
      cookies: headers.cookies
    })
    assert.equal(removed.statusCode, 200)
    assert.equal((await repos.bots.findById(createdBody.bot.id))?.enabled, false)
    assert.equal((await repos.users.findById(createdBody.bot.userId))?.status, 'inactive')
    assert.notEqual(await repos.bots.findById(createdBody.bot.id), null)
  } finally {
    await app.close()
  }
})

test('管理接口：可指定已有 App，且响应里不含 keyHash', async () => {
  const repos = createFakeRepos()
  const admin = await seedUser(repos, { ssoSub: 'ADMIN', name: '管理员', isAdmin: true })
  const existingApp = await seedApp(repos, '自有智能体')
  const app = buildApp({ config: webhookConfig, repos })
  await app.ready()
  try {
    const sid = await repos.sessions.create(admin.id, 60_000)
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/bots',
      cookies: { im_sid: sid },
      payload: { name: '小智', webhookUrl: WEBHOOK_URL, appId: existingApp.id }
    })
    assert.equal(res.statusCode, 200)
    const body = res.json() as {
      bot: { appId: string }
      app: { id: string; keyPrefix: string }
      appKey?: string
    }
    assert.equal(body.bot.appId, existingApp.id)
    assert.equal(body.app.keyPrefix, existingApp.keyPrefix)
    assert.equal(body.appKey, undefined, '指定 App 时不再生成新 key')
    assert.equal(JSON.stringify(body).includes('keyHash'), false)
  } finally {
    await app.close()
  }
})

test('管理接口：白名单为空时创建 external 机器人返回 400', async () => {
  const repos = createFakeRepos()
  const admin = await seedUser(repos, { ssoSub: 'ADMIN', name: '管理员', isAdmin: true })
  const app = buildApp({ config: baseConfig, repos })
  await app.ready()
  try {
    const sid = await repos.sessions.create(admin.id, 60_000)
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/bots',
      cookies: { im_sid: sid },
      payload: { name: '小智', webhookUrl: WEBHOOK_URL }
    })
    assert.equal(res.statusCode, 400)
    assert.match((res.json() as { error: string }).error, /BOT_WEBHOOK_ALLOWED_HOSTS/)
    assert.equal(await repos.users.count(), 1, '创建失败不能留下孤儿用户')
  } finally {
    await app.close()
  }
})

test('管理接口：webhook 域名不在白名单时创建返回 400', async () => {
  const repos = createFakeRepos()
  const admin = await seedUser(repos, { ssoSub: 'ADMIN', name: '管理员', isAdmin: true })
  const app = buildApp({ config: webhookConfig, repos })
  await app.ready()
  try {
    const sid = await repos.sessions.create(admin.id, 60_000)
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/bots',
      cookies: { im_sid: sid },
      payload: { name: '小智', webhookUrl: 'https://evil.test/hook' }
    })
    assert.equal(res.statusCode, 400)
    assert.match((res.json() as { error: string }).error, /白名单/)
  } finally {
    await app.close()
  }
})

test('管理接口：非管理员 403', async () => {
  const repos = createFakeRepos()
  const user = await seedUser(repos, { ssoSub: 'U1', name: '普通员工' })
  const app = buildApp({ config: webhookConfig, repos })
  await app.ready()
  try {
    const sid = await repos.sessions.create(user.id, 60_000)
    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/bots',
      cookies: { im_sid: sid },
      payload: { name: '小智', webhookUrl: WEBHOOK_URL }
    })
    assert.equal(res.statusCode, 403)
  } finally {
    await app.close()
  }
})

test('管理接口：名称 / webhookUrl 超限或非法返回 400', async () => {
  const repos = createFakeRepos()
  const admin = await seedUser(repos, { ssoSub: 'ADMIN', name: '管理员', isAdmin: true })
  const app = buildApp({ config: webhookConfig, repos })
  await app.ready()
  try {
    const sid = await repos.sessions.create(admin.id, 60_000)
    const tooLongName = await app.inject({
      method: 'POST',
      url: '/api/admin/bots',
      cookies: { im_sid: sid },
      payload: { name: 'x'.repeat(21), webhookUrl: WEBHOOK_URL }
    })
    assert.equal(tooLongName.statusCode, 400)

    const badUrl = await app.inject({
      method: 'POST',
      url: '/api/admin/bots',
      cookies: { im_sid: sid },
      payload: { name: '小智', webhookUrl: 'ftp://agent.test:9000/hook' }
    })
    assert.equal(badUrl.statusCode, 400)
  } finally {
    await app.close()
  }
})

/** 保持 FastifyInstance 类型被引用，避免 noUnusedLocals（本地开发编辑器）报错 */
const _appType: FastifyInstance | undefined = undefined
void _appType
