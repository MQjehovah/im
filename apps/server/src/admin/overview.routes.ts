import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { requireSession } from '../auth/session.ts'
import type { Repos } from '../repos/types.ts'

/**
 * 管理后台概览（仅管理员）：
 * - GET /api/admin/overview 返回在职人数、机器人总数、应用总数与最近目录同步时间
 *
 * 计数口径：activeUsers 走 users.countActive()（在职用户，含在职机器人账号）；
 * bots / apps 取完整列表长度（含已停用的机器人与应用），与对应管理列表的总数一致。
 */
export interface AdminOverview {
  activeUsers: number
  bots: number
  apps: number
  lastSyncedAt: Date | null
}

export function registerAdminOverviewRoutes(
  app: FastifyInstance,
  deps: { repos: Repos }
): void {
  const { repos } = deps
  const auth = requireSession(repos)

  const requireAdmin = async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<boolean> => {
    const user = request.imUser
    if (user === undefined) {
      await reply.code(401).send({ error: '未登录' })
      return false
    }
    if (!user.isAdmin) {
      await reply.code(403).send({ error: '需要管理员权限' })
      return false
    }
    return true
  }

  app.get('/api/admin/overview', { preHandler: auth }, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return
    try {
      // 四项互不依赖，并发读取减少往返；任一失败统一按 500 处理
      const [activeUsers, bots, apps, lastSyncedAt] = await Promise.all([
        repos.users.countActive(),
        repos.bots.list(),
        repos.apps.list(),
        repos.users.latestSyncedAt()
      ])
      const overview: AdminOverview = {
        activeUsers,
        bots: bots.length,
        apps: apps.length,
        lastSyncedAt
      }
      return reply.send(overview)
    } catch (error) {
      request.log.error({ err: error }, '管理后台概览查询失败')
      return reply.code(500).send({ error: '服务器内部错误，请稍后重试' })
    }
  })
}
