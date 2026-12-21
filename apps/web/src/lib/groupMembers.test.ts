import { test, expect } from 'vitest'
import {
  GROUP_MEMBER_LIMIT,
  GROUP_NAME_MAX_LENGTH,
  normalizeMemberIds,
  validateGroupName
} from './groupMembers.ts'

/**
 * 建群/拉人时的成员 id 规范化：去重、排除自己、上限校验。
 * 服务端也会做同样的事，但客户端先拦一次能少跑一趟请求，也能在勾选时实时提示。
 */

test('去重并保持首次出现的顺序', () => {
  const result = normalizeMemberIds({ selfId: 'me', ids: ['b', 'a', 'b', 'a'], max: 10 })
  expect(result).toEqual({ ids: ['b', 'a'], error: '' })
  expect(normalizeMemberIds({ selfId: 'me', ids: ['b', 'a', 'b'], max: 10 }).ids).toEqual([
    'b',
    'a'
  ])
})

test('排除自己', () => {
  const result = normalizeMemberIds({ selfId: 'me', ids: ['me', 'a', 'me'], max: 10 })
  expect(result.ids).toEqual(['a'])
  expect(result.error).toBe('')
})

test('空串与只有空白的 id 直接丢掉', () => {
  const result = normalizeMemberIds({ selfId: 'me', ids: ['', '  ', 'a'], max: 10 })
  expect(result.ids).toEqual(['a'])
})

test('恰好到上限不报错', () => {
  const result = normalizeMemberIds({ selfId: 'me', ids: ['a', 'b', 'c'], max: 3 })
  expect(result.ids).toEqual(['a', 'b', 'c'])
  expect(result.error).toBe('')
})

test('超过上限返回错误，同时保留去重后的完整列表', () => {
  const result = normalizeMemberIds({ selfId: 'me', ids: ['a', 'b', 'c', 'b'], max: 2 })
  expect(result.ids).toEqual(['a', 'b', 'c'])
  expect(result.error).toBe('最多选择 2 位成员')
})

test('排除自己后再判断上限：不因为把自己算进去而误报', () => {
  const result = normalizeMemberIds({ selfId: 'me', ids: ['me', 'a', 'b'], max: 2 })
  expect(result.ids).toEqual(['a', 'b'])
  expect(result.error).toBe('')
})

test('群成员上限与服务端一致（含群主 500 人）', () => {
  expect(GROUP_MEMBER_LIMIT).toBe(500)
})

test('群名校验：空、纯空白、超长、刚好 50 字', () => {
  expect(validateGroupName('')).toBe('群名不能为空')
  expect(validateGroupName('   ')).toBe('群名不能为空')
  expect(validateGroupName('项目群')).toBe('')
  expect(validateGroupName(' 项目群 ')).toBe('')
  expect(validateGroupName('群'.repeat(GROUP_NAME_MAX_LENGTH))).toBe('')
  expect(validateGroupName('群'.repeat(GROUP_NAME_MAX_LENGTH + 1))).toBe(
    `群名不能超过 ${GROUP_NAME_MAX_LENGTH} 字`
  )
})
