import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { ChatError } from '../chat/errors.ts'
import { listConversations } from '../chat/conversations.ts'
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  listMessages,
  type MessageWithAttachment
} from '../chat/messages.ts'
import {
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  searchMessages
} from '../chat/search.ts'
import { listGroupFiles } from '../chat/groupFiles.ts'
import { requireAppKey } from '../inbound/auth.ts'
import type { BotRow, Repos } from '../repos/types.ts'

/**
 * 机器人只读工具接口（供外部智能体平台在机器人身份下取证）。
 *
 * 鉴权：`Authorization: Bearer <App Key>`，并要求该应用绑定了可用机器人（Bot.appId）。
 * 权限边界与用户接口一致：只允许访问机器人自己作为成员的会话；
 * 非成员、会话不存在统一 404，不泄露会话是否存在。本文件只注册只读 GET。
 *
 * 路由前缀 `/api/agent`：
 * - GET /me
 * - GET /conversations
 * - GET /conversations/:id/messages
 * - GET /search/messages
 * - GET /conversations/:id/files
 */

declare module 'fastify' {
  interface FastifyRequest {
    imAgentBot?: BotRow
  }
}

const CONVERSATION_NOT_FOUND = { error: '会话不存在' } as const

/** 解析正整数查询参数（与 chat/routes.ts 同口径：只认纯十进制数字串） */
function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined
  return parsed
}

function sendAgentError(request: FastifyRequest, reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ChatError) {
    return reply.code(error.status).send({ error: error.message })
  }
  request.log.error({ err: error }, '机器人工具接口处理失败')
  return reply.code(500).send({ error: '服务器内部错误，请稍后重试' })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 把消息行收敛成适合智能体消费的证据结构：不暴露附件 objectKey 等存储细节 */
function toAgentMessage(row: MessageWithAttachment) {
  const content = isRecord(row.content) ? row.content : {}
  const text = typeof content.text === 'string' ? content.text : ''
  const attachment =
    row.attachment === null || row.attachment === undefined
      ? null
      : {
          id: row.attachment.id,
          name: row.attachment.name,
          size: row.attachment.size,
          mime: row.attachment.mime,
          kind: row.attachment.kind
        }
  return {
    messageId: row.id,
    conversationId: row.conversationId,
    seq: row.seq,
    senderId: row.senderId,
    senderName: row.sender.name,
    type: row.type,
    text,
    ...(content.card === undefined ? {} : { card: content.card }),
    ...(attachment === null ? {} : { attachment }),
    ...(row.revokedAt === null ? {} : { revoked: true }),
    createdAt: row.createdAt
  }
}

export interface AgentToolRouteDeps {
  repos: Repos
}

