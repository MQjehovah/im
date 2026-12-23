/**
 * 工作台插件的纯数据模型与展示辅助函数。
 *
 * 接口请求集中在 `workbenchApi.ts`；这里只做响应归一化、时间/范围计算等纯逻辑，
 * 方便单测覆盖，也避免各个页面各写一套兜底规则。
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function asBool(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

/* -------------------------------------------------------------------------- */
/*  笔记（代理 RAG）                                                            */
/* -------------------------------------------------------------------------- */

export interface RagNotebook {
  id: string
  name: string
  icon: string
  description: string
  visibility: string
}

export interface RagNoteSummary {
  id: string
  title: string
  notebookId: string
  icon: string
  updatedAt: string | null
  createdAt: string | null
}

export interface RagNote extends RagNoteSummary {
  content: string
}

export interface RagSearchHit {
  id: string
  title: string
  content: string
  score: number
  source: string
}

export function parseRagNotebook(raw: unknown): RagNotebook {
  const record = isRecord(raw) ? raw : {}
  return {
    id: asString(record.id),
    name: asString(record.name, '未命名笔记本') || '未命名笔记本',
    icon: asString(record.icon),
    description: asString(record.description),
    visibility: asString(record.visibility)
  }
}

export function parseRagNoteSummary(raw: unknown): RagNoteSummary {
  const record = isRecord(raw) ? raw : {}
  return {
    id: asString(record.id),
    title: asString(record.title, '无标题') || '无标题',
    notebookId: asString(record.notebook_id) || asString(record.notebookId),
    icon: asString(record.icon),
    updatedAt: asNullableString(record.updated_at) ?? asNullableString(record.updatedAt),
    createdAt: asNullableString(record.created_at) ?? asNullableString(record.createdAt)
  }
}

export function parseRagNote(raw: unknown): RagNote {
  const record = isRecord(raw) ? raw : {}
  return {
    ...parseRagNoteSummary(record),
    content: asString(record.content)
  }
}

export function parseRagSearchHit(raw: unknown): RagSearchHit {
  const record = isRecord(raw) ? raw : {}
  return {
    id: asString(record.id),
    title: asString(record.title, '无标题') || '无标题',
    content: asString(record.content),
    score: asNumber(record.score),
    source: asString(record.source)
  }
}

export function noteTimestamp(note: RagNoteSummary): number {
  for (const iso of [note.updatedAt, note.createdAt]) {
    if (iso === null) continue
    const time = new Date(iso).getTime()
    if (!Number.isNaN(time)) return time
  }
  return 0
}

export function sortNotesByUpdated(notes: readonly RagNoteSummary[]): RagNoteSummary[] {
  return [...notes].sort((a, b) => noteTimestamp(b) - noteTimestamp(a))
}

/* -------------------------------------------------------------------------- */
/*  Agent（零号员工）                                                           */
/* -------------------------------------------------------------------------- */

export interface AgentStatus {
  name: string
  description: string
  status: string
  model: string
  toolCount: number
  subagentCount: number
}

export interface AgentSession {
  id: string
  title: string
  channel: string
  messages: number
  lastAccessed: string | null
}

export function parseAgentStatus(raw: unknown): AgentStatus {
  const record = isRecord(raw) ? raw : {}
  return {
    name: asString(record.name, '零号员工') || '零号员工',
    description: asString(record.description),
    status: asString(record.status, 'idle') || 'idle',
    model: asString(record.model),
    toolCount: Array.isArray(record.tools) ? record.tools.length : asNumber(record.toolCount),
    subagentCount: Array.isArray(record.subagents)
      ? record.subagents.length
      : asNumber(record.subagentCount)
  }
}

export function parseAgentSession(raw: unknown): AgentSession {
  const record = isRecord(raw) ? raw : {}
  const title = asString(record.title).trim()
  return {
    id: asString(record.id),
    title: title === '' ? '新对话' : title,
    channel: asString(record.channel, 'web') || 'web',
    messages: asNumber(record.messages),
    lastAccessed:
      asNullableString(record.last_accessed) ?? asNullableString(record.lastAccessed)
  }
}

export function agentStatusSubtitle(status: AgentStatus | null, unavailable: boolean): string {
  if (status !== null) {
    const stateLabel = status.status === 'running' ? '运行中' : '在线'
    const model = status.model.trim()
    const toolPart = status.toolCount > 0 ? ` · ${status.toolCount} 个工具` : ''
    return model === ''
      ? `零号员工 · ${stateLabel}${toolPart}`
      : `零号员工 · ${stateLabel} · ${model}${toolPart}`
  }
  if (unavailable) return '零号员工 · 重新登录企业账号后可使用插件能力'
  return '零号员工 · 7×24 在线 AI 同事 · 对话、写作、查数、总结'
}

