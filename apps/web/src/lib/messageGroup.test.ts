import { test, expect } from 'vitest'
import { groupMessages, mergeMessages, sortMessages, type Message } from './messageGroup.ts'

/**
 * 气泡分组是纯函数，直接按服务端 `/api/conversations/:id/messages` 的行形状构造。
 * `seq` 用递增整数，`content` 只关心文本；`createdAt` 默认同一分钟，需要跨时间/跨天的用例单独传。
 */
function msg(seq: number, senderId: string, text = `第${seq}条`, createdAt = '2026-12-01T10:00:00.000Z'): Message {
  return {
    id: `m${seq}`,
    seq,
    senderId,
    type: 'text',
    content: { text },
    createdAt,
    revokedAt: null,
    status: 'sent'
  }
}

test('空数组返回空分组', () => {
  expect(groupMessages([])).toEqual([])
})

test('单条消息自成一组', () => {
  const groups = groupMessages([msg(1, 'a')])
  expect(groups).toHaveLength(1)
  expect(groups[0]?.senderId).toBe('a')
  expect(groups[0]?.items.map((item) => item.seq)).toEqual([1])
})

test('连续同发送者合并成一组', () => {
  const groups = groupMessages([msg(1, 'a'), msg(2, 'a'), msg(3, 'a')])
  expect(groups).toHaveLength(1)
  expect(groups[0]?.senderId).toBe('a')
  expect(groups[0]?.items.map((item) => item.seq)).toEqual([1, 2, 3])
})

test('跨人切分，且回到原发送者时另起一组', () => {
  const groups = groupMessages([
    msg(1, 'a'),
    msg(2, 'a'),
    msg(3, 'b'),
    msg(4, 'b'),
    msg(5, 'b'),
    msg(6, 'a')
  ])
  expect(groups.map((group) => group.senderId)).toEqual(['a', 'b', 'a'])
  expect(groups.map((group) => group.items.map((item) => item.seq))).toEqual([
    [1, 2],
    [3, 4, 5],
    [6]
  ])
})

test('不改动入参数组（分组只做引用，不重排）', () => {
  const messages = [msg(2, 'a'), msg(1, 'b')]
  const groups = groupMessages(messages)
  expect(groups[0]?.items[0]?.seq).toBe(2)
  expect(messages.map((item) => item.seq)).toEqual([2, 1])
})

/** 本地时间构造 ISO 串：跨天/间隔判断用的是本地日历日，不能写死 UTC 串 */
function at(day: number, hour: number, minute: number): string {
  return new Date(2026, 11, day, hour, minute).toISOString()
}

test('同人连续、间隔 1 分钟：合并成一组', () => {
  const groups = groupMessages([
    msg(1, 'a', '第一条', at(1, 9, 12)),
    msg(2, 'a', '第二条', at(1, 9, 13))
  ])
  expect(groups).toHaveLength(1)
  expect(groups[0]?.items.map((item) => item.seq)).toEqual([1, 2])
})

test('同人但间隔 6 分钟：断开成两组（各自带组首时间）', () => {
  const groups = groupMessages([
    msg(1, 'a', '第一条', at(1, 9, 12)),
    msg(2, 'a', '第二条', at(1, 9, 18))
  ])
  expect(groups).toHaveLength(2)
  expect(groups.map((group) => group.items.map((item) => item.seq))).toEqual([[1], [2]])
})

test('同人但跨天：即使只隔 1 分钟也要断开（23:59 → 00:01）', () => {
  const groups = groupMessages([
    msg(1, 'a', '昨天最后一句', at(1, 23, 59)),
    msg(2, 'a', '今天第一句', at(2, 0, 1))
  ])
  expect(groups).toHaveLength(2)
  expect(groups.map((group) => group.items.map((item) => item.seq))).toEqual([[1], [2]])
})

test('不同人相邻：各自成组（哪怕同一分钟）', () => {
  const groups = groupMessages([
    msg(1, 'a', '甲', at(1, 9, 12)),
    msg(2, 'b', '乙', at(1, 9, 12))
  ])
  expect(groups.map((group) => group.senderId)).toEqual(['a', 'b'])
  expect(groups.every((group) => group.items.length === 1)).toBe(true)
})

test('空数组返回 []（重复确认，保持纯函数契约）', () => {
  expect(groupMessages([])).toEqual([])
})

test('合并历史与本地：本地已确认但历史缺的那条要保留并排到正确位置', () => {
  // 场景：GET 历史在 POST 之前被处理，返回 1..4；本地刚发出去的那条 seq=5 已是 sent
  const local = [msg(5, 'me', '刚发的')]
  const merged = mergeMessages([msg(1, 'a'), msg(2, 'a'), msg(3, 'b'), msg(4, 'a')], local)
  expect(merged.map((item) => item.seq)).toEqual([1, 2, 3, 4, 5])
  expect(merged.at(-1)?.content.text).toBe('刚发的')
})

test('合并历史与本地：往前翻过的旧页不会被最新一页挤掉（I3）', () => {
  // 本地已翻到 1..60，重新打开会话只拿到最新一页 71..100：1..60 必须留下，
  // 否则「加载更多」翻过的历史会在切走再回来时静默消失
  const local = [msg(1, 'a'), msg(2, 'a'), msg(3, 'b')]
  const history = [msg(71, 'a'), msg(72, 'a')]
  const merged = mergeMessages(history, local)
  expect(merged.map((item) => item.seq)).toEqual([1, 2, 3, 71, 72])
})

test('合并历史与本地：同 id 以历史为准，本地副本被覆盖', () => {
  const localStale: Message = { ...msg(2, 'a', '本地旧文本'), status: 'sent' }
  const merged = mergeMessages([msg(2, 'a', '服务端文本')], [localStale])
  expect(merged).toHaveLength(1)
  expect(merged[0]?.content.text).toBe('服务端文本')
})

test('合并历史与本地：已经在历史里的消息不会重复', () => {
  const history = [msg(1, 'a'), msg(2, 'a')]
  const merged = mergeMessages(history, [msg(2, 'a'), msg(1, 'a')])
  expect(merged.map((item) => item.id)).toEqual(['m1', 'm2'])
})

test('合并历史与本地：pending / failed 排在已确认消息之后，保持本地顺序', () => {
  const pending: Message = {
    ...msg(0, 'me', '待确认'),
    id: 'local-1',
    status: 'pending',
    clientMsgId: 'local-1'
  }
  const failed: Message = {
    ...msg(0, 'me', '失败'),
    id: 'local-2',
    status: 'failed',
    clientMsgId: 'local-2'
  }
  const merged = mergeMessages([msg(1, 'a')], [failed, pending])
  expect(merged.map((item) => item.content.text)).toEqual(['第1条', '失败', '待确认'])
})

test('sortMessages：已确认按 seq 稳定排序，未确认保持末尾原序', () => {
  const pending: Message = { ...msg(0, 'a', 'p'), id: 'p', status: 'pending' }
  const failed: Message = { ...msg(0, 'a', 'f'), id: 'f', status: 'failed' }
  const sorted = sortMessages([msg(3, 'a'), failed, msg(1, 'a'), pending, msg(2, 'a')])
  expect(sorted.map((item) => item.content.text)).toEqual(['第1条', '第2条', '第3条', 'f', 'p'])
})

