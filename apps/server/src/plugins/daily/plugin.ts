import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { requireSession } from '../../auth/session.ts'
import { ChatError } from '../../chat/errors.ts'
import type { ImPlugin, ImPluginContext } from '../types.ts'
import { deleteAgentSession, streamAgentChat } from '../agent/stream.ts'
import { applyAiInsight, buildAgentPrompt, buildRuleBrief, parseAiInsight } from './analyze.ts'
import { collectDailyFacts } from './context.ts'
import { shanghaiDayKey } from './time.ts'
import type { DailyBriefPayload } from './types.ts'

/** 同一用户当天简报缓存有效期：30 分钟内重复打开直接命中，避免反复调用模型 */
const CACHE_TTL_MS = 30 * 60 * 1000
const AI_TIMEOUT_MS = 90_000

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

function cachedPayload(raw: unknown): DailyBriefPayload | null {
  if (!isRecord(raw)) return null
  if (typeof raw.date !== 'string' || typeof raw.headline !== 'string') return null
  if (!Array.isArray(raw.todos) || !Array.isArray(raw.importantEvents) || !Array.isArray(raw.meetings)) {
    return null
  }
  return raw as unknown as DailyBriefPayload
}

async function generateBrief(
  ctx: ImPluginContext,
  userId: string,
  now: Date
): Promise<DailyBriefPayload> {
  const facts = await collectDailyFacts(ctx.repos, userId, now)
  const generatedAt = new Date()
  let payload = buildRuleBrief(facts, generatedAt)

  // 有 Agent 托管令牌时再尝试 AI 分析；任何失败都自动保留规则版
  try {
    const prompt = buildAgentPrompt(facts)
    const tempSessionId = `web:im-${userId}:daily-${facts.date}-${randomUUID().slice(0, 8)}`
    let answer = ''
    try {
      const result = await streamAgentChat(ctx, userId, {
        message: prompt,
        sessionId: tempSessionId,
        timeoutMs: AI_TIMEOUT_MS
      })
      answer = result.content
    } finally {
      // 每日分析只是后台任务，不把临时会话留在用户的 Agent 历史里
      await deleteAgentSession(ctx, userId, tempSessionId)
    }
    const insight = answer === '' ? null : parseAiInsight(answer)
    if (insight !== null) {
      payload = applyAiInsight(payload, insight)
    } else {
      ctx.log({ userId, date: facts.date }, '每日简报 AI 回答不是合法 JSON，已使用规则版')
    }
  } catch (error) {
    const code = error instanceof ChatError ? error.status : 0
    ctx.log(
      { userId, date: facts.date, code },
      '每日简报 AI 分析不可用，已使用规则版'
    )
  }

  try {
    await ctx.repos.dailyBriefs.save({
      userId,
      briefDate: facts.date,
      payload
    })
  } catch (error) {
    ctx.log({ userId, date: facts.date, error: String(error) }, '每日简报缓存写入失败')
  }
  return payload
}

/**
 * 每日工作台插件：
 * - GET  /api/daily/today    命中 30 分钟内缓存，否则聚合 + AI 分析并缓存
 * - POST /api/daily/refresh  强制重新生成
 */
export function registerDailyRoutes(app: FastifyInstance, ctx: ImPluginContext): void {
  const auth = requireSession(ctx.repos)
  const inflight = new Map<string, Promise<DailyBriefPayload>>()

  const generate = async (userId: string, now: Date): Promise<DailyBriefPayload> => {
    const date = shanghaiDayKey(now)
    const key = `${userId}:${date}`
    const running = inflight.get(key)
    if (running !== undefined) return running
    const task = generateBrief(ctx, userId, now).finally(() => {
      if (inflight.get(key) === task) inflight.delete(key)
    })
    inflight.set(key, task)
    return task
  }

  app.get('/api/daily/today', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) return reply.code(401).send({ error: '未登录' })
    try {
      const now = new Date()
      const date = shanghaiDayKey(now)
      const cached = await ctx.repos.dailyBriefs.findByUserDate(user.id, date)
      if (
        cached !== null &&
        now.getTime() - cached.generatedAt.getTime() < CACHE_TTL_MS
      ) {
        const payload = cachedPayload(cached.payload)
        if (payload !== null) return reply.send(payload)
      }
      const payload = await generate(user.id, now)
      return reply.send(payload)
    } catch (error) {
      return sendDailyError(request, reply, error)
    }
  })

  app.post('/api/daily/refresh', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) return reply.code(401).send({ error: '未登录' })
    try {
      const payload = await generate(user.id, new Date())
      return reply.send(payload)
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