/* -------------------------------------------------------------------------- */
/*  日程                                                                        */
/* -------------------------------------------------------------------------- */

export interface CalendarEvent {
  id: string
  title: string
  description: string
  location: string
  /** ISO 时间串 */
  startAt: string
  endAt: string
  allDay: boolean
  remindMinutes: number | null
  createdAt: string | null
  updatedAt: string | null
}

export function parseCalendarEvent(raw: unknown): CalendarEvent {
  const record = isRecord(raw) ? raw : {}
  const startAt = asString(record.startAt)
  const endAt = asString(record.endAt)
  const start = new Date(startAt)
  const fallbackEnd = Number.isNaN(start.getTime())
    ? new Date().toISOString()
    : new Date(start.getTime() + 60 * 60 * 1000).toISOString()
  return {
    id: asString(record.id),
    title: asString(record.title),
    description: asString(record.description),
    location: asString(record.location),
    startAt,
    endAt: endAt === '' ? fallbackEnd : endAt,
    allDay: asBool(record.allDay),
    remindMinutes:
      typeof record.remindMinutes === 'number' && Number.isFinite(record.remindMinutes)
        ? record.remindMinutes
        : null,
    createdAt: asNullableString(record.createdAt),
    updatedAt: asNullableString(record.updatedAt)
  }
}

export function parseCalendarEventList(raw: unknown): CalendarEvent[] {
  const record = isRecord(raw) ? raw : {}
  if (!Array.isArray(record.events)) return []
  return record.events
    .map(parseCalendarEvent)
    .filter((event) => event.id !== '' && event.startAt !== '')
}

export function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

/** 本地日期输入值：YYYY-MM-DD */
export function formatDateInput(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

/** 本地时间输入值：HH:mm */
export function formatTimeInput(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

/** 把本地日期与时间输入拼成 Date；格式非法返回 null */
export function parseLocalDateTime(dateText: string, timeText: string): Date | null {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateText)
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(timeText)
  if (dateMatch === null || timeMatch === null) return null
  const year = Number(dateMatch[1])
  const month = Number(dateMatch[2])
  const day = Number(dateMatch[3])
  const hour = Number(timeMatch[1])
  const minute = Number(timeMatch[2])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  if (hour > 23 || minute > 59) return null
  const date = new Date(year, month - 1, day, hour, minute, 0, 0)
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null
  }
  return date
}

export function addDays(date: Date, days: number): Date {
  const next = new Date(date)
  next.setDate(next.getDate() + days)
  return next
}

export function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate())
}

/** 周一为一周起点 */
export function startOfWeekMonday(date: Date): Date {
  const day = startOfLocalDay(date)
  const weekday = day.getDay() // 0 周日，1 周一 …
  const offset = weekday === 0 ? -6 : 1 - weekday
  return addDays(day, offset)
}

export function eventOverlapsDay(event: CalendarEvent, day: Date): boolean {
  const start = new Date(event.startAt)
  const end = new Date(event.endAt)
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return false
  const dayStart = startOfLocalDay(day)
  const dayEnd = addDays(dayStart, 1)
  if (start.getTime() === end.getTime()) {
    return start.getTime() >= dayStart.getTime() && start.getTime() < dayEnd.getTime()
  }
  return start.getTime() < dayEnd.getTime() && end.getTime() > dayStart.getTime()
}

export function sortEventsForDay(events: readonly CalendarEvent[]): CalendarEvent[] {
  return [...events].sort((a, b) => {
    if (a.allDay !== b.allDay) return a.allDay ? -1 : 1
    return new Date(a.startAt).getTime() - new Date(b.startAt).getTime()
  })
}

export function eventsOnDay(events: readonly CalendarEvent[], day: Date): CalendarEvent[] {
  return sortEventsForDay(events.filter((event) => eventOverlapsDay(event, day)))
}

/** 时间范围文案：全天 / 同日 HH:mm–HH:mm / 跨日 M月D日 HH:mm – M月D日 HH:mm */
export function formatEventTimeRange(event: CalendarEvent): string {
  if (event.allDay) return '全天'
  const start = new Date(event.startAt)
  const end = new Date(event.endAt)
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return ''
  const sameDay =
    start.getFullYear() === end.getFullYear() &&
    start.getMonth() === end.getMonth() &&
    start.getDate() === end.getDate()
  if (sameDay) return `${formatTimeInput(start)}–${formatTimeInput(end)}`
  return `${start.getMonth() + 1}月${start.getDate()}日 ${formatTimeInput(start)} – ${
    end.getMonth() + 1
  }月${end.getDate()}日 ${formatTimeInput(end)}`
}

