import { shanghaiDateTime, shanghaiTimeLabel } from './time.ts'
import type {
  DailyAiInsight,
  DailyBriefFocus,
  DailyBriefImportantEvent,
  DailyBriefMeeting,
  DailyBriefPayload,
  DailyBriefTodo,
  DailyEventFact,
  DailyFacts,
  DailyMeetingFact,
  DailyTodoFact
} from './types.ts'

const MAX_HEADLINE = 120
const MAX_REASON = 100
const MAX_DETAIL = 200
const MAX_SUMMARY = 800
const MAX_TODOS = 12
const MAX_EVENTS = 10
const MAX_MEETINGS = 12
const MAX_SUGGESTIONS = 3

function truncate(value: string, max: number): string {
  const chars = Array.from(value.trim())
  if (chars.length <= max) return chars.join('')
  return `${chars.slice(0, max).join('')}…`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function meetingStatus(
  fact: DailyMeetingFact,
  now: Date
): 'upcoming' | 'ongoing' | 'ended' {
  const start = fact.startAt.getTime()
  const end = fact.endAt?.getTime() ?? start
  if (end <= now.getTime()) return 'ended'
  if (start <= now.getTime() && end > now.getTime()) return 'ongoing'
  return 'upcoming'
}

function meetingTip(fact: DailyMeetingFact, now: Date): string {
  const status = meetingStatus(fact, now)
  if (status === 'ongoing') return '正在进行中'
  if (status === 'ended') return '已结束'
  return `${fact.allDay ? '全天' : shanghaiTimeLabel(fact.startAt)} 开始`
}

function eventReason(type: DailyEventFact['type']): string {
  if (type === 'mention') return '有人在群里 @ 你，建议及时查看'
  if (type === 'announcement') return '有未读群公告，请留意最新安排'
  return '有未接来电，建议确认是否需要回拨'
}

function eventSortWeight(type: DailyEventFact['type']): number {
  if (type === 'mention') return 0
  if (type === 'announcement') return 1
  return 2
}

function sortTodoFacts(todos: readonly DailyTodoFact[]): DailyTodoFact[] {
  return [...todos].sort((a, b) => {
    if (a.role !== b.role) return a.role === 'assignee' ? -1 : 1
    return a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id)
  })
}

