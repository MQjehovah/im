import { test, expect } from 'vitest'
import {
  filterUsers,
  displaySsoSub,
  departmentGroups,
  mergeUsers,
  usersInDepartment,
  UNASSIGNED_DEPT_KEY
} from './filter.ts'
import type { UserSummary } from './filter.ts'

/**
 * 过滤逻辑都是纯函数，这里直接按真实数据的形状构造：
 * 一个是空部门 + 普通工号，一个是正常部门。
 * 工号故意保留前导空格（生产库里真的有 " P202504000042"）。
 */
const users: UserSummary[] = [
  { id: '1', ssoSub: ' P202504000042', name: '冯佳瑞', dept: '', status: 'active', isAdmin: false },
  { id: '2', ssoSub: '202109100002', name: '邱未召', dept: '平台组', status: 'active', isAdmin: false }
]

test('空 q 返回全部', () => {
  expect(filterUsers(users, '')).toHaveLength(2)
  expect(filterUsers(users, '   ')).toHaveLength(2)
})

test("q='冯' 只命中冯佳瑞", () => {
  const result = filterUsers(users, '冯')
  expect(result.map((user) => user.name)).toEqual(['冯佳瑞'])
})

test("q='p2025' 命中的是工号，且大小写不敏感", () => {
  const result = filterUsers(users, 'p2025')
  expect(result.map((user) => user.name)).toEqual(['冯佳瑞'])
})

test('前后空格被丢掉后仍能命中', () => {
  expect(filterUsers(users, ' 冯 ').map((user) => user.name)).toEqual(['冯佳瑞'])
  // ' p2025 ' 去掉首尾空格后只剩 'p2025'，仍应命中工号
  expect(filterUsers(users, ' p2025 ').map((user) => user.name)).toEqual(['冯佳瑞'])
})

test('工号里的前导空格不影响匹配', () => {
  // 库里的值是 " P202504000042"，用户不会输入前导空格，也不能因此漏掉他
  expect(filterUsers(users, 'P202504000042').map((user) => user.name)).toEqual(['冯佳瑞'])
})

test('没有匹配时返回空数组', () => {
  expect(filterUsers(users, '不存在的名字')).toEqual([])
})

test('工号展示时去掉前导空格，但返回新字符串、不改原数据', () => {
  expect(displaySsoSub(' P202504000042')).toBe('P202504000042')
  expect(displaySsoSub('202109100002')).toBe('202109100002')
  expect(users[0]?.ssoSub).toBe(' P202504000042')
})

test('空部门归入「未分配部门」，排最后；有名部门按名称排序', () => {
  const groups = departmentGroups([
    { dept: '平台组', count: 3 },
    { dept: '', count: 315 },
    { dept: '应用软件部', count: 1 }
  ])
  // 拼音序：平台组(p) 在 应用软件部(y) 之前；空部门永远垫底
  expect(groups).toEqual([
    { key: '平台组', label: '平台组', count: 3 },
    { key: '应用软件部', label: '应用软件部', count: 1 },
    { key: UNASSIGNED_DEPT_KEY, label: '未分配部门', count: 315 }
  ])
})

test('部门分组保留只有空部门的情况（真实数据就是这样）', () => {
  expect(departmentGroups([{ dept: '', count: 315 }])).toEqual([
    { key: UNASSIGNED_DEPT_KEY, label: '未分配部门', count: 315 }
  ])
})

test('选「未分配部门」时包含所有空部门的人，一个都不少', () => {
  const rows: UserSummary[] = [
    // 315 人的形状：dept 是空串
    { id: 'a', ssoSub: 'P202504000042', name: '冯佳瑞', dept: '', status: 'active', isAdmin: false },
    { id: 'b', ssoSub: '202109100002', name: '邱未召', dept: '平台组', status: 'active', isAdmin: false },
    // 上游偶发只有空白的情况也当归到未分配
    { id: 'c', ssoSub: '202109100003', name: '张三', dept: '  ', status: 'active', isAdmin: false }
  ]
  expect(usersInDepartment(rows, UNASSIGNED_DEPT_KEY).map((user) => user.id)).toEqual(['a', 'c'])
  expect(usersInDepartment(rows, '平台组').map((user) => user.id)).toEqual(['b'])
})

test('本地命中与服务端命中按 id 合并：本地在前，不重复', () => {
  const local: UserSummary[] = [
    { id: 'a', ssoSub: ' P202504000042', name: '冯佳瑞', dept: '', status: 'active', isAdmin: false }
  ]
  const remote: UserSummary[] = [
    { id: 'a', ssoSub: 'P202504000042', name: '冯佳瑞', dept: '', status: 'active', isAdmin: false },
    { id: 'b', ssoSub: 'P202504000039', name: '冯宇哲', dept: '', status: 'active', isAdmin: false }
  ]
  expect(mergeUsers(local, remote).map((user) => user.id)).toEqual(['a', 'b'])
  expect(mergeUsers(local, remote)[0]?.ssoSub).toBe(' P202504000042')
})
