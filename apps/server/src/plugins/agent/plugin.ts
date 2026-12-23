import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { requireSession } from '../../auth/session.ts'
import { UpstreamAuthError } from '../../auth/ssoTokens.ts'
import { ChatError } from '../../chat/errors.ts'
import type { ImPlugin, ImPluginContext } from '../types.ts'
import { UPSTREAM_AUDIENCE } from '../types.ts'
import { streamAgentChat } from './stream.ts'

interface AgentRequestOptions {
  userId: string
  method: string
  path: string
  query?: Record<string, string | undefined>
  body?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sendAgentError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown
): FastifyReply {
  if (error instanceof ChatError) {
    return reply.code(error.status).send({ error: error.message })
  }
  request.log.error({ err: error }, 'Agent 插件处理失败')
  return reply.code(500).send({ error: '服务器内部错误，请稍后重试' })
}

function upstreamDetail(body: unknown, fallback: string): string {
  if (isRecord(body)) {
    if (typeof body.error === 'string' && body.error.trim() !== '') return body.error
    if (typeof body.detail === 'string' && body.detail.trim() !== '') return body.detail
  }
  return fallback
}

async function getAgentToken(
  ctx: ImPluginContext,
  userId: string,
  force: boolean
): Promise<string> {
  try {
    return await ctx.getUpstreamToken(userId, UPSTREAM_AUDIENCE.agent, { force })
  } catch (error) {
    if (error instanceof UpstreamAuthError) {
      throw new ChatError(error.message, error.code === 'reauth' ? 403 : 502)
    }
    throw error
  }
}

async function requestAgent(
  ctx: ImPluginContext,
  options: AgentRequestOptions
): Promise<unknown> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await getAgentToken(ctx, options.userId, attempt > 0)
    let url: URL
    try {
      url = new URL(
        `${ctx.config.agentBaseUrl.replace(/\/+$/, '')}${options.path}`
      )
    } catch {
      throw new ChatError('Agent 服务地址配置有误', 502)
    }
    if (options.query !== undefined) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined && value !== '') url.searchParams.set(key, value)
      }
    }
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer ${token}`
    }
    let body: string | undefined
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(options.body)
    }
    let response: Response
    try {
      response = await ctx.fetchImpl(url.toString(), {
        method: options.method,
        headers,
        ...(body === undefined ? {} : { body }),
        signal: AbortSignal.timeout(30_000)
      })
    } catch {
      throw new ChatError('Agent 服务暂时不可用，请稍后重试', 502)
    }
    const text = await response.text().catch(() => '')
    let parsed: unknown = null
    if (text.trim() !== '') {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = null
      }
    }
    if (response.status === 401) {
      if (attempt === 0) continue
      throw new ChatError('Agent 授权失败，请重新登录企业账号', 403)
    }
    if (!response.ok) {
      const message = upstreamDetail(
        parsed,
        `Agent 服务请求失败（${response.status}）`
      )
      const passThrough = [400, 403, 404, 409, 429]
      throw new ChatError(
        message,
        passThrough.includes(response.status) ? response.status : 502
      )
    }
    return parsed
  }
  throw new ChatError('Agent 授权失败，请重新登录企业账号', 403)
}

/**
 * Agent 插件（零号员工）：封装原 Agent 平台接口（状态、会话历史、消息、发起对话），
 * 在 IM 中以当前登录用户身份换取 agent 受众令牌后调用，不共享服务账号。
 */
export function registerAgentPluginRoutes(
  app: FastifyInstance,
  ctx: ImPluginContext
): void {
  const auth = requireSession(ctx.repos)

  const handle = async (
    request: FastifyRequest,
    reply: FastifyReply,
    fn: (userId: string) => Promise<unknown>
  ): Promise<FastifyReply> => {
    const user = request.imUser
    if (user === undefined) return reply.code(401).send({ error: '未登录' })
    try {
      const data = await fn(user.id)
      if (data === null || data === undefined) {
        return reply.code(204).send()
      }
      return reply.send(data)
    } catch (error) {
      return sendAgentError(request, reply, error)
    }
  }

  app.get('/api/agent/status', { preHandler: auth }, (request, reply) =>
    handle(request, reply, (userId) =>
      requestAgent(ctx, { userId, method: 'GET', path: '/api/agent/status' })
    )
  )

  app.get('/api/agent/sessions', { preHandler: auth }, (request, reply) =>
    handle(request, reply, (userId) => {
      const query = request.query as { limit?: unknown }
      const raw =
        typeof query.limit === 'string' && /^\d+$/.test(query.limit)
          ? Number(query.limit)
          : 10
      const limit = String(Math.max(1, Math.min(50, raw)))
      return requestAgent(ctx, {
        userId,
        method: 'GET',
        path: '/api/agent/sessions/history',
        query: { limit, scope: 'mine' }
      })
    })
  )

  app.get(
    '/api/agent/sessions/messages',
    { preHandler: auth },
    (request, reply) =>
      handle(request, reply, (userId) => {
        const query = request.query as { session_id?: unknown }
        const sessionId =
          typeof query.session_id === 'string' ? query.session_id.trim() : ''
        if (sessionId === '') {
          throw new ChatError('缺少 session_id', 400)
        }
        return requestAgent(ctx, {
          userId,
          method: 'GET',
          path: '/api/agent/sessions/messages',
          query: { session_id: sessionId }
        })
      })
  )

  app.post('/api/agent/chat', { preHandler: auth }, (request, reply) =>
    handle(request, reply, async (userId) => {
      if (!isRecord(request.body)) {
        throw new ChatError('请求体格式不正确', 400)
      }
      const rawMessage = request.body.message
      const message = typeof rawMessage === 'string' ? rawMessage.trim() : ''
      if (message === '') {
        throw new ChatError('消息内容不能为空', 400)
      }
      const body: Record<string, unknown> = { message }
      if (
        typeof request.body.session_id === 'string' &&
        request.body.session_id.trim() !== ''
      ) {
        body.session_id = request.body.session_id.trim()
      }
      return requestAgent(ctx, {
        userId,
        method: 'POST',
        path: '/api/chat',
        body
      })
    })
  )

  // 同步提问：服务端消费上游 SSE，聚合完成后一次性返回回答，供工作台 AI 助手使用。
  app.post('/api/agent/ask', { preHandler: auth }, (request, reply) =>
    handle(request, reply, async (userId) => {
      if (!isRecord(request.body)) {
        throw new ChatError('请求体格式不正确', 400)
      }
      const rawMessage = request.body.message
      const message = typeof rawMessage === 'string' ? rawMessage.trim() : ''
      if (message === '') {
        throw new ChatError('消息内容不能为空', 400)
      }
      const sessionId =
        typeof request.body.session_id === 'string' && request.body.session_id.trim() !== ''
          ? request.body.session_id.trim()
          : undefined
      const result = await streamAgentChat(ctx, userId, {
        message,
        ...(sessionId === undefined ? {} : { sessionId })
      })
      return {
        session_id: result.sessionId,
        content: result.content
      }
    })
  )
}

export const agentPlugin: ImPlugin = {
  id: 'agent',
  name: 'agent',
  description: '零号员工 Agent：运行状态、会话历史与发起对话',
  register(app, ctx) {
    registerAgentPluginRoutes(app, ctx)
  }
}