export function buildRuleBrief(
  facts: DailyFacts,
  generatedAt: Date = facts.now
): DailyBriefPayload {
  const now = facts.now
  const todos: DailyBriefTodo[] = sortTodoFacts(facts.todos)
    .slice(0, MAX_TODOS)
    .map((todo) => ({
      id: todo.id,
      text: todo.text,
      conversationId: todo.conversationId,
      conversationName: todo.conversationName,
      role: todo.role,
      createdAt: todo.createdAt.toISOString(),
      priority: 'normal' as const,
      reason: todo.role === 'assignee' ? '指派给你的待办' : '你创建的待办'
    }))

  const sortedEvents = [...facts.events].sort((a, b) => {
    const weight = eventSortWeight(a.type) - eventSortWeight(b.type)
    if (weight !== 0) return weight
    return b.createdAt.getTime() - a.createdAt.getTime() || a.id.localeCompare(b.id)
  })
  const importantEvents: DailyBriefImportantEvent[] = sortedEvents
    .slice(0, MAX_EVENTS)
    .map((event) => ({
      id: event.id,
      type: event.type,
      title: event.title,
      detail: event.detail,
      conversationId: event.conversationId,
      messageId: event.messageId,
      callId: event.callId,
      createdAt: event.createdAt.toISOString(),
      reason: eventReason(event.type)
    }))

  const meetings: DailyBriefMeeting[] = [...facts.meetings]
    .sort(
      (a, b) =>
        a.startAt.getTime() - b.startAt.getTime() || a.id.localeCompare(b.id)
    )
    .slice(0, MAX_MEETINGS)
    .map((meeting) => ({
      id: meeting.id,
      source: meeting.source,
      title: meeting.title,
      startAt: meeting.startAt.toISOString(),
      endAt: meeting.endAt?.toISOString() ?? null,
      location: meeting.location,
      allDay: meeting.allDay,
      status: meetingStatus(meeting, now),
      description: meeting.description,
      durationSeconds: meeting.durationSeconds,
      tip: meetingTip(meeting, now)
    }))

  const stats = {
    todosPending: facts.todos.length,
    todosDoneToday: facts.doneToday.length,
    meetingsToday: facts.meetings.length,
    importantEvents: facts.events.length,
    unreadConversations: facts.unreadConversations
  }

  const headlineParts: string[] = []
  if (stats.todosPending > 0) headlineParts.push(`${stats.todosPending} 项待办待处理`)
  if (stats.meetingsToday > 0) headlineParts.push(`${stats.meetingsToday} 场会议/日程`)
  if (stats.importantEvents > 0) headlineParts.push(`${stats.importantEvents} 条重要事件`)
  let headline =
    headlineParts.length > 0
      ? `今天有 ${headlineParts.join('、')}`
      : '今天暂无待办和日程，可以回顾一下最近的工作'
  if (todos[0] !== undefined) {
    headline += `，建议先处理「${truncate(todos[0].text, 30)}」`
  } else if (stats.importantEvents > 0 && importantEvents[0] !== undefined) {
    headline += `，建议先查看「${truncate(importantEvents[0].title, 30)}」`
  }

  const focus: DailyBriefFocus[] = []
  if (todos[0] !== undefined) {
    focus.push({
      type: 'todo',
      id: todos[0].id,
      title: truncate(todos[0].text, 60),
      reason: '优先处理待办'
    })
  }
  if (importantEvents[0] !== undefined) {
    focus.push({
      type: 'important',
      id: importantEvents[0].id,
      title: truncate(importantEvents[0].title, 60),
      reason: importantEvents[0].reason
    })
  }
  const activeMeeting = meetings.find((item) => item.status === 'ongoing') ??
    meetings.find((item) => item.status === 'upcoming')
  if (activeMeeting !== undefined) {
    focus.push({
      type: 'meeting',
      id: activeMeeting.id,
      title: truncate(activeMeeting.title, 60),
      reason: activeMeeting.tip
    })
  }

  const summaryLines: string[] = []
  if (stats.todosDoneToday > 0) summaryLines.push(`已完成 ${stats.todosDoneToday} 项待办`)
  if (stats.todosPending > 0) summaryLines.push(`还有 ${stats.todosPending} 项待办待处理`)
  if (stats.meetingsToday > 0) summaryLines.push(`今天有 ${stats.meetingsToday} 场会议/日程`)
  if (stats.importantEvents > 0) summaryLines.push(`${stats.importantEvents} 条重要事件待关注`)
  const summaryText =
    summaryLines.length > 0
      ? `截至目前，${summaryLines.join('，')}。`
      : '今天暂无待办、会议和重要事件，可以整理一下近期笔记或规划明天的工作。'

  const suggestions: string[] = []
  if (todos[0] !== undefined) suggestions.push(`优先处理待办「${truncate(todos[0].text, 40)}」`)
  if (activeMeeting !== undefined) suggestions.push(`提前准备「${truncate(activeMeeting.title, 40)}」`)
  if (stats.importantEvents > 0) suggestions.push('查看未读 @ 消息和群公告，确认是否有待回复事项')
  if (suggestions.length === 0) suggestions.push('可以规划明天的工作重点')

  return {
    date: facts.date,
    timezone: 'Asia/Shanghai',
    generatedAt: generatedAt.toISOString(),
    aiStatus: 'fallback',
    headline: truncate(headline, MAX_HEADLINE),
    focus,
    todos,
    importantEvents,
    meetings,
    summary: { text: truncate(summaryText, MAX_SUMMARY), suggestions: suggestions.slice(0, MAX_SUGGESTIONS) },
    stats
  }
}

function stringField(value: unknown, max: number): string {
  return typeof value === 'string' ? truncate(value, max) : ''
}

function stringArray(value: unknown, maxItems: number): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= maxItems) break
  }
  return out
}

function stringRecord(value: unknown, maxEntries: number): Record<string, string> {
  if (!isRecord(value)) return {}
  const out: Record<string, string> = {}
  let count = 0
  for (const [key, entry] of Object.entries(value)) {
    if (count >= maxEntries) break
    if (typeof entry !== 'string') continue
    const trimmed = truncate(entry, MAX_REASON)
    if (key.trim() === '' || trimmed === '') continue
    out[key] = trimmed
    count += 1
  }
  return out
}

