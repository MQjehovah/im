import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { sendMessage } from '../src/chat/messages.ts'
import { generateAppKey, hashAppKey, keyPrefixOf } from '../src/inbound/appKeys.ts'
import type { AppRow, BotRow, Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

const baseConfig = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

async function seedHuman(repos: Repos, name: string): Promise<UserRow> {
  return repos.users.upsertBySsoSub({
    ssoSub: `human:${randomUUID()}`,
    name,
    dept: '研发',
    status: 'active',
    isAdmin: false
  })
}

async function seedApp(repos: Repos, name: string): Promise<{ app: AppRow; key: string }> {
  const key = generateAppKey()
  const app = await repos.apps.create({
    name,
    keyHash: hashAppKey(key),
    keyPrefix: keyPrefixOf(key),
    createdBy: 'admin'
  })
  return { app, key }
}

async function seedBot(
  repos: Repos,
  appId: string | null,
  name = '研发审计助手'
): Promise<{ user: UserRow; bot: BotRow }> {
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
    systemPrompt: '',
    model: '',
    mode: 'external',
    webhookUrl: 'https://agent.test/hook',
    appId
  })
  return { user, bot }
}

function auth(key: string) {
  return { authorization: `Bearer ${key}` }
}

async function say(repos: Repos, conversationId: string, userId: string, text: string) {
  return sendMessage(repos, {
    conversationId,
    userId,
    clientMsgId: randomUUID(),
    type: 'text',
    text
  })
}

test('机器人工具：App Key 鉴权，且应用必须绑定可用机器人', async () => {
  const repos = createFakeRepos()
  const { app: appRow, key } = await seedApp(repos, '审计助手工具')
  const server = buildApp({ config: baseConfig, repos })
  await server.ready()
  try {
    const missing = await server.inject({ method: 'GET', url: '/api/agent/me' })
    assert.equal(missing.statusCode, 401)

    const bad = await server.inject({
      method: 'GET',
      url: '/api/agent/me',
      headers: auth('im_not-a-real-key')
    })
    assert.equal(bad.statusCode, 401)

    // 应用尚未绑定机器人 → 403
    const unbound = await server.inject({
      method: 'GET',
      url: '/api/agent/me',
      headers: auth(key)
    })
    assert.equal(unbound.statusCode, 403)

    const { bot } = await seedBot(repos, appRow.id)
    const ok = await server.inject({
      method: 'GET',
      url: '/api/agent/me',
      headers: auth(key)
    })
    assert.equal(ok.statusCode, 200)
    assert.deepEqual(ok.json(), {
      bot: { id: bot.id, userId: bot.userId, name: bot.name, appId: appRow.id }
    })

    await repos.bots.update(bot.id, { enabled: false })
    const disabled = await server.inject({
      method: 'GET',
      url: '/api/agent/me',
      headers: auth(key)
    })
    assert.equal(disabled.statusCode, 403)
  } finally {
    await server.close()
  }
})

