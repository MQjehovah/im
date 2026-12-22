import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { rm, stat } from 'node:fs/promises'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { requireSession } from '../../auth/session.ts'
import { buildContentDisposition } from '../../chat/attachments.ts'
import { ChatError } from '../../chat/errors.ts'
import { normalizeUploadMime } from '../../chat/preview.ts'
import { sendRateLimited, type RateLimit } from '../../lib/ratelimit.ts'
import type { DriveItemRow, Repos } from '../../repos/types.ts'
import type { ObjectStore } from '../../storage/s3.ts'
import type { ImPlugin } from '../types.ts'

export interface DriveRouteDeps {
  repos: Repos
  store: ObjectStore
  rateLimit?: RateLimit
}

export const DRIVE_MAX_FILE_BYTES = 200 * 1024 * 1024
const DRIVE_MAX_NAME_CODE_POINTS = 120
const DRIVE_UPLOAD_RATE_LIMIT = { limit: 30, windowMs: 60 * 1000 } as const
const MAX_FIELDS = 4
const MAX_FIELD_BYTES = 8 * 1024
const MAX_PARTS = 8

function sendDriveError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown
): FastifyReply {
  if (error instanceof ChatError) {
    return reply.code(error.status).send({ error: error.message })
  }
  request.log.error({ err: error }, '云盘接口处理失败')
  return reply.code(500).send({ error: '服务器内部错误，请稍后重试' })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sanitizeItemName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ChatError('名称不能为空', 400)
  }
  let name = raw.replace(/\\/g, '/').split('/').pop() ?? ''
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[\u0000-\u001f\u007f]/g, '_').replace(/[<>:"\\|?*]/g, '_').trim()
  if (name === '' || name === '.' || name === '..') {
    throw new ChatError('名称不合法', 400)
  }
  if (Array.from(name).length > DRIVE_MAX_NAME_CODE_POINTS) {
    throw new ChatError(`名称不能超过 ${DRIVE_MAX_NAME_CODE_POINTS} 个字符`, 400)
  }
  return name
}

function normalizeNameKey(name: string): string {
  return name.toLocaleLowerCase()
}

function collectSubtreeIds(all: DriveItemRow[], rootId: string): string[] {
  const childrenByParent = new Map<string, DriveItemRow[]>()
  for (const row of all) {
    if (row.parentId === null) continue
    const list = childrenByParent.get(row.parentId) ?? []
    list.push(row)
    childrenByParent.set(row.parentId, list)
  }
  const ids: string[] = []
  const queue = [rootId]
  const seen = new Set<string>()
  while (queue.length > 0) {
    const id = queue.shift()
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
    for (const child of childrenByParent.get(id) ?? []) {
      queue.push(child.id)
    }
  }
  return ids
}

function findDuplicate(
  active: DriveItemRow[],
  parentId: string | null,
  name: string,
  excludeIds: ReadonlySet<string> = new Set()
): DriveItemRow | undefined {
  const key = normalizeNameKey(name)
  return active.find(
    (row) =>
      row.parentId === parentId &&
      !excludeIds.has(row.id) &&
      normalizeNameKey(row.name) === key
  )
}

function uniqueName(
  active: DriveItemRow[],
  parentId: string | null,
  baseName: string,
  excludeIds: ReadonlySet<string>
): string {
  if (findDuplicate(active, parentId, baseName, excludeIds) === undefined) return baseName
  const dot = baseName.lastIndexOf('.')
  const hasExt = dot > 0 && baseName.length - dot <= 16
  const stem = hasExt ? baseName.slice(0, dot) : baseName
  const ext = hasExt ? baseName.slice(dot) : ''
  for (let i = 1; i <= 999; i += 1) {
    const candidate = `${stem} (${i})${ext}`
    if (findDuplicate(active, parentId, candidate, excludeIds) === undefined) return candidate
  }
  throw new ChatError('同名文件过多，请先重命名', 409)
}

function toDriveItemView(row: DriveItemRow) {
  return {
    id: row.id,
    parentId: row.parentId,
    kind: row.kind,
    name: row.name,
    size: row.size,
    mime: row.mime,
    hasContent: row.objectKey !== null,
    deletedAt: row.deletedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

function compareItems(a: DriveItemRow, b: DriveItemRow): number {
  if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1
  return a.name.localeCompare(b.name, 'zh-Hans-CN')
}

/** 读取 multipart 里的字符串字段 */
function readField(values: Record<string, unknown>, name: string): string | undefined {
  const entry = values[name]
  const first = Array.isArray(entry) ? (entry[0] as unknown) : entry
  if (first === null || typeof first !== 'object') return undefined
  const record = first as { type?: unknown; value?: unknown }
  if (record.type !== 'field') return undefined
  if (typeof record.value === 'string') return record.value
  return record.value === undefined ? undefined : String(record.value)
}

function hasStatusCode(error: unknown, status: number): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { statusCode?: unknown }).statusCode === status
  )
}

