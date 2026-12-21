import { z } from 'zod'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { recordAudit, requestIp, type AuditLogger } from '../audit.ts'
import { requireSession } from '../auth/session.ts'
import type { Repos } from '../repos/types.ts'
import { SyncRejectedError, type SyncResult } from './sync.ts'

/**
 * 人员检索的缺省与最大条数。
 * 缺省 50 条够一屏；上限 500 条是给通讯录首屏一次拉全公司用的
 * （真实目录 316 人，500 留出增长余量）。人数接近 500 时再上真正的分页，
 * 现在不引入 offset/cursor：前端只需要「全量列表 + 搜索」两件事。
 */
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 500

/**
 * limit 校验：缺省 / 非数字 / 非正整数一律回落默认值；
 * 超过上限则截到 500（而不是回落 50，调用方要「更多」时给到能给的量）。
 */
const limitSchema = z
  .preprocess(
    (value) => (typeof value === 'string' && value.trim() !== '' ? Number(value) : undefined),
    z.number().int().positive().catch(DEFAULT_LIMIT)
  )
  .transform((value) => Math.min(value, MAX_LIMIT))

/** 管理员手动同步的请求体：force 只允许布尔值，用来确认「骤降确实是真的」 */
const syncBodySchema = z.object({ force: z.boolean().optional() }).strict()

/** 目录路由依赖：仓储 + 一次同步动作（测试注入 fake，生产走真实 SCIM） */
export interface DirectoryRouteDeps {
  repos: Repos
  sync: (options?: { force?: boolean }) => Promise<SyncResult>
  /** 审计（管理员目录同步）；未注入时不记 */
  audit?: AuditLogger
}

/**
 * 注册目录相关路由：
 * - GET  /api/users?q=&limit=   按姓名或工号检索人员
 * - GET  /api/departments       在职人员按部门统计
 * - POST /api/admin/sync        管理员手动触发一次全量同步
 *
 * 三个路由都要求登录；同步额外要求管理员身份。
 */
export function registerDirectoryRoutes(app: FastifyInstance, deps: DirectoryRouteDeps): void {
  const { repos, sync } = deps
  const auth = requireSession(repos)

  app.get(
    '/api/users',
    { preHandler: auth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const query = request.query as { q?: unknown; limit?: unknown }
      // 与认证路由保持同一套取值规则：非字符串（重复参数等）按空串处理
      const q = typeof query.q === 'string' ? query.q : ''
      const limit = limitSchema.parse(query.limit)

      // 默认只返回在职用户（仓储层已按 status='active' 过滤）：与 /api/departments 的统计口径一致。
      // 否则出现第一个离职者时，「全部同事」会比「目录共 N 人」多一个，且离职同事还能被搜到、点开。
      const rows = await repos.users.search(q, limit)
      // UserRow 只含业务字段（无 token、无密码），按原样返回；syncedAt 序列化为 ISO 字符串
      return reply.send({
        users: rows.map((row) => ({
          id: row.id,
          ssoSub: row.ssoSub,
          name: row.name,
          dept: row.dept,
          status: row.status,
          // human | bot：通讯录里据此显示 AI 标记
          type: row.type,
          isAdmin: row.isAdmin,
          syncedAt: row.syncedAt
        }))
      })
    }
  )

  app.get(
    '/api/departments',
    { preHandler: auth },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      // 只统计在职人员（仓储层已过滤 status = active）
      const departments = await repos.users.listDepartments()
      return reply.send({ departments })
    }
  )

  app.post(
    '/api/admin/sync',
    { preHandler: auth },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.imUser
      if (user === undefined) {
        // requireSession 已拦过一次，这里只做类型收窄与兜底
        return reply.code(401).send({ error: '未登录' })
      }
      if (!user.isAdmin) {
        return reply.code(403).send({ error: '需要管理员权限' })
      }

      const parsed = syncBodySchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.code(400).send({ error: '请求体有误：force 只能是布尔值' })
      }
      const force = parsed.data.force === true

      try {
        const result = await sync({ force })
        // 管理员操作留痕：detail 只放计数，不放任何人员明细
        await recordAudit(
          deps.audit,
          {
            actorId: user.id,
            action: 'admin.sync',
            targetType: 'directory',
            detail: { force, ...result },
            ip: requestIp(request)
          },
          (error) => request.log.warn({ err: error }, '审计日志写入失败（admin.sync）')
        )
        return reply.send(result)
      } catch (error) {
        // 闸门拒绝不是故障：中文原因原样回给管理员，便于决定是否 force 重跑
        if (error instanceof SyncRejectedError) {
          request.log.warn({ err: error }, '目录同步被闸门拒绝')
          return reply.code(409).send({ error: error.message })
        }
        // 上游/数据库失败细节只进日志：可能含 SCIM 响应体，不回显给调用方
        request.log.error({ err: error }, '目录同步失败')
        return reply.code(500).send({ error: '目录同步失败，请稍后重试' })
      }
    }
  )
}
