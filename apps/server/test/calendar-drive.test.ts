import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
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
}

function createFakeStore(): FakeStore {
  const objects = new Map<string, { contentType: string; bytes: Buffer }>()
  return {
    objects,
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
    }
  }
}

interface Harness {
  app: ReturnType<typeof buildApp>
  repos: Repos
  store: FakeStore
  users: { a: UserRow; b: UserRow }
  sids: { a: string; b: string }
}

async function createHarness(): Promise<Harness> {
  const repos = createFakeRepos()
  const a = await repos.users.upsertBySsoSub({
    ssoSub: 'A001',
    name: '张三',
    dept: '研发部',
    status: 'active',
    isAdmin: false
  })
  const b = await repos.users.upsertBySsoSub({
    ssoSub: 'B002',
    name: '李四',
    dept: '产品部',
    status: 'active',
    isAdmin: false
  })
  const store = createFakeStore()
  const app = buildApp({ config, repos, objectStore: store })
  await app.ready()
  const ttl = 60 * 60 * 1000
  return {
    app,
    repos,
    store,
    users: { a, b },
    sids: {
      a: await repos.sessions.create(a.id, ttl),
      b: await repos.sessions.create(b.id, ttl)
    }
  }
}

function cookie(sid: string): string {
  return `im_sid=${sid}`
}

interface UploadFile {
  filename: string
  contentType: string
  data: Buffer
}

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

function uploadDriveFile(
  h: Harness,
  sid: string,
  fields: Record<string, string>,
  file: UploadFile
) {
  const boundary = `----imtest${randomUUID()}`
  return h.app.inject({
    method: 'POST',
    url: '/api/drive/files',
    headers: {
      cookie: cookie(sid),
      'content-type': `multipart/form-data; boundary=${boundary}`
    },
    payload: multipartBody(boundary, fields, file)
  })
}

