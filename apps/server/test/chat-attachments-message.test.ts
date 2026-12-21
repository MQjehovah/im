import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import type { AttachmentRow, MessageRow, Repos, UserRow } from '../src/repos/types.ts'
import { createObjectKey } from '../src/storage/s3.ts'
import { createFakeRepos } from './fakes.ts'

// 消息支持附件类型的 HTTP 测试：全部跑内存 fake，不连数据库、不连 MinIO。
// 关注：type 与字段校验、附件归属/一物一绑、失败时的回滚（不留半截消息），
// 以及消息列表批量取附件（不允许每条消息查一次）。

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

interface Harness {
  app: FastifyInstance
  repos: Repos
  users: { a: UserRow; b: UserRow; c: UserRow }
  sids: { a: string; b: string; c: string }
  /** onMessage 推送记录：失败/越权的发送绝不能触发推送 */
  pushed: MessageRow[]
}

/** 三个在职用户 + 三条 cookie + 记录推送钩子 */
async function createHarness(): Promise<Harness> {
  const repos = createFakeRepos()
  const a = await repos.users.upsertBySsoSub({
    ssoSub: 'A001',
    name: '员工甲',
    dept: '研发部',
    status: 'active',
    isAdmin: false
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
    dept: '运营部',
    status: 'active',
    isAdmin: false
  })

  const pushed: MessageRow[] = []
  const app = buildApp({
    config,
    repos,
    chatHooks: { onMessage: (_conversationId, message) => {
      pushed.push(message)
    } }
  })

  const ttlMs = 60 * 60 * 1000
  const sids = {
    a: await repos.sessions.create(a.id, ttlMs),
    b: await repos.sessions.create(b.id, ttlMs),
    c: await repos.sessions.create(c.id, ttlMs)
  }

  return { app, repos, users: { a, b, c }, sids, pushed }
}

/** A 与 B 建单聊 */
async function openDirect(
  app: FastifyInstance,
  sid: string,
  peerId: string
): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations/direct',
    cookies: { im_sid: sid },
    payload: { userId: peerId }
  })
  assert.equal(res.statusCode, 200)
  return (res.json() as { conversation: { id: string } }).conversation.id
}

/** 直接造一条「刚上传、未绑定消息」的附件（等价于 POST /api/attachments 的结果） */
function upload(
  repos: Repos,
  uploaderId: string,
  overrides: Partial<Omit<AttachmentRow, 'id' | 'createdAt'>> = {}
): Promise<AttachmentRow> {
  return repos.attachments.create({
    messageId: null,
    uploaderId,
    kind: 'image',
    objectKey: createObjectKey(),
    name: '截图.png',
    size: 2048,
    mime: 'image/png',
    width: 800,
    height: 600,
    duration: null,
    ...overrides
  })
}

