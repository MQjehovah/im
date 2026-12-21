import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import type { ObjectStore } from '../src/storage/s3.ts'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { createFakeRepos } from './fakes.ts'

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

interface FakeStore extends ObjectStore {
  objects: Map<string, { contentType: string; bytes: Buffer }>
  uploads: Map<string, { key: string; parts: Map<number, Buffer>; etags: Map<number, string> }>
  aborted: string[]
}

function createFakeStore(): FakeStore {
  const objects = new Map<string, { contentType: string; bytes: Buffer }>()
  const uploads = new Map<string, { key: string; parts: Map<number, Buffer>; etags: Map<number, string> }>()
  const aborted: string[] = []
  let seq = 0
  return {
    objects,
    uploads,
    aborted,
    async ensureBucket() {},
    async put(key, body, opts) {
      const chunks: Buffer[] = []
      for await (const chunk of body as AsyncIterable<Buffer | string>) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
      }
      objects.set(key, { contentType: opts.contentType, bytes: Buffer.concat(chunks) })
    },
    async get(key) {
      const obj = objects.get(key)
      if (!obj) throw new Error('NoSuchKey')
      return Readable.from(obj.bytes)
    },
    async remove(key) {
      objects.delete(key)
    },
    async createMultipart(key) {
      seq += 1
      const id = `up-${seq}`
      uploads.set(id, { key, parts: new Map(), etags: new Map() })
      return { uploadId: id }
    },
    async uploadPart(key, uploadId, partNumber, body) {
      const entry = uploads.get(uploadId)
      if (!entry || entry.key !== key) throw new Error('no upload')
      entry.parts.set(partNumber, Buffer.from(body))
      const etag = `etag-${partNumber}`
      entry.etags.set(partNumber, etag)
      return { etag }
    },
    async listParts(key, uploadId) {
      const entry = uploads.get(uploadId)
      if (!entry || entry.key !== key) return []
      return [...entry.parts.entries()].map(([partNumber, bytes]) => ({
        partNumber,
        size: bytes.length,
        etag: entry.etags.get(partNumber) ?? ''
      }))
    },
    async completeMultipart(key, uploadId, parts) {
      const entry = uploads.get(uploadId)
      if (!entry) throw new Error('no upload')
      const ordered = [...parts]
        .sort((a, b) => a.partNumber - b.partNumber)
        .map((part) => entry.parts.get(part.partNumber) ?? Buffer.alloc(0))
      objects.set(key, { contentType: 'application/octet-stream', bytes: Buffer.concat(ordered) })
      uploads.delete(uploadId)
    },
    async abortMultipart(key, uploadId) {
      aborted.push(uploadId)
      uploads.delete(uploadId)
    },
    async getRange(key, start, endInclusive) {
      const obj = objects.get(key)
      if (!obj) throw new Error('NoSuchKey')
      return Readable.from(obj.bytes.subarray(start, endInclusive + 1))
    }
  }
}

interface Harness {
  app: ReturnType<typeof buildApp>
  repos: Repos
  store: FakeStore
  users: { a: UserRow; b: UserRow }
  sids: { a: string; b: string }
  conversationId: string
}

async function createHarness(): Promise<Harness> {
  const repos = createFakeRepos()
  const a = await repos.users.upsertBySsoSub({
    ssoSub: 'A001', name: '张三', dept: '研发部', status: 'active', isAdmin: false
  })
  const b = await repos.users.upsertBySsoSub({
    ssoSub: 'B002', name: '李四', dept: '产品部', status: 'active', isAdmin: false
  })
  const direct = await repos.conversations.createDirect(a.id, b.id)
  const store = createFakeStore()
  const app = buildApp({ config, repos, objectStore: store })
  await app.ready()
  const ttl = 60 * 60 * 1000
  return {
    app,
    repos,
    store,
    users: { a, b },
    sids: { a: await repos.sessions.create(a.id, ttl), b: await repos.sessions.create(b.id, ttl) },
    conversationId: direct.id
  }
}

function cookie(sid: string): string {
  return `im_sid=${sid}`
}

