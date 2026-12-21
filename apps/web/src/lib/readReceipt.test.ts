import { describe, expect, test } from 'vitest'
import {
  applySelfRead,
  groupReadCount,
  groupReadLabel,
  readState
} from './readReceipt.ts'

describe('readState（单聊回执）', () => {
  test('对方已读位置 >= 我最后一条的 seq → 已读', () => {
    expect(readState({ myLastSeq: 5, peerLastReadSeq: 5 })).toBe('已读')
    expect(readState({ myLastSeq: 5, peerLastReadSeq: 9 })).toBe('已读')
  })

  test('对方还没读到最后一条 → 未读', () => {
    expect(readState({ myLastSeq: 5, peerLastReadSeq: 4 })).toBe('未读')
    expect(readState({ myLastSeq: 5, peerLastReadSeq: 0 })).toBe('未读')
  })

  test('对方已读位置未知（单聊为 null）时按未读处理', () => {
    expect(readState({ myLastSeq: 5, peerLastReadSeq: null })).toBe('未读')
  })

  test('没有自己发的消息（seq <= 0）不会因为 0 >= 0 变成已读', () => {
    expect(readState({ myLastSeq: 0, peerLastReadSeq: 0 })).toBe('未读')
    expect(readState({ myLastSeq: 0, peerLastReadSeq: 8 })).toBe('未读')
  })
})

describe('applySelfRead（多端已读同步）', () => {
  const base = { lastSeq: 10, lastReadSeq: 3, unread: 7, hasMention: true }

  test('另一台设备读到最新：未读归零、@ 提醒清掉', () => {
    const next = applySelfRead({ conversation: base, lastReadSeq: 10 })
    expect(next.lastReadSeq).toBe(10)
    expect(next.unread).toBe(0)
    expect(next.hasMention).toBe(false)
  })

  test('只推进到事件位置：未读数按 lastSeq - lastReadSeq 重算', () => {
    const next = applySelfRead({ conversation: base, lastReadSeq: 6 })
    expect(next.lastReadSeq).toBe(6)
    expect(next.unread).toBe(4)
    expect(next.hasMention).toBe(true)
  })

  test('lastReadSeq 只增不减：迟到的旧事件不会把已读拉回去', () => {
    const read = applySelfRead({ conversation: base, lastReadSeq: 9 })
    const older = applySelfRead({ conversation: read, lastReadSeq: 5 })
    expect(older.lastReadSeq).toBe(9)
    expect(older.unread).toBe(1)
  })

  test('不改原对象（返回新对象，store 可直接写回）', () => {
    applySelfRead({ conversation: base, lastReadSeq: 10 })
    expect(base).toEqual({ lastSeq: 10, lastReadSeq: 3, unread: 7, hasMention: true })
  })
})

describe('groupReadCount（群聊回执）', () => {
  const members = [
    { id: 'me', lastReadSeq: 10 },
    { id: 'b', lastReadSeq: 7 },
    { id: 'c', lastReadSeq: 6 },
    { id: 'd', lastReadSeq: 0 }
  ]

  test('只算 lastReadSeq >= seq 的成员，排除自己', () => {
    expect(groupReadCount({ seq: 7, members, selfId: 'me' })).toBe(1)
    expect(groupReadCount({ seq: 6, members, selfId: 'me' })).toBe(2)
    expect(groupReadCount({ seq: 10, members, selfId: 'me' })).toBe(0)
  })

  test('自己已读不算人头：即使自己 lastReadSeq 很大也不计入', () => {
    expect(groupReadCount({ seq: 5, members, selfId: 'me' })).toBe(2)
  })

  test('seq 非法（<= 0）返回 0', () => {
    expect(groupReadCount({ seq: 0, members, selfId: 'me' })).toBe(0)
    expect(groupReadCount({ seq: -1, members, selfId: 'me' })).toBe(0)
  })

  test('成员列表为空返回 0', () => {
    expect(groupReadCount({ seq: 3, members: [], selfId: 'me' })).toBe(0)
  })
})

describe('groupReadLabel', () => {
  test('有人读过给「N 人已读」，没人读过说「未读」', () => {
    expect(groupReadLabel(3)).toBe('3 人已读')
    expect(groupReadLabel(0)).toBe('未读')
  })
})
