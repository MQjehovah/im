import { test, expect } from 'vitest'
import {
  CARD_FALLBACK_TEXT,
  CHAT_RECORD_PREVIEW_FIELDS,
  MAX_CARD_ACTIONS,
  MAX_CARD_FIELDS,
  MAX_CHAT_RECORD_FIELDS,
  cardSummary,
  safeCard
} from './card.ts'

// 卡片渲染的安全层：结构不合法时返回 null（界面降级为「[卡片消息]」），
// 超限时截断并报告被藏起来的条数；任何脏输入都不能抛异常。

function fields(count: number): Array<{ label: string; value: string }> {
  return Array.from({ length: count }, (_, index) => ({
    label: `字段${index + 1}`,
    value: `值${index + 1}`
  }))
}

test('safeCard 保留标题、正文与字段', () => {
  const card = safeCard({
    title: '  报销审批  ',
    text: '等待处理',
    fields: [{ label: '单号', value: 'BX-1' }],
    actions: [{ id: 'approve', label: '同意', kind: 'callback' }]
  })

  expect(card).not.toBeNull()
  expect(card?.title).toBe('报销审批')
  expect(card?.text).toBe('等待处理')
  expect(card?.fields).toEqual([{ label: '单号', value: 'BX-1' }])
  expect(card?.actions).toEqual([{ id: 'approve', label: '同意', kind: 'callback' }])
  expect(card?.hiddenFieldCount).toBe(0)
  expect(card?.hiddenActionCount).toBe(0)
  expect(card?.record).toBe(false)
})

test('safeCard 缺少 title 时降级为 null', () => {
  expect(safeCard({})).toBeNull()
  expect(safeCard({ title: '   ' })).toBeNull()
  expect(safeCard({ title: 42 })).toBeNull()
})

test('safeCard 对非对象输入不抛异常', () => {
  for (const input of [null, undefined, '', 'card', 0, [], true]) {
    expect(() => safeCard(input)).not.toThrow()
    expect(safeCard(input)).toBeNull()
  }
})

test('safeCard 的 fields 不是数组时整卡降级为 null', () => {
  expect(safeCard({ title: '告警', fields: '不是数组' })).toBeNull()
  expect(safeCard({ title: '告警', fields: { label: 'x', value: 'y' } })).toBeNull()
  // 缺省 / null 是合法的：没有字段的卡片照样能渲染标题
  expect(safeCard({ title: '告警', fields: null })?.fields).toEqual([])
  expect(safeCard({ title: '告警' })?.fields).toEqual([])
})

test('safeCard 对普通卡片截断到 8 条字段并报告剩余项数', () => {
  const card = safeCard({ title: '日报', fields: fields(MAX_CARD_FIELDS + 3) })

  expect(card?.fields).toHaveLength(MAX_CARD_FIELDS)
  expect(card?.hiddenFieldCount).toBe(3)
})

test('safeCard 对「聊天记录」按 20 条上限保留，气泡展示不丢快照', () => {
  const record = safeCard({ title: '聊天记录', fields: fields(MAX_CHAT_RECORD_FIELDS) })
  expect(record?.record).toBe(true)
  expect(record?.fields).toHaveLength(MAX_CHAT_RECORD_FIELDS)
  expect(record?.hiddenFieldCount).toBe(0)

  const overflow = safeCard({ title: '聊天记录', fields: fields(MAX_CHAT_RECORD_FIELDS + 2) })
  expect(overflow?.fields).toHaveLength(MAX_CHAT_RECORD_FIELDS)
  expect(overflow?.hiddenFieldCount).toBe(2)
})

test('safeCard 对动作截断到 3 个并报告剩余个数', () => {
  const actions = Array.from({ length: MAX_CARD_ACTIONS + 2 }, (_, index) => ({
    id: `action-${index + 1}`,
    label: `按钮${index + 1}`,
    kind: 'url' as const,
    url: `https://biz.example.com/${index + 1}`
  }))
  const card = safeCard({ title: '告警', actions })

  expect(card?.actions).toHaveLength(MAX_CARD_ACTIONS)
  expect(card?.hiddenActionCount).toBe(2)
})

test('safeCard 丢弃结构不正确的单条字段与动作', () => {
  const card = safeCard({
    title: '混合',
    fields: [
      { label: '正常', value: '值' },
      { label: '', value: '没有 label' },
      { label: '没有 value' },
      '不是对象'
    ],
    // actions 不是数组时按「没有动作」处理，而不是整卡降级
    actions: '坏了'
  })

  expect(card?.fields).toEqual([
    { label: '正常', value: '值' },
    { label: '没有 value', value: '' }
  ])
  expect(card?.actions).toEqual([])
  expect(card?.hiddenFieldCount).toBe(0)
})

test('safeCard 保留超长文本、换行与 emoji 原样（显示交给 CSS 换行）', () => {
  const longValue = '很长的值'.repeat(200)
  const card = safeCard({
    title: '订单',
    text: '第一行\n第二行 😀',
    fields: [{ label: '备注', value: longValue }]
  })

  expect(card?.text).toBe('第一行\n第二行 😀')
  expect(card?.fields[0]?.value).toBe(longValue)
  expect(card?.fields[0]?.value.length).toBeGreaterThan(200)
})

test('cardSummary 返回总条数与前 3 条摘要', () => {
  const summary = cardSummary({ title: '聊天记录', fields: fields(5) })

  expect(summary.total).toBe(5)
  expect(summary.totalText).toBe('共 5 条')
  expect(summary.previews).toHaveLength(CHAT_RECORD_PREVIEW_FIELDS)
  expect(summary.previews[0]).toEqual({ label: '字段1', value: '值1' })
  expect(summary.previews[2]).toEqual({ label: '字段3', value: '值3' })
})

test('cardSummary 对空字段 / null / 非对象输入都不抛异常', () => {
  for (const input of [null, undefined, '', 0, [], { title: '聊天记录' }]) {
    expect(() => cardSummary(input)).not.toThrow()
    const summary = cardSummary(input)
    expect(summary.total).toBe(0)
    expect(summary.totalText).toBe('共 0 条')
    expect(summary.previews).toEqual([])
  }

  expect(cardSummary({ title: '聊天记录', fields: '坏了' }).total).toBe(0)
})

test('cardSummary 只统计合法字段，与展示截断无关', () => {
  const summary = cardSummary({
    title: '聊天记录',
    fields: [...fields(MAX_CHAT_RECORD_FIELDS), { label: '', value: '丢' }]
  })

  expect(summary.total).toBe(MAX_CHAT_RECORD_FIELDS)
  expect(summary.totalText).toBe(`共 ${MAX_CHAT_RECORD_FIELDS} 条`)
})

test('降级文案是给用户看的中文文本', () => {
  expect(CARD_FALLBACK_TEXT).toBe('[卡片消息]')
})
