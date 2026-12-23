import { UpstreamAuthError } from '../../auth/ssoTokens.ts'
import { ChatError } from '../../chat/errors.ts'
import type { ImPluginContext } from '../types.ts'
import { UPSTREAM_AUDIENCE } from '../types.ts'

export interface AgentStreamOptions {
  message: string
  /** 不传时由 Agent 新建会话；传了则续聊（仅支持 web: 前缀会话） */
  sessionId?: string
  /** 单次等待上限；Agent 多轮工具调用可能较慢 */
  timeoutMs?: number
}

export interface AgentStreamResult {
  sessionId: string
  content: string
}

interface SseEvent {
  type?: unknown
  content?: unknown
  session_id?: unknown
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseEventBlock(block: string): SseEvent | null {
  const dataLines: string[] = []
  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart())
    }
  }
  if (dataLines.length === 0) return null
  try {
    const parsed = JSON.parse(dataLines.join('\n')) as unknown
    return isRecord(parsed) ? (parsed as SseEvent) : null
  } catch {
    return null
  }
}

function upstreamMessage(body: unknown, fallback: string): string {
  if (isRecord(body)) {
    if (typeof body.error === 'string' && body.error.trim() !== '') return body.error
    if (typeof body.detail === 'string' && body.detail.trim() !== '') return body.detail
  }
  return fallback
}

/**
 * 调用零号员工 Agent 的 `/api/chat/stream`，在 IM 服务端聚合 token 与 done 事件，
 * 返回最终回答。用于工作台 AI 助手同步提问与每日简报分析，前端无需处理 SSE。
 */
export async function streamAgentChat(
  ctx: ImPluginContext,
  userId: string,
  options: AgentStreamOptions
): Promise<AgentStreamResult> {
  const timeoutMs = options.timeoutMs ?? 120_000
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await getAgentToken(ctx, userId, attempt > 0)
    const base = ctx.config.agentBaseUrl.replace(/\/+$/, '')
    let url: URL
    try {
      url = new URL(`${base}/api/chat/stream`)
    } catch {
      throw new ChatError('Agent 服务地址配置有误', 502)
    }
    const body: Record<string, unknown> = { message: options.message }
    if (options.sessionId !== undefined && options.sessionId.trim() !== '') {
      body.session_id = options.sessionId.trim()
    }
    let response: Response
    try {
      response = await ctx.fetchImpl(url.toString(), {
        method: 'POST',
        headers: {
          accept: 'text/event-stream',
          authorization: `Bearer ${token}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      })
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new ChatError('Agent 思考超时，请稍后重试', 504)
      }
      throw new ChatError('Agent 服务暂时不可用，请稍后重试', 502)
    }

    if (response.status === 401) {
      if (attempt === 0) continue
      throw new ChatError('Agent 授权失败，请重新登录企业账号', 403)
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      let parsed: unknown = null
      try {
        parsed = text.trim() === '' ? null : (JSON.parse(text) as unknown)
      } catch {
        parsed = null
      }
      const message = upstreamMessage(parsed, `Agent 服务请求失败（${response.status}）`)
      const passThrough = [400, 403, 404, 409, 429]
      throw new ChatError(message, passThrough.includes(response.status) ? response.status : 502)
    }
    if (response.body === null) {
      throw new ChatError('Agent 服务未返回响应内容', 502)
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let doneContent = ''
    let hasDone = false
    let streamError = ''
    let resolvedSessionId = options.sessionId ?? ''
    const tokens: string[] = []

    const handleBlock = (block: string): void => {
      const event = parseEventBlock(block)
      if (event === null) return
      const type = typeof event.type === 'string' ? event.type : ''
      if (type === 'token' && typeof event.content === 'string') {
        tokens.push(event.content)
        return
      }
      if (type === 'done') {
        hasDone = true
        if (typeof event.content === 'string' && event.content !== '') {
          doneContent = event.content
        }
        if (typeof event.session_id === 'string' && event.session_id !== '') {
          resolvedSessionId = event.session_id
        }
        return
      }
      if (type === 'error') {
        streamError =
          typeof event.content === 'string' && event.content.trim() !== ''
            ? event.content
            : 'Agent 处理失败'
      }
    }

    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const blocks = buffer.split(/\r?\n\r?\n/)
        buffer = blocks.pop() ?? ''
        for (const block of blocks) handleBlock(block)
        if (streamError !== '') break
      }
      buffer += decoder.decode()
      if (buffer.trim() !== '') handleBlock(buffer)
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new ChatError('Agent 思考超时，请稍后重试', 504)
      }
      throw new ChatError('Agent 服务连接中断，请稍后重试', 502)
    } finally {
      reader.releaseLock()
    }

    if (streamError !== '') throw new ChatError(streamError, 502)
    const content = doneContent !== '' ? doneContent : tokens.join('')
    if (!hasDone && content === '') {
      throw new ChatError('Agent 没有返回完整回答，请稍后重试', 502)
    }
    return { sessionId: resolvedSessionId, content }
  }
  throw new ChatError('Agent 授权失败，请重新登录企业账号', 403)
}

/** 清理临时生成的 Agent 会话（逻辑删除，不影响用户会话列表）；失败静默。 */
export async function deleteAgentSession(
  ctx: ImPluginContext,
  userId: string,
  sessionId: string
): Promise<void> {
  if (sessionId.trim() === '') return
  const base = ctx.config.agentBaseUrl.replace(/\/+$/, '')
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const token = await getAgentToken(ctx, userId, attempt > 0)
      const url = new URL(`${base}/api/agent/sessions`)
      url.searchParams.set('session_id', sessionId)
      const response = await ctx.fetchImpl(url.toString(), {
        method: 'DELETE',
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        signal: AbortSignal.timeout(10_000)
      })
      if (response.status === 401 && attempt === 0) continue
      return
    } catch {
      return
    }
  }
}
