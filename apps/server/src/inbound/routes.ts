import { z } from 'zod'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { AuditLogger } from '../audit.ts'
import type { MessageWithAttachment } from '../chat/messages.ts'
import { sendRateLimited, type RateLimit } from '../lib/ratelimit.ts'
import type { CallbackTokenCodec } from '../lib/callbackToken.ts'
import type { Repos } from '../repos/types.ts'
import { requireAppKey, requireInboundAuth, APP_UNAUTHORIZED } from './auth.ts'
import {
  deliverInboundMessage,
  InboundError,
  normalizeTarget,
  type InboundActor,
  type InboundTarget
} from './messages.ts'
import {
  buildTemplateCard,
  isCardTemplateName,
  type CardTemplateName
} from './templates.ts'

/**
 * 流程入口（入站）接口。
 *
 * 鉴权不读用户会话：
 * - `POST /api/inbound/messages`  业务系统用 App Key 推送，或 agent 平台用一次性回调令牌回复
 * - `POST /api/inbound/cards`     业务系统用 App Key + 内置模板推卡片
 *
 * 发出去的就是一条普通消息（sender 是机器人），实时事件与历史消息链路完全复用。
 * 限流按应用维度：每 App 每分钟 120 条，避免一个业务系统故障时打满整个 IM。
 */

/** 每 App 每分钟的入站消息上限 */
export const INBOUND_RATE_LIMIT = { limit: 120, windowMs: 60 * 1000 } as const

const targetSchema = z.object({
  conversationId: z.string().optional(),
  userIds: z.array(z.string()).optional()
})

const inboundMessageSchema = z.object({
  target: targetSchema,
  senderBotId: z.string(),
  type: z.enum(['card', 'text']),
  card: z.unknown().optional(),
  text: z.string().optional()
})

const inboundCardSchema = z.object({
  target: targetSchema,
  senderBotId: z.string(),
  template: z.string(),
  data: z.unknown().optional()
})

export interface InboundRouteDeps {
  repos: Repos
  /** 一次性回调令牌编解码器（SESSION_SECRET 派生） */
  callbackTokens: CallbackTokenCodec
  audit?: AuditLogger
  /** 入站限流；未注入时不限流（本地开发/单测） */
  rateLimit?: RateLimit
  /** 回调白名单（CARD_CALLBACK_ALLOWED_HOSTS），模板的 callbackUrl 必须命中 */
  callbackAllowedHosts: readonly string[]
  /** 落库后的广播出口；未注入时只落库 */
  publish?: (conversationId: string, message: MessageWithAttachment) => Promise<void>
}

/** 统一错误出口：业务错误原样回，未知异常只回 500 且细节进日志 */
function sendInboundError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown
): FastifyReply {
  if (error instanceof InboundError) {
    return reply.code(error.status).send({ error: error.message })
  }
  request.log.error({ err: error }, '入站消息处理失败')
  return reply.code(500).send({ error: '服务器内部错误，请稍后重试' })
}

/** 取回鉴权阶段挂上的应用；类型收窄，理论上 preHandler 已保证存在 */
function currentApp(request: FastifyRequest) {
  const app = request.imApp
  if (app === undefined) throw new InboundError(APP_UNAUTHORIZED, 401)
  return app
}

export function registerInboundRoutes(app: FastifyInstance, deps: InboundRouteDeps): void {
  const appAuth = requireAppKey(deps.repos)
  const inboundAuth = requireInboundAuth({
    repos: deps.repos,
    callbackTokens: deps.callbackTokens
  })

  /**
   * 限流 preHandler：必须排在鉴权之后（要用 app.id 作为维度）。
   * Redis 故障时由 rateLimit 自身降级放行，这里不额外处理。
   */
  const limitInbound = async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> => {
    if (deps.rateLimit === undefined) return
    const current = request.imApp
    if (current === undefined) return
    const result = await deps.rateLimit({
      key: `inbound:${current.id}`,
      ...INBOUND_RATE_LIMIT
    })
    if (!result.allowed) {
      await sendRateLimited(reply, result.retryAfterSeconds)
    }
  }

  const baseDeps = {
    repos: deps.repos,
    ...(deps.audit === undefined ? {} : { audit: deps.audit }),
    ...(deps.publish === undefined ? {} : { publish: deps.publish }),
    onError: (error: unknown) => app.log.warn({ err: error }, '入站消息广播/审计异常')
  }

  app.post(
    '/api/inbound/messages',
    { preHandler: [inboundAuth, limitInbound] },
    async (request, reply) => {
      const parsed = inboundMessageSchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.code(400).send({
          error:
            '请求体有误：target 需提供 conversationId 或 userIds；senderBotId 不能为空；type 为 card 或 text'
        })
      }

      try {
        const target: InboundTarget = parsed.data.target
        // 在落库前先把 target 形状判掉：两者都给 / 都不给都是 400
        normalizeTarget(target)

        const callback = request.imCallback
        let actor: InboundActor
        if (callback !== undefined) {
          // 令牌分支：只允许回复令牌绑定的那个会话与机器人，且不接受 userIds 扇出
          if (target.userIds !== undefined) {
            throw new InboundError('一次性回调令牌只能回复原会话，不支持 userIds 目标', 400)
          }
          if (target.conversationId !== callback.conversationId) {
            throw new InboundError('一次性回调令牌与会话不匹配', 401)
          }
          if (parsed.data.senderBotId !== callback.botId) {
            throw new InboundError('一次性回调令牌与机器人不匹配', 401)
          }
          actor = { id: callback.botId, source: 'callback' }
        } else {
          const current = currentApp(request)
          actor = { id: current.id, name: current.name, source: 'app' }
        }

        const result = await deliverInboundMessage(baseDeps, {
          actor,
          target,
          senderBotId: parsed.data.senderBotId,
          type: parsed.data.type,
          card: parsed.data.card,
          text: parsed.data.text,
          ip: request.ip
        })
        return reply.send(result)
      } catch (error) {
        return sendInboundError(request, reply, error)
      }
    }
  )

  app.post(
    '/api/inbound/cards',
    { preHandler: [appAuth, limitInbound] },
    async (request, reply) => {
      const current = currentApp(request)
      const parsed = inboundCardSchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.code(400).send({
          error:
            '请求体有误：target 需提供 conversationId 或 userIds；senderBotId 不能为空；template 必须是 daily_report、approval 或 alert'
        })
      }

      const template: unknown = parsed.data.template
      if (!isCardTemplateName(template)) {
        return reply.code(400).send({
          error: 'template 必须是 daily_report、approval 或 alert'
        })
      }

      try {
        normalizeTarget(parsed.data.target)

        const built = buildTemplateCard({
          template: template as CardTemplateName,
          data: parsed.data.data,
          allowedHosts: deps.callbackAllowedHosts,
          source: current.name
        })
        if (!built.ok) {
          return reply.code(400).send({ error: `卡片模板有误：${built.reason}` })
        }

        const result = await deliverInboundMessage(baseDeps, {
          actor: { id: current.id, name: current.name, source: 'app' },
          target: parsed.data.target,
          senderBotId: parsed.data.senderBotId,
          type: 'card',
          card: built.card,
          ip: request.ip
        })
        return reply.send(result)
      } catch (error) {
        return sendInboundError(request, reply, error)
      }
    }
  )
}
