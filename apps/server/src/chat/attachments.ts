import { createReadStream } from 'node:fs'
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { AttachmentKind, AttachmentRow, Repos } from '../repos/types.ts'
import { createObjectKey, type ObjectStore } from '../storage/s3.ts'
import { ChatError } from './errors.ts'

/**
 * 附件上传/下载的业务规则。
 *
 * 这里不碰 HTTP：路由负责解析 multipart 与写响应头，本文件只做
 * 「限制校验 + 生成对象 key + 落对象/落库 + 下载鉴权 + 响应头编码」。
 */

/** 普通文件硬上限：1GB（分片上传与业务层限额口径） */
export const MAX_FILE_BYTES = 1024 * 1024 * 1024
/** 旧单请求上传接口（图片/语音/旧客户端）的普通文件上限：50MB */
export const LEGACY_SINGLE_UPLOAD_MAX_BYTES = 50 * 1024 * 1024
/** 图片上限：20MB（客户端会先压缩到长边 1600px，正常远小于这个值） */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024
/** 语音上限：10MB（60 秒 Opus/WebM 通常只有几百 KB） */
export const MAX_VOICE_BYTES = 10 * 1024 * 1024

/** 图片宽高的合理上界：超过它只可能是伪造/脏数据，落库会撑坏前端布局 */
export const MAX_DIMENSION = 20000
/** 语音时长的合理上界（秒）：录音端最长 60 秒，留足余量但拒绝天文数字 */
export const MAX_DURATION_SECONDS = 600

/** multipart 允许的非文件字段个数：kind + duration + width + height，正好 4 个 */
export const MAX_UPLOAD_FIELDS = 4
/** 单个字段值的上限：8KB，足够容纳 kind/数字，且防止字段体被当成大文件塞进来 */
export const MAX_FIELD_BYTES = 8 * 1024
/** 单次请求最多 8 个 part（4 个字段 + 1 个文件 + 余量），防止「无数空 part」占满内存 */
export const MAX_UPLOAD_PARTS = 8

/** 孤儿附件清理策略：24 小时还没绑定消息就视为没发出去，连同对象一起删掉 */
export const ORPHAN_ATTACHMENT_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** 附件不存在、无权访问、对象丢失都用同一文案，避免泄露「这个 id 是否存在」 */
export const ATTACHMENT_NOT_FOUND = '附件不存在'

/** 附件业务依赖：仓储 + 对象存储 */
export interface AttachmentDeps {
  repos: Repos
  store: ObjectStore
}

/** 各类型的体积上限：普通文件 50MB、图片 20MB、语音 10MB */
export function limitForKind(kind: AttachmentKind): number {
  if (kind === 'image') return MAX_IMAGE_BYTES
  if (kind === 'voice') return MAX_VOICE_BYTES
  return MAX_FILE_BYTES
}

/**
 * 解析客户端传来的 kind。
 * 只接受三个固定值；缺省或写错一律 400，绝不猜一个默认类型——
 * 猜错会让「按 kind 设置的响应头」与真实内容不一致。
 */
export function parseKind(raw: unknown): AttachmentKind {
  if (raw === 'image' || raw === 'file' || raw === 'voice') return raw
  throw new ChatError('请求体有误：kind 必须是 image、file 或 voice', 400)
}

/**
 * 解析 width/height/duration 这类可选非负整数，并限制在 `[0, max]`。
 * 只接受纯十进制数字串：`12px`、`1e3`、`-1`、`1.5` 都按非法处理，
 * 不能交给 `Number()` 悄悄转成别的值（那会让脏数据混进库并影响前端布局）。
 * 上界同样必须在这里拦：`duration=999999999` 会把界面撑坏，也说明客户端已不可信。
 */
export function parseOptionalNonNegativeInt(
  raw: unknown,
  label: string,
  max: number
): number | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new ChatError(`请求体有误：${label} 必须是 0 到 ${max} 之间的整数`, 400)
  }
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > max) {
    throw new ChatError(`请求体有误：${label} 必须是 0 到 ${max} 之间的整数`, 400)
  }
  return parsed
}

