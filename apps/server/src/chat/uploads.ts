import { randomUUID } from 'node:crypto'
import type { Repos, UploadRow } from '../repos/types.ts'
import type { ObjectStore } from '../storage/s3.ts'
import { createObjectKey } from '../storage/s3.ts'
import { MAX_FILE_BYTES } from './attachments.ts'
import { ChatError } from './errors.ts'

export const PART_SIZE = 8 * 1024 * 1024
export const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000
export const MAX_PENDING_UPLOADS_PER_USER = 10
export const MAX_PENDING_BYTES_PER_USER = 10 * 1024 * 1024 * 1024
export const UPLOAD_INIT_RATE_LIMIT = { limit: 10, windowMs: 60_000 } as const
export const FINISHED_UPLOAD_RETENTION_MS = 24 * 60 * 60 * 1000

export interface UploadDeps {
  repos: Pick<Repos, 'uploads' | 'attachments'>
  store: ObjectStore
  now?: () => Date
}

function nowOf(deps: UploadDeps): Date {
  return deps.now?.() ?? new Date()
}

function requireMultipart(store: ObjectStore): void {
  if (
    store.createMultipart === undefined ||
    store.uploadPart === undefined ||
    store.listParts === undefined ||
    store.completeMultipart === undefined ||
    store.abortMultipart === undefined
  ) {
    throw new ChatError('对象存储不支持分片上传', 500)
  }
}

export function partsTotalOf(size: number, partSize: number = PART_SIZE): number {
  if (!Number.isFinite(size) || size <= 0) return 0
  return Math.ceil(size / partSize)
}

export function expectedPartSize(
  row: Pick<UploadRow, 'size' | 'partSize' | 'status'>,
  partNumber: number
): number {
  const total = partsTotalOf(row.size, row.partSize)
  if (partNumber < 1 || partNumber > total) return 0
  if (partNumber < total) return row.partSize
  return row.size - (total - 1) * row.partSize
}

export class UploadIncompleteError extends ChatError {
  readonly missingParts: number[]

  constructor(missingParts: number[]) {
    super('仍有分片未上传完成', 409)
    this.name = 'UploadIncompleteError'
    this.missingParts = missingParts
  }
}

export async function createUploadSession(
  deps: UploadDeps,
  input: {
    uploaderId: string
    name: string
    mime: string
    size: number
  }
): Promise<UploadRow> {
  requireMultipart(deps.store)
  if (!Number.isInteger(input.size) || input.size <= 0) {
    throw new ChatError('文件内容为空', 400)
  }
  if (input.size > MAX_FILE_BYTES) {
    throw new ChatError('文件过大：file 类型不能超过 1024MB', 413)
  }
  const usage = await deps.repos.uploads.pendingUsage(input.uploaderId)
  if (usage.count >= MAX_PENDING_UPLOADS_PER_USER) {
    throw new ChatError('待上传文件过多，请先完成或取消已有上传', 429)
  }
  if (usage.bytes + input.size > MAX_PENDING_BYTES_PER_USER) {
    throw new ChatError('待上传文件总大小超出限制', 413)
  }
  const objectKey = createObjectKey(nowOf(deps))
  const createMultipart = deps.store.createMultipart
  if (createMultipart === undefined) throw new ChatError('对象存储不支持分片上传', 500)
  const { uploadId: s3UploadId } = await createMultipart(objectKey, input.mime)
  const expiresAt = new Date(nowOf(deps).getTime() + UPLOAD_TTL_MS)
  return deps.repos.uploads.create({
    id: randomUUID(),
    uploaderId: input.uploaderId,
    kind: 'file',
    name: input.name,
    mime: input.mime,
    size: input.size,
    width: null,
    height: null,
    duration: null,
    objectKey,
    s3UploadId,
    partSize: PART_SIZE,
    expiresAt
  })
}

export async function getUploadForOwner(
  repos: Pick<Repos, 'uploads'>,
  uploadId: string,
  userId: string
): Promise<UploadRow> {
  const row = await repos.uploads.findById(uploadId)
  if (row === null || row.uploaderId !== userId) {
    throw new ChatError('上传会话不存在', 404)
  }
  return row
}

export function requirePendingUpload(row: UploadRow, now: Date): void {
  if (row.status !== 'pending') {
    throw new ChatError('上传会话已结束', 409)
  }
  if (row.expiresAt.getTime() <= now.getTime()) {
    throw new ChatError('上传会话已过期，请重新上传', 410)
  }
}

export async function listUploadedParts(
  store: ObjectStore,
  row: UploadRow
): Promise<Array<{ partNumber: number; size: number; etag: string }>> {
  requireMultipart(store)
  const listParts = store.listParts
  if (listParts === undefined) throw new ChatError('对象存储不支持分片上传', 500)
  const total = partsTotalOf(row.size, row.partSize)
  const parts = await listParts(row.objectKey, row.s3UploadId)
  return parts
    .filter((part) => part.partNumber >= 1 && part.partNumber <= total)
    .sort((x, y) => x.partNumber - y.partNumber)
}

