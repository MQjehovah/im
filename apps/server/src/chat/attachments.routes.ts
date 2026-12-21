import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { rm, stat } from 'node:fs/promises'
import { recordAudit, requestIp, type AuditLogger } from '../audit.ts'
import { requireSession } from '../auth/session.ts'
import { sendRateLimited, type RateLimit } from '../lib/ratelimit.ts'
import type { Repos } from '../repos/types.ts'
import type { ObjectStore } from '../storage/s3.ts'
import { ChatError } from './errors.ts'
import {
  ATTACHMENT_NOT_FOUND,
  MAX_DIMENSION,
  MAX_DURATION_SECONDS,
  MAX_FIELD_BYTES,
  LEGACY_SINGLE_UPLOAD_MAX_BYTES,
  MAX_UPLOAD_FIELDS,
  MAX_UPLOAD_PARTS,
  assertFieldsMatchKind,
  assertMimeMatchesKind,
  buildContentDisposition,
  limitForKind,
  loadDownloadableAttachment,
  parseKind,
  parseOptionalNonNegativeInt,
  saveAttachment,
  sendAttachmentError
} from './attachments.ts'
import { normalizeUploadMime, parseRangeHeader, resolvePreviewMime } from './preview.ts'

/** 附件路由依赖：仓储 + 对象存储（测试注入假实现，绝不连云） */
export interface AttachmentRouteDeps {
  repos: Repos
  store: ObjectStore
  /** 上传限流（10 次 / 分钟 / 用户）；未注入时不限流 */
  rateLimit?: RateLimit
  /** 审计（附件下载：设计文档 §6.4 明确要求「谁下载了哪个文件」）；未注入时不记 */
  audit?: AuditLogger
}

/** 上传限流参数：单用户每分钟最多 10 次（一次请求只能传一个文件，10 次已足够日常使用） */
export const UPLOAD_RATE_LIMIT = { limit: 10, windowMs: 60 * 1000 } as const

/**
 * 从 multipart 的字段表里取字符串。
 * @fastify/multipart 把非文件字段包成 `{ type: 'field', value }`，
 * 同名多值会变成数组；这里只认真正被解析出来的字段，不接受伪造对象。
 */
function readField(values: Record<string, unknown>, name: string): string | undefined {
  const entry = values[name]
  const first = Array.isArray(entry) ? (entry[0] as unknown) : entry
  if (first === null || typeof first !== 'object') return undefined
  const record = first as { type?: unknown; value?: unknown }
  if (record.type !== 'field') return undefined
  if (typeof record.value === 'string') return record.value
  return record.value === undefined ? undefined : String(record.value)
}

/** 上传/解析阶段的错误是否带有指定状态码（@fastify/error 构造的错误都带 statusCode） */
function hasStatusCode(error: unknown, status: number): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { statusCode?: unknown }).statusCode === status
  )
}

/**
 * 字段被 busboy 按 `limits.fieldSize` / `fieldNameSize` 截断时必须拒绝。
 * 截断不报错、只是悄悄把值改短，不检查的话 `kind=` 之类会被当成合法值继续往下走。
 */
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

/**
 * 删除 multipart 落下的临时文件。
 *
 * 先把 `request.tmpUploads` 摘成空数组再自己删：插件的 onResponse 钩子也会清理这个列表，
 * 两处并发删同一批文件在 Windows 上会出现 EPERM/ENOENT；更糟的是插件清理循环会实时读
 * `this.tmpUploads.length`，列表被置成 null 时会直接抛 TypeError。
 * 空数组既能阻止插件再删，又不会让它的循环读到 null。
 */
