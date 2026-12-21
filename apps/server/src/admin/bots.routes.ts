import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { recordAudit, requestIp, type AuditLogger } from '../audit.ts'
import { requireSession } from '../auth/session.ts'
import { isWebhookHostAllowed } from '../chat/bots.ts'
import type { Config } from '../config.ts'
import type { Repos } from '../repos/types.ts'
import { generateAppKey, hashAppKey, keyPrefixOf } from '../inbound/appKeys.ts'

/**
 * 外部智能体机器人管理（仅管理员）：
 * - POST   /api/admin/bots        创建 User(type=bot) + Bot 记录
 * - GET    /api/admin/bots        列表
 * - PATCH  /api/admin/bots/:id    改名称 / 模式 / webhook / 绑定应用 / 启停
 * - DELETE /api/admin/bots/:id    软删：enabled=false 且 User.status='inactive'
 *
 * 软删而不是物理删：机器人的历史消息要能继续显示发送者。
 */

const BOT_NAME_MAX_LENGTH = 20
const BOT_SYSTEM_PROMPT_MAX_LENGTH = 4000
const BOT_WEBHOOK_URL_MAX_LENGTH = 500
const BOT_WEBHOOK_SECRET_MAX_LENGTH = 200

const nameSchema = z
  .string()
  .trim()
  .min(1, { message: '名称不能为空' })
  .max(BOT_NAME_MAX_LENGTH, { message: `名称不能超过 ${BOT_NAME_MAX_LENGTH} 字` })

/** 历史字段：外部模式下不再使用，保留以兼容旧数据与旧客户端 */
const systemPromptSchema = z
  .string()
  .max(BOT_SYSTEM_PROMPT_MAX_LENGTH, {
    message: `systemPrompt 不能超过 ${BOT_SYSTEM_PROMPT_MAX_LENGTH} 字`
  })

/** 历史字段：IM 已不再调用模型，保留以兼容旧数据 */
const modelSchema = z.string().trim().max(100)

const modeSchema = z.enum(['external', 'builtin'])

const webhookUrlSchema = z
  .string()
  .trim()
  .min(1, { message: 'webhookUrl 不能为空' })
  .max(BOT_WEBHOOK_URL_MAX_LENGTH, {
    message: `webhookUrl 不能超过 ${BOT_WEBHOOK_URL_MAX_LENGTH} 字`
  })
  .refine((value) => /^https?:\/\//i.test(value), {
    message: 'webhookUrl 必须是 http:// 或 https:// 开头的地址'
  })
  .refine(
    (value) => {
      try {
        new URL(value)
        return true
      } catch {
        return false
      }
    },
    { message: 'webhookUrl 不是合法地址' }
  )

const webhookSecretSchema = z
  .string()
  .max(BOT_WEBHOOK_SECRET_MAX_LENGTH, {
    message: `webhookSecret 不能超过 ${BOT_WEBHOOK_SECRET_MAX_LENGTH} 字`
  })

const createBodySchema = z.object({
  name: nameSchema,
  systemPrompt: systemPromptSchema.optional(),
  model: modelSchema.optional(),
  mode: modeSchema.optional(),
  webhookUrl: webhookUrlSchema.optional(),
  webhookSecret: webhookSecretSchema.optional(),
  appId: z.string().trim().min(1).optional()
})

const updateBodySchema = z
  .object({
    name: nameSchema.optional(),
    systemPrompt: systemPromptSchema.optional(),
    model: modelSchema.optional(),
    mode: modeSchema.optional(),
    webhookUrl: webhookUrlSchema.nullable().optional(),
    webhookSecret: webhookSecretSchema.nullable().optional(),
    appId: z.string().trim().min(1).nullable().optional(),
    enabled: z.boolean().optional()
  })
  .refine(
    (body) =>
      body.name !== undefined ||
      body.systemPrompt !== undefined ||
      body.model !== undefined ||
      body.mode !== undefined ||
      body.webhookUrl !== undefined ||
      body.webhookSecret !== undefined ||
      body.appId !== undefined ||
      body.enabled !== undefined,
    { message: '至少需要一个字段' }
  )

