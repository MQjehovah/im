import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import {
  ORPHAN_ATTACHMENT_MAX_AGE_MS,
  cleanupOrphanAttachments
} from '../src/chat/attachments.ts'
import { recallMessage, sendMessage, type MessageContent } from '../src/chat/messages.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import type { ObjectStore } from '../src/storage/s3.ts'
import { createFakeRepos } from './fakes.ts'

// 附件转发的端到端（路由 + 内存仓储 + 假对象存储）：
// 1) 原附件与转发副本各自按「附件行 → 消息 → 会话成员」鉴权，互不影响；
// 2) 原消息撤回后副本仍可下载（对象没被清理）；
// 3) 孤儿清理按 objectKey 判断引用：还有别的行共享同一对象时绝不能删对象。

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

interface StoredObject {
  contentType: string
  size: number
  bytes: Buffer
}

/** 最小假对象存储：只实现下载与清理用到的 get / remove */
function createFakeStore(): ObjectStore & { objects: Map<string, StoredObject> } {
  const objects = new Map<string, StoredObject>()
  return {
    objects,
    async ensureBucket(): Promise<void> {},
    async put(): Promise<void> {
      throw new Error('本用例不写对象')
    },
    async get(key): Promise<NodeJS.ReadableStream> {
      const object = objects.get(key)
      if (object === undefined) {
        return new Readable({
          read() {
            this.destroy(Object.assign(new Error('NoSuchKey'), { code: 'NoSuchKey' }))
          }
        })
      }
      return Readable.from([object.bytes])
    },
    async remove(key): Promise<void> {
      objects.delete(key)
    }
  }
}

interface Harness {
  app: FastifyInstance
  repos: Repos
  store: ReturnType<typeof createFakeStore>
  users: { a: UserRow; b: UserRow; c: UserRow }
  sids: { a: string; b: string; c: string }
  /** 源会话（甲、乙）与目标会话（甲、丙）：丙看不到源会话，乙看不到目标会话 */
  sourceId: string
  targetId: string
}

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

  const source = await repos.conversations.createDirect(a.id, b.id)
  const target = await repos.conversations.createDirect(a.id, c.id)
  const store = createFakeStore()
  const app = buildApp({ config, repos, objectStore: store })
  const ttlMs = 60 * 60 * 1000

  return {
    app,
    repos,
    store,
    users: { a, b, c },
    sids: {
      a: await repos.sessions.create(a.id, ttlMs),
      b: await repos.sessions.create(b.id, ttlMs),
      c: await repos.sessions.create(c.id, ttlMs)
    },
    sourceId: source.id,
    targetId: target.id
  }
}

function download(app: FastifyInstance, sid: string, attachmentId: string) {
  return app.inject({
    method: 'GET',
    url: `/api/attachments/${attachmentId}`,
    cookies: { im_sid: sid }
  })
}

/** 造一条「已随消息发出」的图片：返回原附件行与消息 */
async function seedSentImage(
  h: Harness,
  params: { conversationId: string; objectKey: string; clientMsgId: string }
) {
  h.store.objects.set(params.objectKey, {
    contentType: 'image/png',
    size: 4,
    bytes: Buffer.from('PNG!')
  })
  const attachment = await h.repos.attachments.create({
    messageId: null,
    uploaderId: h.users.a.id,
    kind: 'image',
    objectKey: params.objectKey,
    name: '截图.png',
    size: 4,
    mime: 'image/png',
    width: 20,
    height: 10,
    duration: null
  })
  const sent = await sendMessage(h.repos, {
    conversationId: params.conversationId,
    userId: h.users.a.id,
    clientMsgId: params.clientMsgId,
    type: 'image',
    attachmentId: attachment.id
  })
  return { attachment, message: sent.message }
}

