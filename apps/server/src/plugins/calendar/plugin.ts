import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { requireSession } from '../../auth/session.ts'
import { ChatError } from '../../chat/errors.ts'
import type {
  CalendarEventPatch,
  CalendarEventRow,
  Repos
} from '../../repos/types.ts'
import type { ImPlugin } from '../types.ts'

export interface CalendarRouteDeps {
  repos: Repos
}

const MAX_TITLE_LENGTH = 200
const MAX_DESCRIPTION_LENGTH = 5000
const MAX_LOCATION_LENGTH = 200
/** 提前提醒最长 7 天 */
const MAX_REMIND_MINUTES = 7 * 24 * 60

function sendCalendarError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown
): FastifyReply {
  if (error instanceof ChatError) {
    return reply.code(error.status).send({ error: error.message })
  }
  request.log.error({ err: error }, '日程接口处理失败')
  return reply.code(500).send({ error: '服务器内部错误，请稍后重试' })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseIsoDate(value: unknown, field: string): Date {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ChatError(`${field}不能为空`, 400)
  }
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) {
    throw new ChatError(`${field}格式不正确`, 400)
  }
  return parsed
}

function parseOptionalString(value: unknown, field: string, maxLength: number): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') {
    throw new ChatError(`${field}必须是字符串`, 400)
  }
  const trimmed = value.trim()
  if (Array.from(trimmed).length > maxLength) {
    throw new ChatError(`${field}不能超过 ${maxLength} 个字符`, 400)
  }
  return trimmed
}

function parseTitle(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ChatError('日程标题不能为空', 400)
  }
  const title = value.trim()
  if (title === '') {
    throw new ChatError('日程标题不能为空', 400)
  }
  if (Array.from(title).length > MAX_TITLE_LENGTH) {
    throw new ChatError(`日程标题不能超过 ${MAX_TITLE_LENGTH} 个字符`, 400)
  }
  return title
}

function parseAllDay(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value !== 'boolean') {
    throw new ChatError('allDay 必须是布尔值', 400)
  }
  return value
}

function parseRemindMinutes(value: unknown): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ChatError('提醒时间必须是整数分钟', 400)
  }
  if (value < 0 || value > MAX_REMIND_MINUTES) {
    throw new ChatError(`提醒时间需在 0 到 ${MAX_REMIND_MINUTES} 分钟之间`, 400)
  }
  return value
}

function assertRange(startAt: Date, endAt: Date): void {
  if (endAt.getTime() < startAt.getTime()) {
    throw new ChatError('结束时间不能早于开始时间', 400)
  }
}

function toCalendarView(row: CalendarEventRow) {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    location: row.location,
    startAt: row.startAt,
    endAt: row.endAt,
    allDay: row.allDay,
    remindMinutes: row.remindMinutes,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

/**
 * 个人日程接口（全部要求登录，只读写当前登录用户自己的日程）：
 * - GET    /api/calendar/events?from=&to=
 * - POST   /api/calendar/events
 * - PATCH  /api/calendar/events/:id
 * - DELETE /api/calendar/events/:id
 */
export function registerCalendarRoutes(app: FastifyInstance, deps: CalendarRouteDeps): void {
  const auth = requireSession(deps.repos)

  app.get('/api/calendar/events', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }
    try {
      const query = request.query as { from?: unknown; to?: unknown }
      const now = new Date()
      const from =
        query.from === undefined || query.from === ''
          ? now
          : parseIsoDate(query.from, 'from')
      const to =
        query.to === undefined || query.to === ''
          ? new Date(from.getTime() + 30 * 24 * 60 * 60 * 1000)
          : parseIsoDate(query.to, 'to')
      if (to.getTime() < from.getTime()) {
        throw new ChatError('to 不能早于 from', 400)
      }
      const rows = await deps.repos.calendar.listInRange(user.id, from, to)
      return reply.send({ events: rows.map(toCalendarView) })
    } catch (error) {
      return sendCalendarError(request, reply, error)
    }
  })

  app.post('/api/calendar/events', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }
    try {
      if (!isRecord(request.body)) {
        throw new ChatError('请求体格式不正确', 400)
      }
      const body = request.body
      const title = parseTitle(body.title)
      const description = parseOptionalString(
        body.description,
        '日程描述',
        MAX_DESCRIPTION_LENGTH
      )
      const location = parseOptionalString(body.location, '地点', MAX_LOCATION_LENGTH)
      const startAt = parseIsoDate(body.startAt, '开始时间')
      const endAt = parseIsoDate(body.endAt, '结束时间')
      assertRange(startAt, endAt)
      const allDay = parseAllDay(body.allDay)
      const remindMinutes = parseRemindMinutes(body.remindMinutes)
      const row = await deps.repos.calendar.create({
        ownerId: user.id,
        title,
        description,
        location,
        startAt,
        endAt,
        allDay,
        remindMinutes
      })
      return reply.code(201).send({ event: toCalendarView(row) })
    } catch (error) {
      return sendCalendarError(request, reply, error)
    }
  })

  app.patch('/api/calendar/events/:id', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }
    try {
      const { id } = request.params as { id: string }
      const existing = await deps.repos.calendar.findById(id)
      if (existing === null || existing.ownerId !== user.id) {
        throw new ChatError('日程不存在', 404)
      }
      if (!isRecord(request.body)) {
        throw new ChatError('请求体格式不正确', 400)
      }
      const body = request.body
      const patch: CalendarEventPatch = {}
      if (body.title !== undefined) patch.title = parseTitle(body.title)
      if (body.description !== undefined) {
        patch.description = parseOptionalString(
          body.description,
          '日程描述',
          MAX_DESCRIPTION_LENGTH
        )
      }
      if (body.location !== undefined) {
        patch.location = parseOptionalString(body.location, '地点', MAX_LOCATION_LENGTH)
      }
      if (body.startAt !== undefined) patch.startAt = parseIsoDate(body.startAt, '开始时间')
      if (body.endAt !== undefined) patch.endAt = parseIsoDate(body.endAt, '结束时间')
      if (body.allDay !== undefined) patch.allDay = parseAllDay(body.allDay)
      if (body.remindMinutes !== undefined) {
        patch.remindMinutes = parseRemindMinutes(body.remindMinutes)
      }
      const nextStart = patch.startAt ?? existing.startAt
      const nextEnd = patch.endAt ?? existing.endAt
      assertRange(nextStart, nextEnd)
      const row = await deps.repos.calendar.update(id, patch)
      if (row === null) {
        throw new ChatError('日程不存在', 404)
      }
      return reply.send({ event: toCalendarView(row) })
    } catch (error) {
      return sendCalendarError(request, reply, error)
    }
  })

  app.delete('/api/calendar/events/:id', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }
    try {
      const { id } = request.params as { id: string }
      const existing = await deps.repos.calendar.findById(id)
      if (existing === null || existing.ownerId !== user.id) {
        throw new ChatError('日程不存在', 404)
      }
      await deps.repos.calendar.remove(id)
      return reply.send({ ok: true })
    } catch (error) {
      return sendCalendarError(request, reply, error)
    }
  })
}

/** 日程插件：通过与核心相同的登录会话鉴权，按 ownerId 隔离数据。 */
export const calendarPlugin: ImPlugin = {
  id: 'calendar',
  name: '日程',
  description: '个人日程：按时间范围查询、创建、修改与删除',
  register(app, ctx) {
    registerCalendarRoutes(app, { repos: ctx.repos })
  }
}