/** 请求体校验失败的统一中文提示 */
const BAD_BODY = `请求体有误：名称 1-${BOT_NAME_MAX_LENGTH} 字，webhookUrl 必须是 http(s) 地址且不超过 ${BOT_WEBHOOK_URL_MAX_LENGTH} 字`

export interface BotAdminRouteDeps {
  repos: Repos
  config: Config
  /** 审计（管理员操作）；未注入时不记 */
  audit?: AuditLogger
}

/** 白名单为空 = 外部机器人功能关闭；仍可管理已有机器人 */
export function isBotFeatureEnabled(config: Config): boolean {
  return config.botWebhookAllowedHosts.length > 0
}

/**
 * 注册机器人管理路由。
 * 非管理员 403、未登录 401；外部机器人白名单为空时创建 external 返回 400，
 * 但列表 / 启停仍可用（避免已有机器人在关闭功能后无法管理）。
 */
export function registerBotAdminRoutes(app: FastifyInstance, deps: BotAdminRouteDeps): void {
  const { repos, config } = deps
  const auth = requireSession(repos)

  /** 只有登录 + 管理员能进；返回收窄后的用户 */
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

  app.get('/api/admin/bots', { preHandler: auth }, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return
    try {
      return reply.send({ bots: await repos.bots.list() })
    } catch (error) {
      request.log.error({ err: error }, '机器人列表查询失败')
      return reply.code(500).send({ error: '服务器内部错误，请稍后重试' })
    }
  })

  app.post('/api/admin/bots', { preHandler: auth }, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return

    const parsed = createBodySchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return reply.code(400).send({ error: BAD_BODY })
    }

    const mode = parsed.data.mode ?? 'external'
    if (mode === 'external') {
      if (!isBotFeatureEnabled(config)) {
        return reply.code(400).send({
          error:
            '外部机器人功能未启用：请先在服务端配置 BOT_WEBHOOK_ALLOWED_HOSTS（逗号分隔的 host:port 白名单）'
        })
      }
      if (parsed.data.webhookUrl === undefined) {
        return reply.code(400).send({ error: 'mode=external 时必须提供 webhookUrl' })
      }
      if (!isWebhookHostAllowed(parsed.data.webhookUrl, config.botWebhookAllowedHosts)) {
        return reply.code(400).send({
          error: 'webhookUrl 不在 BOT_WEBHOOK_ALLOWED_HOSTS 白名单内（按 host:port 精确匹配）'
        })
      }
    }

    try {
      // 指定 App 时必须存在且启用；未指定则自动创建一个同名应用，
      // 明文 key 只在本次响应的 appKey 里返回一次（与 /api/admin/apps 一致）。
      let app =
        parsed.data.appId === undefined ? null : await repos.apps.findById(parsed.data.appId)
      if (parsed.data.appId !== undefined && (app === null || !app.enabled)) {
        return reply.code(400).send({ error: '指定的 App 不存在或已停用' })
      }
      let appKey: string | null = null
      if (app === null) {
        appKey = generateAppKey()
        app = await repos.apps.create({
          name: parsed.data.name,
          keyHash: hashAppKey(appKey),
          keyPrefix: keyPrefixOf(appKey),
          createdBy: request.imUser?.id ?? ''
        })
      }

      // ssoSub 用 bot:<随机 id>：保证唯一，也绝不会与真实工号冲突
      const botKey = randomUUID()
      const user = await repos.users.upsertBySsoSub({
        ssoSub: `bot:${botKey}`,
        name: parsed.data.name,
        dept: 'AI',
        status: 'active',
        isAdmin: false,
        type: 'bot'
      })
      const bot = await repos.bots.create({
        userId: user.id,
        name: parsed.data.name,
        systemPrompt: parsed.data.systemPrompt ?? '',
        model: parsed.data.model ?? '',
        mode,
        webhookUrl: parsed.data.webhookUrl ?? null,
        webhookSecret: parsed.data.webhookSecret ?? null,
        appId: app.id
      })

      await recordAudit(
        deps.audit,
        {
          actorId: request.imUser?.id ?? '',
          action: 'admin.bot_create',
          targetType: 'user',
          targetId: user.id,
          detail: { botId: bot.id, name: bot.name, mode: bot.mode, appId: app.id },
          ip: requestIp(request)
        },
        (error) => request.log.warn({ err: error }, '审计日志写入失败（admin.bot_create）')
      )

      // app 行的 keyHash 绝不返回；appKey 仅在自动创建时出现一次
      return reply.send({
        bot,
        app: {
          id: app.id,
          name: app.name,
          keyPrefix: app.keyPrefix,
          enabled: app.enabled
        },
        ...(appKey === null ? {} : { appKey })
      })
    } catch (error) {
      request.log.error({ err: error }, '创建机器人失败')
      return reply.code(500).send({ error: '创建机器人失败，请稍后重试' })
    }
  })

  app.patch('/api/admin/bots/:id', { preHandler: auth }, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return

    const { id } = request.params as { id: string }
    const parsed = updateBodySchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return reply.code(400).send({ error: BAD_BODY })
    }

    try {
      const existing = await repos.bots.findById(id)
      if (existing === null) {
        return reply.code(404).send({ error: '机器人不存在' })
      }

      const nextMode = parsed.data.mode ?? existing.mode
      if (nextMode === 'external') {
        const nextUrl =
          parsed.data.webhookUrl === undefined ? existing.webhookUrl : parsed.data.webhookUrl
        if (nextUrl === null || nextUrl === '') {
          return reply.code(400).send({ error: 'mode=external 时必须提供 webhookUrl' })
        }
        if (!isWebhookHostAllowed(nextUrl, config.botWebhookAllowedHosts)) {
          return reply.code(400).send({
            error: 'webhookUrl 不在 BOT_WEBHOOK_ALLOWED_HOSTS 白名单内（按 host:port 精确匹配）'
          })
        }
      }
      if (parsed.data.appId !== undefined && parsed.data.appId !== null) {
        const app = await repos.apps.findById(parsed.data.appId)
        if (app === null || !app.enabled) {
          return reply.code(400).send({ error: '指定的 App 不存在或已停用' })
        }
      }

      const bot = await repos.bots.update(id, parsed.data)
      if (bot === null) {
        return reply.code(404).send({ error: '机器人不存在' })
      }
      // 名称变了同步到 User：消息气泡、成员列表都读 User.name
      if (parsed.data.name !== undefined) {
        const user = await repos.users.findById(bot.userId)
        if (user !== null) {
          await repos.users.upsertBySsoSub({
            ssoSub: user.ssoSub,
            name: bot.name,
            dept: user.dept,
            status: user.status,
            isAdmin: user.isAdmin,
            type: user.type
          })
        }
      }

      await recordAudit(
        deps.audit,
        {
          actorId: request.imUser?.id ?? '',
          action: 'admin.bot_update',
          targetType: 'user',
          targetId: bot.userId,
          detail: {
            botId: bot.id,
            fields: Object.keys(parsed.data)
          },
          ip: requestIp(request)
        },
        (error) => request.log.warn({ err: error }, '审计日志写入失败（admin.bot_update）')
      )

      return reply.send({ bot })
    } catch (error) {
      request.log.error({ err: error }, '更新机器人失败')
      return reply.code(500).send({ error: '更新机器人失败，请稍后重试' })
    }
  })

  app.delete('/api/admin/bots/:id', { preHandler: auth }, async (request, reply) => {
    if (!(await requireAdmin(request, reply))) return

    const { id } = request.params as { id: string }
    try {
      const bot = await repos.bots.findById(id)
      if (bot === null) {
        return reply.code(404).send({ error: '机器人不存在' })
      }

      // 软删：Bot.enabled=false + User.status='inactive'；历史消息仍保留发送者
      await repos.bots.update(id, { enabled: false })
      await repos.users.updateStatus(bot.userId, 'inactive')

      await recordAudit(
        deps.audit,
        {
          actorId: request.imUser?.id ?? '',
          action: 'admin.bot_delete',
          targetType: 'user',
          targetId: bot.userId,
          detail: { botId: bot.id, name: bot.name },
          ip: requestIp(request)
        },
        (error) => request.log.warn({ err: error }, '审计日志写入失败（admin.bot_delete）')
      )

      return reply.send({ ok: true })
    } catch (error) {
      request.log.error({ err: error }, '删除机器人失败')
      return reply.code(500).send({ error: '删除机器人失败，请稍后重试' })
    }
  })
}
