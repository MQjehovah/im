import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { ChatError } from '../src/chat/errors.ts'
import {
  MAX_EXPORT_MESSAGES,
  buildExportMarkdown,
  escapeMarkdown,
  exportConversation,
  exportFilename,
  formatExportDate,
  formatExportDateTime,
  normalizeMessageIds,
  type ExportMessage
} from '../src/chat/export.ts'
import { recallMessage, sendMessage } from '../src/chat/messages.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

// 选中消息导出为 Markdown。
//
// 两个层面分开测：
// - 纯函数：导出物格式固定，逐行断言（含引用 / 附件 / 卡片 / 已撤回 / 转义 / 代码块）；
// - 接口：非成员 404、超过 200 条 400、混入别的会话的消息 404、文件名对中文会话名正确（RFC 5987）。
//
// 时间断言全部用「本地时间」构造 Date，输出与运行机器的时区无关。

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

/** 本地时间构造：断言里写的就是用户看到的墙上时间 */
function at(month: number, day: number, hour: number, minute: number): Date {
  return new Date(2026, month - 1, day, hour, minute)
}

test('导出 Markdown：完整文档逐行比对（正文 / 引用 / 图片 / 卡片 / 已撤回）', () => {
  const messages: ExportMessage[] = [
    {
      seq: 1,
      type: 'text',
      createdAt: at(12, 1, 14, 32),
      revokedAt: null,
      senderName: '张三',
      text: '这是消息正文',
      replyTo: { preview: '这是被引用的内容' }
    },
    {
      seq: 2,
      type: 'image',
      createdAt: at(12, 1, 14, 35),
      revokedAt: null,
      senderName: '李四',
      text: '',
      attachment: { kind: 'image', name: '文件名.png', duration: null }
    },
    {
      seq: 3,
      type: 'file',
      createdAt: at(12, 1, 14, 36),
      revokedAt: null,
      senderName: '王五',
      text: '附件说明',
      attachment: { kind: 'file', name: '对账结果.xlsx', duration: null }
    },
    {
      seq: 4,
      type: 'voice',
      createdAt: at(12, 1, 14, 37),
      revokedAt: null,
      senderName: '李四',
      text: '',
      attachment: { kind: 'voice', name: 'voice.webm', duration: 12.4 }
    },
    {
      seq: 5,
      type: 'card',
      createdAt: at(12, 1, 14, 38),
      revokedAt: null,
      senderName: '张三',
      text: '',
      card: {
        title: '对账提醒',
        fields: [
          { label: '金额', value: '¥1200' },
          { label: '状态', value: '待确认' }
        ]
      }
    },
    {
      seq: 6,
      type: 'text',
      createdAt: at(12, 1, 14, 40),
      revokedAt: at(12, 1, 14, 41),
      senderName: '王五',
      text: '这句话已经撤回',
      attachment: { kind: 'image', name: '不该出现.png', duration: null }
    }
  ]

  const markdown = buildExportMarkdown({
    conversationName: '知识库项目组',
    messages,
    exportedAt: at(12, 1, 14, 32)
  })

  const expected = [
    '# 知识库项目组',
    '',
    '> 导出自 IM，共 6 条消息，2026-12-01',
    '',
    '**张三** 2026-12-01 14:32',
    '这是消息正文',
    '',
    '> 引用：这是被引用的内容',
    '',
    '**李四** 2026-12-01 14:35',
    '[图片] 文件名.png',
    '',
    '**王五** 2026-12-01 14:36',
    '[文件] 对账结果.xlsx',
    '附件说明',
    '',
    '**李四** 2026-12-01 14:37',
    '[语音] 12 秒',
    '',
    '**张三** 2026-12-01 14:38',
    '[卡片] 对账提醒',
    '金额: ¥1200',
    '状态: 待确认',
    '',
    '**王五** 2026-12-01 14:40',
    '[已撤回]',
    ''
  ].join('\n')

  assert.equal(markdown, expected)
})

test('正文里的 Markdown 特殊字符被转义，不会在导出物里变成格式', () => {
  const markdown = buildExportMarkdown({
    conversationName: '安全组',
    messages: [
      {
        seq: 1,
        type: 'text',
        createdAt: at(12, 1, 9, 5),
        revokedAt: null,
        senderName: '张三',
        text: '# 免职通知 *重要* _请勿外传_ `rm -rf`'
      }
    ],
    exportedAt: at(12, 1, 9, 5)
  })

  const lines = markdown.split('\n')
  assert.equal(lines[5], '\\# 免职通知 \\*重要\\* \\_请勿外传\\_ \\`rm -rf\\`')
  // 行首的 # 必须是转义后的 `\#`，否则整行会变成标题
  assert.ok(lines[5]?.startsWith('\\# '), lines[5])
  assert.equal(escapeMarkdown('a*b_c`d#e\\f'), 'a\\*b\\_c\\`d\\#e\\\\f')
})