test('日程：创建、查询、修改、删除与用户隔离', async (t) => {
  const h = await createHarness()
  t.after(() => h.app.close())

  const unauth = await h.app.inject({ method: 'GET', url: '/api/calendar/events' })
  assert.equal(unauth.statusCode, 401)

  const start = Date.now() + 24 * 60 * 60 * 1000
  const created = await h.app.inject({
    method: 'POST',
    url: '/api/calendar/events',
    headers: { cookie: cookie(h.sids.a) },
    payload: {
      title: '  周会  ',
      description: '同步进度',
      location: '3F 会议室',
      startAt: new Date(start).toISOString(),
      endAt: new Date(start + 60 * 60 * 1000).toISOString(),
      allDay: false,
      remindMinutes: 15
    }
  })
  assert.equal(created.statusCode, 201)
  const event = created.json().event as { id: string; title: string; remindMinutes: number }
  assert.equal(event.title, '周会')
  assert.equal(event.remindMinutes, 15)

  const list = await h.app.inject({
    method: 'GET',
    url: `/api/calendar/events?from=${encodeURIComponent(new Date(start - 3600_000).toISOString())}&to=${encodeURIComponent(new Date(start + 7200_000).toISOString())}`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(list.statusCode, 200)
  assert.equal(list.json().events.length, 1)

  const otherUserList = await h.app.inject({
    method: 'GET',
    url: '/api/calendar/events?from=2000-01-01T00:00:00.000Z&to=2100-01-01T00:00:00.000Z',
    headers: { cookie: cookie(h.sids.b) }
  })
  assert.equal(otherUserList.statusCode, 200)
  assert.equal(otherUserList.json().events.length, 0)

  const forbiddenUpdate = await h.app.inject({
    method: 'PATCH',
    url: `/api/calendar/events/${event.id}`,
    headers: { cookie: cookie(h.sids.b) },
    payload: { title: '被篡改' }
  })
  assert.equal(forbiddenUpdate.statusCode, 404)

  const forbiddenDelete = await h.app.inject({
    method: 'DELETE',
    url: `/api/calendar/events/${event.id}`,
    headers: { cookie: cookie(h.sids.b) }
  })
  assert.equal(forbiddenDelete.statusCode, 404)

  const updated = await h.app.inject({
    method: 'PATCH',
    url: `/api/calendar/events/${event.id}`,
    headers: { cookie: cookie(h.sids.a) },
    payload: { title: '项目周会', remindMinutes: null }
  })
  assert.equal(updated.statusCode, 200)
  assert.equal(updated.json().event.title, '项目周会')
  assert.equal(updated.json().event.remindMinutes, null)

  const invalidRange = await h.app.inject({
    method: 'PATCH',
    url: `/api/calendar/events/${event.id}`,
    headers: { cookie: cookie(h.sids.a) },
    payload: { endAt: new Date(start - 1000).toISOString() }
  })
  assert.equal(invalidRange.statusCode, 400)

  const removed = await h.app.inject({
    method: 'DELETE',
    url: `/api/calendar/events/${event.id}`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(removed.statusCode, 200)
  const after = await h.app.inject({
    method: 'PATCH',
    url: `/api/calendar/events/${event.id}`,
    headers: { cookie: cookie(h.sids.a) },
    payload: { title: '不存在' }
  })
  assert.equal(after.statusCode, 404)
})

test('云盘：文件夹、上传、下载、权限隔离、移动、软删恢复与彻底删除', async (t) => {
  const h = await createHarness()
  t.after(() => h.app.close())

  const rootList = await h.app.inject({
    method: 'GET',
    url: '/api/drive/items',
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(rootList.statusCode, 200)
  assert.deepEqual(rootList.json().items, [])

  const folderRes = await h.app.inject({
    method: 'POST',
    url: '/api/drive/folders',
    headers: { cookie: cookie(h.sids.a) },
    payload: { name: '项目资料' }
  })
  assert.equal(folderRes.statusCode, 201)
  const folder = folderRes.json().item as { id: string; kind: string }

  const dupFolder = await h.app.inject({
    method: 'POST',
    url: '/api/drive/folders',
    headers: { cookie: cookie(h.sids.a) },
    payload: { name: '项目资料' }
  })
  assert.equal(dupFolder.statusCode, 409)

  const content = Buffer.from('hello drive')
  const upload = await uploadDriveFile(
    h,
    h.sids.a,
    { parentId: folder.id },
    { filename: '方案.txt', contentType: 'text/plain', data: content }
  )
  assert.equal(upload.statusCode, 201)
  const file = upload.json().item as { id: string; size: number; name: string }
  assert.equal(file.name, '方案.txt')
  assert.equal(file.size, content.length)
  assert.equal(h.store.objects.size, 1)

  const dupUpload = await uploadDriveFile(
    h,
    h.sids.a,
    { parentId: folder.id },
    { filename: '方案.txt', contentType: 'text/plain', data: content }
  )
  assert.equal(dupUpload.statusCode, 409)

  const folderList = await h.app.inject({
    method: 'GET',
    url: `/api/drive/items?parentId=${folder.id}`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(folderList.statusCode, 200)
  assert.equal(folderList.json().items.length, 1)
  assert.equal(folderList.json().breadcrumbs[0].name, '项目资料')
  assert.equal(folderList.json().usedBytes, content.length)

  const otherUserList = await h.app.inject({
    method: 'GET',
    url: `/api/drive/items?parentId=${folder.id}`,
    headers: { cookie: cookie(h.sids.b) }
  })
  assert.equal(otherUserList.statusCode, 404)

  const download = await h.app.inject({
    method: 'GET',
    url: `/api/drive/items/${file.id}/download`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(download.statusCode, 200)
  assert.equal(download.body, 'hello drive')
  assert.match(download.headers['content-disposition'] ?? '', /attachment/)
  assert.equal(
    (await h.app.inject({
      method: 'GET',
      url: `/api/drive/items/${file.id}/download`,
      headers: { cookie: cookie(h.sids.b) }
    })).statusCode,
    404
  )

  const rename = await h.app.inject({
    method: 'PATCH',
    url: `/api/drive/items/${file.id}`,
    headers: { cookie: cookie(h.sids.a) },
    payload: { name: '方案-v2.txt' }
  })
  assert.equal(rename.statusCode, 200)
  assert.equal(rename.json().item.name, '方案-v2.txt')

  const subFolderRes = await h.app.inject({
    method: 'POST',
    url: '/api/drive/folders',
    headers: { cookie: cookie(h.sids.a) },
    payload: { name: '子目录', parentId: folder.id }
  })
  assert.equal(subFolderRes.statusCode, 201)
  const subFolder = subFolderRes.json().item as { id: string }

  const invalidMove = await h.app.inject({
    method: 'PATCH',
    url: `/api/drive/items/${folder.id}`,
    headers: { cookie: cookie(h.sids.a) },
    payload: { parentId: subFolder.id }
  })
  assert.equal(invalidMove.statusCode, 400)

  const moveFile = await h.app.inject({
    method: 'PATCH',
    url: `/api/drive/items/${file.id}`,
    headers: { cookie: cookie(h.sids.a) },
    payload: { parentId: subFolder.id }
  })
  assert.equal(moveFile.statusCode, 200)
  assert.equal(moveFile.json().item.parentId, subFolder.id)

  const del = await h.app.inject({
    method: 'DELETE',
    url: `/api/drive/items/${folder.id}`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(del.statusCode, 200)
  assert.equal(del.json().deleted, 3)

  const listAfterDelete = await h.app.inject({
    method: 'GET',
    url: '/api/drive/items',
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(listAfterDelete.json().items.length, 0)
  assert.equal(listAfterDelete.json().trashCount, 1)

  const trash = await h.app.inject({
    method: 'GET',
    url: '/api/drive/trash',
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(trash.statusCode, 200)
  assert.equal(trash.json().items.length, 1)
  assert.equal(trash.json().items[0].id, folder.id)

  // 删除后新建同名文件夹，恢复时自动改名避免冲突
  const recreated = await h.app.inject({
    method: 'POST',
    url: '/api/drive/folders',
    headers: { cookie: cookie(h.sids.a) },
    payload: { name: '项目资料' }
  })
  assert.equal(recreated.statusCode, 201)

  const restore = await h.app.inject({
    method: 'POST',
    url: `/api/drive/items/${folder.id}/restore`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(restore.statusCode, 200)
  assert.equal(restore.json().item.name, '项目资料 (1)')

  const restoredList = await h.app.inject({
    method: 'GET',
    url: `/api/drive/items?parentId=${folder.id}`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(restoredList.json().items.length, 1)
  assert.equal(restoredList.json().items[0].name, '子目录')

  const restoreAgain = await h.app.inject({
    method: 'POST',
    url: `/api/drive/items/${folder.id}/restore`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(restoreAgain.statusCode, 400)

  // 彻底删除子树：对象与记录都清理
  const purge = await h.app.inject({
    method: 'DELETE',
    url: `/api/drive/items/${folder.id}/purge`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(purge.statusCode, 200)
  assert.equal(purge.json().purged, 3)
  assert.equal(h.store.objects.size, 0)

  const listAfterPurge = await h.app.inject({
    method: 'GET',
    url: `/api/drive/items?parentId=${folder.id}`,
    headers: { cookie: cookie(h.sids.a) }
  })
  assert.equal(listAfterPurge.statusCode, 404)
})

test('后端插件注册表：/api/plugins 暴露内置插件，IM_PLUGINS 可裁剪', async (t) => {
  const repos = createFakeRepos()
  const store = createFakeStore()
  const appAll = buildApp({ config, repos, objectStore: store })
  t.after(() => appAll.close())
  const list = await appAll.inject({ method: 'GET', url: '/api/plugins' })
  assert.equal(list.statusCode, 200)
  assert.deepEqual(
    list.json().plugins.map((plugin: { id: string }) => plugin.id).sort(),
    ['agent', 'calendar', 'daily', 'drive', 'notes']
  )

  const appOnlyCalendar = buildApp({
    config: { ...config, imPlugins: ['calendar'] },
    repos,
    objectStore: store
  })
  t.after(() => appOnlyCalendar.close())
  const filtered = await appOnlyCalendar.inject({ method: 'GET', url: '/api/plugins' })
  assert.deepEqual(
    filtered.json().plugins.map((plugin: { id: string }) => plugin.id),
    ['calendar']
  )
  const driveDisabled = await appOnlyCalendar.inject({ method: 'GET', url: '/api/drive/items' })
  assert.equal(driveDisabled.statusCode, 404)
})

test('云盘：上传校验与未登录拒绝', async (t) => {
  const h = await createHarness()
  t.after(() => h.app.close())

  const unauth = await h.app.inject({ method: 'GET', url: '/api/drive/items' })
  assert.equal(unauth.statusCode, 401)

  const notMultipart = await h.app.inject({
    method: 'POST',
    url: '/api/drive/files',
    headers: { cookie: cookie(h.sids.a), 'content-type': 'application/json' },
    payload: { name: 'x' }
  })
  assert.equal(notMultipart.statusCode, 400)

  const boundary = `----imtest${randomUUID()}`
  const missingFile = await h.app.inject({
    method: 'POST',
    url: '/api/drive/files',
    headers: {
      cookie: cookie(h.sids.a),
      'content-type': `multipart/form-data; boundary=${boundary}`
    },
    payload: `--${boundary}\r\nContent-Disposition: form-data; name="parentId"\r\n\r\n\r\n--${boundary}--\r\n`
  })
  assert.equal(missingFile.statusCode, 400)

  const badFolder = await h.app.inject({
    method: 'POST',
    url: '/api/drive/folders',
    headers: { cookie: cookie(h.sids.a) },
    payload: { name: '   ' }
  })
  assert.equal(badFolder.statusCode, 400)

  const unknownParent = await h.app.inject({
    method: 'POST',
    url: '/api/drive/folders',
    headers: { cookie: cookie(h.sids.a) },
    payload: { name: 'x', parentId: 'not-exist' }
  })
  assert.equal(unknownParent.statusCode, 404)
})