test('转发附件：原会话成员能下载原件，目标会话成员能下载副本，无关的人两边都 404', async () => {
  const h = await createHarness()
  try {
    const original = await seedSentImage(h, {
      conversationId: h.sourceId,
      objectKey: '2026/12/forward-shared',
      clientMsgId: 'source-image'
    })

    const forwarded = await sendMessage(h.repos, {
      conversationId: h.targetId,
      userId: h.users.a.id,
      clientMsgId: 'forward-image',
      type: 'image',
      forwardAttachmentId: original.attachment.id,
      forwardFrom: { conversationName: '员工乙', senderName: '员工甲' }
    })
    const copy = forwarded.message.attachment
    assert.ok(copy != null)
    assert.equal(copy.objectKey, original.attachment.objectKey)
    assert.equal(
      (forwarded.message.content as MessageContent).attachmentId,
      copy.id,
      'content 里指向新副本'
    )

    // 原会话成员乙：原件 200，副本（属于另一个会话）404
    assert.equal((await download(h.app, h.sids.b, original.attachment.id)).statusCode, 200)
    assert.equal((await download(h.app, h.sids.b, copy.id)).statusCode, 404)

    // 目标会话成员丙：副本 200，原件 404
    assert.equal((await download(h.app, h.sids.c, copy.id)).statusCode, 200)
    assert.equal((await download(h.app, h.sids.c, original.attachment.id)).statusCode, 404)

    // 甲同时在两个会话里：两份都能取
    assert.equal((await download(h.app, h.sids.a, original.attachment.id)).statusCode, 200)
    assert.equal((await download(h.app, h.sids.a, copy.id)).statusCode, 200)

    // 撤回原消息：只影响原件的下载，转发副本仍可下载（对象没有被清理）
    await recallMessage(h.repos, {
      conversationId: h.sourceId,
      messageId: original.message.id,
      userId: h.users.a.id
    })
    assert.equal((await download(h.app, h.sids.b, original.attachment.id)).statusCode, 404)
    assert.equal((await download(h.app, h.sids.c, copy.id)).statusCode, 200)
    assert.equal(h.store.objects.has(original.attachment.objectKey), true)
  } finally {
    await h.app.close()
  }
})

test('孤儿清理：同一 objectKey 还有别的行时只删孤儿行、不删对象', async () => {
  const h = await createHarness()
  try {
    const original = await seedSentImage(h, {
      conversationId: h.sourceId,
      objectKey: '2026/12/cleanup-shared',
      clientMsgId: 'source-image-2'
    })
    const forwarded = await sendMessage(h.repos, {
      conversationId: h.targetId,
      userId: h.users.a.id,
      clientMsgId: 'forward-image-2',
      type: 'image',
      forwardAttachmentId: original.attachment.id,
      forwardFrom: { conversationName: '员工乙', senderName: '员工甲' }
    })
    const copy = forwarded.message.attachment
    assert.ok(copy != null)

    // 构造一条超时的「未绑定孤儿」，与转发副本共享同一个对象
    const orphan = await h.repos.attachments.create({
      messageId: null,
      uploaderId: h.users.a.id,
      kind: 'image',
      objectKey: original.attachment.objectKey,
      name: '截图.png',
      size: 4,
      mime: 'image/png',
      width: 20,
      height: 10,
      duration: null
    })

    // 再构造一条真正无人引用的孤儿（对象应被删掉）
    const loneKey = '2026/12/cleanup-lone'
    h.store.objects.set(loneKey, {
      contentType: 'text/plain',
      size: 3,
      bytes: Buffer.from('abc')
    })
    const lone = await h.repos.attachments.create({
      messageId: null,
      uploaderId: h.users.a.id,
      kind: 'file',
      objectKey: loneKey,
      name: '没人用.txt',
      size: 3,
      mime: 'text/plain',
      width: null,
      height: null,
      duration: null
    })

    const result = await cleanupOrphanAttachments(
      { repos: h.repos, store: h.store },
      {
        maxAgeMs: ORPHAN_ATTACHMENT_MAX_AGE_MS,
        now: new Date(Date.now() + ORPHAN_ATTACHMENT_MAX_AGE_MS + 60_000)
      }
    )

    // 两条孤儿行都被删掉；但只有无人共享的那个对象被删除
    assert.deepEqual(result, { removed: 2, failed: 0 })
    assert.equal(await h.repos.attachments.findById(orphan.id), null, '孤儿行必须删掉')
    assert.equal(await h.repos.attachments.findById(lone.id), null, '无人引用的孤儿行也删掉')
    assert.equal(h.store.objects.has(loneKey), false, '真正无人引用的对象必须删掉')

    assert.equal(
      h.store.objects.has(original.attachment.objectKey),
      true,
      '仍被转发副本引用的对象绝不能删'
    )
    assert.ok(await h.repos.attachments.findById(original.attachment.id), '原件行保留')
    assert.ok(await h.repos.attachments.findById(copy.id), '副本行保留')
    assert.equal((await download(h.app, h.sids.c, copy.id)).statusCode, 200, '副本仍可下载')
  } finally {
    await h.app.close()
  }
})
