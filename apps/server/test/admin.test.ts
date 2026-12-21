import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findUnmatchedAdminSubs, resolveIsAdmin } from '../src/auth/admin.ts'
import { createFakeRepos } from './fakes.ts'

// SSO 的 dept_role_map 按部门映射管理员，但生产目录里部门几乎全空：
// 工号白名单是让「指定的人」先拿到管理员身份的临时通道。

test('resolveIsAdmin：roles claim 命中即为管理员（与白名单无关）', () => {
  assert.equal(resolveIsAdmin({ ssoSub: 'P1', roles: ['employee', 'admin'], adminSubs: [] }), true)
})

test('resolveIsAdmin：工号白名单命中即为管理员（roles 为空）', () => {
  assert.equal(
    resolveIsAdmin({ ssoSub: '202202100024', roles: [], adminSubs: ['202202100024'] }),
    true
  )
})

test('resolveIsAdmin：两条来源都不命中则不是管理员', () => {
  assert.equal(
    resolveIsAdmin({ ssoSub: '202202100024', roles: ['employee'], adminSubs: ['202201000001'] }),
    false
  )
  assert.equal(resolveIsAdmin({ ssoSub: 'P1', roles: [], adminSubs: [] }), false)
})

test('resolveIsAdmin：工号逐字比较，带前导空格不会被白名单命中（不偷偷 trim 身份）', () => {
  // 生产目录里真有 " P202504000042" 这种带前导空格的工号：
  // 白名单只 trim 配置字符串本身，身份值一律原样比较
  assert.equal(
    resolveIsAdmin({ ssoSub: ' 202202100024', roles: [], adminSubs: ['202202100024'] }),
    false
  )
  assert.equal(
    resolveIsAdmin({ ssoSub: ' 202202100024', roles: [], adminSubs: [' 202202100024'] }),
    true
  )
})

test('findUnmatchedAdminSubs：找出库里不存在的工号（启动自检用）', async () => {
  const { users } = createFakeRepos()
  await users.upsertBySsoSub({
    ssoSub: '202202100024',
    name: '季明清',
    dept: '',
    status: 'active',
    isAdmin: true
  })

  assert.deepEqual(await findUnmatchedAdminSubs(users, ['202202100024']), [])
  assert.deepEqual(await findUnmatchedAdminSubs(users, ['202202100024', 'X']), ['X'])
  // 前导空格是另一个工号，不能被误判成同一个
  assert.deepEqual(await findUnmatchedAdminSubs(users, [' 202202100024']), [' 202202100024'])
})
