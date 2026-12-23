import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { requireSession } from '../../auth/session.ts'
import { UpstreamAuthError } from '../../auth/ssoTokens.ts'
import { ChatError } from '../../chat/errors.ts'
import type { ImPlugin, ImPluginContext } from '../types.ts'
import { UPSTREAM_AUDIENCE } from '../types.ts'

interface RagRequestOptions {
  userId: string
  method: string
  path: string
  query?: Record<string, string | undefined>
  body?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sendNotesError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown
): FastifyReply {
  if (error instanceof ChatError) {
    return reply.code(error.status).send({ error: error.message })
  }
  request.log.error({ err: error }, '笔记插件处理失败')
  return reply.code(500).send({ error: '服务器内部错误，请稍后重试' })
}

function upstreamDetail(body: unknown, fallback: string): string {
  if (isRecord(body) && body.detail !== undefined) {
    const detail = body.detail
    if (typeof detail === 'string' && detail.trim() !== '') return detail
    if (Array.isArray(detail) && detail.length > 0) {
      const first = detail[0]
      if (isRecord(first) && typeof first.msg === 'string') return first.msg
    }
  }
  return fallback
}

async function getRagToken(
  ctx: ImPluginContext,
  userId: string,
  force: boolean
): Promise<string> {
  try {
    return await ctx.getUpstreamToken(userId, UPSTREAM_AUDIENCE.rag, { force })
  } catch (error) {
    if (error instanceof UpstreamAuthError) {
      throw new ChatError(error.message, error.code === 'reauth' ? 403 : 502)
    }
    throw error
  }
}

/** 以用户身份调用 RAG 现有笔记接口；401 时强制刷新下游令牌重试一次。 */
async function requestRag(
  ctx: ImPluginContext,
  options: RagRequestOptions
): Promise<unknown> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await getRagToken(ctx, options.userId, attempt > 0)
    let url: URL
    try {
      url = new URL(
        `${ctx.config.ragBaseUrl.replace(/\/+$/, '')}${options.path}`
      )
    } catch {
      throw new ChatError('笔记服务地址配置有误', 502)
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
      throw new ChatError('笔记服务暂时不可用，请稍后重试', 502)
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
      throw new ChatError('笔记授权已失效，请重新登录企业账号', 403)
    }
    if (!response.ok) {
      const message = upstreamDetail(
        parsed,
        `笔记服务请求失败（${response.status}）`
      )
      const status =
        response.status === 404 || response.status === 400 || response.status === 409
          ? response.status
          : response.status === 403
            ? 403
            : 502
      throw new ChatError(message, status)
    }
    return parsed
  }
  throw new ChatError('笔记授权已失效，请重新登录企业账号', 403)
}

/**
 * 笔记插件：封装 RAG 现有笔记/笔记本/语义搜索接口，在 IM 内提供统一能力。
 * 鉴权使用 IM 会话，服务端代用户换取 RAG 可接受的 gateway 受众令牌。
 */
