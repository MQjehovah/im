import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { requireSession } from '../auth/session.ts'
import type { AuditLogRow, Repos } from '../repos/types.ts'

/**
 * 审计日志查询（仅管理员）。
 *
 * 这是「管理员不得默认读私聊」的配套能力：管理员能看到的是**谁在什么时候做了什么操作**
 * （踢了谁、下载了哪个文件），而不是聊天内容本身。因此这里只读 `AuditLog` 表，
 * 不提供任何按消息正文检索的入口。
 */

/** 默认页大小与上限：一次最多 200 条，避免一条 ?limit=100000 把库和内存拖垮 */
export const DEFAULT_AUDIT_LIMIT = 50
export const MAX_AUDIT_LIMIT = 200

export interface AuditRouteDeps {
  repos: Repos
}

/** 解析正整数；非法值一律视为「未提供」，由调用方回落默认值 */
function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined
  return parsed
}

/**
 * 解析时间参数。
 * `?from=`（空串）按未提供处理；写了但解析不出来则返回 null，由路由回 400——
 * 静默忽略写错的时间会让管理员以为「这段时间没有操作」，比报错更危险。
 */
function parseTime(value: unknown): Date | undefined | null {
  if (value === undefined || value === '') return undefined
  if (typeof value !== 'string') return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return date
}

/**
 * 游标格式：`<createdAt ISO>|<id>`。
 * 用 keyset 而不是 offset：审计表只增不减，翻页期间新写入的行使 offset 整体错位。
 */
function parseCursor(value: unknown): { createdAt: Date; id: string } | undefined | null {
  if (value === undefined || value === '') return undefined
  if (typeof value !== 'string') return null
  const separator = value.lastIndexOf('|')
  if (separator <= 0 || separator === value.length - 1) return null
  const createdAt = new Date(value.slice(0, separator))
  const id = value.slice(separator + 1)
  if (Number.isNaN(createdAt.getTime()) || id === '') return null
  return { createdAt, id }
}

/** 由一页的最后一行拼出下一页游标；本页不足 limit 条时没有下一页 */
function nextCursorOf(rows: AuditLogRow[], limit: number): string | null {
  if (rows.length < limit) return null
  const last = rows[rows.length - 1]
  if (last === undefined) return null
  return `${last.createdAt.toISOString()}|${last.id}`
}

/**
 * 注册审计查询路由：
 * - GET /api/admin/audit?action=&actorId=&from=&to=&limit=&cursor=
 *
 * 仅管理员（`user.isAdmin`）；非管理员 403，未登录 401。
 */
export function registerAuditRoutes(app: FastifyInstance, deps: AuditRouteDeps): void {
  const auth = requireSession(deps.repos)

  app.get('/api/admin/audit', { preHandler: auth }, async (request: FastifyRequest, reply: FastifyReply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }
    if (!user.isAdmin) {
      return reply.code(403).send({ error: '需要管理员权限' })
    }

    const query = request.query as {
      action?: unknown
      actorId?: unknown
      from?: unknown
      to?: unknown
      limit?: unknown
      cursor?: unknown
    }

    const from = parseTime(query.from)
    const to = parseTime(query.to)
    const before = parseCursor(query.cursor)
    if (from === null || to === null || before === null) {
      return reply.code(400).send({
        error:
          '请求参数有误：from/to 必须是可解析的时间（例如 2026-12-01T00:00:00Z），cursor 必须来自上一页返回值'
      })
    }
    if (from !== undefined && to !== undefined && from.getTime() > to.getTime()) {
      return reply.code(400).send({ error: '请求参数有误：from 不能晚于 to' })
    }

    // 过滤条件只接受字符串：重复参数（数组）视为未提供，不把数组塞进 SQL 条件
    const action = typeof query.action === 'string' && query.action !== '' ? query.action : undefined
    const actorId =
      typeof query.actorId === 'string' && query.actorId !== '' ? query.actorId : undefined
    const limit = Math.min(parsePositiveInt(query.limit) ?? DEFAULT_AUDIT_LIMIT, MAX_AUDIT_LIMIT)

    try {
      const logs = await deps.repos.audit.list({
        ...(action === undefined ? {} : { action }),
        ...(actorId === undefined ? {} : { actorId }),
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
        ...(before === undefined ? {} : { before }),
        limit
      })
      return reply.send({ logs, nextCursor: nextCursorOf(logs, limit) })
    } catch (error) {
      // 审计查询失败只可能是数据库问题：细节进日志，不回显（可能带连接串）
      request.log.error({ err: error }, '审计日志查询失败')
      return reply.code(500).send({ error: '服务器内部错误，请稍后重试' })
    }
  })
}
