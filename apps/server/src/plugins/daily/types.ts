/** 每日工作台：后端聚合事实与最终响应模型（与前端解析字段一一对应） */

export interface DailyTodoFact {
  id: string
  text: string
  conversationId: string
  conversationName: string
  role: 'assignee' | 'creator'
  createdAt: Date
}

export interface DailyDoneTodoFact {
  id: string
  text: string
  conversationName: string
  doneAt: Date
}

export interface DailyEventFact {
  id: string
  type: 'mention' | 'announcement' | 'missed_call'
  title: string
  detail: string
  conversationId: string | null
  messageId: string | null
  callId: string | null
  createdAt: Date
}

export interface DailyMeetingFact {
  id: string
  source: 'schedule' | 'call'
  title: string
  startAt: Date
  endAt: Date | null
  location: string
  allDay: boolean
  description: string
  durationSeconds: number | null
}

export interface DailyFacts {
  date: string
  now: Date
  user: { id: string; name: string; dept: string }
  todos: DailyTodoFact[]
  doneToday: DailyDoneTodoFact[]
  events: DailyEventFact[]
  meetings: DailyMeetingFact[]
  unreadConversations: number
}

export interface DailyBriefTodo {
  id: string
  text: string
  conversationId: string
  conversationName: string
  role: 'assignee' | 'creator'
  createdAt: string
  priority: 'high' | 'normal'
  reason: string
}

export interface DailyBriefImportantEvent {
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

export interface DailyBriefMeeting {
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

export interface DailyBriefFocus {
  type: 'todo' | 'important' | 'meeting'
  id: string
  title: string
  reason: string
}

export interface DailyBriefSummary {
  text: string
  suggestions: string[]
}

export interface DailyBriefStats {
  todosPending: number
  todosDoneToday: number
  meetingsToday: number
  importantEvents: number
  unreadConversations: number
}

export interface DailyBriefPayload {
  date: string
  timezone: 'Asia/Shanghai'
  generatedAt: string
  aiStatus: 'ai' | 'fallback'
  headline: string
  focus: DailyBriefFocus[]
  todos: DailyBriefTodo[]
  importantEvents: DailyBriefImportantEvent[]
  meetings: DailyBriefMeeting[]
  summary: DailyBriefSummary
  stats: DailyBriefStats
}

export interface DailyAiInsight {
  headline: string
  focus: Array<{ type: 'todo' | 'important' | 'meeting'; id: string; reason: string }>
  todoOrder: string[]
  todoHigh: string[]
  todoReasons: Record<string, string>
  importantOrder: string[]
  importantReasons: Record<string, string>
  meetingTips: Record<string, string>
  summary: string
  suggestions: string[]
}
