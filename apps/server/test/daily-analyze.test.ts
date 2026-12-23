import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  applyAiInsight,
  buildRuleBrief,
  parseAiInsight
} from '../src/plugins/daily/analyze.ts'
import { shanghaiDayKey, shanghaiDayRange } from '../src/plugins/daily/time.ts'
import type { DailyFacts } from '../src/plugins/daily/types.ts'

const NOW = new Date('2026-12-23T02:00:00.000Z') // 上海 10:00

function sampleFacts(overrides: Partial<DailyFacts> = {}): DailyFacts {
  return {
    date: shanghaiDayKey(NOW),
    now: NOW,
    user: { id: 'u1', name: '张三', dept: '研发部' },
    todos: [
      {
        id: 't-creator',
        text: '整理周报',
        conversationId: 'c1',
        conversationName: '研发群',
        role: 'creator',
        createdAt: new Date('2026-12-22T02:00:00.000Z')
      },
      {
        id: 't-assignee',
        text: '确认部署清单',
        conversationId: 'c2',
        conversationName: '项目群',
        role: 'assignee',
        createdAt: new Date('2026-12-23T01:00:00.000Z')
      }
    ],
    doneToday: [
      {
        id: 't-done',
        text: '回复客户邮件',
        conversationName: '项目群',
        doneAt: new Date('2026-12-23T01:30:00.000Z')
      }
    ],
    events: [
      {
        id: 'call:m1',
        type: 'missed_call',
        title: '未接来电',
        detail: '语音来电未接听',
        conversationId: 'c2',
        messageId: null,
        callId: 'm1',
        createdAt: new Date('2026-12-23T01:10:00.000Z')
      },
      {
        id: 'announcement:a1',
        type: 'announcement',
        title: '群公告：项目群',
        detail: '周五机房维护',
        conversationId: 'c2',
        messageId: null,
        callId: null,
        createdAt: new Date('2026-12-23T00:30:00.000Z')
      },
      {
        id: 'mention:msg1',
        type: 'mention',
        title: '李四 在「项目群」中 @ 了你',
        detail: '请确认灰度时间',
        conversationId: 'c2',
        messageId: 'msg1',
        callId: null,
        createdAt: new Date('2026-12-23T01:45:00.000Z')
      }
    ],
    meetings: [
      {
        id: 'schedule:e1',
        source: 'schedule',
        title: '云平台周会',
        startAt: new Date('2026-12-23T03:00:00.000Z'),
        endAt: new Date('2026-12-23T04:00:00.000Z'),
        location: '3 楼会议室',
        allDay: false,
        description: '同步进展',
        durationSeconds: null
      },
      {
        id: 'call:c1',
        source: 'call',
        title: '项目复盘',
        startAt: new Date('2026-12-23T01:00:00.000Z'),
        endAt: new Date('2026-12-23T01:40:00.000Z'),
        location: '',
        allDay: false,
        description: '',
        durationSeconds: 2400
      }
    ],
    unreadConversations: 2,
    ...overrides
  }
}

test('上海时区日期边界：UTC 16 点后算次日，范围是上海 0 点到次日 0 点', () => {
  const before = new Date('2026-12-22T15:59:59.000Z')
  const after = new Date('2026-12-22T16:00:00.000Z')
  assert.equal(shanghaiDayKey(before), '2026-12-22')
  assert.equal(shanghaiDayKey(after), '2026-12-23')
  const range = shanghaiDayRange(NOW)
  assert.equal(range.start.toISOString(), '2026-12-22T16:00:00.000Z')
  assert.equal(range.end.toISOString(), '2026-12-23T16:00:00.000Z')
})

test('规则版简报：指派待办优先、重要事件按类型排序、会议识别进行中/已结束', () => {
  const brief = buildRuleBrief(sampleFacts(), NOW)
  assert.equal(brief.aiStatus, 'fallback')
  assert.equal(brief.timezone, 'Asia/Shanghai')
  assert.equal(brief.todos[0]?.id, 't-assignee')
  assert.equal(brief.todos[0]?.role, 'assignee')
  assert.deepEqual(
    brief.importantEvents.map((item) => item.id),
    ['mention:msg1', 'announcement:a1', 'call:m1']
  )
  assert.equal(brief.meetings[0]?.id, 'call:c1')
  assert.equal(brief.meetings[0]?.status, 'ended')
  assert.equal(brief.meetings[1]?.status, 'upcoming')
  assert.equal(brief.meetings[1]?.tip, '11:00 开始')
  assert.match(brief.headline, /2 项待办待处理/)
  assert.match(brief.headline, /确认部署清单/)
  assert.match(brief.summary.text, /已完成 1 项待办/)
  assert.equal(brief.stats.todosPending, 2)
  assert.equal(brief.stats.todosDoneToday, 1)
  assert.equal(brief.stats.meetingsToday, 2)
  assert.equal(brief.stats.importantEvents, 3)
  assert.equal(brief.focus[0]?.id, 't-assignee')
})