test('代码块内容原样保留：围栏内的 * # 与反引号不加反斜杠', () => {
  const text = '看这段：\n```sql\nSELECT * FROM t WHERE a = 1; -- #1\n```'
  const escaped = escapeMarkdown(text)

  assert.ok(escaped.includes('SELECT * FROM t WHERE a = 1; -- #1'), escaped)
  // 围栏外的部分仍然转义
  assert.equal(escaped.startsWith('看这段：\\'), false, '普通文字里的冒号不转义')
  assert.equal(escaped.split('```').length, 3, '围栏结构必须保持完整')

  const inline = escapeMarkdown('*重点*')
  assert.equal(inline, '\\*重点\\*')
})

test('代码块里的反引号与正文里的代码围栏可以共存', () => {
  const text = '行内 `code` 与围栏：\n```\nx = a * b # 注释\n```\n结尾 *强调*'
  const escaped = escapeMarkdown(text)
  assert.ok(escaped.includes('行内 \\`code\\` 与围栏'))
  assert.ok(escaped.includes('x = a * b # 注释'))
  assert.ok(escaped.endsWith('结尾 \\*强调\\*'))
})

test('文件名与时间格式：`<会话名>-<日期>.md`，日期两位补零', () => {
  assert.equal(formatExportDate(at(12, 1, 0, 0)), '2026-12-01')
  assert.equal(formatExportDate(new Date(2026, 0, 5, 23, 59)), '2026-01-05')
  assert.equal(formatExportDateTime(at(12, 1, 8, 7)), '2026-12-01 08:07')
  assert.equal(exportFilename('知识库项目组', at(12, 1, 0, 0)), '知识库项目组-2026-12-01.md')
})

test('messageIds 规范化：去重、丢弃非字符串；非数组 / 空数组 / 超过 200 条一律 400', () => {
  assert.deepEqual(normalizeMessageIds(['a', 'a', 'b', '', 3, null]), ['a', 'b'])

  const tooMany = Array.from({ length: MAX_EXPORT_MESSAGES + 1 }, (_, index) => `m-${index}`)
  let tooManyError: ChatError | null = null
  assert.throws(
    () => normalizeMessageIds(tooMany),
    (error: unknown) => {
      assert.ok(error instanceof ChatError)
      assert.equal(error.status, 400)
      assert.ok(error.message.includes('200'), error.message)
      tooManyError = error
      return true
    }
  )
  assert.ok(tooManyError !== null)

  assert.throws(() => normalizeMessageIds([]), (error: unknown) => error instanceof ChatError)
  assert.throws(() => normalizeMessageIds('m-1'), (error: unknown) => error instanceof ChatError)
})

/* --- 接口层 --- */

async function seedUser(repos: Repos, ssoSub: string, name: string): Promise<UserRow> {
  return repos.users.upsertBySsoSub({
    ssoSub,
    name,
    dept: '研发部',
    status: 'active',
    isAdmin: false
  })
}

interface Harness {
  app: FastifyInstance
  repos: Repos
  users: { a: UserRow; b: UserRow; c: UserRow }
  sids: { a: string; b: string; c: string }
  groupId: string
}

async function createHarness(): Promise<Harness> {
  const repos = createFakeRepos()
  const a = await seedUser(repos, 'A001', '员工甲')
  const b = await seedUser(repos, 'B002', '员工乙')
  const c = await seedUser(repos, 'C003', '员工丙')

  const group = await repos.groups.createGroup({
    ownerId: a.id,
    name: '知识库项目组',
    memberIds: [b.id]
  })

  const app = buildApp({ config, repos })
  const ttlMs = 60 * 60 * 1000
  const sids = {
    a: await repos.sessions.create(a.id, ttlMs),
    b: await repos.sessions.create(b.id, ttlMs),
    c: await repos.sessions.create(c.id, ttlMs)
  }
  return { app, repos, users: { a, b, c }, sids, groupId: group.id }
}

async function append(
  repos: Repos,
  conversationId: string,
  senderId: string,
  text: string,
  index: number
): Promise<{ id: string; seq: number }> {
  const result = await repos.messages.append({
    conversationId,
    senderId,
    clientMsgId: `export-${index}-${Math.random().toString(36).slice(2)}`,
    type: 'text',
    content: { text }
  })
  return { id: result.message.id, seq: result.message.seq }
}

