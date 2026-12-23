/**
 * AI 每日工作台数据模型与响应归一化。
 * 接口返回字段可能缺失或类型漂移，统一在此兜底成安全默认值，页面不因坏数据崩溃。
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function nullableStr(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function strArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
}

export interface DailyTodo {
  id: string
  text: string
  conversationId: string
  conversationName: string
  role: 'assignee' | 'creator'
  createdAt: string
  priority: 'high' | 'normal'
  reason: string
}

export interface DailyImportantEvent {
  id: string
  type: 'mention' | 'announcement' | 'missed_call'
  title: string
  detail: string
  conversationId: string | null
  messageId: string | null
  callId: string | null
  createdAt: string
  reason: string
}

export interface DailyMeeting {
  id: string
  source: 'schedule' | 'call'
  title: string
  startAt: string
  endAt: string | null
  location: string
  allDay: boolean
  status: 'upcoming' | 'ongoing' | 'ended'
  description: string
  durationSeconds: number | null
  tip: string
}

export interface DailyFocus {
  type: 'todo' | 'important' | 'meeting'
  id: string
  title: string
  reason: string
}

export interface DailyChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface DailyBrief {
  date: string
  timezone: string
  generatedAt: string
  aiStatus: 'ai' | 'fallback'
  headline: string
  focus: DailyFocus[]
  todos: DailyTodo[]
  importantEvents: DailyImportantEvent[]
  meetings: DailyMeeting[]
  summary: {
    text: string
    suggestions: string[]
  }
  stats: {
    todosPending: number
    todosDoneToday: number
    meetingsToday: number
    importantEvents: number
    unreadConversations: number
  }
}

export function emptyDailyBrief(): DailyBrief {
  return {
    date: '',
    timezone: 'Asia/Shanghai',
    generatedAt: '',
    aiStatus: 'fallback',
    headline: '',
    focus: [],
    todos: [],
    importantEvents: [],
    meetings: [],
    summary: { text: '', suggestions: [] },
    stats: {
      todosPending: 0,
      todosDoneToday: 0,
      meetingsToday: 0,
      importantEvents: 0,
      unreadConversations: 0
    }
  }
}

function parseTodo(raw: unknown): DailyTodo {
  const record = isRecord(raw) ? raw : {}
  return {
    id: str(record.id),
    text: str(record.text),
    conversationId: str(record.conversationId),
    conversationName: str(record.conversationName, '群聊'),
    role: record.role === 'creator' ? 'creator' : 'assignee',
    createdAt: str(record.createdAt),
    priority: record.priority === 'high' ? 'high' : 'normal',
    reason: str(record.reason)
  }
}

function parseImportantEvent(raw: unknown): DailyImportantEvent {
  const record = isRecord(raw) ? raw : {}
  const type =
    record.type === 'announcement' || record.type === 'missed_call' ? record.type : 'mention'
  return {
    id: str(record.id),
    type,
    title: str(record.title),
    detail: str(record.detail),
    conversationId: nullableStr(record.conversationId),
    messageId: nullableStr(record.messageId),
    callId: nullableStr(record.callId),
    createdAt: str(record.createdAt),
    reason: str(record.reason)
  }
}

function parseMeeting(raw: unknown): DailyMeeting {
  const record = isRecord(raw) ? raw : {}
  const status =
    record.status === 'ongoing' || record.status === 'ended' ? record.status : 'upcoming'
  return {
    id: str(record.id),
    source: record.source === 'call' ? 'call' : 'schedule',
    title: str(record.title),
    startAt: str(record.startAt),
    endAt: nullableStr(record.endAt),
    location: str(record.location),
    allDay: record.allDay === true,
    status,
    description: str(record.description),
    durationSeconds:
      typeof record.durationSeconds === 'number' && Number.isFinite(record.durationSeconds)
        ? record.durationSeconds
        : null,
    tip: str(record.tip)
  }
}

function parseFocus(raw: unknown): DailyFocus {
  const record = isRecord(raw) ? raw : {}
  const type =
    record.type === 'important' || record.type === 'meeting' ? record.type : 'todo'
  return {
    type,
    id: str(record.id),
    title: str(record.title),
    reason: str(record.reason)
  }
}

export function parseDailyBrief(raw: unknown): DailyBrief {
  const record = isRecord(raw) ? raw : {}
  const summary = isRecord(record.summary) ? record.summary : {}
  const stats = isRecord(record.stats) ? record.stats : {}
  const lists = {
    focus: Array.isArray(record.focus) ? record.focus.map(parseFocus).filter((x) => x.id !== '') : [],
    todos: Array.isArray(record.todos) ? record.todos.map(parseTodo).filter((x) => x.id !== '') : [],
    importantEvents: Array.isArray(record.importantEvents)
      ? record.importantEvents.map(parseImportantEvent).filter((x) => x.id !== '')
      : [],
    meetings: Array.isArray(record.meetings)
      ? record.meetings.map(parseMeeting).filter((x) => x.id !== '')
      : []
  }
  return {
    date: str(record.date),
    timezone: str(record.timezone, 'Asia/Shanghai'),
    generatedAt: str(record.generatedAt),
    aiStatus: record.aiStatus === 'ai' ? 'ai' : 'fallback',
    headline: str(record.headline),
    ...lists,
    summary: {
      text: str(summary.text),
      suggestions: strArray(summary.suggestions)
    },
    stats: {
      todosPending: num(stats.todosPending, lists.todos.length),
      todosDoneToday: num(stats.todosDoneToday),
      meetingsToday: num(stats.meetingsToday, lists.meetings.length),
      importantEvents: num(stats.importantEvents, lists.importantEvents.length),
      unreadConversations: num(stats.unreadConversations)
    }
  }
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

function clock(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

/** 会议/日程卡片时间：全天 / 同日 HH:mm–HH:mm / 单点 HH:mm */
export function formatDailyMeetingTime(meeting: DailyMeeting): string {
  if (meeting.allDay) return '全天'
  const start = clock(meeting.startAt)
  if (start === '') return ''
  if (meeting.endAt === null) return start
  const end = clock(meeting.endAt)
  if (end === '' || end === start) return start
  return `${start}–${end}`
}

export function formatDailyDate(date: Date = new Date()): string {
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  return `${date.getMonth() + 1}月${date.getDate()}日 ${weekdays[date.getDay()] ?? ''}`
}

export function dailyGreeting(date: Date = new Date()): string {
  const hour = date.getHours()
  if (hour < 6) return '夜深了'
  if (hour < 12) return '早上好'
  if (hour < 14) return '中午好'
  if (hour < 18) return '下午好'
  return '晚上好'
}
