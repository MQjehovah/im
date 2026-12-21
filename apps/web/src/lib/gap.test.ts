import { test, expect } from 'vitest'
import { computeGap } from './gap.ts'

/**
 * 历史窗口空洞检测。
 * 关键场景来自评审：本地只有 71–100、服务端 lastSeq=170，中间 101–170 与更早的 1–70
 * 都不能静默消失——至少要让界面知道「还有多少条没加载」，并给出往前翻的游标。
 */

/** 生成 from..to 的连续 seq */
function range(from: number, to: number): number[] {
  const seqs: number[] = []
  for (let seq = from; seq <= to; seq += 1) seqs.push(seq)
  return seqs
}

test('本地 71–100、lastSeq=170：更早缺 70 条、更新缺 70 条，hasGap 为 true', () => {
  const info = computeGap({ localSeqs: range(71, 100), lastSeq: 170, pageSize: 30 })
  expect(info.minSeq).toBe(71)
  expect(info.maxSeq).toBe(100)
  expect(info.loadedCount).toBe(30)
  expect(info.missingOlder).toBe(70)
  expect(info.missingInternal).toBe(0)
  expect(info.missingNewer).toBe(70)
  expect(info.missingTotal).toBe(140)
  expect(info.hasGap).toBe(true)
  // 先补更早的一侧：翻到 71 之前
  expect(info.fillBeforeSeq).toBe(71)
  expect(info.missingPages).toBe(5)
})

test('连续无缺口：1–30 且 lastSeq=30，hasGap 为 false', () => {
  const info = computeGap({ localSeqs: range(1, 30), lastSeq: 30, pageSize: 30 })
  expect(info.missingOlder).toBe(0)
  expect(info.missingInternal).toBe(0)
  expect(info.missingNewer).toBe(0)
  expect(info.hasGap).toBe(false)
  expect(info.fillBeforeSeq).toBeNull()
  expect(info.missingPages).toBe(0)
})

test('更早一侧有缺口：只加载了 71–100，hasGap 为 true 但内部连续', () => {
  const info = computeGap({ localSeqs: range(71, 100), lastSeq: 100, pageSize: 30 })
  expect(info.missingOlder).toBe(70)
  expect(info.missingInternal).toBe(0)
  expect(info.missingNewer).toBe(0)
  expect(info.hasGap).toBe(true)
  expect(info.fillBeforeSeq).toBe(71)
})

test('断线跳页留下内部空洞：1–40 + 71–100 时游标指向空洞上方', () => {
  const info = computeGap({
    localSeqs: [...range(1, 40), ...range(71, 100)],
    lastSeq: 100,
    pageSize: 30
  })
  expect(info.missingOlder).toBe(0)
  // 41–70 共 30 条没加载
  expect(info.missingInternal).toBe(30)
  expect(info.missingNewer).toBe(0)
  expect(info.hasGap).toBe(true)
  // 用 beforeSeq=71 才能正好取到 41–70；用 1 会取不到东西
  expect(info.fillBeforeSeq).toBe(71)
})

test('内部空洞大于一页：补完最老一段后游标仍指向下一段空洞', () => {
  const info = computeGap({
    localSeqs: [...range(1, 40), ...range(141, 170)],
    lastSeq: 170,
    pageSize: 30
  })
  expect(info.missingInternal).toBe(100)
  expect(info.hasGap).toBe(true)
  expect(info.fillBeforeSeq).toBe(141)
  // 取 111–140 后变成 1–40 + 111–170，游标自然前移到 111
  const after = computeGap({
    localSeqs: [...range(1, 40), ...range(111, 170)],
    lastSeq: 170,
    pageSize: 30
  })
  expect(after.fillBeforeSeq).toBe(111)
})

test('乱序与重复的 seq 不会把条数算多', () => {
  const info = computeGap({
    localSeqs: [3, 1, 2, 2, 3, 4],
    lastSeq: 4,
    pageSize: 30
  })
  expect(info.loadedCount).toBe(4)
  expect(info.minSeq).toBe(1)
  expect(info.maxSeq).toBe(4)
  expect(info.hasGap).toBe(false)
})

test('一条都没加载时不算缺口（首屏由 openConversation 负责）', () => {
  const info = computeGap({ localSeqs: [], lastSeq: 120, pageSize: 30 })
  expect(info.hasGap).toBe(false)
  expect(info.fillBeforeSeq).toBeNull()
  expect(info.missingTotal).toBe(0)
})

test('本地比会话列表还新（刚发完消息）时不会算出负数缺口', () => {
  const info = computeGap({ localSeqs: range(1, 31), lastSeq: 30, pageSize: 30 })
  expect(info.missingNewer).toBe(0)
  expect(info.hasGap).toBe(false)
})

test('只缺更新的消息时也给得出条数，但不需要 beforeSeq 游标', () => {
  const info = computeGap({ localSeqs: range(1, 30), lastSeq: 45, pageSize: 30 })
  expect(info.missingOlder).toBe(0)
  expect(info.missingInternal).toBe(0)
  expect(info.missingNewer).toBe(15)
  expect(info.hasGap).toBe(true)
  // 更新的一侧只能用「不带 beforeSeq 的最近一页」拉，交给调用方处理
  expect(info.fillBeforeSeq).toBeNull()
})

test('非正数/非整数 seq 被忽略，lastSeq 非法时按 0 处理', () => {
  const info = computeGap({ localSeqs: [0, -1, 1.5, 2, 3], lastSeq: Number.NaN, pageSize: 30 })
  expect(info.loadedCount).toBe(2)
  expect(info.minSeq).toBe(2)
  expect(info.missingOlder).toBe(1)
  expect(info.missingNewer).toBe(0)
})
