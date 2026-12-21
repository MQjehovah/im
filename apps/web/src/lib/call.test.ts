import { describe, expect, it } from 'vitest'
import {
  RING_TIMEOUT_MS,
  buildMeetingLink,
  callDisplayTitle,
  callModeLabel,
  formatCallDuration,
  isCallLike,
  isRingingExpired,
  nameInitial,
  paginate,
  parseMeetingCallId,
  type CallLike
} from './call.ts'

const validCall: CallLike = {
  id: 'call-1',
  kind: 'direct',
  mode: 'video',
  status: 'ringing',
  conversationId: 'conv-1',
  creatorId: 'u-1',
  creatorName: '张三',
  calleeId: 'u-2',
  calleeName: '李四',
  title: '',
  roomName: 'call-call-1',
  maxParticipants: 2,
  createdAt: '2026-12-20T10:00:00.000Z',
  acceptedAt: null,
  endedAt: null
}

describe('formatCallDuration', () => {
  it('按 mm:ss 格式化并在超过一小时时带上小时', () => {
    expect(formatCallDuration(0)).toBe('00:00')
    expect(formatCallDuration(65)).toBe('01:05')
    expect(formatCallDuration(3661)).toBe('1:01:01')
  })

  it('负数与非数字回落到 00:00', () => {
    expect(formatCallDuration(-5)).toBe('00:00')
    expect(formatCallDuration(Number.NaN)).toBe('00:00')
  })
})

describe('parseMeetingCallId', () => {
  it('解析带 call 参数的 http(s) 链接', () => {
    expect(parseMeetingCallId('https://ai.xzrobot.com/im/?call=abc-123')).toBe('abc-123')
    expect(parseMeetingCallId('http://127.0.0.1:5173/?call=%20id%20')).toBe('id')
  })

  it('没有 call 参数、非 http 协议或非法地址返回 null', () => {
    expect(parseMeetingCallId('https://ai.xzrobot.com/im/')).toBeNull()
    expect(parseMeetingCallId('https://ai.xzrobot.com/im/?call=')).toBeNull()
    expect(parseMeetingCallId('javascript:alert(1)?call=x')).toBeNull()
    expect(parseMeetingCallId('not a url')).toBeNull()
    expect(parseMeetingCallId('')).toBeNull()
  })
})

describe('buildMeetingLink', () => {
  it('拼接子路径基路径并编码会议 id', () => {
    expect(buildMeetingLink('https://ai.xzrobot.com/', '/im/', 'a b')).toBe(
      'https://ai.xzrobot.com/im/?call=a%20b'
    )
    expect(buildMeetingLink('http://127.0.0.1:5173', '/', 'id-1')).toBe(
      'http://127.0.0.1:5173/?call=id-1'
    )
  })
})

describe('isRingingExpired', () => {
  it('超过 60 秒算过期，恰好 60 秒内不算', () => {
    const createdAt = '2026-12-20T10:00:00.000Z'
    const base = Date.parse(createdAt)
    expect(isRingingExpired(createdAt, base + RING_TIMEOUT_MS - 1)).toBe(false)
    expect(isRingingExpired(createdAt, base + RING_TIMEOUT_MS + 1)).toBe(true)
    expect(isRingingExpired('bad-time', base + RING_TIMEOUT_MS + 1)).toBe(false)
  })
})

describe('callDisplayTitle', () => {
  it('1 对 1 按当前用户显示对方姓名；会议显示主题', () => {
    expect(callDisplayTitle(validCall, 'u-1')).toBe('李四')
    expect(callDisplayTitle(validCall, 'u-2')).toBe('张三')
    expect(
      callDisplayTitle({ ...validCall, kind: 'meeting', title: '周会', calleeName: null }, 'u-1')
    ).toBe('周会')
    expect(
      callDisplayTitle({ ...validCall, kind: 'meeting', title: '  ', calleeName: null }, 'u-1')
    ).toBe('会议')
    expect(callDisplayTitle({ ...validCall, calleeName: null }, 'u-1')).toBe('对方')
  })
})

describe('callModeLabel / nameInitial', () => {
  it('文案与首字回落', () => {
    expect(callModeLabel('voice')).toBe('语音通话')
    expect(callModeLabel('video')).toBe('视频通话')
    expect(nameInitial('张三')).toBe('张')
    expect(nameInitial('  ')).toBe('?')
    expect(nameInitial('😀小明')).toBe('😀')
  })
})

describe('paginate', () => {
  it('按页切片，越界页回落到最后一页', () => {
    const items = Array.from({ length: 10 }, (_, index) => index)
    expect(paginate(items, 0, 4)).toEqual({ items: [0, 1, 2, 3], page: 0, pageCount: 3 })
    expect(paginate(items, 2, 4)).toEqual({ items: [8, 9], page: 2, pageCount: 3 })
    expect(paginate(items, 99, 4)).toEqual({ items: [8, 9], page: 2, pageCount: 3 })
    expect(paginate([], 0, 4)).toEqual({ items: [], page: 0, pageCount: 1 })
  })
})

describe('isCallLike', () => {
  it('接受合法通话记录，拒绝缺字段或非法枚举', () => {
    expect(isCallLike(validCall)).toBe(true)
    expect(isCallLike({ ...validCall, kind: 'meeting', calleeId: null, calleeName: null })).toBe(true)
    expect(isCallLike(null)).toBe(false)
    expect(isCallLike({ ...validCall, id: '' })).toBe(false)
    expect(isCallLike({ ...validCall, kind: 'group' })).toBe(false)
    expect(isCallLike({ ...validCall, status: 'unknown' })).toBe(false)
    expect(isCallLike({ ...validCall, creatorId: 123 })).toBe(false)
  })
})