test('机器人工具：会话列表/消息/搜索/文件都以机器人成员身份为边界', async () => {
  const repos = createFakeRepos()
  const alice = await seedHuman(repos, '张三')
  const bob = await seedHuman(repos, '李四')
  const { app: appRow, key } = await seedApp(repos, '审计助手工具')
  const { user: botUser } = await seedBot(repos, appRow.id)

  const auditGroup = await repos.groups.createGroup({
    ownerId: alice.id,
    name: '研发治理群',
    memberIds: [botUser.id, bob.id]
  })
  const secretGroup = await repos.groups.createGroup({
    ownerId: alice.id,
    name: '非机器人可见群',
    memberIds: [bob.id]
  })
  const direct = await repos.conversations.createDirect(botUser.id, alice.id)

  await say(repos, auditGroup.id, alice.id, '本周完成需求评审，记录见附件')
  await say(repos, secretGroup.id, bob.id, '本周完成需求评审，但机器人不可见')
  await say(repos, direct.id, alice.id, '单聊里的评审说明')

  const file = await repos.attachments.create({
    messageId: null,
    uploaderId: alice.id,
    kind: 'file',
    objectKey: '2026/12/audit-record',
    name: '需求评审记录.pdf',
    size: 2048,
    mime: 'application/pdf',
    width: null,
    height: null,
    duration: null
  })
  await sendMessage(repos, {
    conversationId: auditGroup.id,
    userId: alice.id,
    clientMsgId: randomUUID(),
    type: 'file',
    attachmentId: file.id
  })

  const server = buildApp({ config: baseConfig, repos })
  await server.ready()
  try {
    // 会话列表只包含机器人所在会话
    const convs = await server.inject({
      method: 'GET',
      url: '/api/agent/conversations',
      headers: auth(key)
    })
    assert.equal(convs.statusCode, 200)
    const convItems = (convs.json() as { conversations: Array<Record<string, unknown>> })
      .conversations
    assert.deepEqual(
      convItems.map((item) => item.id).sort(),
      [auditGroup.id, direct.id].sort()
    )
    const groupItem = convItems.find((item) => item.id === auditGroup.id)
    assert.equal(groupItem?.name, '研发治理群')
    const directItem = convItems.find((item) => item.id === direct.id)
    assert.equal(directItem?.name, '张三')
    assert.equal(convItems.some((item) => item.id === secretGroup.id), false)

    // 读取消息：成员会话 200，非成员 404
    const messages = await server.inject({
      method: 'GET',
      url: `/api/agent/conversations/${auditGroup.id}/messages`,
      headers: auth(key)
    })
    assert.equal(messages.statusCode, 200)
    const rows = (messages.json() as { messages: Array<Record<string, unknown>> }).messages
    assert.equal(rows.length, 2)
    assert.equal(rows[0]?.senderName, '张三')
    assert.equal(rows[0]?.text, '本周完成需求评审，记录见附件')
    const attachment = rows[1]?.attachment as Record<string, unknown>
    assert.equal(attachment.name, '需求评审记录.pdf')
    assert.equal('objectKey' in attachment, false)

    const forbidden = await server.inject({
      method: 'GET',
      url: `/api/agent/conversations/${secretGroup.id}/messages`,
      headers: auth(key)
    })
    assert.equal(forbidden.statusCode, 404)

    // 搜索：只命中机器人所在会话；指定会话过滤生效；非成员会话 404
    const searched = await server.inject({
      method: 'GET',
      url: '/api/agent/search/messages?q=需求评审',
      headers: auth(key)
    })
    assert.equal(searched.statusCode, 200)
    const results = (searched.json() as { results: Array<Record<string, unknown>> }).results
    assert.equal(
      results.some((item) => item.conversationId === secretGroup.id),
      false
    )
    assert.equal(
      results.some((item) => item.text === '本周完成需求评审，记录见附件'),
      true
    )

    const filtered = await server.inject({
      method: 'GET',
      url: `/api/agent/search/messages?q=评审&conversationId=${direct.id}`,
      headers: auth(key)
    })
    assert.equal(filtered.statusCode, 200)
    const filteredResults = (filtered.json() as { results: Array<Record<string, unknown>> })
      .results
    assert.equal(filteredResults.length, 1)
    assert.equal(filteredResults[0]?.conversationId, direct.id)

    const searchForbidden = await server.inject({
      method: 'GET',
      url: `/api/agent/search/messages?q=评审&conversationId=${secretGroup.id}`,
      headers: auth(key)
    })
    assert.equal(searchForbidden.statusCode, 404)

    // 文件：成员可查，非成员 404
    const files = await server.inject({
      method: 'GET',
      url: `/api/agent/conversations/${auditGroup.id}/files`,
      headers: auth(key)
    })
    assert.equal(files.statusCode, 200)
    const fileItems = (files.json() as { files: Array<Record<string, unknown>> }).files
    assert.equal(fileItems.length, 1)
    assert.equal(fileItems[0]?.name, '需求评审记录.pdf')
    assert.equal(fileItems[0]?.uploaderName, '张三')

    const filesForbidden = await server.inject({
      method: 'GET',
      url: `/api/agent/conversations/${secretGroup.id}/files`,
      headers: auth(key)
    })
    assert.equal(filesForbidden.statusCode, 404)
  } finally {
    await server.close()
  }
})
