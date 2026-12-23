import { createHash } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { requireSession } from '../../auth/session.ts'
import { ChatError } from '../../chat/errors.ts'
import type { ImPlugin, ImPluginContext } from '../types.ts'
import { callDailyAi, type DailyAiMessage } from './ai.ts'
import { applyAiInsight, buildAgentPrompt, buildRuleBrief, parseAiInsight } from './analyze.ts'
import { collectDailyFacts } from './context.ts'
import { shanghaiTimeLabel } from './time.ts'
import type { DailyBriefPayload, DailyFacts } from './types.ts'

/** 同一用户当天简报缓存有效期：事实未变化时 30 分钟内直接命中，避免反复调用模型 */
const CACHE_TTL_MS = 30 * 60 * 1000
const AI_TIMEOUT_MS = 45_000
const ASK_TIMEOUT_MS = 30_000
const ASK_HISTORY_LIMIT = 6

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sendDailyError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown
): FastifyReply {
  if (error instanceof ChatError) {
    return reply.code(error.status).send({ error: error.message })
  }
  request.log.error({ err: error }, '每日工作台处理失败')
  return reply.code(500).send({ error: '服务器内部错误，请稍后重试' })
}

function isBriefPayload(raw: unknown): raw is DailyBriefPayload {
  if (!isRecord(raw)) return false
  if (typeof raw.date !== 'string' || typeof raw.headline !== 'string') return false
  return (
    Array.isArray(raw.todos) &&
    Array.isArray(raw.importantEvents) &&
    Array.isArray(raw.meetings) &&
    Array.isArray(raw.focus) &&
    isRecord(raw.summary) &&
    isRecord(raw.stats)
  )
}

interface CachedEntry {
  payload: DailyBriefPayload
  revision: string | null
}

function unpackCached(raw: unknown): CachedEntry | null {
  if (!isRecord(raw)) return null
  // 新格式：{ version, revision, payload }；兼容历史直接存 payload 的缓存
  if (isRecord(raw.payload) && isBriefPayload(raw.payload)) {
    return {
      payload: raw.payload,
      revision: typeof raw.revision === 'string' ? raw.revision : null
    }
  }
  if (isBriefPayload(raw)) return { payload: raw, revision: null }
  return null
}

/**
 * 事实指纹：只要待办完成状态、未读 @/公告、会议日程等任何来源发生变化，指纹就变化，
 * 下次 GET 会自动重新分析，避免勾选待办后重新打开页面又出现旧数据。
 */
function factsRevision(facts: DailyFacts): string {
  const input = {
    date: facts.date,
    todos: facts.todos
      .map((item) => `${item.id}:${item.role}:${item.conversationId}`)
      .sort(),
    doneToday: facts.doneToday.map((item) => item.id).sort(),
    events: facts.events.map((item) => item.id).sort(),
    meetings: facts.meetings
      .map((item) => `${item.id}:${item.title}:${item.startAt.toISOString()}`)
      .sort(),
    unreadConversations: facts.unreadConversations
  }
  return createHash('sha256').update(JSON.stringify(input)).digest('hex')
}

async function generateBrief(
  ctx: ImPluginContext,
  userId: string,
  facts: DailyFacts
): Promise<DailyBriefPayload> {
  const generatedAt = new Date()
  let payload = buildRuleBrief(facts, generatedAt)

  // 直连模型网关做结构化分析（不经 Agent worker）；任何失败都自动保留规则版
  try {
    const answer = await callDailyAi(
      ctx,
      [{ role: 'user', content: buildAgentPrompt(facts) }],
      { maxTokens: 1500, timeoutMs: AI_TIMEOUT_MS }
    )
    const insight = parseAiInsight(answer)
    if (insight !== null) {
      payload = applyAiInsight(payload, insight)
    } else {
      ctx.log({ userId, date: facts.date }, '每日简报 AI 回答不是合法 JSON，已使用规则版')
    }
  } catch (error) {
    ctx.log(
      {
        userId,
        date: facts.date,
        reason: error instanceof Error ? error.message.slice(0, 80) : 'unknown'
      },
      '每日简报 AI 分析不可用，已使用规则版'
    )
  }

  try {
    await ctx.repos.dailyBriefs.save({
      userId,
      briefDate: facts.date,
      payload: { version: 1, revision: factsRevision(facts), payload }
    })
  } catch (error) {
    ctx.log({ userId, date: facts.date, error: String(error) }, '每日简报缓存写入失败')
  }
  return payload
}

