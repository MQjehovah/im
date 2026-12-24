import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Config } from '../config.ts'
import { createSsoBearerVerifier, type SsoBearerClaims } from '../auth/ssoBearer.ts'
import type { Repos, UserRow } from '../repos/types.ts'

/**
 * IM 工作台工具接口（供 Market 以用户身份通过 OBO 调用，供 MCP 连接器封装）。
 *
 * 鉴权：`Authorization: Bearer <SSO access_token aud=im>`；
 * `sub`（工号）映射为 IM 用户，仅返回该用户本人有权访问的只读数据。
 * 路由：
 * - GET /api/workspace/calendar/events?from=&to=
 * - GET /api/workspace/drive/items?parentId=
 * - GET /api/workspace/meetings?limit=
 */

export interface WorkspaceRouteDeps {
  repos: Repos
  config: Config
  /** 测试注入；缺省按 SSO_ISSUER / IM_SSO_AUDIENCE 远端 JWKS 验签 */
  verifySsoToken?: (token: string) => Promise<SsoBearerClaims | null>
}

function isoOrNull(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString()
  return null
}

function parseDate(value: unknown, fallback: Date, field: string): Date {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value !== 'string') throw new Error(`${field}格式不正确`)
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) throw new Error(`${field}格式不正确`)
  return parsed
}

export function registerWorkspaceToolRoutes(
  app: FastifyInstance,
  deps: WorkspaceRouteDeps
): void {
  const verify =
    deps.verifySsoToken ??
    createSsoBearerVerifier({ issuer: deps.config.ssoIssuer, audience: deps.config.ssoAudience })

  async function authUser(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<UserRow | null> {
    const header = request.headers.authorization ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (token === '') {
      await reply.code(401).send({ error: '缺少 SSO 访问令牌' })
      return null
    }
    const claims = await verify(token)
    if (claims === null) {
      await reply.code(401).send({ error: 'SSO 访问令牌无效或已过期' })
      return null
    }
    const user = await deps.repos.users.findBySsoSub(claims.sub)
    if (user === null || user.status !== 'active') {
      await reply.code(403).send({ error: '未找到对应在职员工' })
      return null
    }
    return user
  }

  app.get('/api/workspace/calendar/events', async (request, reply) => {
    const user = await authUser(request, reply)
    if (user === null) return
    try {
      const query = request.query as { from?: unknown; to?: unknown }
      const now = new Date()
      const from = parseDate(query.from, now, 'from')
      const to = parseDate(query.to, new Date(from.getTime() + 30 * 24 * 60 * 60 * 1000), 'to')
      if (to.getTime() < from.getTime()) {
        return reply.code(400).send({ error: 'to 不能早于 from' })
      }
      const rows = await deps.repos.calendar.listInRange(user.id, from, to)
      return reply.send({
        events: rows.map((row) => ({
          id: row.id,
          title: row.title,
          description: row.description,
          location: row.location,
          startAt: isoOrNull(row.startAt),
          endAt: isoOrNull(row.endAt),
          allDay: row.allDay,
          remindMinutes: row.remindMinutes
        }))
      })
    } catch (error) {
      return reply
        .code(400)
        .send({ error: error instanceof Error ? error.message : '日期格式不正确' })
    }
  })

  app.get('/api/workspace/drive/items', async (request, reply) => {
    const user = await authUser(request, reply)
    if (user === null) return
    const query = request.query as { parentId?: unknown }
    const rawParent =
      typeof query.parentId === 'string' && query.parentId.trim() !== ''
        ? query.parentId.trim()
        : null
    const all = await deps.repos.drive.listAll(user.id)
    const active = all.filter((row) => row.deletedAt === null)
    let parentId: string | null = null
    if (rawParent !== null) {
      const parent = active.find((row) => row.id === rawParent)
      if (parent === undefined) return reply.code(404).send({ error: '文件夹不存在' })
      if (parent.kind !== 'folder') return reply.code(400).send({ error: '目标不是文件夹' })
      parentId = parent.id
    }
    const items = active
      .filter((row) => row.parentId === parentId)
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1
        return a.name.localeCompare(b.name, 'zh-CN')
      })
      .map((row) => ({
        id: row.id,
        parentId: row.parentId,
        kind: row.kind,
        name: row.name,
        size: row.size,
        mime: row.mime,
        hasContent: row.objectKey !== null,
        createdAt: isoOrNull(row.createdAt),
        updatedAt: isoOrNull(row.updatedAt)
      }))
    return reply.send({ parentId, items })
  })

  app.get('/api/workspace/meetings', async (request, reply) => {
    const user = await authUser(request, reply)
    if (user === null) return
    const query = request.query as { limit?: unknown }
    const rawLimit = typeof query.limit === 'string' && /^\d+$/.test(query.limit) ? Number(query.limit) : 20
    const limit = Math.max(1, Math.min(50, rawLimit))
    const rows = await deps.repos.calls.listHistoryForUser({
      userId: user.id,
      filter: 'all',
      limit: limit * 2
    })
    const meetings = rows.filter((row) => row.kind === 'meeting').slice(0, limit)
    const ids = new Set<string>()
    for (const row of meetings) {
      ids.add(row.creatorId)
      if (row.calleeId !== null) ids.add(row.calleeId)
    }
    const users = await deps.repos.users.findByIds([...ids])
    return reply.send({
      meetings: meetings.map((row) => ({
        id: row.id,
        title: row.title,
        status: row.status,
        mode: row.mode,
        conversationId: row.conversationId,
        creatorId: row.creatorId,
        creatorName: users.get(row.creatorId)?.name ?? '',
        calleeId: row.calleeId,
        calleeName: row.calleeId === null ? null : (users.get(row.calleeId)?.name ?? ''),
        createdAt: isoOrNull(row.createdAt),
        acceptedAt: isoOrNull(row.acceptedAt),
        endedAt: isoOrNull(row.endedAt)
      }))
    })
  })
}
