import type {
  AttachmentKind,
  AttachmentWithMessageRow,
  Repos
} from '../repos/types.ts'
import { ChatError } from './errors.ts'

/**
 * 群文件（业务层）。
 *
 * 「群文件」不是另一份存储，而是**对该会话里仍可见的附件消息的索引**：
 * 附件行本来就带 messageId，消息行带 conversationId 与 revokedAt，
 * 这里只按会话把两者关联起来，绝不复制/移动对象。
 *
 * 两条读取口径：
 * - 非成员 → 404（与其它群接口一致，不泄露群是否存在）；
 * - **已撤回消息的附件不出现**：撤回不删附件行（下载审计还要能追溯），
 *   但群文件列表必须把 revokedAt 非空的消息整条排除，否则撤回等于没撤回。
 */

/** 默认返回条数 */
export const DEFAULT_GROUP_FILE_LIMIT = 50
/** 单次上限：防止 ?limit=100000 把整群文件一次拉下来 */
export const MAX_GROUP_FILE_LIMIT = 200

/** 群不存在 / 调用者不是成员：两种情况用同一句文案 */
const GROUP_NOT_FOUND = '会话不存在'

/** 群文件列表项：前端直接消费的形状（uploaderName 已补齐，不用再查一次用户） */
export interface GroupFileItem {
  attachmentId: string
  name: string
  size: number
  mime: string
  kind: AttachmentKind
  /** 上传者姓名；用户行缺失（账号被清理）时回落到「未知用户」 */
  uploaderName: string
  messageId: string
  /** 附件上传时间（ISO 时间串经 JSON 序列化后由前端解析） */
  createdAt: Date
}

export interface ListGroupFilesInput {
  conversationId: string
  userId: string
  limit?: number
  kind?: unknown
  before?: unknown
}

/** 把 limit 收进 [1, MAX]；非法值回落默认 50 */
export function normalizeGroupFileLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_GROUP_FILE_LIMIT
  return Math.min(MAX_GROUP_FILE_LIMIT, Math.max(1, Math.floor(limit)))
}

/** 只认 image / file / voice；其它值（含空串）当作「不过滤」 */
export function parseGroupFileKind(raw: unknown): AttachmentKind | undefined {
  if (raw === 'image' || raw === 'file' || raw === 'voice') return raw
  return undefined
}

/**
 * 解析翻页游标：`<ISO 时间>|<附件 id>`。
 *
 * 也接受裸 ISO 时间（只有 createdAt 没有 id）：同一毫秒内的行可能被跳过一个，
 * 但接口不因为客户端少传一段就 400——翻页只是「再往前看」，不精确也比报错好。
 * 格式完全不对时按「未提供」处理，返回最近一页。
 */
export function parseGroupFileCursor(
  raw: unknown
): { createdAt: Date; id: string } | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined
  const at = raw.indexOf('|')
  const timePart = at < 0 ? raw : raw.slice(0, at)
  const id = at < 0 ? '' : raw.slice(at + 1)
  const time = Date.parse(timePart)
  if (!Number.isFinite(time)) return undefined
  return { createdAt: new Date(time), id }
}

/** 业务层依赖：角色判定 + 附件索引 + 用户资料 */
export type GroupFileDeps = Pick<Repos, 'groups' | 'attachments' | 'users'>

/** 用户行缺失时的占位名，与消息列表/收藏同一口径 */
const UNKNOWN_UPLOADER = '未知用户'

/**
 * 列出群文件：按附件时间倒序，最多 limit 条。
 *
 * 上传者姓名一次 `findByIds` 取齐——逐条 `findById` 就是 N+1，
 * 一页 50 条文件会多打 50 次库。
 */
export async function listGroupFiles(
  deps: GroupFileDeps,
  input: ListGroupFilesInput
): Promise<{ files: GroupFileItem[] }> {
  if ((await deps.groups.roleOf(input.conversationId, input.userId)) === null) {
    throw new ChatError(GROUP_NOT_FOUND, 404)
  }

  const limit = normalizeGroupFileLimit(input.limit)
  const kind = parseGroupFileKind(input.kind)
  const before = parseGroupFileCursor(input.before)

  const rows = await deps.attachments.listByConversation({
    conversationId: input.conversationId,
    limit,
    ...(kind === undefined ? {} : { kind }),
    ...(before === undefined ? {} : { before })
  })
  if (rows.length === 0) return { files: [] }

  const uploaderIds = [...new Set(rows.map((row) => row.attachment.uploaderId))]
  const uploaders = await deps.users.findByIds(uploaderIds)

  return {
    files: rows.map((row: AttachmentWithMessageRow): GroupFileItem => {
      const attachment = row.attachment
      return {
        attachmentId: attachment.id,
        name: attachment.name,
        size: attachment.size,
        mime: attachment.mime,
        kind: attachment.kind,
        uploaderName: uploaders.get(attachment.uploaderId)?.name ?? UNKNOWN_UPLOADER,
        messageId: row.messageId,
        createdAt: attachment.createdAt
      }
    })
  }
}