function askContext(brief: DailyBriefPayload): Record<string, unknown> {
  return {
    date: brief.date,
    headline: brief.headline,
    focus: brief.focus.map((item) => ({
      type: item.type,
      title: item.title,
      reason: item.reason
    })),
    todos: brief.todos.map((item) => ({
      id: item.id,
      text: item.text,
      conversation: item.conversationName,
      role: item.role === 'assignee' ? '指派给我' : '我创建',
      priority: item.priority,
      reason: item.reason
    })),
    importantEvents: brief.importantEvents.map((item) => ({
      id: item.id,
      type: item.type,
      title: item.title,
      detail: item.detail,
      reason: item.reason
    })),
    meetings: brief.meetings.map((item) => ({
      id: item.id,
      source: item.source,
      title: item.title,
      time: item.allDay
        ? '全天'
        : `${shanghaiTimeLabel(new Date(item.startAt))}${item.endAt === null ? '' : `-${shanghaiTimeLabel(new Date(item.endAt))}`}`,
      location: item.location,
      status: item.status,
      tip: item.tip
    })),
    summary: brief.summary.text,
    suggestions: brief.summary.suggestions,
    stats: brief.stats
  }
}

/** 模型不可用时的本地规则回答：仍然基于今日真实简报回答，页面不报错 */
function buildAskFallback(brief: DailyBriefPayload, message: string): string {
  if (/总结|小结|汇总/.test(message)) {
    const suggestions = brief.summary.suggestions
    return [brief.summary.text, ...suggestions.map((item) => `- ${item}`)].join('\n')
  }
  if (/会议|日程|安排/.test(message)) {
    if (brief.meetings.length === 0) return '今天没有会议或日程安排，可以专注处理待办事项。'
    return [
      '今天的会议与日程：',
      ...brief.meetings.map((item) => {
        const time = item.allDay
          ? '全天'
          : `${shanghaiTimeLabel(new Date(item.startAt))}${item.endAt === null ? '' : `-${shanghaiTimeLabel(new Date(item.endAt))}`}`
        const tail = [item.location, item.tip].filter((part) => part !== '').join(' · ')
        return `- ${time} ${item.title}${tail === '' ? '' : `（${tail}）`}`
      })
    ].join('\n')
  }
  if (/先做|优先|重点|最重|安排/.test(message)) {
    if (brief.focus.length === 0) return `${brief.headline}\n\n${brief.summary.text}`
    return [
      '建议按这个顺序推进：',
      ...brief.focus.map((item, index) => `${index + 1}. ${item.title}${item.reason === '' ? '' : `：${item.reason}`}`),
      ...(brief.summary.suggestions.length > 0 ? ['', '补充建议：', ...brief.summary.suggestions.map((item) => `- ${item}`)] : [])
    ].join('\n')
  }
  const lines = [brief.headline, brief.summary.text, ...brief.summary.suggestions.map((item) => `- ${item}`)]
  return lines.filter((line) => line !== '').join('\n')
}

/**
 * 每日工作台插件：
 * - GET  /api/daily/today    轻量聚合事实并比对指纹；30 分钟内且事实未变化时直接返回缓存
 * - POST /api/daily/refresh  强制重新生成
 * - POST /api/daily/ask      置顶 AI 助手问答：基于今日真实工作内容直连模型网关，快速返回
 */
