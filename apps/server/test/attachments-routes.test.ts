import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import {
  LEGACY_SINGLE_UPLOAD_MAX_BYTES,
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  MAX_VOICE_BYTES,
  ORPHAN_ATTACHMENT_MAX_AGE_MS,
  cleanupOrphanAttachments,
  limitForKind
} from '../src/chat/attachments.ts'
import type { AttachmentRow, Repos, UserRow } from '../src/repos/types.ts'
import type { ObjectStore } from '../src/storage/s3.ts'
import { createFakeRepos } from './fakes.ts'

// 附件上传/下载接口测试：内存 fake 仓储 + 注入的假 ObjectStore，不连数据库、不连 MinIO。
// 覆盖未登录 401、超限 413 且不落对象、MIME 校验、对象 key 服务端生成、
// 「拿到 id ≠ 能下载」的 404 语义，以及 Content-Disposition 的编码与头注入防护。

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

/** 假对象存储：put/get/remove 全在内存里，并记录是否发生过写入 */
interface FakeStore extends ObjectStore {
  objects: Map<string, StoredObject>
  /** 每次 put 的 key（含失败尝试），用于断言「超限不落对象」 */
  puts: string[]
  ensureBucketCalls: number
}

function createFakeStore(): FakeStore {
  const objects = new Map<string, StoredObject>()
  const puts: string[] = []
  let ensureBucketCalls = 0

  return {
    objects,
    puts,
    get ensureBucketCalls(): number {
      return ensureBucketCalls
    },

    async ensureBucket(): Promise<void> {
      ensureBucketCalls += 1
    },

    async put(key, body, opts): Promise<void> {
      puts.push(key)
      const chunks: Buffer[] = []
      for await (const chunk of body as AsyncIterable<Buffer | string>) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      const bytes = Buffer.concat(chunks)
      // 与真实 minio 一致：size 必须精确等于实际流长度，否则底层会报难以定位的错误
      assert.equal(bytes.length, opts.size, 'put 的 size 必须等于实际字节数')
      objects.set(key, { contentType: opts.contentType, size: opts.size, bytes })
    },

    async get(key): Promise<NodeJS.ReadableStream> {
      const object = objects.get(key)
      if (object === undefined) {
        // 模拟 minio：getObject 先返回流，真正的 NoSuchKey 在读取时才以 error 事件抛出
        return new Readable({
          read() {
            const error = Object.assign(new Error('The specified key does not exist.'), {
              code: 'NoSuchKey'
            })
            this.destroy(error)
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
  store: FakeStore
  users: { a: UserRow; b: UserRow; c: UserRow }
  sids: { a: string; b: string; c: string }
  /** A 与 B 的单聊（C 不是成员） */
  conversationId: string
}

/** 三个在职用户 + A/B 单聊 + 各自会话 cookie + 假对象存储 */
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
  const conversation = await repos.conversations.createDirect(a.id, b.id)

  const store = createFakeStore()
  const app = buildApp({ config, repos, objectStore: store })
  const ttlMs = 60 * 60 * 1000
  const sids = {
    a: await repos.sessions.create(a.id, ttlMs),
    b: await repos.sessions.create(b.id, ttlMs),
    c: await repos.sessions.create(c.id, ttlMs)
  }

  return {
    app,
    repos,
    store,
    users: { a, b, c },
    sids,
    conversationId: conversation.id
  }
}

interface UploadFile {
  filename: string
  contentType: string
  data: Buffer
}

/** 手工拼 multipart 请求体：字段在前、文件在后，边界与 HTTP 客户端发的完全一致 */
function multipartBody(boundary: string, fields: Record<string, string>, file: UploadFile): Buffer {
  const chunks: Buffer[] = []
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        'utf8'
      )
    )
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\n` +
        `Content-Type: ${file.contentType}\r\n\r\n`,
      'utf8'
    )
  )
  chunks.push(file.data)
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'))
  return Buffer.concat(chunks)
}

/** 以某个用户身份上传一个文件（默认字段 kind=file） */
function upload(
  app: FastifyInstance,
  sid: string,
  file: UploadFile,
  fields: Record<string, string> = { kind: 'file' }
) {
  const boundary = `----imtest${randomUUID()}`
  return app.inject({
    method: 'POST',
    url: '/api/attachments',
    cookies: { im_sid: sid },
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: multipartBody(boundary, fields, file)
  })
}

/** 以某个用户身份下载附件 */
function download(app: FastifyInstance, sid: string | undefined, attachmentId: string) {
  return app.inject({
    method: 'GET',
    url: `/api/attachments/${attachmentId}`,
    ...(sid === undefined ? {} : { cookies: { im_sid: sid } })
  })
}

function jsonBody(res: { body: string }): Record<string, unknown> {
  return JSON.parse(res.body) as Record<string, unknown>
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])

test('未登录上传/下载一律 401', async () => {
  const { app } = await createHarness()

  const up = await app.inject({
    method: 'POST',
    url: '/api/attachments',
    headers: { 'content-type': 'multipart/form-data; boundary=x' },
    payload: '--x--\r\n'
  })
  assert.equal(up.statusCode, 401)

  const down = await download(app, undefined, 'any-id')
  assert.equal(down.statusCode, 401)
})

test('上传超过 50MB → 413，且一个对象都不落', async () => {
  const { app, store, sids } = await createHarness()
  // 比上限多 1 字节：必须由流式过程中的 fileSize 限制拦下，而不是先落完再判
  const data = Buffer.alloc(LEGACY_SINGLE_UPLOAD_MAX_BYTES + 1, 0)

  const res = await upload(app, sids.a, {
    filename: '超大文件.bin',
    contentType: 'application/octet-stream',
    data
  })

  assert.equal(res.statusCode, 413)
  assert.deepEqual(store.puts, [], '超限请求不能写入对象存储')
  assert.equal(store.objects.size, 0)
})

test('图片超过 20MB → 413，且不落对象', async () => {
  const { app, store, sids } = await createHarness()
  const data = Buffer.alloc(MAX_IMAGE_BYTES + 1, 0)

  const res = await upload(
    app,
    sids.a,
    { filename: '大图.png', contentType: 'image/png', data },
    { kind: 'image' }
  )

  assert.equal(res.statusCode, 413)
  assert.deepEqual(store.puts, [])
})

test('multipart 字段过多 → 413，且不落对象', async () => {
  const { app, store, sids } = await createHarness()
  // limits.fields=4：kind + 4 个额外字段 = 5，必须被拒
  const res = await upload(
    app,
    sids.a,
    { filename: 'a.txt', contentType: 'text/plain', data: Buffer.from('x') },
    { kind: 'file', a: '1', b: '2', c: '3', d: '4' }
  )

  assert.equal(res.statusCode, 413)
  assert.deepEqual(store.puts, [])
  assert.equal(store.objects.size, 0)
})

test('单个字段值超过 8KB → 400，且不落对象', async () => {
  const { app, store, sids } = await createHarness()
  const res = await upload(
    app,
    sids.a,
    { filename: 'a.txt', contentType: 'text/plain', data: Buffer.from('x') },
    { kind: 'file', note: 'x'.repeat(9 * 1024) }
  )

  // busboy 会静默截断，路由必须靠 valueTruncated 主动拒绝
  assert.equal(res.statusCode, 400)
  assert.deepEqual(store.puts, [])
})

test('2MB 的合法文件能上传（Fastify bodyLimit 不适用于 multipart）', async () => {
  const { app, store, sids } = await createHarness()
  const data = Buffer.alloc(2 * 1024 * 1024, 7)

  const res = await upload(app, sids.a, {
    filename: '中等文件.bin',
    contentType: 'application/octet-stream',
    data
  })

  assert.equal(res.statusCode, 200)
  const attachmentId = jsonBody(res).attachmentId as string
  assert.equal(typeof attachmentId, 'string')
  // 对象按服务端 key 存放，按 size/内容断言文件确实完整写入
  const stored = [...store.objects.values()][0]
  assert.ok(stored)
  assert.equal(stored.size, data.length)
  assert.deepEqual(stored.bytes, data)
})

test('kind=image 但 MIME 不是 image/* → 400，不落对象', async () => {
  const { app, store, sids } = await createHarness()

  const res = await upload(
    app,
    sids.a,
    { filename: '伪装.png', contentType: 'application/pdf', data: PNG },
    { kind: 'image' }
  )

  assert.equal(res.statusCode, 400)
  assert.deepEqual(store.puts, [])
})

test('kind=voice 但 MIME 不是 audio/* → 400；audio/webm 通过', async () => {
  const { app, sids } = await createHarness()

  const rejected = await upload(
    app,
    sids.a,
    { filename: '假装.webm', contentType: 'video/webm', data: Buffer.from('voice') },
    { kind: 'voice', duration: '3' }
  )
  assert.equal(rejected.statusCode, 400)

  const accepted = await upload(
    app,
    sids.a,
    { filename: '语音.webm', contentType: 'audio/webm', data: Buffer.from('voice') },
    { kind: 'voice', duration: '3' }
  )
  assert.equal(accepted.statusCode, 200)
  assert.equal(typeof jsonBody(accepted).attachmentId, 'string')
})

test('上传成功返回 attachmentId，对象 key 由服务端生成且不含原文件名', async () => {
  const { app, store, repos, sids, users } = await createHarness()

  const res = await upload(
    app,
    sids.a,
    { filename: '../../截图 2026.png', contentType: 'image/png', data: PNG },
    { kind: 'image', width: '800', height: '600' }
  )

  assert.equal(res.statusCode, 200)
  const attachmentId = jsonBody(res).attachmentId as string
  assert.equal(typeof attachmentId, 'string')

  const row = await repos.attachments.findById(attachmentId)
  assert.ok(row)
  assert.equal(row.uploaderId, users.a.id)
  assert.equal(row.messageId, null)
  assert.equal(row.kind, 'image')
  // multipart 解析器会丢掉路径部分（防穿越），服务端对收到的 basename 逐字保存
  assert.equal(row.name, '截图 2026.png')
  assert.ok(!row.name.includes('..'))
  assert.equal(row.mime, 'image/png')
  assert.equal(row.size, PNG.length)
  assert.equal(row.width, 800)
  assert.equal(row.height, 600)
  assert.equal(row.duration, null)
  // key 形如 <yyyy>/<mm>/<uuid>：既不含原文件名，也没有路径穿越
  assert.match(row.objectKey, /^\d{4}\/\d{2}\/[0-9a-f-]{36}$/)
  assert.ok(!row.objectKey.includes('截图'))
  assert.ok(!row.objectKey.includes('..'))

  const stored = store.objects.get(row.objectKey)
  assert.ok(stored)
  assert.deepEqual(stored.bytes, PNG)
  assert.equal(stored.size, PNG.length)
  assert.equal(stored.contentType, 'image/png')
})

test('上传者本人能下载刚上传的附件；别人拿到 id → 404', async () => {
  const { app, sids } = await createHarness()
  const data = Buffer.from('hello attachment')
  const up = await upload(app, sids.a, {
    filename: 'report.txt',
    contentType: 'text/plain',
    data
  })
  const attachmentId = jsonBody(up).attachmentId as string

  const mine = await download(app, sids.a, attachmentId)
  assert.equal(mine.statusCode, 200)
  assert.deepEqual(mine.rawPayload, data)
  assert.equal(mine.headers['content-type'], 'text/plain')
  assert.equal(mine.headers['content-length'], String(data.length))
  assert.ok(String(mine.headers['content-disposition']).startsWith('attachment;'))
  assert.equal(mine.headers['x-content-type-options'], 'nosniff')
  assert.equal(mine.headers['cache-control'], 'private, no-store')

  // 未绑定消息的附件只允许上传者本人取；别人即使知道 id 也必须 404（不是 403）
  const other = await download(app, sids.c, attachmentId)
  assert.equal(other.statusCode, 404)
  assert.equal(jsonBody(other).error, '附件不存在')
})

test('绑定到消息后：会话成员能下载，非成员 → 404', async () => {
  const { app, repos, sids, users, conversationId } = await createHarness()
  const data = Buffer.from('image-bytes')
  const up = await upload(
    app,
    sids.a,
    { filename: '图.png', contentType: 'image/png', data },
    { kind: 'image' }
  )
  const attachmentId = jsonBody(up).attachmentId as string

  const { message } = await repos.messages.append({
    conversationId,
    senderId: users.a.id,
    clientMsgId: 'msg-1',
    type: 'image',
    content: {}
  })
  const bound = await repos.attachments.attachToMessage([attachmentId], message.id, users.a.id)
  assert.equal(bound, 1)

  // 同会话的 B 能取，且图片用 inline
  const member = await download(app, sids.b, attachmentId)
  assert.equal(member.statusCode, 200)
  assert.deepEqual(member.rawPayload, data)
  assert.ok(String(member.headers['content-disposition']).startsWith('inline;'))

  // C 不在会话里：一律 404
  const outsider = await download(app, sids.c, attachmentId)
  assert.equal(outsider.statusCode, 404)
  assert.equal(jsonBody(outsider).error, '附件不存在')
})

test('file 用 attachment；中文文件名走 RFC 5987，同时保留 ASCII 回退', async () => {
  const { app, sids } = await createHarness()
  const up = await upload(app, sids.a, {
    filename: '季度报告.pdf',
    contentType: 'application/pdf',
    data: Buffer.from('%PDF-1.4')
  })
  const attachmentId = jsonBody(up).attachmentId as string

  const res = await download(app, sids.a, attachmentId)
  assert.equal(res.statusCode, 200)
  const disposition = String(res.headers['content-disposition'])

  assert.ok(disposition.startsWith('attachment;'), disposition)
  assert.ok(disposition.includes('filename="____.pdf"'), `ASCII 回退：${disposition}`)
  assert.ok(
    disposition.includes("filename*=UTF-8''%E5%AD%A3%E5%BA%A6%E6%8A%A5%E5%91%8A.pdf"),
    `RFC 5987 编码：${disposition}`
  )
  // 头里不能出现裸引号包裹之外的控制字符
  assert.ok(!/[\r\n]/.test(disposition))
})

test('文件名含引号/换行也不能破坏响应头', async () => {
  const { app, repos, store, sids, users } = await createHarness()
  // multipart 的 filename 头本身不能带裸换行，这里直接造一条「库里被写脏」的记录
  const objectKey = '2026/12/evil-object'
  store.objects.set(objectKey, {
    contentType: 'application/octet-stream',
    size: 3,
    bytes: Buffer.from('abc')
  })
  const row = await repos.attachments.create({
    messageId: null,
    uploaderId: users.a.id,
    kind: 'file',
    objectKey,
    name: 'a"b\r\nSet-Cookie: x=1.pdf',
    size: 3,
    mime: 'application/octet-stream',
    width: null,
    height: null,
    duration: null
  })

  const res = await download(app, sids.a, row.id)
  assert.equal(res.statusCode, 200)
  const disposition = String(res.headers['content-disposition'])
  assert.ok(!disposition.includes('\r'), '不能有 CR')
  assert.ok(!disposition.includes('\n'), '不能有 LF')
  // quoted-string 里的引号必须被替换，否则后面的内容会被当成新参数
  assert.ok(disposition.includes('filename="a_b__Set-Cookie: x=1.pdf"'), disposition)
  assert.equal(res.headers['set-cookie'], undefined)
})

test('SVG 即使 kind=image 也强制 attachment，避免内联脚本', async () => {
  const { app, sids } = await createHarness()
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  const up = await upload(
    app,
    sids.a,
    { filename: '图.svg', contentType: 'image/svg+xml', data: svg },
    { kind: 'image' }
  )
  const attachmentId = jsonBody(up).attachmentId as string

  const res = await download(app, sids.a, attachmentId)
  assert.equal(res.statusCode, 200)
  assert.ok(String(res.headers['content-disposition']).startsWith('attachment;'))
  assert.equal(res.headers['x-content-type-options'], 'nosniff')
})

test('对象不存在（NoSuchKey）→ 404，不是 500', async () => {
  const { app, repos, sids, users } = await createHarness()
  const row = await repos.attachments.create({
    messageId: null,
    uploaderId: users.a.id,
    kind: 'file',
    objectKey: '2026/12/已经丢失',
    name: 'lost.txt',
    size: 10,
    mime: 'text/plain',
    width: null,
    height: null,
    duration: null
  })

  const res = await download(app, sids.a, row.id)
  assert.equal(res.statusCode, 404)
  assert.equal(jsonBody(res).error, '附件不存在')
})

test('不存在的附件 id、非 multipart 请求都按预期拒绝', async () => {
  const { app, sids } = await createHarness()

  const missing = await download(app, sids.a, '不存在的附件')
  assert.equal(missing.statusCode, 404)

  const notMultipart = await app.inject({
    method: 'POST',
    url: '/api/attachments',
    cookies: { im_sid: sids.a },
    payload: { kind: 'file' }
  })
  assert.equal(notMultipart.statusCode, 400)

  const missingFile = await app.inject({
    method: 'POST',
    url: '/api/attachments',
    cookies: { im_sid: sids.a },
    headers: { 'content-type': 'multipart/form-data; boundary=y' },
    payload: '--y\r\nContent-Disposition: form-data; name="kind"\r\n\r\nfile\r\n--y--\r\n'
  })
  assert.equal(missingFile.statusCode, 400)
})

test('各类型体积上限与整体请求上限一致：文件 1GB、旧接口 50MB、图片 20MB、语音 10MB', () => {
  assert.equal(MAX_FILE_BYTES, 1024 * 1024 * 1024)
  assert.equal(LEGACY_SINGLE_UPLOAD_MAX_BYTES, 50 * 1024 * 1024)
  assert.equal(MAX_IMAGE_BYTES, 20 * 1024 * 1024)
  assert.equal(MAX_VOICE_BYTES, 10 * 1024 * 1024)
  assert.equal(limitForKind('file'), MAX_FILE_BYTES)
  assert.equal(limitForKind('image'), MAX_IMAGE_BYTES)
  assert.equal(limitForKind('voice'), MAX_VOICE_BYTES)
})

test('width/height/duration 非法时 400，且不落对象', async () => {
  const { app, store, sids } = await createHarness()

  const res = await upload(
    app,
    sids.a,
    { filename: '图.png', contentType: 'image/png', data: PNG },
    { kind: 'image', width: '12px' }
  )
  assert.equal(res.statusCode, 400)
  assert.deepEqual(store.puts, [])
})

test('width/height/duration 有上界，且必须与 kind 匹配', async () => {
  const { app, store, sids } = await createHarness()
  const image: UploadFile = { filename: '图.png', contentType: 'image/png', data: PNG }
  const voice: UploadFile = { filename: '语音.webm', contentType: 'audio/webm', data: PNG }

  const tooLong = await upload(app, sids.a, voice, { kind: 'voice', duration: '601' })
  assert.equal(tooLong.statusCode, 400)

  const tooWide = await upload(app, sids.a, image, { kind: 'image', width: '20001' })
  assert.equal(tooWide.statusCode, 400)

  const voiceWithSize = await upload(app, sids.a, voice, { kind: 'voice', width: '100' })
  assert.equal(voiceWithSize.statusCode, 400)

  const imageWithDuration = await upload(app, sids.a, image, { kind: 'image', duration: '3' })
  assert.equal(imageWithDuration.statusCode, 400)

  assert.deepEqual(store.puts, [])
})

/** 造一条用于清理测试的附件行 */
function orphanInput(uploaderId: string, objectKey: string, name: string) {
  return {
    messageId: null,
    uploaderId,
    kind: 'file' as const,
    objectKey,
    name,
    size: 3,
    mime: 'application/octet-stream',
    width: null,
    height: null,
    duration: null
  }
}

test('孤儿清理：24 小时未绑定的先删对象再删行，已绑定的不动', async () => {
  const { repos, store, users, conversationId } = await createHarness()
  const orphanKey = '2026/12/orphan-object'
  const boundKey = '2026/12/bound-object'
  store.objects.set(orphanKey, {
    contentType: 'text/plain',
    size: 3,
    bytes: Buffer.from('abc')
  })
  store.objects.set(boundKey, {
    contentType: 'text/plain',
    size: 3,
    bytes: Buffer.from('abc')
  })

  const orphan = await repos.attachments.create(orphanInput(users.a.id, orphanKey, '孤儿.txt'))
  const bound = await repos.attachments.create(orphanInput(users.a.id, boundKey, '已绑定.txt'))
  const { message } = await repos.messages.append({
    conversationId,
    senderId: users.a.id,
    clientMsgId: 'cleanup-msg',
    type: 'file',
    content: {}
  })
  await repos.attachments.attachToMessage([bound.id], message.id, users.a.id)

  // now 往后推 24 小时 + 1 分钟：刚创建的未绑定行也会被判定为「超时」
  const result = await cleanupOrphanAttachments(
    { repos, store },
    {
      maxAgeMs: ORPHAN_ATTACHMENT_MAX_AGE_MS,
      now: new Date(Date.now() + ORPHAN_ATTACHMENT_MAX_AGE_MS + 60_000)
    }
  )

  assert.deepEqual(result, { removed: 1, failed: 0 })
  assert.equal(store.objects.has(orphanKey), false, '孤儿对象必须被删掉')
  assert.equal(await repos.attachments.findById(orphan.id), null, '孤儿行必须被删掉')
  assert.equal(store.objects.has(boundKey), true, '已绑定的对象不能动')
  assert.ok(await repos.attachments.findById(bound.id), '已绑定的行不能动')
})

test('孤儿清理：对象删除失败时保留行，等下一轮重试', async () => {
  const { repos, store, users } = await createHarness()
  const objectKey = '2026/12/retry-object'
  store.objects.set(objectKey, {
    contentType: 'text/plain',
    size: 3,
    bytes: Buffer.from('abc')
  })
  const orphan = await repos.attachments.create(orphanInput(users.a.id, objectKey, '待重试.txt'))

  store.remove = async () => {
    throw new Error('MinIO 暂时不可用')
  }

  const result = await cleanupOrphanAttachments(
    { repos, store },
    {
      maxAgeMs: ORPHAN_ATTACHMENT_MAX_AGE_MS,
      now: new Date(Date.now() + ORPHAN_ATTACHMENT_MAX_AGE_MS + 60_000)
    }
  )

  assert.deepEqual(result, { removed: 0, failed: 1 })
  // 行还在，下一轮才能凭 objectKey 再删一次；先删行就再也定位不到对象了
  assert.ok(await repos.attachments.findById(orphan.id))
})

/** 供类型检查：AttachmentRow 的字段在测试里被完整用到 */
const _attachmentShape: AttachmentRow | undefined = undefined
void _attachmentShape
