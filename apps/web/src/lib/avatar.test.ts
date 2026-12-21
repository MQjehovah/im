import { test, expect } from 'vitest'
import {
  AVATAR_TONES,
  avatarInitial,
  avatarTone,
  avatarToneIndex,
  groupAvatarInitials,
  hashId
} from './avatar.ts'

/** 头像配色只解决一件事：同一个 id 稳定同色，不同 id 尽量分散 */

test('同一个 id 永远取到同一个下标与配色', () => {
  const first = avatarToneIndex('u_1024')
  const second = avatarToneIndex('u_1024')
  expect(first).toBe(second)
  expect(avatarTone('u_1024')).toEqual(avatarTone('u_1024'))
})

test('调色板是 8 色，且下标不越界', () => {
  expect(AVATAR_TONES).toHaveLength(8)
  for (const id of ['a', 'b', 'c', 'user-1', 'P202504000042', '张强']) {
    const index = avatarToneIndex(id)
    expect(index).toBeGreaterThanOrEqual(0)
    expect(index).toBeLessThan(8)
  }
})

test('不同 id 会落到不同颜色（不要求绝对均匀，但要真的分散）', () => {
  const ids = Array.from({ length: 40 }, (_, index) => `user-${index}`)
  const used = new Set(ids.map((id) => avatarToneIndex(id)))
  expect(used.size).toBeGreaterThanOrEqual(5)
})

test('空 id 用中性灰兜底，不闪一个随机色', () => {
  expect(avatarTone('')).toEqual({
    bg: 'var(--im-bg-avatar)',
    fg: 'var(--im-text-secondary)'
  })
})

test('hashId 的结果是 32 位无符号整数', () => {
  expect(hashId('something-long-enough-to-overflow')).toBeGreaterThanOrEqual(0)
  expect(hashId('something-long-enough-to-overflow')).toBeLessThanOrEqual(0xffffffff)
  expect(Number.isInteger(hashId('x'))).toBe(true)
  // 空串也落在合法下标内（avatarTone 会先短路成中性灰，不会用到它）
  expect(avatarToneIndex('')).toBeGreaterThanOrEqual(0)
  expect(avatarToneIndex('')).toBeLessThan(8)
})

test('首字：trim 后取第一个字符，空名给问号', () => {
  expect(avatarInitial('  沈一飞 ')).toBe('沈')
  expect(avatarInitial('')).toBe('?')
  expect(avatarInitial('   ')).toBe('?')
})

test('群头像四宫格：取前 4 位成员首字，不足补空位', () => {
  expect(groupAvatarInitials(['沈一飞', '唐玉梅', '胡斌', '季明清', '多余'])).toEqual([
    '沈',
    '唐',
    '胡',
    '季'
  ])
  expect(groupAvatarInitials(['沈一飞'])).toEqual(['沈', '', '', ''])
  expect(groupAvatarInitials([])).toEqual(['', '', '', ''])
})