/**
 * kind 与可选字段的匹配校验：
 * - 只有 `voice` 允许 `duration`
 * - 只有 `image` 允许 `width` / `height`
 *
 * 不匹配一律 400：留着不仅无意义，还会让前端按错误的维度渲染（例如给文件显示尺寸）。
 */
export function assertFieldsMatchKind(
  kind: AttachmentKind,
  fields: { width: number | null; height: number | null; duration: number | null }
): void {
  if (kind !== 'image' && (fields.width !== null || fields.height !== null)) {
    throw new ChatError('请求体有误：只有 image 类型允许 width/height', 400)
  }
  if (kind !== 'voice' && fields.duration !== null) {
    throw new ChatError('请求体有误：只有 voice 类型允许 duration', 400)
  }
}

/**
 * kind 与 MIME 的一致性校验：
 * - image 必须 image/*
 * - voice 必须 audio/*
 * - file 不限制
 *
 * 只做「前缀」判断，不解析完整 MIME：浏览器与客户端会带 `image/png`、
 * `audio/webm;codecs=opus` 这类变体，过度校验反而误杀真实文件。
 * 真正的安全边界是下载时的 `Content-Disposition` 与 `X-Content-Type-Options`。
 */
export function assertMimeMatchesKind(kind: AttachmentKind, mime: string): void {
  const normalized = mime.toLowerCase()
  if (kind === 'image' && !normalized.startsWith('image/')) {
    throw new ChatError('kind=image 时文件类型必须是 image/*', 400)
  }
  if (kind === 'voice' && !normalized.startsWith('audio/')) {
    throw new ChatError('kind=voice 时文件类型必须是 audio/*', 400)
  }
}

export interface SaveAttachmentInput {
  uploaderId: string
  kind: AttachmentKind
  /** 原始文件名，原样保存；只用于展示与下载头，绝不参与拼对象 key */
  name: string
  mime: string
  /** 已完整落盘的临时文件；由路由用 multipart 的磁盘模式产生，本函数只读不删 */
  filePath: string
  /** 临时文件的精确字节数（fs.stat 得到），必须与实际流长度一致 */
  size: number
  width?: number | null
  height?: number | null
  duration?: number | null
}

/**
 * 写对象 + 落库。
 *
 * 顺序是「先 put 再 create」：写库失败还能用对象 key 把对象删掉；
 * 反过来先落库再 put 失败时，库里会留下一条永远取不到内容的记录，更难收拾。
 */
export async function saveAttachment(
  deps: AttachmentDeps,
  input: SaveAttachmentInput
): Promise<AttachmentRow> {
  if (input.size <= 0) {
    throw new ChatError('文件内容为空', 400)
  }
  assertMimeMatchesKind(input.kind, input.mime)

  const limit = limitForKind(input.kind)
  if (input.size > limit) {
    const megabytes = Math.floor(limit / (1024 * 1024))
    throw new ChatError(`文件过大：${input.kind} 类型不能超过 ${megabytes}MB`, 413)
  }

  // 对象 key 只由服务端生成：客户端文件名再离谱（`../`、`%00`、超长 UTF-8）也影响不到它
  const objectKey = createObjectKey()

  // put 必须传精确字节数（这里来自落盘后的 fs.stat）。
  // size 与实际流长度不符会让 minio 在分片上传/签名阶段回报底层错误（如流提前结束、
  // 分片长度校验失败），排查时很难看出真正原因是「调用方少传/多传了字节数」。
  await deps.store.put(objectKey, createReadStream(input.filePath), {
    size: input.size,
    contentType: input.mime
  })

  try {
    return await deps.repos.attachments.create({
      messageId: null,
      uploaderId: input.uploaderId,
      kind: input.kind,
      objectKey,
      name: input.name,
      size: input.size,
      mime: input.mime,
      width: input.width ?? null,
      height: input.height ?? null,
      duration: input.duration ?? null
    })
  } catch (error) {
    // 落库失败就把刚写的对象删掉：否则对象存储里会多出一个没有任何记录能定位到的垃圾
    await deps.store.remove(objectKey).catch(() => undefined)
    throw error
  }
}