test('规则版简报：空数据也有友好概览与建议', () => {
  const brief = buildRuleBrief(
    sampleFacts({ todos: [], doneToday: [], events: [], meetings: [], unreadConversations: 0 }),
    NOW
  )
  assert.match(brief.headline, /暂无待办和日程/)
  assert.equal(brief.focus.length, 0)
  assert.match(brief.summary.text, /暂无待办、会议和重要事件/)
  assert.ok(brief.summary.suggestions.length > 0)
})

test('parseAiInsight：支持 json 代码块，坏 JSON / 空对象返回 null', () => {
  const parsed = parseAiInsight(
    '```json\n{"headline":"今天聚焦部署确认","todoHigh":["t1"],"summary":"不错的一天"}\n```'
  )
  assert.ok(parsed)
  assert.equal(parsed!.headline, '今天聚焦部署确认')
  assert.deepEqual(parsed!.todoHigh, ['t1'])
  assert.equal(parseAiInsight('这不是 JSON'), null)
  assert.equal(parseAiInsight('{"foo":"bar"}'), null)
  assert.equal(parseAiInsight('{"headline": 123}'), null)
})

test('applyAiInsight：只采纳真实 ID，按 AI 顺序重排并标记高优先级', () => {
  const base = buildRuleBrief(sampleFacts(), NOW)
  const insight = parseAiInsight(
    JSON.stringify({
      headline: 'AI 今日重点',
      focus: [
        { type: 'todo', id: 'ghost', reason: '不存在的待办' },
        { type: 'todo', id: 't-creator', reason: '今天最重要' },
        { type: 'meeting', id: 'schedule:e1', reason: '提前准备材料' }
      ],
      todoOrder: ['t-creator', 't-assignee', 'ghost'],
      todoHigh: ['t-creator', 'ghost'],
      todoReasons: { 't-creator': '有明确截止时间' },
      importantOrder: ['announcement:a1', 'mention:msg1'],
      importantReasons: { 'announcement:a1': '影响本周发布' },
      meetingTips: { 'schedule:e1': '先看昨天的会议纪要' },
      summary: '今天完成了客户邮件回复，重点推进周报和部署清单。',
      suggestions: ['先整理周报素材', '11 点前准备周会材料', '忽略我', '第四条']
    })
  )
  assert.ok(insight)
  const merged = applyAiInsight(base, insight!)
  assert.equal(merged.aiStatus, 'ai')
  assert.equal(merged.headline, 'AI 今日重点')
  assert.deepEqual(
    merged.todos.map((item) => item.id),
    ['t-creator', 't-assignee']
  )
  assert.equal(merged.todos[0]?.priority, 'high')
  assert.equal(merged.todos[0]?.reason, '有明确截止时间')
  assert.equal(merged.todos[1]?.priority, 'normal')
  assert.deepEqual(
    merged.importantEvents.map((item) => item.id),
    ['announcement:a1', 'mention:msg1', 'call:m1']
  )
  assert.equal(merged.importantEvents[0]?.reason, '影响本周发布')
  assert.equal(merged.meetings.find((item) => item.id === 'schedule:e1')?.tip, '先看昨天的会议纪要')
  assert.deepEqual(
    merged.focus.map((item) => `${item.type}:${item.id}`),
    ['todo:t-creator', 'meeting:schedule:e1']
  )
  assert.equal(merged.summary.text, '今天完成了客户邮件回复，重点推进周报和部署清单。')
  assert.equal(merged.summary.suggestions.length, 3)
  assert.equal(merged.stats.todosPending, 2)
})

test('applyAiInsight：模型字段为空时保留规则底稿', () => {
  const base = buildRuleBrief(sampleFacts(), NOW)
  const insight = parseAiInsight('{"headline":"只给了标题"}')
  assert.ok(insight)
  const merged = applyAiInsight(base, insight!)
  assert.equal(merged.headline, '只给了标题')
  assert.deepEqual(merged.todos, base.todos)
  assert.deepEqual(merged.importantEvents, base.importantEvents)
  assert.deepEqual(merged.meetings, base.meetings)
  assert.deepEqual(merged.summary, base.summary)
  assert.deepEqual(merged.focus, base.focus)
})