function parseFocus(value: unknown): DailyAiInsight['focus'] {
  if (!Array.isArray(value)) return []
  const out: DailyAiInsight['focus'] = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    const type = entry.type
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (type !== 'todo' && type !== 'important' && type !== 'meeting') continue
    if (id === '') continue
    const reason = stringField(entry.reason, MAX_REASON)
    out.push({ type, id, reason })
    if (out.length >= 3) break
  }
  return out
}

/**
 * 解析模型回答为结构化 insight；支持被 ```json 代码块包裹或前后带少量解释。
 * 非法 JSON / 非对象 / 所有字段都为空时返回 null，由调用方降级。
 */
export function parseAiInsight(text: string): DailyAiInsight | null {
  let cleaned = text.trim()
  if (cleaned === '') return null
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  const first = cleaned.indexOf('{')
  const last = cleaned.lastIndexOf('}')
  if (first === -1 || last <= first) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned.slice(first, last + 1)) as unknown
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null

  const insight: DailyAiInsight = {
    headline: stringField(parsed.headline, MAX_HEADLINE),
    focus: parseFocus(parsed.focus),
    todoOrder: stringArray(parsed.todoOrder, 50),
    todoHigh: stringArray(parsed.todoHigh, 10),
    todoReasons: stringRecord(parsed.todoReasons, 50),
    importantOrder: stringArray(parsed.importantOrder, 50),
    importantReasons: stringRecord(parsed.importantReasons, 50),
    meetingTips: stringRecord(parsed.meetingTips, 50),
    summary: stringField(parsed.summary, MAX_SUMMARY),
    suggestions: stringArray(parsed.suggestions, MAX_SUGGESTIONS).map((item) =>
      truncate(item, MAX_REASON)
    )
  }

  const hasContent =
    insight.headline !== '' ||
    insight.summary !== '' ||
    insight.focus.length > 0 ||
    insight.todoOrder.length > 0 ||
    insight.todoHigh.length > 0 ||
    Object.keys(insight.todoReasons).length > 0 ||
    insight.importantOrder.length > 0 ||
    Object.keys(insight.importantReasons).length > 0 ||
    Object.keys(insight.meetingTips).length > 0 ||
    insight.suggestions.length > 0
  return hasContent ? insight : null
}

function reorderByIds<T extends { id: string }>(items: readonly T[], order: readonly string[]): T[] {
  if (order.length === 0) return [...items]
  const position = new Map(order.map((id, index) => [id, index]))
  return [...items].sort((a, b) => {
    const ai = position.get(a.id)
    const bi = position.get(b.id)
    if (ai !== undefined && bi !== undefined) return ai - bi
    if (ai !== undefined) return -1
    if (bi !== undefined) return 1
    return 0
  })
}

/**
 * 把模型 insight 合并进规则底稿：
 * - 只采用输入事实中真实存在的 ID，未知 ID 一律丢弃；
 * - 模型缺省/空字段保留规则版内容，保证页面永远完整。
 */
export function applyAiInsight(
  base: DailyBriefPayload,
  insight: DailyAiInsight
): DailyBriefPayload {
  const highSet = new Set(insight.todoHigh)
  const todos = reorderByIds(base.todos, insight.todoOrder).map((todo) => ({
    ...todo,
    priority: highSet.has(todo.id) ? ('high' as const) : todo.priority,
    reason: truncate(insight.todoReasons[todo.id] ?? todo.reason, MAX_REASON)
  }))
  const importantEvents = reorderByIds(base.importantEvents, insight.importantOrder).map(
    (event) => ({
      ...event,
      reason: truncate(insight.importantReasons[event.id] ?? event.reason, MAX_REASON)
    })
  )
  const meetings = base.meetings.map((meeting) => ({
    ...meeting,
    tip: truncate(insight.meetingTips[meeting.id] ?? meeting.tip, MAX_REASON)
  }))

  const todoById = new Map(todos.map((item) => [item.id, item]))
  const eventById = new Map(importantEvents.map((item) => [item.id, item]))
  const meetingById = new Map(meetings.map((item) => [item.id, item]))
  const focus: DailyBriefFocus[] = []
  for (const item of insight.focus) {
    if (item.type === 'todo') {
      const target = todoById.get(item.id)
      if (target === undefined) continue
      focus.push({
        type: 'todo',
        id: target.id,
        title: truncate(target.text, 60),
        reason: item.reason !== '' ? item.reason : target.reason
      })
    } else if (item.type === 'important') {
      const target = eventById.get(item.id)
      if (target === undefined) continue
      focus.push({
        type: 'important',
        id: target.id,
        title: truncate(target.title, 60),
        reason: item.reason !== '' ? item.reason : target.reason
      })
    } else {
      const target = meetingById.get(item.id)
      if (target === undefined) continue
      focus.push({
        type: 'meeting',
        id: target.id,
        title: truncate(target.title, 60),
        reason: item.reason !== '' ? item.reason : target.tip
      })
    }
    if (focus.length >= 3) break
  }

  return {
    ...base,
    aiStatus: 'ai',
    headline: insight.headline !== '' ? insight.headline : base.headline,
    focus: focus.length > 0 ? focus : base.focus,
    todos,
    importantEvents,
    meetings,
    summary: {
      text: insight.summary !== '' ? insight.summary : base.summary.text,
      suggestions:
        insight.suggestions.length > 0 ? insight.suggestions : base.summary.suggestions
    }
  }
}

