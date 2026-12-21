import { z } from 'zod'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { recordAudit, requestIp, type AuditLogger } from '../audit.ts'
import { requireSession } from '../auth/session.ts'
import {
  generateAppKey,
  hashAppKey,
  keyPrefixOf
} from '../inbound/appKeys.ts'
import type { AppRow, Repos } from '../repos/types.ts'

/**
 * 流程入口应用管理（仅管理员）：
 * - POST   /api/admin/apps        创建应用，**明文 key 只在此返回一次**
 * - GET    /api/admin/apps        列表（永不含 key / keyHash）
 * - PATCH  /api/admin/apps/:id    改名 / 启停 / 轮换密钥（轮换时返回新 key）
 * - DELETE /api/admin/apps/:id    软删：enabled=false（保留行便于审计追溯）
 *
 * 密钥只存 sha256：创建与轮换各生成一次明文，之后任何接口都拿不回来。
 */

const APP_NAME_MAX_LENGTH = 40

const nameSchema = z
  .string()
  .trim()
  .min(1, { message: '名称不能为空' })
  .max(APP_NAME_MAX_LENGTH, { message: `名称不能超过 ${APP_NAME_MAX_LENGTH} 字` })

const createBodySchema = z.object({ name: nameSchema })

const updateBodySchema = z
  .object({
    name: nameSchema.optional(),
    enabled: z.boolean().optional(),
    rotateKey: z.boolean().optional()
  })
  .refine(
    (body) => body.name !== undefined || body.enabled !== undefined || body.rotateKey === true,
    { message: '至少需要一个字段' }
  )

const BAD_BODY = `请求体有误：名称 1-${APP_NAME_MAX_LENGTH} 字，enabled 为布尔，rotateKey 为 true`

/** 管理接口对外形态：绝不包含 keyHash；keyPrefix 仅用于辨认 */
export interface PublicApp {
  id: string
  name: string
  keyPrefix: string
  enabled: boolean
  createdBy: string
  createdAt: Date
  lastUsedAt: Date | null
}

export function toPublicApp(row: AppRow): PublicApp {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.keyPrefix,
    enabled: row.enabled,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt
  }
}

export interface AppAdminRouteDeps {
  repos: Repos
  /** 审计（管理员操作）；未注入时不记 */
  audit?: AuditLogger
}

export function registerAppAdminRoutes(app: FastifyInstance, deps: AppAdminRouteDeps): void {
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

  app.get('/api/admin/apps', { preHandler: auth }, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return
    try {
      const rows = await repos.apps.list()
      return reply.send({ apps: rows.map(toPublicApp) })
    } catch (error) {
      request.log.error({ err: error }, '应用列表查询失败')
      return reply.code(500).send({ error: '服务器内部错误，请稍后重试' })
    }
  })

  app.post('/api/admin/apps', { preHandler: auth }, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return

    const parsed = createBodySchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return reply.code(400).send({ error: BAD_BODY })
    }

    try {
      // 明文 key 只在这一刻存在：响应之后再也拿不回来
      const key = generateAppKey()
      const row = await repos.apps.create({
        name: parsed.data.name,
        keyHash: hashAppKey(key),
        keyPrefix: keyPrefixOf(key),
        createdBy: request.imUser?.id ?? ''
      })

      await recordAudit(
        deps.audit,
        {
          actorId: request.imUser?.id ?? '',
          action: 'admin.app_create',
          targetType: 'app',
          targetId: row.id,
          // 审计里绝不能出现明文 key 或 keyHash，keyPrefix 已足够定位
          detail: { appId: row.id, name: row.name, keyPrefix: row.keyPrefix },
          ip: requestIp(request)
        },
        (error) => request.log.warn({ err: error }, '审计日志写入失败（admin.app_create）')
      )

      return reply.send({ app: toPublicApp(row), key })
    } catch (error) {
      request.log.error({ err: error }, '创建应用失败')
      return reply.code(500).send({ error: '创建应用失败，请稍后重试' })
    }
  })

  app.patch('/api/admin/apps/:id', { preHandler: auth }, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return

    const { id } = request.params as { id: string }
    const parsed = updateBodySchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return reply.code(400).send({ error: BAD_BODY })
    }

    try {
      const patch: {
        name?: string
        enabled?: boolean
        keyHash?: string
        keyPrefix?: string
      } = {}
      if (parsed.data.name !== undefined) patch.name = parsed.data.name
      if (parsed.data.enabled !== undefined) patch.enabled = parsed.data.enabled

      // 轮换：生成新明文 key，同时替换哈希与前缀；旧 key 立即失效
      const rotatedKey = parsed.data.rotateKey === true ? generateAppKey() : undefined
      if (rotatedKey !== undefined) {
        patch.keyHash = hashAppKey(rotatedKey)
        patch.keyPrefix = keyPrefixOf(rotatedKey)
      }

      const row = await repos.apps.update(id, patch)
      if (row === null) {
        return reply.code(404).send({ error: '应用不存在' })
      }

      await recordAudit(
        deps.audit,
        {
          actorId: request.imUser?.id ?? '',
          action: 'admin.app_update',
          targetType: 'app',
          targetId: row.id,
          detail: {
            appId: row.id,
            fields: Object.keys(parsed.data).filter((key) => key !== 'rotateKey'),
            rotated: rotatedKey !== undefined
          },
          ip: requestIp(request)
        },
        (error) => request.log.warn({ err: error }, '审计日志写入失败（admin.app_update）')
      )

      // 只有轮换时才带 key；其余更新不带，避免客户端误以为每次都能拿到明文
      return reply.send(
        rotatedKey === undefined ? { app: toPublicApp(row) } : { app: toPublicApp(row), key: rotatedKey }
      )
    } catch (error) {
      request.log.error({ err: error }, '更新应用失败')
      return reply.code(500).send({ error: '更新应用失败，请稍后重试' })
    }
  })

  app.delete('/api/admin/apps/:id', { preHandler: auth }, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return

    const { id } = request.params as { id: string }
    try {
      const row = await repos.apps.update(id, { enabled: false })
      if (row === null) {
        return reply.code(404).send({ error: '应用不存在' })
      }

      await recordAudit(
        deps.audit,
        {
          actorId: request.imUser?.id ?? '',
          action: 'admin.app_delete',
          targetType: 'app',
          targetId: row.id,
          detail: { appId: row.id, name: row.name },
          ip: requestIp(request)
        },
        (error) => request.log.warn({ err: error }, '审计日志写入失败（admin.app_delete）')
      )

      return reply.send({ ok: true, app: toPublicApp(row) })
    } catch (error) {
      request.log.error({ err: error }, '删除应用失败')
      return reply.code(500).send({ error: '删除应用失败，请稍后重试' })
    }
  })
}