/**
 * 清理孤儿附件：超过 `maxAgeMs` 且仍未绑定消息的，删掉行与（无人再引用的）对象。
 *
 * 判断顺序（**共享对象后最容易写错的地方**）：
 * 1. 先按 `objectKey` 查还有没有**别的行**引用它（`countByObjectKey`，绑定/未绑定都算）；
 * 2. 只有一条别的行都没有时才 `store.remove`——转发副本与原始附件共享同一个对象，
 *    看到一条未绑定行就删对象，会让仍在使用的转发副本下载 404；
 * 3. 最后删行（条件删除仍保证「未绑定」）。
 *
 * 为什么不是「先删行再删对象」：行删掉后就再也没法按 objectKey 找到对象，
 * 对象存储里会留下永久垃圾。反过来「对象删了但删行失败」只会在极端并发下留下
 * 一条指向不存在对象的行（下次下载 404），比误删仍被引用的对象影响小得多。
 *
 * 对象删除失败时保留行，下一轮继续重试；单条失败只记数，查询失败交给调用方记日志。
 */
export async function cleanupOrphanAttachments(
  deps: AttachmentDeps,
  opts: { maxAgeMs: number; now?: Date }
): Promise<{ removed: number; failed: number }> {
  const now = opts.now ?? new Date()
  const cutoff = new Date(now.getTime() - opts.maxAgeMs)
  const rows = await deps.repos.attachments.listOlderThanUnbound(cutoff)

  let removed = 0
  let failed = 0
  for (const row of rows) {
    try {
      // 同一 objectKey 可能被转发副本共享：还有别的行（哪怕也是未绑定）就不能删对象。
      // 那些行会在本轮或下一轮各自被处理；最后一条引用消失时才真正 remove。
      const otherRefs = await deps.repos.attachments.countByObjectKey(row.objectKey, row.id)
      if (otherRefs === 0) {
        await deps.store.remove(row.objectKey)
      }

      const deleted = await deps.repos.attachments.deleteUnbound(row.id)
      if (deleted) {
        removed += 1
      } else {
        // 列表到删除之间被绑定了：若刚才删了对象，就是必须暴露的异常；计入失败
        failed += 1
      }
    } catch {
      // 查询引用或删对象失败：保留行，下一轮凭 objectKey 重试
      failed += 1
    }
  }
  return { removed, failed }
}

/** 判断附件可见性所需的仓储；下载与「转发附件」共用同一套鉴权口径 */
export type AttachmentAccessDeps = Pick<Repos, 'attachments' | 'messages' | 'conversations'>

/**
 * 附件可见性：拿到 attachmentId 不等于能看。
 * - 未绑定消息（刚上传）：只允许上传者本人
 * - 已绑定消息：必须是该消息所属会话的成员
 *
 * 任何不通过都抛 404（不是 403）：403 等于告诉攻击者「这个 id 真实存在」。
 *
 * 下载与「转发附件」都走这里：转发者必须是原消息的会话成员，否则 404；
 * 两处共用同一函数，避免一处放宽后另一处被顺手绕过。
 */
export async function loadVisibleAttachment(
  deps: AttachmentAccessDeps,
  attachmentId: string,
  userId: string
): Promise<AttachmentRow> {
  const row = await deps.attachments.findById(attachmentId)
  if (row === null) {
    throw new ChatError(ATTACHMENT_NOT_FOUND, 404)
  }

  if (row.messageId === null) {
    if (row.uploaderId !== userId) {
      throw new ChatError(ATTACHMENT_NOT_FOUND, 404)
    }
    return row
  }

  const message = await deps.messages.findById(row.messageId)
  if (message === null) {
    // 消息被删但附件还在（理论上外键 Restrict 会阻止），按不存在处理，不泄露内部不一致
    throw new ChatError(ATTACHMENT_NOT_FOUND, 404)
  }
  // 撤回后附件也必须不可下载（也不可被转发）：只把正文藏起来而让附件 id 继续可用，等于「撤回」是假的
  if (message.revokedAt !== null) {
    throw new ChatError(ATTACHMENT_NOT_FOUND, 404)
  }
  const member = await deps.conversations.isMember(message.conversationId, userId)
  if (!member) {
    throw new ChatError(ATTACHMENT_NOT_FOUND, 404)
  }

  return row
}

