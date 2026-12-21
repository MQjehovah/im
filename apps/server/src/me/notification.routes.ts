import type { FastifyInstance } from 'fastify'
import { requireSession } from '../auth/session.ts'
import { sendChatError } from '../chat/routes.ts'
import type { Repos } from '../repos/types.ts'
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  parseNotificationSettingPatch,
  toView
} from './notificationSettings.ts'

/**
 * 个人通知设置接口：
 * - GET  /api/me/notification-settings → `{ settings }`（没有行时返回默认值，不写库）
 * - PATCH /api/me/notification-settings → `{ settings }`（部分更新当前登录用户自己的设置）
 *
 * 不接受 userId 参数：只读写 `request.imUser`，从接口层面排除跨用户读写。
 */
export function registerNotificationRoutes(app: FastifyInstance, deps: { repos: Repos }): void {
  const auth = requireSession(deps.repos)

  app.get('/api/me/notification-settings', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    try {
      const row = await deps.repos.notificationSettings.get(user.id)
      return reply.send({ settings: row === null ? DEFAULT_NOTIFICATION_SETTINGS : toView(row) })
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })

  app.patch('/api/me/notification-settings', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    try {
      const patch = parseNotificationSettingPatch(request.body ?? {})
      const row = await deps.repos.notificationSettings.upsert(user.id, patch)
      return reply.send({ settings: toView(row) })
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })
}