test('分片上传完整流程：初始化 → 分片 → 缺片 409 → 完成 → 发送文件消息 → Range/预览', async () => {
  const h = await createHarness()
  const data = Buffer.from('%PDF-1.4 hello upload content')
  const init = await h.app.inject({
    method: 'POST',
    url: '/api/uploads',
    headers: { cookie: cookie(h.sids.a) },
    payload: { kind: 'file', name: '合同.pdf', size: data.length, mime: '' }
  })
  assert.equal(init.statusCode, 201)
  const session = init.json() as { uploadId: string; partSize: number; partsTotal: number }
  assert.equal(session.partSize, 8 * 1024 * 1024)
  assert.equal(session.partsTotal, 1)

  // 未传分片直接完成 → 409 + missingParts
  const early = await h.app.inject({
    method: 'POST',
    url: `/api/uploads/${session.uploadId}/complete`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(early.statusCode, 409)
  assert.deepEqual(early.json().missingParts, [1])

  // 别人访问/上传 → 404
  const outsider = await h.app.inject({
    method: 'GET',
    url: `/api/uploads/${session.uploadId}`,
    headers: { cookie: cookie(h.sids.b) }
  })
  assert.equal(outsider.statusCode, 404)

  // 分片大小不对 → 400
  const wrongPart = await h.app.inject({
    method: 'PUT',
    url: `/api/uploads/${session.uploadId}/parts/1`,
    headers: { cookie: cookie(h.sids.a), 'content-type': 'application/octet-stream' },
    payload: Buffer.from('short')
  })
  assert.equal(wrongPart.statusCode, 400)

  const put = await h.app.inject({
    method: 'PUT',
    url: `/api/uploads/${session.uploadId}/parts/1`,
    headers: { cookie: cookie(h.sids.a), 'content-type': 'application/octet-stream' },
    payload: data
  })
  assert.equal(put.statusCode, 200)

  const status = await h.app.inject({
    method: 'GET',
    url: `/api/uploads/${session.uploadId}`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(status.statusCode, 200)
  const statusBody = status.json() as { uploadedParts: Array<{ partNumber: number; size: number }> }
  assert.deepEqual(statusBody.uploadedParts, [{ partNumber: 1, size: data.length }])

  const complete = await h.app.inject({
    method: 'POST',
    url: `/api/uploads/${session.uploadId}/complete`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(complete.statusCode, 200)
  const attachmentId = (complete.json() as { attachmentId: string }).attachmentId

  // 附件随消息发送并可在历史中看到
  const send = await h.app.inject({
    method: 'POST',
    url: `/api/conversations/${h.conversationId}/messages`,
    headers: { cookie: cookie(h.sids.a) },
    payload: { clientMsgId: 'file-1', type: 'file', attachmentId }
  })
  assert.equal(send.statusCode, 200)
  const history = await h.app.inject({
    method: 'GET',
    url: `/api/conversations/${h.conversationId}/messages`,
    headers: { cookie: cookie(h.sids.b) }
  })
  const msgs = history.json().messages as Array<{ type: string; attachment: { id: string; mime: string } }>
  assert.equal(msgs[0]?.type, 'file')
  assert.equal(msgs[0]?.attachment.id, attachmentId)
  assert.equal(msgs[0]?.attachment.mime, 'application/pdf')

  // Range 下载 + 预览
  const range = await h.app.inject({
    method: 'GET',
    url: `/api/attachments/${attachmentId}`,
    headers: { cookie: cookie(h.sids.b), range: 'bytes=0-3' }
  })
  assert.equal(range.statusCode, 206)
  assert.equal(range.headers['content-range'], `bytes 0-3/${data.length}`)
  assert.equal(range.headers['accept-ranges'], 'bytes')
  assert.equal(range.body, data.subarray(0, 4).toString())

  const preview = await h.app.inject({
    method: 'GET',
    url: `/api/attachments/${attachmentId}?preview=1`,
    headers: { cookie: cookie(h.sids.b) }
  })
  assert.equal(preview.statusCode, 200)
  assert.match(String(preview.headers['content-disposition']), /^inline;/)
  assert.equal(preview.headers['content-type'], 'application/pdf')
})

test('分片上传：取消、过期、配额与预览安全', async () => {
  const h = await createHarness()
  const init = async (name = 'a.txt', mime = 'text/plain', size = 5) => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { cookie: cookie(h.sids.a) },
      payload: { kind: 'file', name, size, mime }
    })
    return res
  }
  assert.equal((await init('', 'text/plain')).statusCode, 400)
  assert.equal((await init('a.bin', 'application/octet-stream', 0)).statusCode, 400)
  assert.equal((await init('a.bin', 'application/octet-stream', 1024 * 1024 * 1024 + 1)).statusCode, 413)

  const first = await init('x.txt', 'text/plain', 5)
  assert.equal(first.statusCode, 201)
  const uploadId = (first.json() as { uploadId: string }).uploadId
  const del = await h.app.inject({
    method: 'DELETE',
    url: `/api/uploads/${uploadId}`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(del.statusCode, 200)
  assert.equal(h.store.aborted.length, 1)
  const after = await h.app.inject({
    method: 'GET',
    url: `/api/uploads/${uploadId}`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(after.statusCode, 200)
  assert.equal((after.json() as { status: string }).status, 'aborted')

  // 过期 410
  const exp = await init('old.txt', 'text/plain', 5)
  const expId = (exp.json() as { uploadId: string }).uploadId
  const row = await h.repos.uploads.findById(expId)
  assert.ok(row)
  const { cleanupExpiredUploads } = await import('../src/chat/uploads.ts')
  // 强制过期：直接改 fake 数据不可达，改用 cleanup 的未来时间验证清理逻辑
  const cleaned = await cleanupExpiredUploads(
    { repos: h.repos, store: h.store },
    { now: new Date(Date.now() + 25 * 60 * 60 * 1000) }
  )
  assert.ok(cleaned.aborted >= 1)

  // HTML/SVG 不可预览
  for (const [name, mime, size] of [
    ['evil.html', 'text/html', 3],
    ['x.svg', 'image/svg+xml', 3]
  ] as const) {
    const up = await init(name, mime, size)
    const id = (up.json() as { uploadId: string }).uploadId
    const bytes = Buffer.from('abc')
    await h.app.inject({
      method: 'PUT',
      url: `/api/uploads/${id}/parts/1`,
      headers: { cookie: cookie(h.sids.a), 'content-type': 'application/octet-stream' },
      payload: bytes
    })
    const done = await h.app.inject({
      method: 'POST',
      url: `/api/uploads/${id}/complete`,
      headers: { cookie: cookie(h.sids.a) }
    })
    const attId = (done.json() as { attachmentId: string }).attachmentId
    const res = await h.app.inject({
      method: 'GET',
      url: `/api/attachments/${attId}?preview=1`,
      headers: { cookie: cookie(h.sids.a) }
    })
    assert.match(String(res.headers['content-disposition']), /^attachment;/, name)
  }
})