/** 工作台列表用的简短时间：今天 / 明天 / M月D日 + 时间 */
export function formatEventBrief(event: CalendarEvent, now: Date = new Date()): string {
  const start = new Date(event.startAt)
  if (Number.isNaN(start.getTime())) return ''
  const today = startOfLocalDay(now)
  const day = startOfLocalDay(start)
  const diff = Math.round((day.getTime() - today.getTime()) / 86_400_000)
  const dayLabel =
    diff === 0
      ? '今天'
      : diff === 1
        ? '明天'
        : `${start.getMonth() + 1}月${start.getDate()}日`
  if (event.allDay) return `${dayLabel} · 全天`
  return `${dayLabel} ${formatTimeInput(start)}`
}

export function eventIsOngoing(event: CalendarEvent, now: Date = new Date()): boolean {
  const start = new Date(event.startAt).getTime()
  const end = new Date(event.endAt).getTime()
  if (Number.isNaN(start) || Number.isNaN(end)) return false
  return start <= now.getTime() && end >= now.getTime()
}

export function weekdayLabel(day: Date): string {
  return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][day.getDay()] ?? ''
}

export const REMIND_OPTIONS: ReadonlyArray<{ value: number | null; label: string }> = [
  { value: null, label: '不提醒' },
  { value: 0, label: '开始时' },
  { value: 5, label: '5 分钟前' },
  { value: 15, label: '15 分钟前' },
  { value: 30, label: '30 分钟前' },
  { value: 60, label: '1 小时前' },
  { value: 1440, label: '1 天前' }
]

/* -------------------------------------------------------------------------- */
/*  云盘                                                                        */
/* -------------------------------------------------------------------------- */

export interface DriveItem {
  id: string
  parentId: string | null
  kind: 'folder' | 'file'
  name: string
  size: number
  mime: string
  hasContent: boolean
  deletedAt: string | null
  createdAt: string | null
  updatedAt: string | null
}

export interface DriveBreadcrumb {
  id: string
  name: string
}

export interface DriveListing {
  parent: DriveItem | null
  breadcrumbs: DriveBreadcrumb[]
  items: DriveItem[]
  usedBytes: number
  totalItems: number
  trashCount: number
}

export function parseDriveItem(raw: unknown): DriveItem {
  const record = isRecord(raw) ? raw : {}
  return {
    id: asString(record.id),
    parentId: asNullableString(record.parentId),
    kind: record.kind === 'folder' ? 'folder' : 'file',
    name: asString(record.name),
    size: asNumber(record.size),
    mime: asString(record.mime),
    hasContent: asBool(record.hasContent),
    deletedAt: asNullableString(record.deletedAt),
    createdAt: asNullableString(record.createdAt),
    updatedAt: asNullableString(record.updatedAt)
  }
}

export function parseDriveListing(raw: unknown): DriveListing {
  const record = isRecord(raw) ? raw : {}
  const breadcrumbs: DriveBreadcrumb[] = []
  if (Array.isArray(record.breadcrumbs)) {
    for (const entry of record.breadcrumbs) {
      if (!isRecord(entry)) continue
      const id = asString(entry.id)
      const name = asString(entry.name)
      if (id !== '') breadcrumbs.push({ id, name })
    }
  }
  const items = Array.isArray(record.items)
    ? record.items
        .map(parseDriveItem)
        .filter((item) => item.id !== '')
    : []
  return {
    parent: isRecord(record.parent) ? parseDriveItem(record.parent) : null,
    breadcrumbs,
    items,
    usedBytes: asNumber(record.usedBytes),
    totalItems: asNumber(record.totalItems),
    trashCount: asNumber(record.trashCount)
  }
}

export function parseDriveItems(raw: unknown): DriveItem[] {
  const record = isRecord(raw) ? raw : {}
  if (!Array.isArray(record.items)) return []
  return record.items.map(parseDriveItem).filter((item) => item.id !== '')
}

/** 云盘单文件上限：与后端 `DRIVE_MAX_FILE_BYTES` 保持一致 */
export const DRIVE_MAX_FILE_BYTES = 200 * 1024 * 1024
