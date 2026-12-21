import type { FastifyInstance } from 'fastify'
import { requireSession } from '../auth/session.ts'
import { sendChatError } from '../chat/routes.ts'
import type { PresenceRegistry } from '../chat/presenceRegistry.ts'
import type { Repos } from '../repos/types.ts'
import {
  effectivePresence,
  parsePresenceUpdate,
  parsePresenceUserIds,
  type EffectivePresence
} from './presence.ts'

export interface PresenceRouteDeps {
  repos: Repos
  presence: PresenceRegistry
  onPresenceUpdated?: (userId: string, presence: EffectivePresence) => void | Promise<void>
}

/** 批量查询上限：一次最多查询 200 个用户的状态 */
const MAX_PRESENCE_USER_IDS = 200

/**
 * 在线状态接口：
 * - GET /api/presence?userIds=a,b → `{ presences: Record<userId, EffectivePresence> }`
 * - PUT /api/me/presence → 更新当前登录用户自己的手动状态与自定义状态
 *
 * 只读写公开状态字段，不接受 userId 参数修改他人状态；
 * 在线与否只由进程内 PresenceRegistry 的真实 WS 连接计数决定，绝不伪造在线。
 */
export function registerPresenceRoutes(app: FastifyInstance, deps: PresenceRouteDeps): void {
  const auth = requireSession(deps.repos)

  app.get('/api/presence', { preHandler: auth }, async (request, reply) => {
    if (request.imUser === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    try {
      const raw = (request.query as { userIds?: unknown }).userIds
      const ids = parsePresenceUserIds(raw)
      if (ids.length > MAX_PRESENCE_USER_IDS) {
        return reply.code(400).send({ error: 'userIds 最多 200 个' })
      }
      if (ids.length === 0) {
        return reply.send({ presences: {} })
      }

      const now = new Date()
      // 读取前先清理已过期的自定义状态，避免把过期文字/emoji 当成有效值返回
      await deps.repos.presence.clearExpiredCustom(now)
      const rows = await deps.repos.presence.findMany(ids)
      const presences: Record<string, EffectivePresence> = {}
      for (const id of ids) {
        presences[id] = effectivePresence(
          rows.get(id) ?? null,
          deps.presence.isOnline(id),
          now
        )
      }
      return reply.send({ presences })
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })

  app.put('/api/me/presence', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    try {
      const now = new Date()
      const parsed = parsePresenceUpdate(request.body, now)
      const patch = { ...parsed.patch }
      const existing = await deps.repos.presence.find(user.id)
      // 现有自定义已过期时逻辑上等同 null：未传的 customStatus/customEmoji 不能沿用旧值，
      // 否则在清掉旧到期时间（或写入新 ttl）后会把过期内容「复活」
      const existingCustomExpired =
        existing !== null &&
        existing.customExpiresAt !== null &&
        existing.customExpiresAt.getTime() <= now.getTime()
      if (existingCustomExpired) {
        patch.customStatus = patch.customStatus === undefined ? null : patch.customStatus
        patch.customEmoji = patch.customEmoji === undefined ? null : patch.customEmoji
        // 未显式传 ttlSeconds 时清掉残留的过期时间
        if (patch.customExpiresAt === undefined) {
          patch.customExpiresAt = null
        }
      }
      // 两项自定义内容都被显式清空且未传 ttlSeconds 时，同时清除到期时间，避免残留
      if (
        patch.customStatus === null &&
        patch.customEmoji === null &&
        patch.customExpiresAt === undefined
      ) {
        patch.customExpiresAt = null
      }

      const row = await deps.repos.presence.upsert(user.id, patch)
      const effective = effectivePresence(row, deps.presence.isOnline(user.id), now)
      // 广播失败不影响已落库的状态更新响应
      await Promise.resolve(deps.onPresenceUpdated?.(user.id, effective)).catch(() => undefined)

      return reply.send({
        presence: {
          userId: user.id,
          status: row.status,
          customStatus: row.customStatus,
          customEmoji: row.customEmoji,
          customExpiresAt: row.customExpiresAt,
          updatedAt: row.updatedAt
        }
      })
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })
}