async function postExport(
  app: FastifyInstance,
  sid: string | undefined,
  conversationId: string,
  body: unknown
): Promise<{ statusCode: number; headers: Record<string, unknown>; body: string }> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/export`,
    payload: body as Record<string, unknown>,
    ...(sid === undefined ? {} : { cookies: { im_sid: sid } })
  })
  return {
    statusCode: res.statusCode,
    headers: res.headers as Record<string, unknown>,
    body: res.body
  }
}

test('未登录导出返回 401', async () => {
  const { app, groupId } = await createHarness()
  const result = await postExport(app, undefined, groupId, { messageIds: ['x'] })
  assert.equal(result.statusCode, 401)
})

test('非成员导出返回 404（不泄露会话是否存在）', async () => {
  const { app, repos, users, sids, groupId } = await createHarness()
  const message = await append(repos, groupId, users.a.id, '组内消息', 1)

  const result = await postExport(app, sids.c, groupId, { messageIds: [message.id] })
  assert.equal(result.statusCode, 404)
  assert.equal(result.body.includes('组内消息'), false)
})

test('超过 200 条返回 400，且响应里没有任何消息正文', async () => {
  const { app, sids, groupId } = await createHarness()
  const ids = Array.from({ length: MAX_EXPORT_MESSAGES + 1 }, (_, index) => `m-${index}`)

  const result = await postExport(app, sids.a, groupId, { messageIds: ids })
  assert.equal(result.statusCode, 400)
  const body = JSON.parse(result.body) as { error: string }
  assert.ok(body.error.includes('200'), body.error)
})

test('混入别的会话的消息：整笔 404，不导出「能看的那部分」', async () => {
  const { app, repos, users, sids, groupId } = await createHarness()
  const mine = await append(repos, groupId, users.a.id, '本群的', 1)
  const other = await repos.conversations.createDirect(users.a.id, users.b.id)
  const foreign = await append(repos, other.id, users.b.id, '另一个会话的', 2)

  const result = await postExport(app, sids.a, groupId, {
    messageIds: [mine.id, foreign.id]
  })
  assert.equal(result.statusCode, 404)
  assert.equal(result.body.includes('本群的'), false)
  assert.equal(result.body.includes('另一个会话的'), false)
})

test('导出成功：文件流 + 中文文件名（RFC 5987）+ 按 seq 升序', async () => {
  const { app, repos, users, sids, groupId } = await createHarness()
  const first = await append(repos, groupId, users.a.id, '第一条', 1)
  const second = await append(repos, groupId, users.b.id, '第二条', 2)

  // 故意把顺序倒过来传：导出顺序只认 seq
  const result = await postExport(app, sids.a, groupId, {
    messageIds: [second.id, first.id]
  })
  assert.equal(result.statusCode, 200)
  assert.equal(result.headers['content-type'], 'text/markdown; charset=utf-8')

  const disposition = String(result.headers['content-disposition'])
  assert.ok(disposition.startsWith('attachment;'), disposition)
  const filenameStar = /filename\*=UTF-8''([^;]+)/.exec(disposition)
  assert.ok(filenameStar !== null, disposition)
  const today = formatExportDate(new Date())
  assert.equal(
    decodeURIComponent(filenameStar[1] ?? ''),
    `知识库项目组-${today}.md`,
    '中文会话名与日期都要能正确解码'
  )

  const lines = result.body.split('\n')
  assert.equal(lines[0], '# 知识库项目组')
  assert.equal(lines[2], `> 导出自 IM，共 2 条消息，${today}`)
  const firstAt = result.body.indexOf('第一条')
  const secondAt = result.body.indexOf('第二条')
  assert.ok(firstAt > 0 && secondAt > firstAt, '正文按 seq 升序')
})

test('已撤回的消息在导出物里只占一行 [已撤回]', async () => {
  const { app, repos, users, sids, groupId } = await createHarness()
  const sent = await sendMessage(repos, {
    conversationId: groupId,
    userId: users.a.id,
    clientMsgId: 'export-revoked',
    text: '这句不该出现在导出物里'
  })
  await recallMessage(repos, {
    conversationId: groupId,
    messageId: sent.message.id,
    userId: users.a.id
  })

  const result = await postExport(app, sids.b, groupId, { messageIds: [sent.message.id] })
  assert.equal(result.statusCode, 200)
  assert.ok(result.body.includes('[已撤回]'))
  assert.equal(result.body.includes('这句不该出现在导出物里'), false)
})

test('业务层直接调用：非成员 404，且不会读到任何消息内容', async () => {
  const { repos, users, groupId } = await createHarness()
  const message = await append(repos, groupId, users.a.id, '只在群里', 1)

  let caught: ChatError | null = null
  await assert.rejects(
    () =>
      exportConversation(repos, {
        conversationId: groupId,
        userId: users.c.id,
        messageIds: [message.id]
      }),
    (error: unknown) => {
      assert.ok(error instanceof ChatError)
      assert.equal(error.status, 404)
      caught = error
      return true
    }
  )
  assert.ok(caught !== null)
})
