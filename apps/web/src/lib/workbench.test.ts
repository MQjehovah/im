import { test, expect } from 'vitest'
import {
  addDays,
  agentStatusSubtitle,
  eventOverlapsDay,
  eventsOnDay,
  formatDateInput,
  formatEventBrief,
  formatEventTimeRange,
  formatTimeInput,
  parseAgentSession,
  parseAgentStatus,
  parseCalendarEvent,
  parseCalendarEventList,
  parseDriveListing,
  parseLocalDateTime,
  parseRagNote,
  parseRagNoteSummary,
  parseRagSearchHit,
  sortNotesByUpdated,
  startOfWeekMonday
} from './workbench.ts'

test('parseAgentStatus 从数组字段统计工具与子代理数量', () => {
  const status = parseAgentStatus({
    name: '零号员工',
    status: 'running',
    model: 'deepseek-v4',
    tools: [{ name: 'a' }, { name: 'b' }],
    subagents: [{ name: 'x' }]
  })
  expect(status.toolCount).toBe(2)
  expect(status.subagentCount).toBe(1)
  expect(agentStatusSubtitle(status, false)).toBe('零号员工 · 运行中 · deepseek-v4 · 2 个工具')
})

test('agentStatusSubtitle 在无凭证时提示重新登录，缺省时展示介绍', () => {
  expect(agentStatusSubtitle(null, true)).toContain('重新登录企业账号')
  expect(agentStatusSubtitle(null, false)).toContain('7×24 在线 AI 同事')
  expect(agentStatusSubtitle(parseAgentStatus({ status: 'idle' }), false)).toBe('零号员工 · 在线')
})

test('parseAgentSession 空标题回退「新对话」，支持 snake_case 时间', () => {
  const session = parseAgentSession({
    id: 's1',
    title: '  ',
    messages: 3,
    last_accessed: '2026-12-23T08:00:00Z'
  })
  expect(session.title).toBe('新对话')
  expect(session.messages).toBe(3)
  expect(session.channel).toBe('web')
  expect(session.lastAccessed).toBe('2026-12-23T08:00:00Z')
})

test('笔记解析兼容缺省字段，并按更新时间倒序排序', () => {
  const a = parseRagNoteSummary({ id: 'a', title: '旧', updated_at: '2026-12-01T00:00:00Z' })
  const b = parseRagNoteSummary({ id: 'b', updated_at: '2026-12-20T00:00:00Z' })
  expect(b.title).toBe('无标题')
  expect(sortNotesByUpdated([a, b]).map((item) => item.id)).toEqual(['b', 'a'])
  const note = parseRagNote({ id: 'n1', title: '标题', content: '# hi', notebook_id: 'nb1' })
  expect(note.content).toBe('# hi')
  expect(note.notebookId).toBe('nb1')
  const hit = parseRagSearchHit({ id: 'n1', title: '命中', content: '片段', score: 0.82, source: 'nb' })
  expect(hit.score).toBe(0.82)
})

test('本地日期时间解析与格式化往返一致，非法日期返回 null', () => {
  const date = parseLocalDateTime('2026-12-23', '09:05')
  expect(date).not.toBeNull()
  expect(formatDateInput(date as Date)).toBe('2026-12-23')
  expect(formatTimeInput(date as Date)).toBe('09:05')
  expect(parseLocalDateTime('2026-02-30', '09:00')).toBeNull()
  expect(parseLocalDateTime('2026-12-23', '25:00')).toBeNull()
})

test('周起点按周一对齐，跨周正确', () => {
  const wednesday = new Date(2026, 11, 23, 15, 30)
  const monday = startOfWeekMonday(wednesday)
  expect(formatDateInput(monday)).toBe('2026-12-21')
  const sunday = new Date(2026, 11, 27, 10, 0)
  expect(formatDateInput(startOfWeekMonday(sunday))).toBe('2026-12-21')
})

test('事件跨天判断与全天事件排序', () => {
  const overnight = parseCalendarEvent({
    id: 'e1',
    title: '跨天',
    startAt: new Date(2026, 11, 23, 22, 0).toISOString(),
    endAt: new Date(2026, 11, 24, 2, 0).toISOString()
  })
  const allDay = parseCalendarEvent({
    id: 'e2',
    title: '全天',
    allDay: true,
    startAt: new Date(2026, 11, 24, 0, 0).toISOString(),
    endAt: new Date(2026, 11, 24, 23, 59).toISOString()
  })
  expect(eventOverlapsDay(overnight, new Date(2026, 11, 23))).toBe(true)
  expect(eventOverlapsDay(overnight, new Date(2026, 11, 25))).toBe(false)
  expect(eventsOnDay([overnight, allDay], new Date(2026, 11, 24)).map((e) => e.id)).toEqual([
    'e2',
    'e1'
  ])
})

test('事件时间文案覆盖全天、同日、跨日与简短标签', () => {
  const now = new Date(2026, 11, 23, 10, 0)
  const sameDay = parseCalendarEvent({
    id: 'e1',
    title: '会议',
    startAt: new Date(2026, 11, 23, 14, 0).toISOString(),
    endAt: new Date(2026, 11, 23, 15, 30).toISOString()
  })
  expect(formatEventTimeRange(sameDay)).toBe('14:00–15:30')
  expect(formatEventBrief(sameDay, now)).toBe('今天 14:00')
  const tomorrowAllDay = parseCalendarEvent({
    id: 'e2',
    title: '出差',
    allDay: true,
    startAt: new Date(2026, 11, 24, 0, 0).toISOString(),
    endAt: new Date(2026, 11, 24, 23, 59).toISOString()
  })
  expect(formatEventBrief(tomorrowAllDay, now)).toBe('明天 · 全天')
  const crossDay = parseCalendarEvent({
    id: 'e3',
    title: '值班',
    startAt: new Date(2026, 11, 23, 22, 0).toISOString(),
    endAt: addDays(new Date(2026, 11, 23, 22, 0), 1).toISOString()
  })
  expect(formatEventTimeRange(crossDay)).toContain('12月23日 22:00')
  expect(formatEventTimeRange(crossDay)).toContain('12月24日 22:00')
})

test('parseCalendarEventList 过滤缺 id 的坏数据', () => {
  const list = parseCalendarEventList({
    events: [
      { id: 'ok', startAt: '2026-12-23T08:00:00Z', endAt: '2026-12-23T09:00:00Z' },
      { startAt: '2026-12-23T08:00:00Z' }
    ]
  })
  expect(list.map((item) => item.id)).toEqual(['ok'])
})

test('云盘列表解析父目录、面包屑与统计字段', () => {
  const listing = parseDriveListing({
    parent: { id: 'p1', kind: 'folder', name: '资料' },
    breadcrumbs: [{ id: 'p1', name: '资料' }],
    items: [
      { id: 'f1', kind: 'folder', name: '子目录' },
      { id: 'f2', kind: 'file', name: 'a.txt', size: 12, hasContent: true }
    ],
    usedBytes: 12,
    totalItems: 2,
    trashCount: 1
  })
  expect(listing.parent?.id).toBe('p1')
  expect(listing.breadcrumbs).toHaveLength(1)
  expect(listing.items[1]?.size).toBe(12)
  expect(listing.trashCount).toBe(1)
})