export function registerNotesRoutes(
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
      return sendNotesError(request, reply, error)
    }
  }

  app.get('/api/notes/notebooks', { preHandler: auth }, (request, reply) =>
    handle(request, reply, (userId) =>
      requestRag(ctx, { userId, method: 'GET', path: '/api/notebooks' })
    )
  )

  app.get('/api/notes/recent', { preHandler: auth }, (request, reply) =>
    handle(request, reply, (userId) => {
      const query = request.query as { limit?: unknown }
      const limit =
        typeof query.limit === 'string' && /^\d+$/.test(query.limit)
          ? query.limit
          : undefined
      return requestRag(ctx, {
        userId,
        method: 'GET',
        path: '/api/me/recent-pages',
        query: { limit }
      })
    })
  )

  app.get('/api/notes', { preHandler: auth }, (request, reply) =>
    handle(request, reply, (userId) => {
      const query = request.query as {
        notebook_id?: unknown
        page?: unknown
        page_size?: unknown
      }
      return requestRag(ctx, {
        userId,
        method: 'GET',
        path: '/api/pages',
        query: {
          notebook_id:
            typeof query.notebook_id === 'string' ? query.notebook_id : undefined,
          page: typeof query.page === 'string' ? query.page : undefined,
          page_size:
            typeof query.page_size === 'string' ? query.page_size : undefined
        }
      })
    })
  )

  app.post('/api/notes/search', { preHandler: auth }, (request, reply) =>
    handle(request, reply, async (userId) => {
      if (!isRecord(request.body)) {
        throw new ChatError('请求体格式不正确', 400)
      }
      const rawQuery = request.body.query
      const query = typeof rawQuery === 'string' ? rawQuery.trim() : ''
      if (query === '') {
        throw new ChatError('搜索关键词不能为空', 400)
      }
      const rawTopK = request.body.top_k
      const topK =
        typeof rawTopK === 'number' && Number.isFinite(rawTopK)
          ? Math.max(1, Math.min(50, Math.floor(rawTopK)))
          : 20
      return requestRag(ctx, {
        userId,
        method: 'POST',
        path: '/api/search',
        body: { query, top_k: topK, mode: 'fast', include_code: false }
      })
    })
  )

  app.post('/api/notes', { preHandler: auth }, (request, reply) =>
    handle(request, reply, async (userId) => {
      if (!isRecord(request.body)) {
        throw new ChatError('请求体格式不正确', 400)
      }
      const body: Record<string, unknown> = {}
      if (typeof request.body.title === 'string') body.title = request.body.title
      if (typeof request.body.content === 'string') body.content = request.body.content
      if (
        typeof request.body.notebook_id === 'string' &&
        request.body.notebook_id !== ''
      ) {
        body.notebook_id = request.body.notebook_id
      }
      return requestRag(ctx, {
        userId,
        method: 'POST',
        path: '/api/pages',
        body
      })
    })
  )

  app.get('/api/notes/:id', { preHandler: auth }, (request, reply) =>
    handle(request, reply, (userId) => {
      const { id } = request.params as { id: string }
      if (id === '') throw new ChatError('笔记不存在', 404)
      return requestRag(ctx, {
        userId,
        method: 'GET',
        path: `/api/pages/${encodeURIComponent(id)}`
      })
    })
  )

  app.put('/api/notes/:id', { preHandler: auth }, (request, reply) =>
    handle(request, reply, async (userId) => {
      const { id } = request.params as { id: string }
      if (id === '') throw new ChatError('笔记不存在', 404)
      if (!isRecord(request.body)) {
        throw new ChatError('请求体格式不正确', 400)
      }
      const body: Record<string, unknown> = {}
      if (typeof request.body.title === 'string') body.title = request.body.title
      if (typeof request.body.content === 'string') body.content = request.body.content
      if (Object.keys(body).length === 0) {
        throw new ChatError('没有需要修改的内容', 400)
      }
      return requestRag(ctx, {
        userId,
        method: 'PUT',
        path: `/api/pages/${encodeURIComponent(id)}`,
        body
      })
    })
  )

  app.delete('/api/notes/:id', { preHandler: auth }, (request, reply) =>
    handle(request, reply, (userId) => {
      const { id } = request.params as { id: string }
      if (id === '') throw new ChatError('笔记不存在', 404)
      return requestRag(ctx, {
        userId,
        method: 'DELETE',
        path: `/api/pages/${encodeURIComponent(id)}`
      })
    })
  )

  app.post('/api/notes/:id/recent', { preHandler: auth }, (request, reply) =>
    handle(request, reply, (userId) => {
      const { id } = request.params as { id: string }
      if (id === '') throw new ChatError('笔记不存在', 404)
      return requestRag(ctx, {
        userId,
        method: 'POST',
        path: '/api/me/recent-pages',
        body: { page_id: id }
      })
    })
  )
}

export const notesPlugin: ImPlugin = {
  id: 'notes',
  name: '笔记',
  description: '封装 RAG 现有笔记能力：笔记本、笔记列表/编辑/删除与语义搜索',
  register(app, ctx) {
    registerNotesRoutes(app, ctx)
  }
}