function assertNoTruncatedFields(values: Record<string, unknown>): void {
  for (const entry of Object.values(values)) {
    const items = Array.isArray(entry) ? entry : [entry]
    for (const item of items) {
      if (item === null || typeof item !== 'object') continue
      const record = item as { valueTruncated?: unknown; fieldnameTruncated?: unknown }
      if (record.valueTruncated === true || record.fieldnameTruncated === true) {
        throw new ChatError('请求体有误：上传字段过大或字段名过长', 400)
      }
    }
  }
}

async function discardTempFiles(paths: string[]): Promise<void> {
  for (const filepath of paths) {
    await rm(filepath, { force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined)
  }
}

function isNoSuchKey(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const record = error as { code?: unknown; name?: unknown }
  return (
    record.code === 'NoSuchKey' ||
    record.code === 'NotFound' ||
    record.name === 'NoSuchKey'
  )
}

function waitForReadable(stream: NodeJS.ReadableStream): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      stream.removeListener('error', onError)
      stream.removeListener('readable', onReady)
      stream.removeListener('end', onReady)
    }
    const onError = (error: Error): void => {
      cleanup()
      reject(error)
    }
    const onReady = (): void => {
      cleanup()
      resolve()
    }
    stream.once('error', onError)
    stream.once('readable', onReady)
    stream.once('end', onReady)
  })
}

function parseParentIdInput(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') {
    throw new ChatError('parentId 必须是字符串', 400)
  }
  return value
}

/**
 * 个人云盘接口（全部要求登录，按 ownerId 隔离）：
 * - GET    /api/drive/items?parentId=       目录列表
 * - POST   /api/drive/folders               新建文件夹
 * - POST   /api/drive/files                 multipart 上传文件（≤200MB）
 * - GET    /api/drive/items/:id/download    下载文件
 * - PATCH  /api/drive/items/:id             重命名 / 移动
 * - DELETE /api/drive/items/:id             软删除（整棵子树进回收站）
 * - GET    /api/drive/trash                 回收站
 * - POST   /api/drive/items/:id/restore     从回收站恢复
 * - DELETE /api/drive/items/:id/purge       彻底删除
 */
