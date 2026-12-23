import { test, expect } from 'vitest'
import {
  dailyGreeting,
  emptyDailyBrief,
  formatDailyMeetingTime,
  parseDailyBrief
} from './daily.ts'

test('parseDailyBrief 解析完整结构并过滤坏条目', () => {
  const brief = parseDailyBrief({
    date: '2026-12-23',
    aiStatus: 'ai',
    headline: '今天聚焦部署确认',
    focus: [{ type: 'todo', id: 't1', title: '确认部署清单', reason: '今天最重要' }],
    todos: [
      {
        id: 't1',
        text: '确认部署清单',
        conversationId: 'c1',
        conversationName: '项目群',
        role: 'assignee',
        priority: 'high',
        reason: '今天到期'
      },
      { id: '' }
    ],
    importantEvents: [
      {
        id: 'mention:m1',
        type: 'mention',
        title: '李四 @ 你',
        detail: '请确认时间',
        conversationId: 'c1',
        messageId: 'm1',
        createdAt: '2026-12-23T02:00:00.000Z',
        reason: '及时回复'
      }
    ],
    meetings: [
      {
        id: 'schedule:e1',
        source: 'schedule',
        title: '云平台周会',
        startAt: '2026-12-23T03:00:00.000Z',
        endAt: '2026-12-23T04:00:00.000Z',
        location: '3 楼',
        status: 'upcoming',
        tip: '11:00 开始'
      }
    ],
    summary: { text: '今天完成了部署确认。', suggestions: ['准备周会', '', 123] },
    stats: { todosPending: 1, todosDoneToday: 2, meetingsToday: 1, importantEvents: 1 }
  })
  expect(brief.aiStatus).toBe('ai')
  expect(brief.todos).toHaveLength(1)
  expect(brief.todos[0]?.priority).toBe('high')
  expect(brief.meetings[0]?.status).toBe('upcoming')
  expect(brief.summary.suggestions).toEqual(['准备周会'])
  expect(brief.stats.todosDoneToday).toBe(2)
})

test('parseDailyBrief 对空响应/缺字段返回安全默认值', () => {
  const brief = parseDailyBrief({})
  expect(brief.aiStatus).toBe('fallback')
  expect(brief.headline).toBe('')
  expect(brief.todos).toEqual([])
  expect(brief.importantEvents).toEqual([])
  expect(brief.meetings).toEqual([])
  expect(brief.summary).toEqual({ text: '', suggestions: [] })
  expect(brief.stats.todosPending).toBe(0)
  expect(parseDailyBrief(null)).toEqual(emptyDailyBrief())
})

test('会议时间与问候语格式化', () => {
  const start = new Date(2026, 11, 23, 14, 5).toISOString()
  const end = new Date(2026, 11, 23, 15, 30).toISOString()
  expect(
    formatDailyMeetingTime({
      id: 's1',
      source: 'schedule',
      title: '会议',
      startAt: start,
      endAt: end,
      location: '',
      allDay: false,
      status: 'upcoming',
      description: '',
      durationSeconds: null,
      tip: ''
    })
  ).toBe('14:05–15:30')
  expect(dailyGreeting(new Date(2026, 11, 23, 9, 0))).toBe('早上好')
  expect(dailyGreeting(new Date(2026, 11, 23, 20, 0))).toBe('晚上好')
})