/**
 * 下载前的鉴权：与 `loadVisibleAttachment` 同一套规则。
 * 保留这个入口是因为下载路由还依赖 `AttachmentDeps`（含对象存储）。
 */
export async function loadDownloadableAttachment(
  deps: AttachmentDeps,
  attachmentId: string,
  userId: string
): Promise<AttachmentRow> {
  return loadVisibleAttachment(deps.repos, attachmentId, userId)
}

/** 下载头的文件名在 quoted-string 里允许的最大展示长度（避免超长 UTF-8 把整行头撑爆） */
const MAX_HEADER_FILENAME_CODE_POINTS = 120

/**
 * 清理文件名里会破坏 HTTP 头的字符。
 *
 * - CR / LF / 其它控制字符：直接替换成 `_`，阻断响应头注入
 * - 双引号、反斜杠：quoted-string 的边界字符，replace 成 `_`
 * - 前后的空白去掉（不影响展示，但会干扰解析）
 *
 * 注意：绝不把文件名用于拼路径，这里只处理响应头。
 */
function sanitizeFilename(name: string): string {
  const cleaned = name
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '_')
    .replace(/["\\]/g, '_')
    .trim()
  const codePoints = Array.from(cleaned)
  if (codePoints.length > MAX_HEADER_FILENAME_CODE_POINTS) {
    return codePoints.slice(0, MAX_HEADER_FILENAME_CODE_POINTS).join('')
  }
  return cleaned
}

/** ASCII 回退文件名：非 ASCII 字符逐个替换成 `_`，保证老客户端也能显示一个合法值 */
function asciiFallback(safeName: string): string {
  // eslint-disable-next-line no-control-regex
  const ascii = safeName.replace(/[^\x20-\x7e]/g, '_')
  return ascii === '' ? 'attachment' : ascii
}

/**
 * RFC 5987 的 ext-value 编码。
 * `encodeURIComponent` 不转义 `!'()*`，其中 `(` `)` `*` 不属于 attr-char，必须补转义。
 */
function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  )
}

/**
 * 构造 `Content-Disposition`：
 * - `file` 强制 `attachment`（防止浏览器内联执行 HTML/SVG 等）
 * - `image` / `voice` 用 `inline`，让图片能直接显示、语音能直接播放
 * - 同时给出 ASCII 回退（`filename=`）与 RFC 5987 的 `filename*=`，中文名才能正确显示
 */
export function buildContentDisposition(
  kind: AttachmentKind,
  name: string,
  override?: 'inline' | 'attachment'
): string {
  // SVG 可内联脚本：即使调用方要求 inline 也强制按附件下载
  const baseDisposition = kind === 'file' ? 'attachment' : 'inline'
  const disposition = name.toLowerCase().includes('.svg') ? 'attachment' : (override ?? baseDisposition)
  const sanitized = sanitizeFilename(name)
  const safeName = sanitized === '' ? 'attachment' : sanitized
  const fallback = asciiFallback(safeName)
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encodeRfc5987(safeName)}`
}

/** 把附件相关的异常映射成响应；未知异常一律 500，细节只写日志（可能含连接串/SQL） */
export function sendAttachmentError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown
): FastifyReply {
  if (error instanceof ChatError) {
    return reply.code(error.status).send({ error: error.message })
  }
  request.log.error({ err: error }, '附件接口处理失败')
  return reply.code(500).send({ error: '服务器内部错误，请稍后重试' })
}