function postMessage(
  app: FastifyInstance,
  sid: string,
  conversationId: string,
  payload: object
) {
  return app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/messages`,
    cookies: { im_sid: sid },
    payload
  })
}

function listMessages(app: FastifyInstance, sid: string, conversationId: string) {
  return app.inject({
    method: 'GET',
    url: `/api/conversations/${conversationId}/messages`,
    cookies: { im_sid: sid }
  })
}

type SentBody = {
  message: {
    id: string
    seq: number
    type: string
    content: { text: string }
    attachment: AttachmentRow | null
  }
  duplicate: boolean
}

test('type 缺省按 text 处理：text 缺失或全空白 400，正常发送返回 attachment: null', async () => {
  const h = await createHarness()
  try {
    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)

    assert.equal(
      (await postMessage(h.app, h.sids.a, conversationId, { clientMsgId: 'no-text' })).statusCode,
      400,
      '文本消息必须带 text'
    )
    assert.equal(
      (
        await postMessage(h.app, h.sids.a, conversationId, {
          clientMsgId: 'blank-text',
          text: '   '
        })
      ).statusCode,
      400,
      '全空白不算内容'
    )

    const ok = await postMessage(h.app, h.sids.a, conversationId, {
      clientMsgId: 'text-1',
      text: '纯文本'
    })
    assert.equal(ok.statusCode, 200)
    const body = ok.json() as SentBody
    assert.equal(body.message.type, 'text')
    assert.equal(body.message.attachment, null, '文本消息的 attachment 必须是 null')

    const listed = await listMessages(h.app, h.sids.b, conversationId)
    assert.equal(listed.statusCode, 200)
    const rows = (listed.json() as { messages: SentBody['message'][] }).messages
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.attachment, null)
  } finally {
    await h.app.close()
  }
})

test('type=image + 本人未绑定附件：发送成功、附件被绑定、返回与列表都带 attachment', async () => {
  const h = await createHarness()
  try {
    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)
    const attachment = await upload(h.repos, h.users.a.id)

    const res = await postMessage(h.app, h.sids.a, conversationId, {
      clientMsgId: 'img-1',
      type: 'image',
      attachmentId: attachment.id
    })
    assert.equal(res.statusCode, 200)
    const body = res.json() as SentBody
    assert.equal(body.message.type, 'image')
    assert.equal(body.message.attachment?.id, attachment.id)
    assert.equal(body.message.attachment?.kind, 'image')
    assert.equal(body.duplicate, false)
    assert.deepEqual(
      body.message.content,
      { text: '', attachmentId: attachment.id },
      '没写说明时 text 落空串，附件 id 写进 content'
    )

    const bound = await h.repos.attachments.findById(attachment.id)
    assert.equal(bound?.messageId, body.message.id, '发送成功后附件必须绑到这条消息')
    assert.equal(h.pushed.length, 1, '成功的发送要推送一次')

    const listed = await listMessages(h.app, h.sids.b, conversationId)
    assert.equal(listed.statusCode, 200)
    const rows = (listed.json() as { messages: SentBody['message'][] }).messages
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.attachment?.id, attachment.id, '对方拉历史也能拿到附件')
  } finally {
    await h.app.close()
  }
})

test('type=image + 附件属于别人：404，消息不落库、附件不被绑定、不推送', async () => {
  const h = await createHarness()
  try {
    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)
    // B 上传的附件：A 在自己与 B 的会话里也不能用
    const others = await upload(h.repos, h.users.b.id, { name: '别人的.png' })

    const res = await postMessage(h.app, h.sids.a, conversationId, {
      clientMsgId: 'img-others',
      type: 'image',
      attachmentId: others.id
    })
    assert.equal(res.statusCode, 404, '别人的附件按不存在处理，不能泄露 id 是否真实')
    assert.deepEqual(res.json(), { error: '附件不存在' })

    assert.equal((await h.repos.attachments.findById(others.id))?.messageId, null)
    const rows = await h.repos.messages.list({ conversationId, limit: 10 })
    assert.deepEqual(rows, [], '绑定失败必须回滚已落库的消息')
    assert.equal(h.pushed.length, 0)
    // 回滚要连 lastSeq 一起退回去，否则会话会留下一个虚假未读
    assert.equal((await h.repos.conversations.findById(conversationId))?.lastSeq, 0)
  } finally {
    await h.app.close()
  }
})

test('type=image + attachmentId 不存在：404，且不留半截消息', async () => {
  const h = await createHarness()
  try {
    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)

    const res = await postMessage(h.app, h.sids.a, conversationId, {
      clientMsgId: 'img-missing',
      type: 'image',
      attachmentId: '不存在的附件'
    })
    assert.equal(res.statusCode, 404)
    assert.deepEqual(res.json(), { error: '附件不存在' })
    assert.deepEqual(await h.repos.messages.list({ conversationId, limit: 10 }), [])
    assert.equal(h.pushed.length, 0)
    assert.equal((await h.repos.conversations.findById(conversationId))?.lastSeq, 0)
  } finally {
    await h.app.close()
  }
})

test('type=image + 附件已绑定到别的消息：400（一物不能多绑），原绑定不变', async () => {
  const h = await createHarness()
  try {
    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)
    const bound = await upload(h.repos, h.users.a.id)
    await h.repos.attachments.attachToMessage([bound.id], 'old-message', h.users.a.id)

    const res = await postMessage(h.app, h.sids.a, conversationId, {
      clientMsgId: 'img-rebind',
      type: 'image',
      attachmentId: bound.id
    })
    assert.equal(res.statusCode, 400)
    assert.equal((await h.repos.attachments.findById(bound.id))?.messageId, 'old-message')
    assert.deepEqual(await h.repos.messages.list({ conversationId, limit: 10 }), [])
    assert.equal(h.pushed.length, 0)
    // 绑定在事务内失败：消息与 seq 一起回滚，不能留下空白气泡或虚假未读
    assert.equal((await h.repos.conversations.findById(conversationId))?.lastSeq, 0)
  } finally {
    await h.app.close()
  }
})

test('type=file 的 text 可为空；带了 text 就作为备注原样保存', async () => {
  const h = await createHarness()
  try {
    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)
    const noCaption = await upload(h.repos, h.users.a.id, {
      kind: 'file',
      name: '季度报告.pdf',
      mime: 'application/pdf',
      width: null,
      height: null
    })
    const withCaption = await upload(h.repos, h.users.a.id, {
      kind: 'file',
      name: '合同.pdf',
      mime: 'application/pdf',
      width: null,
      height: null
    })

    const first = await postMessage(h.app, h.sids.a, conversationId, {
      clientMsgId: 'file-1',
      type: 'file',
      attachmentId: noCaption.id
    })
    assert.equal(first.statusCode, 200, '文件消息不要求 text')
    const firstBody = first.json() as SentBody
    assert.deepEqual(firstBody.message.content, { text: '', attachmentId: noCaption.id })
    assert.equal(firstBody.message.attachment?.name, '季度报告.pdf')

    const second = await postMessage(h.app, h.sids.a, conversationId, {
      clientMsgId: 'file-2',
      type: 'file',
      attachmentId: withCaption.id,
      text: '这是合同'
    })
    assert.equal(second.statusCode, 200)
    const secondBody = second.json() as SentBody
    assert.deepEqual(
      secondBody.message.content,
      { text: '这是合同', attachmentId: withCaption.id },
      '备注照常保存'
    )
    assert.equal(secondBody.message.attachment?.id, withCaption.id, 'text 不能替代 attachmentId')
  } finally {
    await h.app.close()
  }
})

test('type=voice 的消息可以正常发送：绑定语音附件并带时长', async () => {
  const h = await createHarness()
  try {
    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)
    const voice = await upload(h.repos, h.users.a.id, {
      kind: 'voice',
      name: '语音.webm',
      mime: 'audio/webm',
      width: null,
      height: null,
      duration: 7
    })

    const res = await postMessage(h.app, h.sids.a, conversationId, {
      clientMsgId: 'voice-1',
      type: 'voice',
      attachmentId: voice.id
    })
    assert.equal(res.statusCode, 200)
    const body = res.json() as SentBody
    assert.equal(body.message.type, 'voice')
    assert.deepEqual(
      body.message.content,
      { text: '', attachmentId: voice.id },
      '语音没有文字说明时存空串'
    )
    assert.equal(body.message.attachment?.id, voice.id)
    assert.equal(body.message.attachment?.kind, 'voice')
    assert.equal(body.message.attachment?.duration, 7)
    assert.equal(body.duplicate, false)
    assert.equal(h.pushed.length, 1)

    const bound = await h.repos.attachments.findById(voice.id)
    assert.equal(bound?.messageId, body.message.id)

    const listed = await listMessages(h.app, h.sids.b, conversationId)
    const rows = (listed.json() as { messages: SentBody['message'][] }).messages
    assert.equal(rows[0]?.attachment?.kind, 'voice', '对方拉历史也能拿到语音附件')
  } finally {
    await h.app.close()
  }
})

test('未知 type 返回 400，且不落库不推送；缺 attachmentId 的图片消息同样 400', async () => {
  const h = await createHarness()
  try {
    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)

    const unknown = await postMessage(h.app, h.sids.a, conversationId, {
      clientMsgId: 'video-1',
      type: 'video',
      text: '假装是视频'
    })
    assert.equal(unknown.statusCode, 400)

    const noAttachment = await postMessage(h.app, h.sids.a, conversationId, {
      clientMsgId: 'img-no-attachment',
      type: 'image',
      text: '只有文字没有附件'
    })
    assert.equal(noAttachment.statusCode, 400, '图片消息必须带 attachmentId')

    assert.deepEqual(await h.repos.messages.list({ conversationId, limit: 10 }), [])
    assert.equal(h.pushed.length, 0)
  } finally {
    await h.app.close()
  }
})

test('type 与附件 kind 不一致时 400，避免落一条渲染不出的消息', async () => {
  const h = await createHarness()
  try {
    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)
    const file = await upload(h.repos, h.users.a.id, {
      kind: 'file',
      name: '说明.pdf',
      mime: 'application/pdf',
      width: null,
      height: null
    })

    const res = await postMessage(h.app, h.sids.a, conversationId, {
      clientMsgId: 'kind-mismatch',
      type: 'image',
      attachmentId: file.id
    })
    assert.equal(res.statusCode, 400)
    assert.equal((await h.repos.attachments.findById(file.id))?.messageId, null)
    assert.deepEqual(await h.repos.messages.list({ conversationId, limit: 10 }), [])
    assert.equal((await h.repos.conversations.findById(conversationId))?.lastSeq, 0)
  } finally {
    await h.app.close()
  }
})

test('非成员发带附件的消息：404，附件与消息都不动', async () => {
  const h = await createHarness()
  try {
    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)
    const mine = await upload(h.repos, h.users.c.id)

    const res = await postMessage(h.app, h.sids.c, conversationId, {
      clientMsgId: 'c-img',
      type: 'image',
      attachmentId: mine.id
    })
    assert.equal(res.statusCode, 404, '越权判定必须先于附件校验')
    assert.deepEqual(res.json(), { error: '会话不存在' })

    assert.equal((await h.repos.attachments.findById(mine.id))?.messageId, null)
    assert.deepEqual(await h.repos.messages.list({ conversationId, limit: 10 }), [])
    assert.equal(h.pushed.length, 0)
  } finally {
    await h.app.close()
  }
})

test('同一条附件重复发送同一条消息（幂等重发）必须成功，不能被判成「附件已使用」', async () => {
  const h = await createHarness()
  try {
    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)
    const attachment = await upload(h.repos, h.users.a.id)

    const first = await postMessage(h.app, h.sids.a, conversationId, {
      clientMsgId: 'img-retry',
      type: 'image',
      attachmentId: attachment.id
    })
    assert.equal(first.statusCode, 200)
    const firstBody = first.json() as SentBody

    // 客户端没收到响应而重发：此时附件已经绑在这条消息上
    const retry = await postMessage(h.app, h.sids.a, conversationId, {
      clientMsgId: 'img-retry',
      type: 'image',
      attachmentId: attachment.id
    })
    assert.equal(retry.statusCode, 200)
    const retryBody = retry.json() as SentBody
    assert.equal(retryBody.duplicate, true)
    assert.equal(retryBody.message.id, firstBody.message.id)
    assert.equal(retryBody.message.attachment?.id, attachment.id)
    assert.equal(h.pushed.length, 1, '幂等重发不重复推送')

    const rows = await h.repos.messages.list({ conversationId, limit: 10 })
    assert.equal(rows.length, 1, '重发不消耗新的 seq')
    assert.equal((await h.repos.conversations.findById(conversationId))?.lastSeq, 1)
    // 只读不重绑：附件仍只属于这一条消息，也没有被改绑到别处
    assert.equal((await h.repos.attachments.findById(attachment.id))?.messageId, firstBody.message.id)
    assert.equal((await h.repos.attachments.listByMessage(firstBody.message.id)).length, 1)
  } finally {
    await h.app.close()
  }
})

test('绑定失败后同一个 clientMsgId 可以重试成功：失败那笔没占住唯一键', async () => {
  const h = await createHarness()
  try {
    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)
    const others = await upload(h.repos, h.users.b.id, { name: '别人的.png' })

    const failed = await postMessage(h.app, h.sids.a, conversationId, {
      clientMsgId: 'retry-after-fail',
      type: 'image',
      attachmentId: others.id
    })
    assert.equal(failed.statusCode, 404)
    assert.equal(h.pushed.length, 0)
    assert.equal((await h.repos.conversations.findById(conversationId))?.lastSeq, 0)

    // 失败那笔整笔回滚（消息行与唯一键都没了），同一 clientMsgId 换成本人附件必须能发出去
    const mine = await upload(h.repos, h.users.a.id)
    const retried = await postMessage(h.app, h.sids.a, conversationId, {
      clientMsgId: 'retry-after-fail',
      type: 'image',
      attachmentId: mine.id
    })
    assert.equal(retried.statusCode, 200)
    const body = retried.json() as SentBody
    assert.equal(body.duplicate, false, '这是第一次真正落库，不能被当成重发')
    assert.equal(body.message.seq, 1, '失败那笔不能消耗 seq')
    assert.equal(body.message.attachment?.id, mine.id)
    assert.equal(h.pushed.length, 1)

    const rows = await h.repos.messages.list({ conversationId, limit: 10 })
    assert.equal(rows.length, 1)
    assert.equal((await h.repos.conversations.findById(conversationId))?.lastSeq, 1)
  } finally {
    await h.app.close()
  }
})

test('消息列表批量取附件：不调用逐条的 listByMessage（无 N+1）', async () => {
  const h = await createHarness()
  try {
    const conversationId = await openDirect(h.app, h.sids.a, h.users.b.id)
    const attachment = await upload(h.repos, h.users.a.id)
    const sent = await postMessage(h.app, h.sids.a, conversationId, {
      clientMsgId: 'img-batch',
      type: 'image',
      attachmentId: attachment.id
    })
    assert.equal(sent.statusCode, 200)

    // 把逐条查询改成爆炸：列表仍然 200，说明走的是批量接口
    h.repos.attachments.listByMessage = async () => {
      throw new Error('列表不允许逐条查询附件')
    }

    const res = await listMessages(h.app, h.sids.a, conversationId)
    assert.equal(res.statusCode, 200)
    const rows = (res.json() as { messages: SentBody['message'][] }).messages
    assert.equal(rows[0]?.attachment?.id, attachment.id)
  } finally {
    await h.app.close()
  }
})