async function discardTempFiles(paths: string[]): Promise<void> {
  for (const filepath of paths) {
    // force 忽略 ENOENT；maxRetries 覆盖 Windows 上句柄刚关闭时的瞬时 EPERM/EBUSY
    await rm(filepath, { force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined)
  }
}

/** minio 的对象不存在错误：既可能在 get 的 promise 上抛，也可能在流的 error 事件里出现 */
function isNoSuchKey(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const record = error as { code?: unknown; name?: unknown }
  return (
    record.code === 'NoSuchKey' ||
    record.code === 'NotFound' ||
    record.name === 'NoSuchKey'
  )
}

/**
 * 等对象流真正可读（或直接报错）之后再写响应头。
 *
 * minio 的 `getObject` 先返回流，NoSuchKey 这类错误要到真正开始读取时才抛出；
 * 一旦先把 200 与响应头发出去，就再也没法改成 404 了。
 * 因此这里在写头之前等第一块数据，把「对象不存在」稳定地映射成 404。
 */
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

/**
 * 注册附件接口（全部要求登录）：
 * - POST /api/attachments        multipart 上传（字段 file，附 kind 与可选 width/height/duration）
 * - GET  /api/attachments/:id    下载/预览，先按会话成员校验，再流式转发对象内容
 *
 * 上传的 multipart 用磁盘模式落临时文件：既能拿到精确字节数交给 minio，
 * 又不会把 50MB 整个读进内存；临时文件在响应前由本路由主动删除（见 discardTempFiles）。
 */
export function registerAttachmentRoutes(
  app: FastifyInstance,
  deps: AttachmentRouteDeps
): void {
  const auth = requireSession(deps.repos)

  /**
   * 上传限流 preHandler，排在 auth 之后（按 userId 计数）。
   * 限流放在 multipart 解析之前：超限的请求连临时文件都不该落盘，
   * 否则刷接口的人可以用「被拒的上传」把磁盘写满。
   */
  const limitUpload = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (deps.rateLimit === undefined) return
    const user = request.imUser
    if (user === undefined) return

    const result = await deps.rateLimit({ key: `upload:${user.id}`, ...UPLOAD_RATE_LIMIT })
    if (!result.allowed) {
      await sendRateLimited(reply, result.retryAfterSeconds)
    }
  }

  // 总字节与字段数量由 busboy 的 fileSize / fields / fieldSize / parts 约束。
  // Fastify 的 bodyLimit 只对 JSON/text 走 rawBody 的解析器生效，multipart 走自定义
  // function 解析器，这里配 bodyLimit 是死配置——所以干脆不配，限制只写在 limits 里。
  app.post('/api/attachments', { preHandler: [auth, limitUpload] }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }
    if (!request.isMultipart()) {
      return reply.code(400).send({ error: '请求体有误：必须使用 multipart/form-data 上传' })
    }

    let saved: Awaited<ReturnType<typeof request.saveRequestFiles>>
    try {
      saved = await request.saveRequestFiles({
        // 文件 50MB；一次只允许 1 个文件；字段最多 4 个、单个字段值 8KB、part 总数 8。
        // busboy 的 fields/fieldSize 默认是 Infinity/1MB，不显式收紧就等于给
        // 「几万个字段」或「单字段塞大段文本」留了一条约 1GB 堆内存的 DoS 路径。
        limits: {
          fileSize: LEGACY_SINGLE_UPLOAD_MAX_BYTES,
          files: 1,
          fields: MAX_UPLOAD_FIELDS,
          fieldSize: MAX_FIELD_BYTES,
          parts: MAX_UPLOAD_PARTS
        }
      })
    } catch (error) {
      // saveRequestFiles 自己在失败分支里已经删过临时文件；把列表清空，
      // 避免响应结束时插件对同一批（已不存在的）路径再删一次
      request.tmpUploads = []
      if (hasStatusCode(error, 413)) {
        return reply.code(413).send({
          error: '上传内容超出限制：单文件最大 50MB（图片/语音与旧客户端）；大文件请使用新版客户端分片上传'
        })
      }
      if (hasStatusCode(error, 400) || hasStatusCode(error, 406)) {
        return reply.code(400).send({ error: '上传请求格式有误' })
      }
      return sendAttachmentError(request, reply, error)
    }

    // 立刻把临时文件列表从 request 上摘下来：响应结束时的插件清理钩子只看到空数组，
    // 由本路由在 finally 里统一删除（见 discardTempFiles 的注释）
    const tempFiles = request.tmpUploads ?? []
    request.tmpUploads = []

    try {
      const file = saved.files.find((row) => row.fieldname === 'file')
      if (file === undefined) {
        return reply.code(400).send({ error: '请求体有误：缺少 file 字段' })
      }

      const values = saved.values as Record<string, unknown>
      assertNoTruncatedFields(values)

      const kind = parseKind(readField(values, 'kind'))
      const width = parseOptionalNonNegativeInt(readField(values, 'width'), 'width', MAX_DIMENSION)
      const height = parseOptionalNonNegativeInt(
        readField(values, 'height'),
        'height',
        MAX_DIMENSION
      )
      const duration = parseOptionalNonNegativeInt(
        readField(values, 'duration'),
        'duration',
        MAX_DURATION_SECONDS
      )
      assertFieldsMatchKind(kind, { width, height, duration })

      // MIME 以服务端实际收到的为准；空/octet-stream 且扩展名命中安全映射时补全（便于预览）
      const mime = normalizeUploadMime(
        file.mimetype === '' ? 'application/octet-stream' : file.mimetype,
        file.filename
      )
      assertMimeMatchesKind(kind, mime)

      // 精确字节数来自落盘后的 stat：minio 的 putObject 需要它来决定分片方式
      const { size } = await stat(file.filepath)
      const limit = limitForKind(kind)
      if (size > limit) {
        const megabytes = Math.floor(limit / (1024 * 1024))
        throw new ChatError(`文件过大：${kind} 类型不能超过 ${megabytes}MB`, 413)
      }

      const attachment = await saveAttachment(deps, {
        uploaderId: user.id,
        kind,
        // 文件名原样保存（只用于展示/下载头），不 trim、不做任何规范化
        name: file.filename === '' ? 'attachment' : file.filename,
        mime,
        filePath: file.filepath,
        size,
        width,
        height,
        duration
      })

      return reply.send({ attachmentId: attachment.id })
    } catch (error) {
      return sendAttachmentError(request, reply, error)
    } finally {
      // 对象内容已经流式写进对象存储，临时文件可以立即删除
      await discardTempFiles(tempFiles)
    }
  })

  app.get('/api/attachments/:id', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    const { id } = request.params as { id: string }
    if (id === '') {
      return reply.code(404).send({ error: ATTACHMENT_NOT_FOUND })
    }

    let attachment
    try {
      attachment = await loadDownloadableAttachment(deps, id, user.id)
    } catch (error) {
      return sendAttachmentError(request, reply, error)
    }

    // Range 解析先于打开流：非法范围直接 416，不产生对象存储请求
    const rangeHeader = typeof request.headers.range === 'string' ? request.headers.range : undefined
    const range = parseRangeHeader(rangeHeader, attachment.size)
    if (range.kind === 'invalid') {
      return reply
        .code(416)
        .header('Content-Range', `bytes */${attachment.size}`)
        .header('Accept-Ranges', 'bytes')
        .send({ error: '请求范围不合法' })
    }

    let stream: NodeJS.ReadableStream
    try {
      if (range.kind === 'range') {
        if (deps.store.getRange === undefined) {
          request.log.error('对象存储未实现 Range 读取')
          return reply.code(500).send({ error: '服务器内部错误，请稍后重试' })
        }
        stream = await deps.store.getRange(attachment.objectKey, range.start, range.end)
      } else {
        stream = await deps.store.get(attachment.objectKey)
      }
    } catch (error) {
      if (isNoSuchKey(error)) {
        return reply.code(404).send({ error: ATTACHMENT_NOT_FOUND })
      }
      request.log.error({ err: error }, '附件下载失败')
      return reply.code(500).send({ error: '服务器内部错误，请稍后重试' })
    }

    // 流一旦打开，就只能靠销毁来释放底层连接：
    // - 读取出错：记日志并 destroy，避免错误事件变成未捕获异常
    // - 客户端中途断开（reply.raw 'close'）：同样 destroy，避免 MinIO 连接悬着没人回收
    const destroy = (): void => {
      const target = stream as { destroy?: () => void }
      target.destroy?.()
    }
    // 必须在等首块数据之前就注册：这段窗口里客户端断开同样会漏掉 destroy
    reply.raw.once('close', destroy)

    try {
      // NoSuchKey 通常只在真正读取时才以流的 error 事件出现；先等首块数据，
      // 才能保证 404 写在响应头之前，而不是先发 200 再中断
      await waitForReadable(stream)
    } catch (error) {
      destroy()
      if (isNoSuchKey(error)) {
        return reply.code(404).send({ error: ATTACHMENT_NOT_FOUND })
      }
      request.log.error({ err: error }, '附件下载失败')
      return reply.code(500).send({ error: '服务器内部错误，请稍后重试' })
    }

    stream.on('error', (error) => {
      request.log.warn({ err: error }, '附件下载流出错，已中断连接')
      destroy()
    })

    // 下载留痕（设计文档 §6.4）：谁、什么时候、下载了哪个文件。
    // 只记文件元数据，不记内容；记录失败不影响下载（recordAudit 内部已吞异常）
    await recordAudit(
      deps.audit,
      {
        actorId: user.id,
        action: 'attachment.download',
        targetType: 'attachment',
        targetId: attachment.id,
        detail: {
          name: attachment.name,
          size: attachment.size,
          mime: attachment.mime,
          kind: attachment.kind
        },
        ip: requestIp(request)
      },
      (error) => request.log.warn({ err: error }, '审计日志写入失败（attachment.download）')
    )

    // ?preview=1 仅对安全预览 MIME 内联；默认图片/语音 inline，文件 attachment；SVG 永远 attachment
    const previewRequested =
      typeof (request.query as { preview?: unknown }).preview === 'string' &&
      (request.query as { preview?: string }).preview === '1'
    const previewMime = previewRequested
      ? resolvePreviewMime(attachment.mime, attachment.name)
      : null
    const isSvg =
      attachment.mime.toLowerCase().startsWith('image/svg') ||
      attachment.name.toLowerCase().endsWith('.svg')
    // preview=1 未命中安全白名单时一律按附件下载（不再沿用 image/voice 的 inline 默认值）
    const defaultDisposition: 'inline' | 'attachment' = previewRequested
      ? 'attachment'
      : attachment.kind === 'file'
        ? 'attachment'
        : 'inline'
    const disposition: 'inline' | 'attachment' = isSvg
      ? 'attachment'
      : previewMime !== null
        ? 'inline'
        : defaultDisposition
    const contentType = previewMime ?? attachment.mime
    const contentLength =
      range.kind === 'range' ? range.end - range.start + 1 : attachment.size

    reply
      .code(range.kind === 'range' ? 206 : 200)
      .header('Content-Type', contentType)
      .header('Content-Length', contentLength)
      .header('Accept-Ranges', 'bytes')
      .header('Content-Disposition', buildContentDisposition(attachment.kind, attachment.name, disposition))
      // nosniff 进一步阻止浏览器按内容猜类型执行
      .header('X-Content-Type-Options', 'nosniff')
      // 内容按会话权限授权，绝不能被共享缓存（CDN/代理）留下
      .header('Cache-Control', 'private, no-store')
    if (range.kind === 'range') {
      reply.header('Content-Range', `bytes ${range.start}-${range.end}/${attachment.size}`)
    }
    return reply.send(stream)
  })
}