function eventPromptDetail(event: DailyEventFact): string {
  return truncate(event.detail, 160)
}

/** 构造给零号员工 Agent 的每日分析 prompt：事实由服务端给定，只允许模型排序、推荐与总结。 */
export function buildAgentPrompt(facts: DailyFacts): string {
  const payload = {
    date: facts.date,
    now: shanghaiDateTime(facts.now),
    user: { name: facts.user.name, dept: facts.user.dept },
    todos: sortTodoFacts(facts.todos).map((todo) => ({
      id: todo.id,
      text: truncate(todo.text, 120),
      conversation: todo.conversationName,
      role: todo.role === 'assignee' ? '指派给我' : '我创建',
      createdAt: shanghaiDateTime(todo.createdAt)
    })),
    doneToday: facts.doneToday.map((todo) => ({
      text: truncate(todo.text, 80),
      conversation: todo.conversationName,
      doneAt: shanghaiDateTime(todo.doneAt)
    })),
    importantEvents: facts.events.map((event) => ({
      id: event.id,
      type: event.type,
      title: truncate(event.title, 80),
      detail: eventPromptDetail(event),
      time: shanghaiDateTime(event.createdAt)
    })),
    meetings: [...facts.meetings]
      .sort((a, b) => a.startAt.getTime() - b.startAt.getTime())
      .map((meeting) => ({
        id: meeting.id,
        source: meeting.source,
        title: truncate(meeting.title, 80),
        startAt: shanghaiDateTime(meeting.startAt),
        endAt: meeting.endAt === null ? '' : shanghaiDateTime(meeting.endAt),
        status: meetingStatus(meeting, facts.now),
        location: truncate(meeting.location, 60),
        allDay: meeting.allDay
      })),
    stats: {
      todosPending: facts.todos.length,
      todosDoneToday: facts.doneToday.length,
      meetingsToday: facts.meetings.length,
      importantEvents: facts.events.length
    }
  }

  return [
    '你是企业 IM 工作台的 AI 工作助理，请根据下面提供的今日事实，为员工生成当天的工作分析与总结。',
    '硬性要求：只能使用输入中出现的事项和 ID，绝不能编造未出现的事项或 ID；所有推荐理由用简洁中文。',
    '只输出一个合法 JSON 对象，不要输出 Markdown 代码块、不要输出解释或前后缀。JSON 结构必须为：',
    '{"headline":"不超过60字的今日概览","focus":[{"type":"todo|important|meeting","id":"输入中的真实ID","reason":"推荐原因"}],"todoOrder":["待办ID按优先级排序"],"todoHigh":["最优先的待办ID，最多3个"],"todoReasons":{"待办ID":"推荐理由"},"importantOrder":["重要事件ID按重要性排序"],"importantReasons":{"事件ID":"为什么重要"},"meetingTips":{"会议或日程ID":"会前准备或提醒"},"summary":"80到180字的今日工作小结","suggestions":["1到3条明天或接下来的行动建议"]}',
    '要求：focus 1到3条；若某类为空，对应字段给空数组或空对象；summary 要结合已完成、待办、会议和重要事件，不要重复罗列原始数据。',
    `今日事实（JSON）：\n${JSON.stringify(payload)}`
  ].join('\n')
}
