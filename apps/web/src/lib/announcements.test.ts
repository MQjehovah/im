import { describe, expect, it } from 'vitest'
import {
  ANNOUNCEMENT_TEMPLATES,
  announcementAuthorLabel,
  announcementStatusLabel,
  canManageAnnouncements,
  isoToLocalInput,
  localInputToIso
} from './announcements.ts'

describe('announcements lib', () => {
  it('templates are non empty unique and within max length', () => {
    expect(ANNOUNCEMENT_TEMPLATES).toHaveLength(4)
    const ids = new Set(ANNOUNCEMENT_TEMPLATES.map((item) => item.id))
    expect(ids.size).toBe(4)
    for (const item of ANNOUNCEMENT_TEMPLATES) {
      expect(item.id.trim()).not.toBe('')
      expect(item.label.trim()).not.toBe('')
      expect(item.content.trim()).not.toBe('')
      expect(item.content.length).toBeGreaterThanOrEqual(10)
      expect(item.content.length).toBeLessThanOrEqual(60)
      expect(item.content.length).toBeLessThanOrEqual(2000)
    }
    expect(ANNOUNCEMENT_TEMPLATES.map((item) => item.label)).toEqual([
      '会议通知',
      '值班安排',
      '节假日提醒',
      '制度更新'
    ])
  })

  it('status labels and manage role helper', () => {
    expect(announcementStatusLabel('scheduled')).toBe('定时发布中')
    expect(announcementStatusLabel('published')).toBe('已发布')
    expect(announcementStatusLabel('canceled')).toBe('已取消')

    expect(canManageAnnouncements('owner')).toBe(true)
    expect(canManageAnnouncements('admin')).toBe(true)
    expect(canManageAnnouncements('member')).toBe(false)
    expect(canManageAnnouncements(null)).toBe(false)
    expect(canManageAnnouncements(undefined)).toBe(false)
  })

  it('local datetime conversion round trips and rejects invalid', () => {
    const iso = localInputToIso('2026-12-22T09:30')
    expect(iso).not.toBeNull()
    expect(Number.isNaN(Date.parse(iso ?? ''))).toBe(false)
    expect(isoToLocalInput(iso)).toBe('2026-12-22T09:30')

    // 月/日/时/分补零：转换回来仍保持 YYYY-MM-DDTHH:mm
    const padded = localInputToIso('2026-01-05T07:08')
    expect(isoToLocalInput(padded)).toBe('2026-01-05T07:08')

    expect(localInputToIso('')).toBeNull()
    expect(localInputToIso('   ')).toBeNull()
    expect(localInputToIso('not-a-date')).toBeNull()
    expect(isoToLocalInput(null)).toBe('')
    expect(isoToLocalInput(undefined)).toBe('')
    expect(isoToLocalInput('')).toBe('')
    expect(isoToLocalInput('not-a-date')).toBe('')
  })

  it('author label falls back to admin', () => {
    const members = [
      { id: 'u1', name: '张三' },
      { id: 'u2', name: '李四' }
    ]
    expect(announcementAuthorLabel('u2', members)).toBe('李四')
    expect(announcementAuthorLabel('missing', members)).toBe('群管理员')
    expect(announcementAuthorLabel('u1', [])).toBe('群管理员')
  })
})
