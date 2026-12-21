import { z } from 'zod'
import { ChatError } from '../chat/errors.ts'
import type { PresenceManualStatus, PresenceRow } from '../repos/types.ts'

/**
 * 在线状态展示口径：在线时取手动状态，离线时统一为 offline。
 * 自定义文字/emoji 受 customExpiresAt 约束，过期后只清自定义字段，不影响手动 status。
 */
export type PresenceStatus = PresenceManualStatus | 'offline'

export interface EffectivePresence {
  online: boolean
  status: PresenceStatus
  customStatus: string | null
  customEmoji: string | null
  updatedAt: Date | null
}

/**
 * 合成对外可见的有效状态。
 * 自定义是否有效 = 有行且（未设置到期时间或到期时间严格晚于 now）；
 * 过期只清空 customStatus/customEmoji，手动 status 仍按在线/离线规则返回。
 */
export function effectivePresence(
  row: PresenceRow | null,
  online: boolean,
  now: Date
): EffectivePresence {
  const customValid =
    row !== null &&
    (row.customExpiresAt === null || row.customExpiresAt.getTime() > now.getTime())
  return {
    online,
    status: online ? (row?.status ?? 'online') : 'offline',
    customStatus: customValid ? row.customStatus : null,
    customEmoji: customValid ? row.customEmoji : null,
    updatedAt: row?.updatedAt ?? null
  }
}

/**
 * 解析 `GET /api/presence?userIds=` 的原始值：
 * 只认字符串，按逗号分割、trim、过滤空串、去重并保持首次出现顺序。
 */
export function parsePresenceUserIds(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  const seen = new Set<string>()
  const ids: string[] = []
  for (const part of raw.split(',')) {
    const id = part.trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

export interface ParsedPresenceUpdate {
  patch: {
    status: PresenceManualStatus
    customStatus?: string | null
    customEmoji?: string | null
    customExpiresAt?: Date | null
  }
  status: PresenceManualStatus
}

const MAX_CUSTOM_STATUS_CODE_POINTS = 60
const MAX_CUSTOM_EMOJI_CODE_POINTS = 16
const MIN_TTL_SECONDS = 60
const MAX_TTL_SECONDS = 2_592_000

/**
 * 请求体结构校验：status 必填枚举；未知字段拒绝（strict）。
 * ttlSeconds 的具体数值范围在下面单独校验，以便返回明确的中文错误文案。
 */
const presenceUpdateSchema = z
  .object({
    status: z.enum(['online', 'busy', 'away', 'dnd']),
    customStatus: z.string().nullable().optional(),
    customEmoji: z.string().nullable().optional(),
    ttlSeconds: z.unknown().optional()
  })
  .strict()

/**
 * 校验并归一化 `PUT /api/me/presence` 请求体。
 *
 * - customStatus / customEmoji 只有在请求体中出现才进入 patch；trim 后空串归为 null；
 * - ttlSeconds 缺省不设置 customExpiresAt，null 表示不过期，合法整数秒数按 now 计算到期时间；
 * - 自定义清空后清除残留到期时间的联动由路由层按最终 patch 判断。
 */
export function parsePresenceUpdate(body: unknown, now: Date): ParsedPresenceUpdate {
  const parsed = presenceUpdateSchema.safeParse(body)
  if (!parsed.success) {
    throw new ChatError('请求参数有误：状态参数不合法', 400)
  }
  const data = parsed.data
  const status: PresenceManualStatus = data.status
  const patch: ParsedPresenceUpdate['patch'] = { status }

  if (data.customStatus !== undefined) {
    if (data.customStatus === null) {
      patch.customStatus = null
    } else {
      const trimmed = data.customStatus.trim()
      if (Array.from(trimmed).length > MAX_CUSTOM_STATUS_CODE_POINTS) {
        throw new ChatError('自定义状态不能超过 60 字', 400)
      }
      patch.customStatus = trimmed === '' ? null : trimmed
    }
  }

  if (data.customEmoji !== undefined) {
    if (data.customEmoji === null) {
      patch.customEmoji = null
    } else {
      const trimmed = data.customEmoji.trim()
      if (Array.from(trimmed).length > MAX_CUSTOM_EMOJI_CODE_POINTS) {
        throw new ChatError('状态表情不能超过 16 个字符', 400)
      }
      patch.customEmoji = trimmed === '' ? null : trimmed
    }
  }

  if (data.ttlSeconds !== undefined) {
    const rawTtl = data.ttlSeconds
    if (rawTtl === null) {
      patch.customExpiresAt = null
    } else {
      if (
        typeof rawTtl !== 'number' ||
        !Number.isInteger(rawTtl) ||
        rawTtl < MIN_TTL_SECONDS ||
        rawTtl > MAX_TTL_SECONDS
      ) {
        throw new ChatError('有效期参数不合法', 400)
      }
      patch.customExpiresAt = new Date(now.getTime() + rawTtl * 1000)
    }
  }

  return { patch, status }
}
