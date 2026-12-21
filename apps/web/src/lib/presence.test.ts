import { describe, expect, it } from 'vitest'
import {
  OFFLINE_PRESENCE,
  PRESENCE_OPTIONS,
  expiryToTtlSeconds,
  isPresenceEntry,
  presenceLabel,
  presenceSummary,
  presenceSummaryTitle,
  type PresenceEntry
} from './presence.ts'

function entry(patch: Partial<PresenceEntry> = {}): PresenceEntry {
  return {
    online: true,
    status: 'online',
    customStatus: null,
    customEmoji: null,
    updatedAt: null,
    ...patch
  }
}

describe('presence lib', () => {
  it('presence labels and summaries', () => {
    expect(presenceLabel('online')).toBe('在线')
    expect(presenceLabel('busy')).toBe('忙碌')
    expect(presenceLabel('away')).toBe('离开')
    expect(presenceLabel('dnd')).toBe('勿扰')
    expect(presenceLabel('offline')).toBe('离线')

    expect(PRESENCE_OPTIONS.map((item) => [item.value, item.label])).toEqual([
      ['online', '在线'],
      ['busy', '忙碌'],
      ['away', '离开'],
      ['dnd', '勿扰']
    ])
    expect(OFFLINE_PRESENCE).toEqual({
      online: false,
      status: 'offline',
      customStatus: null,
      customEmoji: null,
      updatedAt: null
    })

    // 自定义文字 + emoji 优先展示；无自定义时回退到中文状态文案
    expect(
      presenceSummary(entry({ status: 'busy', customStatus: '在开会', customEmoji: '📅' }))
    ).toBe('📅 在开会')
    expect(presenceSummary(entry({ status: 'busy', customStatus: '外出' }))).toBe('外出')
    // 只有 emoji 没有文字：回退到状态文案，不单独显示 emoji
    expect(
      presenceSummary(entry({ status: 'away', customStatus: null, customEmoji: '🏝️' }))
    ).toBe('离开')
    expect(presenceSummary(OFFLINE_PRESENCE)).toBe('离线')
    // 离线但服务端仍保留自定义状态（如手动状态行仍在）：仍展示 emoji + 文字
    expect(
      presenceSummary(
        entry({ online: false, status: 'offline', customStatus: '出差中', customEmoji: '✈️' })
      )
    ).toBe('✈️ 出差中')
    // 空白文字按无自定义处理
    expect(presenceSummary(entry({ status: 'dnd', customStatus: '   ' }))).toBe('勿扰')

    expect(presenceSummaryTitle(entry({ status: 'online' }))).toBe('在线')
    expect(
      presenceSummaryTitle(
        entry({ status: 'online', customStatus: '在开会', customEmoji: '📅' })
      )
    ).toBe('在线 · 📅 在开会')
    expect(presenceSummaryTitle(entry({ status: 'busy', customStatus: '在开会' }))).toBe(
      '忙碌 · 在开会'
    )
    expect(presenceSummaryTitle(OFFLINE_PRESENCE)).toBe('离线')
    expect(
      presenceSummaryTitle(
        entry({ online: false, status: 'offline', customStatus: '出差中', customEmoji: '✈️' })
      )
    ).toBe('离线 · ✈️ 出差中')
  })

  it('isPresenceEntry validates shape', () => {
    expect(isPresenceEntry(entry({ updatedAt: '2026-12-22T10:00:00.000Z' }))).toBe(true)
    expect(isPresenceEntry({ ...OFFLINE_PRESENCE })).toBe(true)
    expect(isPresenceEntry(entry({ customStatus: '在开会', customEmoji: '📅' }))).toBe(true)

    expect(isPresenceEntry(null)).toBe(false)
    expect(isPresenceEntry('online')).toBe(false)
    expect(isPresenceEntry([])).toBe(false)
    expect(isPresenceEntry({})).toBe(false)
    expect(isPresenceEntry({ ...OFFLINE_PRESENCE, status: 'invisible' })).toBe(false)
    expect(isPresenceEntry({ ...OFFLINE_PRESENCE, status: undefined })).toBe(false)
    expect(isPresenceEntry({ ...OFFLINE_PRESENCE, online: 'true' })).toBe(false)
    expect(isPresenceEntry({ ...OFFLINE_PRESENCE, online: undefined })).toBe(false)
    expect(isPresenceEntry({ ...OFFLINE_PRESENCE, customStatus: 1 })).toBe(false)
    expect(isPresenceEntry({ ...OFFLINE_PRESENCE, customStatus: undefined })).toBe(false)
    expect(isPresenceEntry({ ...OFFLINE_PRESENCE, customEmoji: 1 })).toBe(false)
    expect(isPresenceEntry({ ...OFFLINE_PRESENCE, updatedAt: 123 })).toBe(false)
    expect(isPresenceEntry({ ...OFFLINE_PRESENCE, updatedAt: undefined })).toBe(false)
  })

  it('expiryToTtlSeconds returns fixed and end of day values', () => {
    const now = new Date(2026, 11, 22, 10, 0, 0)
    expect(expiryToTtlSeconds('never', now)).toBeNull()
    expect(expiryToTtlSeconds('clear', now)).toBeNull()
    expect(expiryToTtlSeconds('1h', now)).toBe(3600)
    expect(expiryToTtlSeconds('4h', now)).toBe(14400)
    expect(expiryToTtlSeconds('8h', now)).toBe(28800)
    expect(expiryToTtlSeconds('7d', now)).toBe(604800)

    // 「今天」到本地次日 00:00:00；23:59:30 时按最少 60 秒兜底
    expect(expiryToTtlSeconds('today', new Date(2026, 11, 22, 23, 30, 0))).toBe(1800)
    expect(expiryToTtlSeconds('today', new Date(2026, 11, 22, 23, 59, 30))).toBe(60)
    expect(expiryToTtlSeconds('today', new Date(2026, 11, 31, 23, 0, 0))).toBe(3600)
  })
})
