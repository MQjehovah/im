import { z } from 'zod'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { requireSession } from '../auth/session.ts'
import { sendRateLimited, type RateLimit } from '../lib/ratelimit.ts'
import type { ObjectStore } from '../storage/s3.ts'
import type { Repos } from '../repos/types.ts'
import { assertMimeMatchesKind } from './attachments.ts'
import { ChatError } from './errors.ts'
import { normalizeUploadMime } from './preview.ts'
import {
  PART_SIZE,
  UPLOAD_INIT_RATE_LIMIT,
  UploadIncompleteError,
  abortUploadForOwner,
  completeUploadForOwner,
  createUploadSession,
  getUploadForOwner,
  listUploadedParts,
  partsTotalOf,
  requirePendingUpload,
  uploadPartForOwner,
  type UploadDeps
} from './uploads.ts'

const initBodySchema = z.object({
  kind: z.literal('file'),
  name: z.string().min(1),
  size: z.number().int().positive(),
  mime: z.string().max(200).optional()
})

function sendUploadError(request: FastifyRequest, reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof UploadIncompleteError) {
    return reply.code(error.status).send({ error: error.message, missingParts: error.missingParts })
  }
  if (error instanceof ChatError) {
    return reply.code(error.status).send({ error: error.message })
  }
  request.log.error({ err: error }, '分片上传接口处理失败')
  return reply.code(500).send({ error: '服务器内部错误，请稍后重试' })
}

function parsePartNumber(raw: unknown): number | null {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null
  return parsed
}

export function registerUploadRoutes(
  app: FastifyInstance,
  deps: { repos: Repos; store: ObjectStore; rateLimit?: RateLimit }
): void {
  const auth = requireSession(deps.repos)
  const uploadDeps: UploadDeps = { repos: deps.repos, store: deps.store }

  if (!app.hasContentTypeParser('application/octet-stream')) {
    app.addContentTypeParser(
      'application/octet-stream',
      { parseAs: 'buffer', bodyLimit: PART_SIZE + 1024 },
      (_request, body, done) => {
        done(null, body)
      }
    )
  }

  const limitInit = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (deps.rateLimit === undefined) return
    const user = request.imUser
    if (user === undefined) return
    const result = await deps.rateLimit({
      key: `upload-init:${user.id}`,
      ...UPLOAD_INIT_RATE_LIMIT
    })
    if (!result.allowed) {
      await sendRateLimited(reply, result.retryAfterSeconds)
    }
  }

  /** 初始化分片上传会话 */
  app.post(
    '/api/uploads',
    { preHandler: [auth, limitInit] },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) return reply.code(401).send({ error: '未登录' })
      const parsed = initBodySchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.code(400).send({
          error: '请求体有误：kind 必须是 file，name 不能为空，size 必须是正整数'
        })
      }
      try {
        const name = parsed.data.name
        const mime = normalizeUploadMime(parsed.data.mime ?? '', name)
        assertMimeMatchesKind('file', mime)
        const row = await createUploadSession(uploadDeps, {
          uploaderId: user.id,
          name,
          mime,
          size: parsed.data.size
        })
        const partsTotal = partsTotalOf(row.size, row.partSize)
        return reply.code(201).send({
          uploadId: row.id,
          partSize: row.partSize,
          partsTotal,
          expiresAt: row.expiresAt.toISOString()
        })
      } catch (error) {
        return sendUploadError(request, reply, error)
      }
    }
  )

  /** 查询上传会话状态与已上传分片（用于断点续传） */
  app.get('/api/uploads/:uploadId', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) return reply.code(401).send({ error: '未登录' })
    const { uploadId } = request.params as { uploadId: string }
    try {
      const row = await getUploadForOwner(deps.repos, uploadId, user.id)
      const now = new Date()
      if (
        (row.status === 'pending' || row.status === 'completing') &&
        row.expiresAt.getTime() <= now.getTime()
      ) {
        return reply.code(410).send({ error: '上传会话已过期，请重新上传' })
      }
      const active = row.status === 'pending' || row.status === 'completing'
      const parts = active ? await listUploadedParts(deps.store, row) : []
      return reply.send({
        uploadId: row.id,
        status: row.status === 'completing' ? 'pending' : row.status,
        partSize: row.partSize,
        partsTotal: partsTotalOf(row.size, row.partSize),
        size: row.size,
        uploadedParts: parts.map((part) => ({ partNumber: part.partNumber, size: part.size })),
        ...(row.attachmentId === null ? {} : { attachmentId: row.attachmentId })
      })
    } catch (error) {
      return sendUploadError(request, reply, error)
    }
  })

  /** 上传单个分片：请求体为原始二进制，长度必须精确等于期望分片大小 */
  app.put(
    '/api/uploads/:uploadId/parts/:partNumber',
    { preHandler: auth, bodyLimit: PART_SIZE + 1024 },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) return reply.code(401).send({ error: '未登录' })
      const { uploadId, partNumber: rawPartNumber } = request.params as {
        uploadId: string
        partNumber: string
      }
      const partNumber = parsePartNumber(rawPartNumber)
      if (partNumber === null) {
        return reply.code(400).send({ error: '分片序号不正确' })
      }
      if (!Buffer.isBuffer(request.body)) {
        return reply.code(400).send({ error: '分片内容格式有误：需要 application/octet-stream' })
      }
      try {
        const result = await uploadPartForOwner(uploadDeps, {
          uploadId,
          userId: user.id,
          partNumber,
          body: request.body
        })
        return reply.send(result)
      } catch (error) {
        return sendUploadError(request, reply, error)
      }
    }
  )

  /** 合并分片并创建 Attachment；缺片时 409 返回 missingParts */
  app.post('/api/uploads/:uploadId/complete', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) return reply.code(401).send({ error: '未登录' })
    const { uploadId } = request.params as { uploadId: string }
    try {
      return reply.send(await completeUploadForOwner(uploadDeps, { uploadId, userId: user.id }))
    } catch (error) {
      return sendUploadError(request, reply, error)
    }
  })

  /** 取消上传：尽力中止 S3 multipart 并结束会话（幂等） */
  app.delete('/api/uploads/:uploadId', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) return reply.code(401).send({ error: '未登录' })
    const { uploadId } = request.params as { uploadId: string }
    try {
      await abortUploadForOwner(uploadDeps, { uploadId, userId: user.id })
      return reply.send({ ok: true })
    } catch (error) {
      return sendUploadError(request, reply, error)
    }
  })

  // 供测试/清理逻辑使用：确保未使用的导出被引用，同时导出 requirePendingUpload 语义
  void requirePendingUpload
}