export function registerDriveRoutes(app: FastifyInstance, deps: DriveRouteDeps): void {
  const auth = requireSession(deps.repos)

  const requireActive = async (ownerId: string, id: string): Promise<DriveItemRow> => {
    const row = await deps.repos.drive.findById(id)
    if (row === null || row.ownerId !== ownerId || row.deletedAt !== null) {
      throw new ChatError('文件或文件夹不存在', 404)
    }
    return row
  }

  const requireFolder = async (
    ownerId: string,
    parentId: string | null
  ): Promise<DriveItemRow | null> => {
    if (parentId === null) return null
    const parent = await requireActive(ownerId, parentId)
    if (parent.kind !== 'folder') {
      throw new ChatError('目标位置不是文件夹', 400)
    }
    return parent
  }

  app.get('/api/drive/items', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) return reply.code(401).send({ error: '未登录' })
    try {
      const query = request.query as { parentId?: unknown }
      const rawParent =
        typeof query.parentId === 'string' && query.parentId.trim() !== ''
          ? query.parentId.trim()
          : null
      const parent = await requireFolder(user.id, rawParent)
      const all = await deps.repos.drive.listAll(user.id)
      const active = all.filter((row) => row.deletedAt === null)
      const parentId = parent?.id ?? null
      const items = active.filter((row) => row.parentId === parentId).sort(compareItems)
      const byId = new Map(active.map((row) => [row.id, row]))
      const breadcrumbs: Array<{ id: string; name: string }> = []
      const visited = new Set<string>()
      let cursor = parent
      while (cursor !== null && !visited.has(cursor.id)) {
        visited.add(cursor.id)
        breadcrumbs.unshift({ id: cursor.id, name: cursor.name })
        cursor = cursor.parentId === null ? null : byId.get(cursor.parentId) ?? null
      }
      const trashCount = all.filter(
        (row) =>
          row.deletedAt !== null &&
          (row.parentId === null ||
            all.find((candidate) => candidate.id === row.parentId)?.deletedAt === null ||
            !all.some((candidate) => candidate.id === row.parentId))
      ).length
      return reply.send({
        parent: parent === null ? null : toDriveItemView(parent),
        breadcrumbs,
        items: items.map(toDriveItemView),
        usedBytes: active
          .filter((row) => row.kind === 'file')
          .reduce((sum, row) => sum + row.size, 0),
        totalItems: active.length,
        trashCount
      })
    } catch (error) {
      return sendDriveError(request, reply, error)
    }
  })

  app.post('/api/drive/folders', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) return reply.code(401).send({ error: '未登录' })
    try {
      if (!isRecord(request.body)) {
        throw new ChatError('请求体格式不正确', 400)
      }
      const name = sanitizeItemName(request.body.name)
      const parentId = parseParentIdInput(request.body.parentId)
      const parent = await requireFolder(user.id, parentId)
      const all = await deps.repos.drive.listAll(user.id)
      const active = all.filter((row) => row.deletedAt === null)
      if (findDuplicate(active, parent?.id ?? null, name) !== undefined) {
        throw new ChatError('同一目录下已存在同名项', 409)
      }
      const row = await deps.repos.drive.create({
        ownerId: user.id,
        parentId: parent?.id ?? null,
        kind: 'folder',
        name,
        size: 0,
        mime: '',
        objectKey: null
      })
      return reply.code(201).send({ item: toDriveItemView(row) })
    } catch (error) {
      return sendDriveError(request, reply, error)
    }
  })

  const limitUpload = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (deps.rateLimit === undefined) return
    const user = request.imUser
    if (user === undefined) return
    const result = await deps.rateLimit({
      key: `drive-upload:${user.id}`,
      ...DRIVE_UPLOAD_RATE_LIMIT
    })
    if (!result.allowed) {
      await sendRateLimited(reply, result.retryAfterSeconds)
    }
  }

  app.post(
    '/api/drive/files',
    { preHandler: [auth, limitUpload] },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) return reply.code(401).send({ error: '未登录' })
      if (!request.isMultipart()) {
        return reply.code(400).send({ error: '请求体有误：必须使用 multipart/form-data 上传' })
      }
      let saved: Awaited<ReturnType<typeof request.saveRequestFiles>>
      try {
        saved = await request.saveRequestFiles({
          limits: {
            fileSize: DRIVE_MAX_FILE_BYTES,
            files: 1,
            fields: MAX_FIELDS,
            fieldSize: MAX_FIELD_BYTES,
            parts: MAX_PARTS
          }
        })
      } catch (error) {
        request.tmpUploads = []
        if (hasStatusCode(error, 413)) {
          return reply.code(413).send({ error: '文件超过 200MB 大小限制' })
        }
        if (hasStatusCode(error, 400) || hasStatusCode(error, 406)) {
          return reply.code(400).send({ error: '上传请求格式有误' })
        }
        const message = error instanceof Error ? error.message : ''
        if (/multipart|Unexpected end/i.test(message)) {
          return reply.code(400).send({ error: '上传请求格式有误' })
        }
        return sendDriveError(request, reply, error)
      }
      const tempFiles = request.tmpUploads ?? []
      request.tmpUploads = []
      let uploadedKey: string | null = null
      try {
        const file = saved.files.find((row) => row.fieldname === 'file')
        if (file === undefined) {
          throw new ChatError('请求体有误：缺少 file 字段', 400)
        }
        const values = saved.values as Record<string, unknown>
        assertNoTruncatedFields(values)
        const rawParent = readField(values, 'parentId')
        const parentId = parseParentIdInput(rawParent === '' ? null : rawParent)
        const parent = await requireFolder(user.id, parentId)
        const name = sanitizeItemName(
          file.filename === '' ? '未命名文件' : file.filename
        )
        const { size } = await stat(file.filepath)
        if (size > DRIVE_MAX_FILE_BYTES) {
          throw new ChatError('文件超过 200MB 大小限制', 413)
        }
        const all = await deps.repos.drive.listAll(user.id)
        const active = all.filter((row) => row.deletedAt === null)
        if (findDuplicate(active, parent?.id ?? null, name) !== undefined) {
          throw new ChatError('同一目录下已存在同名文件', 409)
        }
        const mime = normalizeUploadMime(
          file.mimetype === '' ? 'application/octet-stream' : file.mimetype,
          name
        )
        const objectKey = `drive/${user.id}/${randomUUID()}`
        uploadedKey = objectKey
        await deps.store.put(objectKey, createReadStream(file.filepath), {
          size,
          contentType: mime
        })
        const row = await deps.repos.drive.create({
          ownerId: user.id,
          parentId: parent?.id ?? null,
          kind: 'file',
          name,
          size,
          mime,
          objectKey
        })
        uploadedKey = null
        return reply.code(201).send({ item: toDriveItemView(row) })
      } catch (error) {
        if (uploadedKey !== null) {
          await deps.store.remove(uploadedKey).catch(() => undefined)
        }
        return sendDriveError(request, reply, error)
      } finally {
        await discardTempFiles(tempFiles)
      }
    }
  )

  app.get('/api/drive/items/:id/download', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) return reply.code(401).send({ error: '未登录' })
    try {
      const { id } = request.params as { id: string }
      const item = await requireActive(user.id, id)
      if (item.kind !== 'file') {
        throw new ChatError('文件夹不能下载', 400)
      }
      if (item.objectKey === null) {
        throw new ChatError('文件内容不存在', 404)
      }
      let stream: NodeJS.ReadableStream
      try {
        stream = await deps.store.get(item.objectKey)
        await waitForReadable(stream)
      } catch (error) {
        if (isNoSuchKey(error)) {
          throw new ChatError('文件内容不存在', 404)
        }
        throw error
      }
      return reply
        .header('Content-Type', item.mime || 'application/octet-stream')
        .header('Content-Length', String(item.size))
        .header('Content-Disposition', buildContentDisposition('file', item.name))
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, no-store')
        .send(stream)
    } catch (error) {
      return sendDriveError(request, reply, error)
    }
  })

  app.patch('/api/drive/items/:id', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) return reply.code(401).send({ error: '未登录' })
    try {
      const { id } = request.params as { id: string }
      const item = await requireActive(user.id, id)
      if (!isRecord(request.body)) {
        throw new ChatError('请求体格式不正确', 400)
      }
      const body = request.body
      const hasName = Object.prototype.hasOwnProperty.call(body, 'name')
      const hasParent = Object.prototype.hasOwnProperty.call(body, 'parentId')
      if (!hasName && !hasParent) {
        throw new ChatError('没有需要修改的内容', 400)
      }
      const all = await deps.repos.drive.listAll(user.id)
      const active = all.filter((row) => row.deletedAt === null)
      let nextName = item.name
      let nextParentId = item.parentId
      if (hasName) {
        nextName = sanitizeItemName(body.name)
      }
      if (hasParent) {
        const targetParent = parseParentIdInput(body.parentId)
        const parent = await requireFolder(user.id, targetParent)
        const deviceParent = parent?.id ?? null
        if (deviceParent !== null) {
          const subtree = new Set(collectSubtreeIds(all, item.id))
          if (subtree.has(deviceParent)) {
            throw new ChatError('不能移动到自身或子文件夹', 400)
          }
        }
        nextParentId = deviceParent
      }
      const exclude = new Set<string>([item.id])
      if (findDuplicate(active, nextParentId, nextName, exclude) !== undefined) {
        throw new ChatError('目标目录下已存在同名项', 409)
      }
      const row = await deps.repos.drive.update(item.id, {
        ...(hasName ? { name: nextName } : {}),
        ...(hasParent ? { parentId: nextParentId } : {})
      })
      if (row === null) throw new ChatError('文件或文件夹不存在', 404)
      return reply.send({ item: toDriveItemView(row) })
    } catch (error) {
      return sendDriveError(request, reply, error)
    }
  })

  app.delete('/api/drive/items/:id', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) return reply.code(401).send({ error: '未登录' })
    try {
      const { id } = request.params as { id: string }
      const item = await requireActive(user.id, id)
      const all = await deps.repos.drive.listAll(user.id)
      const ids = collectSubtreeIds(all, item.id)
      const deleted = await deps.repos.drive.softDeleteMany(ids, new Date())
      return reply.send({ deleted })
    } catch (error) {
      return sendDriveError(request, reply, error)
    }
  })

  app.get('/api/drive/trash', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) return reply.code(401).send({ error: '未登录' })
    try {
      const all = await deps.repos.drive.listAll(user.id)
      const byId = new Map(all.map((row) => [row.id, row]))
      const deleted = all.filter((row) => row.deletedAt !== null)
      const roots = deleted
        .filter((row) => {
          if (row.parentId === null) return true
          const parent = byId.get(row.parentId)
          return parent === undefined || parent.deletedAt === null
        })
        .sort(
          (a, b) =>
            (b.deletedAt?.getTime() ?? 0) - (a.deletedAt?.getTime() ?? 0) ||
            a.id.localeCompare(b.id)
        )
      return reply.send({ items: roots.map(toDriveItemView) })
    } catch (error) {
      return sendDriveError(request, reply, error)
    }
  })

  app.post('/api/drive/items/:id/restore', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) return reply.code(401).send({ error: '未登录' })
    try {
      const { id } = request.params as { id: string }
      const item = await deps.repos.drive.findById(id)
      if (item === null || item.ownerId !== user.id) {
        throw new ChatError('文件或文件夹不存在', 404)
      }
      if (item.deletedAt === null) {
        throw new ChatError('该条目不在回收站', 400)
      }
      const all = await deps.repos.drive.listAll(user.id)
      const subtreeIds = collectSubtreeIds(all, item.id)
      const subtreeSet = new Set(subtreeIds)
      const byId = new Map(all.map((row) => [row.id, row]))
      const active = all.filter((row) => row.deletedAt === null)
      let targetParentId = item.parentId
      if (targetParentId !== null) {
        const parent = byId.get(targetParentId)
        if (parent === undefined || parent.deletedAt !== null) {
          targetParentId = null
        }
      }
      const restoredName = uniqueName(active, targetParentId, item.name, subtreeSet)
      const patch: { name?: string; parentId?: string | null } = {}
      if (restoredName !== item.name) patch.name = restoredName
      if (targetParentId !== item.parentId) patch.parentId = targetParentId
      if (Object.keys(patch).length > 0) {
        await deps.repos.drive.update(item.id, patch)
      }
      await deps.repos.drive.restoreMany(subtreeIds)
      const row = await deps.repos.drive.findById(item.id)
      if (row === null) throw new ChatError('文件或文件夹不存在', 404)
      return reply.send({ item: toDriveItemView(row) })
    } catch (error) {
      return sendDriveError(request, reply, error)
    }
  })

  app.delete('/api/drive/items/:id/purge', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) return reply.code(401).send({ error: '未登录' })
    try {
      const { id } = request.params as { id: string }
      const item = await deps.repos.drive.findById(id)
      if (item === null || item.ownerId !== user.id) {
        throw new ChatError('文件或文件夹不存在', 404)
      }
      const all = await deps.repos.drive.listAll(user.id)
      const ids = collectSubtreeIds(all, item.id)
      const keys = all
        .filter((row) => ids.includes(row.id) && row.objectKey !== null)
        .map((row) => row.objectKey as string)
      for (const key of keys) {
        await deps.store.remove(key).catch((error: unknown) => {
          request.log.warn({ err: error, key }, '云盘对象清理失败，已继续删除记录')
        })
      }
      const purged = await deps.repos.drive.deleteMany(ids)
      return reply.send({ purged })
    } catch (error) {
      return sendDriveError(request, reply, error)
    }
  })
}

/** 云盘插件：对象存储复用核心注入的 ObjectStore，上传限流复用进程限流器。 */
export const drivePlugin: ImPlugin = {
  id: 'drive',
  name: '云盘',
  description: '个人云盘：文件夹、文件上传下载、移动重命名与回收站',
  register(app, ctx) {
    registerDriveRoutes(app, {
      repos: ctx.repos,
      store: ctx.objectStore,
      ...(ctx.rateLimit === undefined ? {} : { rateLimit: ctx.rateLimit })
    })
  }
}
