import type { FastifyInstance, FastifyReply } from 'fastify'
import { requireSession } from '../../auth/session.ts'
import { UpstreamAuthError } from '../../auth/ssoTokens.ts'
import { ChatError } from '../../chat/errors.ts'
import type { ImPlugin, ImPluginContext } from '../types.ts'
import { UPSTREAM_AUDIENCE } from '../types.ts'

interface MarketJsonResult {
  status: number
  body: Record<string, unknown> | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function upstreamDetail(body: Record<string, unknown> | null, fallback: string): string {
  if (body === null) return fallback
  for (const key of ['error', 'detail', 'message']) {
    const value = body[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return fallback
}

/**
 * Market AI 插件：IM 工作台 AI 问答的薄代理。
 * 只负责：当前用户 SSO 会话 → Market SSE/OBO 令牌 → 调 Market 零号员工会话运行时。
 * 人设、工具、审批、会话历史全部由 Market 持有；IM 不直连模型。
 */
export function registerMarketAiRoutes(app: FastifyInstance, ctx: ImPluginContext): void {
  const auth = requireSession(ctx.repos)

  async function marketToken(userId: string, force: boolean): Promise<string> {
    try {
      return await ctx.getUpstreamToken(userId, UPSTREAM_AUDIENCE.market, { force })
    } catch (error) {
      if (error instanceof UpstreamAuthError) {
        throw new ChatError(error.message, error.code === 'reauth' ? 403 : 502)
      }
      throw error
    }
  }

  async function callMarket(
    userId: string,
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 120_000
  ): Promise<MarketJsonResult> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await marketToken(userId, attempt > 0)
      let url: URL
      try {
        url = new URL(`${ctx.config.marketBaseUrl.replace(/\/+$/, '')}${path}`)
      } catch {
        throw new ChatError('Market 服务地址配置有误', 502)
      }
      const headers: Record<string, string> = {
        accept: 'application/json',
        authorization: `Bearer ${token}`
      }
      let payload: string | undefined
      if (body !== undefined) {
        headers['content-type'] = 'application/json'
        payload = JSON.stringify(body)
      }
      let response: Response
      try {
        response = await ctx.fetchImpl(url.toString(), {
          method,
          headers,
          ...(payload === undefined ? {} : { body: payload }),
          signal: AbortSignal.timeout(timeoutMs)
        })
      } catch {
        throw new ChatError('Market 服务暂时不可用，请稍后重试', 502)
      }
      const text = await response.text().catch(() => '')
      let parsed: Record<string, unknown> | null = null
      if (text.trim() !== '') {
        try {
          const value: unknown = JSON.parse(text)
          parsed = isRecord(value) ? value : null
        } catch {
          parsed = null
        }
      }
      if (response.status === 401 && attempt === 0) continue
      if (response.status === 401) {
        throw new ChatError('Market 授权失败，请重新登录企业账号', 403)
      }
      if (!response.ok) {
        const passThrough = [400, 403, 404, 409, 429, 503]
        throw new ChatError(
          upstreamDetail(parsed, `Market 服务请求失败（${response.status}）`),
          passThrough.includes(response.status) ? response.status : 502
        )
      }
      return { status: response.status, body: parsed }
    }
    throw new ChatError('Market 授权失败，请重新登录企业账号', 403)
  }

  const handle = async (
    reply: FastifyReply,
    userId: string,
    fn: (userId: string) => Promise<unknown>
  ): Promise<FastifyReply> => {
    try {
      const data = await fn(userId)
      return reply.header('Cache-Control', 'no-store').send(data)
    } catch (error) {
      if (error instanceof ChatError) return reply.code(error.status).send({ error: error.message })
      return reply.code(502).send({ error: 'Market AI 服务暂时不可用' })
    }
  }

  app.post('/api/ai/ask', { preHandler: auth }, (request, reply) => {
    const user = request.imUser
    if (user === undefined) return reply.code(401).send({ error: '未登录' })
    return handle(reply, user.id, async (userId) => {
      const body = isRecord(request.body) ? request.body : {}
      const rawMessage = body.message
      const message = typeof rawMessage === 'string' ? rawMessage.trim() : ''
      if (message === '') throw new ChatError('消息内容不能为空', 400)
      if (Array.from(message).length > 4000) throw new ChatError('消息内容过长', 400)

      let conversationId =
        typeof body.conversation_id === 'string' ? body.conversation_id.trim() : ''
      if (conversationId === '') {
        const agent = encodeURIComponent(ctx.config.marketAgent)
        const created = await callMarket(
          userId,
          'POST',
          `/api/runtime/agents/${agent}/conversations`,
          { title: '', channel: 'im', context: { source: 'im-workbench', userId } }
        )
        const id = created.body?.id
        if (typeof id !== 'string' || id === '') {
          throw new ChatError('Market 会话创建失败', 502)
        }
        conversationId = id
      }

      const result = await callMarket(
        userId,
        'POST',
        `/api/runtime/conversations/${encodeURIComponent(conversationId)}/messages`,
        { message }
      )
      const data = result.body ?? {}
      const status = typeof data.status === 'string' ? data.status : 'completed'
      const approvals = Array.isArray(data.approvals) ? data.approvals : []
      let content = typeof data.output === 'string' ? data.output : ''
      if (status === 'waiting_approval') {
        const names = approvals
          .map((item) => (isRecord(item) && typeof item.tool_name === 'string' ? item.tool_name : ''))
          .filter((item) => item !== '')
          .join('、')
        content = `该操作需要人工审批${names === '' ? '' : `（${names}）`}，请前往能力平台审批中心处理后再继续提问。`
      }
      if (content.trim() === '') content = 'AI 没有返回内容，请换个说法再试。'
      return {
        conversation_id: conversationId,
        run_id: typeof data.run_id === 'string' ? data.run_id : '',
        content,
        status,
        approvals
      }
    })
  })
}

export const aiPlugin: ImPlugin = {
  id: 'ai',
  name: 'ai',
  description: 'Market 零号员工问答代理（工作台 AI 助手）',
  register(app, ctx) {
    registerMarketAiRoutes(app, ctx)
  }
}