export function registerDailyRoutes(app: FastifyInstance, ctx: ImPluginContext): void {
  const auth = requireSession(ctx.repos)
  const inflight = new Map<string, Promise<DailyBriefPayload>>()

  const generate = async (userId: string, facts: DailyFacts): Promise<DailyBriefPayload> => {
    const key = `${userId}:${facts.date}`
    const running = inflight.get(key)
    if (running !== undefined) return running
    const task = generateBrief(ctx, userId, facts).finally(() => {
      if (inflight.get(key) === task) inflight.delete(key)
    })
    inflight.set(key, task)
    return task
  }

  const loadToday = async (userId: string, now: Date): Promise<DailyBriefPayload> => {
    const facts = await collectDailyFacts(ctx.repos, userId, now)
    const revision = factsRevision(facts)
    const cached = await ctx.repos.dailyBriefs.findByUserDate(userId, facts.date)
    if (cached !== null && now.getTime() - cached.generatedAt.getTime() < CACHE_TTL_MS) {
      const entry = unpackCached(cached.payload)
      if (entry !== null && entry.revision === revision) return entry.payload
    }
    return generate(userId, facts)
  }

  app.get('/api/daily/today', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) return reply.code(401).send({ error: '未登录' })
    try {
      const payload = await loadToday(user.id, new Date())
      return reply.send(payload)
    } catch (error) {
      return sendDailyError(request, reply, error)
    }
  })

  app.post('/api/daily/refresh', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) return reply.code(401).send({ error: '未登录' })
    try {
      const facts = await collectDailyFacts(ctx.repos, user.id, new Date())
      const payload = await generate(user.id, facts)
      return reply.send(payload)
    } catch (error) {
      return sendDailyError(request, reply, error)
    }
  })

  app.post('/api/daily/ask', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) return reply.code(401).send({ error: '未登录' })
    try {
      const body = isRecord(request.body) ? request.body : {}
      const rawMessage = body.message
      const message = typeof rawMessage === 'string' ? rawMessage.trim() : ''
      if (message === '') throw new ChatError('消息内容不能为空', 400)
      if (Array.from(message).length > 1000) throw new ChatError('消息内容过长', 400)

      const history: DailyAiMessage[] = []
      if (Array.isArray(body.history)) {
        for (const entry of body.history.slice(-ASK_HISTORY_LIMIT)) {
          if (!isRecord(entry)) continue
          if (entry.role !== 'user' && entry.role !== 'assistant') continue
          if (typeof entry.content !== 'string') continue
          const content = entry.content.trim().slice(0, 600)
          if (content === '') continue
          history.push({ role: entry.role, content })
        }
      }

      const brief = await loadToday(user.id, new Date())
      const system: DailyAiMessage = {
        role: 'system',
        content: [
          '你是企业 IM 工作台的 AI 助手，负责基于员工今天的真实工作内容回答问题并给出可执行建议。',
          '要求：只使用下面提供的事实，不要编造不存在的事项或 ID；用中文回答，简洁清晰，必要时分点。',
          `今日工作内容（JSON）：${JSON.stringify(askContext(brief))}`
        ].join('\n')
      }
      try {
        const content = await callDailyAi(
          ctx,
          [system, ...history, { role: 'user', content: message }],
          { maxTokens: 900, timeoutMs: ASK_TIMEOUT_MS }
        )
        return reply.send({ content })
      } catch (error) {
        ctx.log(
          { userId: user.id, reason: error instanceof Error ? error.message.slice(0, 80) : 'unknown' },
          'AI 助手回答不可用，已使用规则版'
        )
        return reply.send({ content: buildAskFallback(brief, message) })
      }
    } catch (error) {
      return sendDailyError(request, reply, error)
    }
  })
}

export const dailyPlugin: ImPlugin = {
  id: 'daily',
  name: '每日工作台',
  description: 'AI 每日工作简报：今日待办、重要事件、会议日程与今日总结',
  register(app, ctx) {
    registerDailyRoutes(app, ctx)
  }
}