export function registerAgentToolRoutes(
  app: FastifyInstance,
  deps: AgentToolRouteDeps
): void {
  const appKeyAuth = requireAppKey(deps.repos)

  /** 在 App Key 鉴权之后解析绑定机器人；未绑定/已禁用返回 403 */
  const requireBot = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const app = request.imApp
    if (app === undefined) {
      await reply.code(401).send({ error: 'App 鉴权失败' })
      return
    }
    const bot = await deps.repos.bots.findByAppId(app.id)
    if (bot === null || !bot.enabled) {
      await reply.code(403).send({ error: '该应用未绑定可用的机器人' })
      return
    }
    request.imAgentBot = bot
  }

  const auth = [appKeyAuth, requireBot]

  app.get('/api/agent/me', { preHandler: auth }, async (request, reply) => {
    const bot = request.imAgentBot
    if (bot === undefined) return reply.code(401).send({ error: '未认证' })
    return reply.send({
      bot: { id: bot.id, userId: bot.userId, name: bot.name, appId: bot.appId }
    })
  })

  app.get('/api/agent/conversations', { preHandler: auth }, async (request, reply) => {
    const bot = request.imAgentBot
    if (bot === undefined) return reply.code(401).send({ error: '未认证' })
    const query = request.query as { limit?: unknown }
    const limit = Math.min(parsePositiveInt(query.limit) ?? 50, 100)
    try {
      const rows = await listConversations(deps.repos, bot.userId)
      const conversations = rows.slice(0, limit).map((row) => ({
        id: row.id,
        type: row.type,
        name:
          row.type === 'group'
            ? row.name.trim() || '群聊'
            : row.peer?.name.trim() || '私聊',
        lastActivity: row.lastActivity,
        lastMessage:
          row.lastMessage === null
            ? null
            : {
                text: row.lastMessage.text,
                senderId: row.lastMessage.senderId,
                createdAt: row.lastMessage.createdAt
              }
      }))
      return reply.send({ conversations })
    } catch (error) {
      return sendAgentError(request, reply, error)
    }
  })

  app.get(
    '/api/agent/conversations/:id/messages',
    { preHandler: auth },
    async (request, reply) => {
      const bot = request.imAgentBot
      if (bot === undefined) return reply.code(401).send({ error: '未认证' })
      const { id } = request.params as { id: string }
      if (id === '') return reply.code(404).send(CONVERSATION_NOT_FOUND)
      const query = request.query as { beforeSeq?: unknown; limit?: unknown }
      const beforeSeq = parsePositiveInt(query.beforeSeq)
      const limit = Math.min(parsePositiveInt(query.limit) ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)
      try {
        const rows = await listMessages(deps.repos, {
          conversationId: id,
          userId: bot.userId,
          ...(beforeSeq === undefined ? {} : { beforeSeq }),
          limit
        })
        return reply.send({
          conversationId: id,
          messages: rows.map(toAgentMessage)
        })
      } catch (error) {
        return sendAgentError(request, reply, error)
      }
    }
  )

  app.get('/api/agent/search/messages', { preHandler: auth }, async (request, reply) => {
    const bot = request.imAgentBot
    if (bot === undefined) return reply.code(401).send({ error: '未认证' })
    const query = request.query as {
      q?: unknown
      limit?: unknown
      beforeSeq?: unknown
      conversationId?: unknown
    }
    const limit = Math.min(
      parsePositiveInt(query.limit) ?? DEFAULT_SEARCH_LIMIT,
      MAX_SEARCH_LIMIT
    )
    const beforeSeq = parsePositiveInt(query.beforeSeq)
    const conversationId =
      typeof query.conversationId === 'string' && query.conversationId !== ''
        ? query.conversationId
        : undefined
    try {
      if (conversationId !== undefined) {
        // 显式指定会话时先判成员，和其余会话接口保持统一的 404 口径
        if (!(await deps.repos.conversations.isMember(conversationId, bot.userId))) {
          throw new ChatError('会话不存在', 404)
        }
      }
      const { results } = await searchMessages(deps.repos, {
        userId: bot.userId,
        q: query.q,
        limit,
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        ...(conversationId === undefined ? {} : { conversationId })
      })
      return reply.send({ results })
    } catch (error) {
      return sendAgentError(request, reply, error)
    }
  })

  app.get(
    '/api/agent/conversations/:id/files',
    { preHandler: auth },
    async (request, reply) => {
      const bot = request.imAgentBot
      if (bot === undefined) return reply.code(401).send({ error: '未认证' })
      const { id } = request.params as { id: string }
      if (id === '') return reply.code(404).send(CONVERSATION_NOT_FOUND)
      const query = request.query as { limit?: unknown; kind?: unknown; before?: unknown }
      const limit = parsePositiveInt(query.limit)
      try {
        const result = await listGroupFiles(deps.repos, {
          conversationId: id,
          userId: bot.userId,
          ...(limit === undefined ? {} : { limit }),
          kind: query.kind,
          before: query.before
        })
        return reply.send(result)
      } catch (error) {
        return sendAgentError(request, reply, error)
      }
    }
  )
}
