import { describe, expect, it } from 'vitest'
import {
  callHistoryModeLabel,
  callHistoryStatusText,
  callHistoryTitle,
  formatCallDurationSeconds,
  isMissedItem,
  type CallHistoryItem
} from './callHistory.ts'

function item(overrides: Partial<CallHistoryItem> = {}): CallHistoryItem {
  return {
    id: 'call-1',
    kind: 'direct',
    mode: 'voice',
    status: 'ended',
    title: '',
    conversationId: 'conv-1',
    direction: 'outgoing',
    peer: { id: 'u2', name: '李四', dept: '产品部' },
    creatorId: 'u1',
    creatorName: '张三',
    calleeId: 'u2',
    calleeName: '李四',
    createdAt: '2026-12-21T10:00:00.000Z',
    acceptedAt: '2026-12-21T10:00:01.000Z',
    endedAt: '2026-12-21T10:00:05.000Z',
    durationSeconds: 4,
    missed: false,
    unseenMissed: false,
    ...overrides
  }
}

describe('formatCallDurationSeconds', () => {
  it('formats mm:ss and h:mm:ss', () => {
    expect(formatCallDurationSeconds(0)).toBe('00:00')
    expect(formatCallDurationSeconds(59)).toBe('00:59')
    expect(formatCallDurationSeconds(61)).toBe('01:01')
    expect(formatCallDurationSeconds(3661)).toBe('1:01:01')
    expect(formatCallDurationSeconds(null)).toBe('')
  })
})

describe('callHistoryTitle', () => {
  it('falls back for missing peer and empty meeting title', () => {
    expect(callHistoryTitle(item({ peer: null }))).toBe('未知用户')
    expect(callHistoryTitle(item({ kind: 'meeting', title: '', peer: null }))).toBe('会议')
    expect(callHistoryTitle(item({ kind: 'meeting', title: '周会' }))).toBe('周会')
  })
})

describe('callHistoryStatusText', () => {
  it('covers direct statuses from self perspective', () => {
    expect(callHistoryStatusText(item({ missed: true }), 'u2')).toBe('未接来电')
    expect(callHistoryStatusText(item({ status: 'cancelled', direction: 'outgoing' }), 'u1')).toBe('已取消')
    expect(callHistoryStatusText(item({ status: 'cancelled', direction: 'incoming' }), 'u2')).toBe('未接来电')
    expect(callHistoryStatusText(item({ status: 'rejected', direction: 'outgoing' }), 'u1')).toBe('对方已拒绝')
    expect(callHistoryStatusText(item({ status: 'rejected', direction: 'incoming' }), 'u2')).toBe('已拒绝')
    expect(callHistoryStatusText(item({ durationSeconds: 125 }), 'u1')).toBe('通话时长 02:05')
    expect(callHistoryStatusText(item({ durationSeconds: null }), 'u1')).toBe('已结束')
    expect(callHistoryStatusText(item({ status: 'ringing' }), 'u1')).toBe('呼叫中')
    expect(callHistoryStatusText(item({ status: 'active' }), 'u1')).toBe('通话中')
  })

  it('covers meeting statuses', () => {
    expect(callHistoryStatusText(item({ kind: 'meeting', status: 'active' }), 'u1')).toBe('会议进行中')
    expect(callHistoryStatusText(item({ kind: 'meeting', status: 'ended', durationSeconds: 60 }), 'u1')).toBe('会议时长 01:00')
    expect(callHistoryStatusText(item({ kind: 'meeting', status: 'ended', durationSeconds: null }), 'u1')).toBe('会议已结束')
    expect(callHistoryStatusText(item({ kind: 'meeting', status: 'cancelled' }), 'u1')).toBe('会议已取消')
  })
})

describe('isMissedItem and mode label', () => {
  it('reads missed and mode', () => {
    expect(isMissedItem(item({ missed: true }))).toBe(true)
    expect(isMissedItem(item({ missed: false }))).toBe(false)
    expect(callHistoryModeLabel('voice')).toBe('语音')
    expect(callHistoryModeLabel('video')).toBe('视频')
  })
})