export async function uploadPartForOwner(
  deps: UploadDeps,
  input: { uploadId: string; userId: string; partNumber: number; body: Buffer }
): Promise<{ partNumber: number; etag: string }> {
  const row = await getUploadForOwner(deps.repos, input.uploadId, input.userId)
  requirePendingUpload(row, nowOf(deps))
  requireMultipart(deps.store)
  const total = partsTotalOf(row.size, row.partSize)
  if (!Number.isInteger(input.partNumber) || input.partNumber < 1 || input.partNumber > total) {
    throw new ChatError('分片序号不正确', 400)
  }
  const expected = expectedPartSize(row, input.partNumber)
  if (input.body.length !== expected) {
    throw new ChatError('分片大小不正确', 400)
  }
  const uploadPart = deps.store.uploadPart
  if (uploadPart === undefined) throw new ChatError('对象存储不支持分片上传', 500)
  const result = await uploadPart(
    row.objectKey,
    row.s3UploadId,
    input.partNumber,
    input.body,
    input.body.length
  )
  return { partNumber: input.partNumber, etag: result.etag }
}

export async function completeUploadForOwner(
  deps: UploadDeps,
  input: { uploadId: string; userId: string }
): Promise<{ attachmentId: string }> {
  const row = await getUploadForOwner(deps.repos, input.uploadId, input.userId)
  requirePendingUpload(row, nowOf(deps))
  requireMultipart(deps.store)
  const total = partsTotalOf(row.size, row.partSize)
  const parts = await listUploadedParts(deps.store, row)
  const byNumber = new Map(parts.map((part) => [part.partNumber, part]))
  const missingParts: number[] = []
  for (let partNumber = 1; partNumber <= total; partNumber += 1) {
    const part = byNumber.get(partNumber)
    if (part === undefined || part.size !== expectedPartSize(row, partNumber)) {
      missingParts.push(partNumber)
    }
  }
  if (missingParts.length > 0) {
    throw new UploadIncompleteError(missingParts)
  }
  const completeMultipart = deps.store.completeMultipart
  if (completeMultipart === undefined) throw new ChatError('对象存储不支持分片上传', 500)
  const claimed = await deps.repos.uploads.claimForCompletion(row.id)
  if (claimed === null) {
    const latest = await deps.repos.uploads.findById(row.id)
    if (latest?.status === 'completed' && latest.attachmentId !== null) {
      return { attachmentId: latest.attachmentId }
    }
    throw new ChatError('上传会话正在完成，请稍后重试', 409)
  }
  const ordered = Array.from({ length: total }, (_, index) => {
    const part = byNumber.get(index + 1)
    return { partNumber: index + 1, etag: part?.etag ?? '' }
  })
  try {
    await completeMultipart(row.objectKey, row.s3UploadId, ordered)
  } catch (error) {
    await deps.repos.uploads.updateStatus(row.id, { status: 'pending' }).catch(() => undefined)
    throw error
  }
  let attachment
  try {
    attachment = await deps.repos.attachments.create({
      messageId: null,
      uploaderId: row.uploaderId,
      kind: row.kind,
      objectKey: row.objectKey,
      name: row.name,
      size: row.size,
      mime: row.mime,
      width: row.width,
      height: row.height,
      duration: row.duration
    })
  } catch (error) {
    await deps.store.remove(row.objectKey).catch(() => undefined)
    await deps.repos.uploads.updateStatus(row.id, { status: 'aborted' }).catch(() => undefined)
    throw error
  }
  const saved = await deps.repos.uploads.updateStatus(row.id, {
    status: 'completed',
    attachmentId: attachment.id
  })
  if (saved === null) {
    await deps.repos.attachments.deleteUnbound(attachment.id).catch(() => undefined)
    throw new ChatError('上传完成状态保存失败，请重新上传', 500)
  }
  return { attachmentId: attachment.id }
}

export async function abortUploadForOwner(
  deps: UploadDeps,
  input: { uploadId: string; userId: string }
): Promise<void> {
  const row = await getUploadForOwner(deps.repos, input.uploadId, input.userId)
  if (row.status !== 'pending') return
  const abortMultipart = deps.store.abortMultipart
  if (abortMultipart !== undefined) {
    try {
      await abortMultipart(row.objectKey, row.s3UploadId)
    } catch {
      // 中止失败不影响本地会话结束；过期清理会再次尝试
    }
  }
  await deps.repos.uploads.updateStatus(row.id, { status: 'aborted' })
}

export async function cleanupExpiredUploads(
  deps: UploadDeps,
  options: { now?: Date } = {}
): Promise<{ aborted: number; purged: number; failed: number }> {
  const now = options.now ?? nowOf(deps)
  const expired = await deps.repos.uploads.listExpiredPending(now)
  let aborted = 0
  let failed = 0
  for (const row of expired) {
    try {
      if (deps.store.abortMultipart !== undefined) {
        await deps.store.abortMultipart(row.objectKey, row.s3UploadId)
      }
      await deps.repos.uploads.updateStatus(row.id, { status: 'aborted' })
      aborted += 1
    } catch {
      failed += 1
    }
  }
  const cutoff = new Date(now.getTime() - FINISHED_UPLOAD_RETENTION_MS)
  const finished = await deps.repos.uploads.listFinishedBefore(cutoff)
  let purged = 0
  for (const row of finished) {
    try {
      await deps.repos.uploads.deleteById(row.id)
      purged += 1
    } catch {
      failed += 1
    }
  }
  return { aborted, purged, failed }
}
