import { test, expect } from 'vitest'
import { formatMessageTime, localDayDiff } from './messageTime.ts'

/**
 * 气泡时间分档：
 * 刚刚 / 今天 HH:mm / 昨天 HH:mm / 今年 M月D日 HH:mm / 跨年 YYYY年M月D日 HH:mm。
 * 用固定的「现在」注入，避免测试跨零点抖动。
 */

const NOW = new Date(2026, 11, 1, 15, 30, 0) // 2026-12-01 15:30 本地时间

function at(year: number, month: number, day: number, hour: number, minute: number): string {
  return new Date(year, month - 1, day, hour, minute, 0).toISOString()
}

test('1 分钟内显示「刚刚」', () => {
  expect(formatMessageTime(new Date(NOW.getTime() - 59_000).toISOString(), NOW)).toBe('刚刚')
  // 半分钟前
  expect(formatMessageTime(new Date(NOW.getTime() - 30_000).toISOString(), NOW)).toBe('刚刚')
})

test('正好 1 分钟不再算「刚刚」，落到今天的 HH:mm', () => {
  expect(formatMessageTime(at(2026, 12, 1, 15, 29), new Date(NOW.getTime() + 1_000))).toBe(
    '15:29'
  )
})

test('今天更早的时间只给 HH:mm', () => {
  expect(formatMessageTime(at(2026, 12, 1, 9, 5), NOW)).toBe('09:05')
})

test('昨天带「昨天」前缀', () => {
  expect(formatMessageTime(at(2026, 11, 30, 17, 20), NOW)).toBe('昨天 17:20')
})

test('今年更早给 M月D日 HH:mm（不补零）', () => {
  expect(formatMessageTime(at(2026, 3, 8, 7, 4), NOW)).toBe('3月8日 07:04')
})

test('跨年带年份', () => {
  expect(formatMessageTime(at(2025, 12, 31, 23, 59), NOW)).toBe('2025年12月31日 23:59')
})

test('withDay=false 时只出时钟，紧跟日期分隔条时用', () => {
  expect(formatMessageTime(at(2026, 11, 30, 17, 20), NOW, { withDay: false })).toBe('17:20')
  expect(formatMessageTime(at(2025, 1, 2, 3, 4), NOW, { withDay: false })).toBe('03:04')
})

test('无法解析的时间返回空串，不渲染 Invalid Date', () => {
  expect(formatMessageTime('', NOW)).toBe('')
  expect(formatMessageTime('not-a-date', NOW)).toBe('')
})

test('localDayDiff 按本地日历日算，不受具体时刻影响', () => {
  const lateNight = new Date(2026, 11, 1, 23, 59, 0)
  const earlyMorning = new Date(2026, 11, 2, 0, 1, 0)
  expect(localDayDiff(lateNight, earlyMorning)).toBe(1)
  expect(localDayDiff(earlyMorning, lateNight)).toBe(-1)
})
