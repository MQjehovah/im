import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFakeRepos } from './fakes.ts'

test('upsert 以 ssoSub 为唯一键,重复同步不新增用户', async () => {
  const { users } = createFakeRepos()
  await users.upsertBySsoSub({ ssoSub: ' P202504000042', name: '冯佳瑞', dept: '', status: 'active', isAdmin: false })
  await users.upsertBySsoSub({ ssoSub: ' P202504000042', name: '冯佳瑞2', dept: '', status: 'active', isAdmin: false })
  assert.equal(await users.count(), 1)
  assert.equal((await users.findBySsoSub(' P202504000042'))?.name, '冯佳瑞2')
})

test('工号逐字保存,前导空格不被规范化', async () => {
  const { users } = createFakeRepos()
  await users.upsertBySsoSub({ ssoSub: ' P202504000042', name: 'x', dept: '', status: 'active', isAdmin: false })
  assert.equal(await users.findBySsoSub('P202504000042'), null)
  assert.notEqual(await users.findBySsoSub(' P202504000042'), null)
})

test('search 匹配姓名与工号,limit 生效', async () => {
  const { users } = createFakeRepos()
  for (const n of ['张三', '李四', '王五']) {
    await users.upsertBySsoSub({ ssoSub: n, name: n, dept: '平台组', status: 'active', isAdmin: false })
  }
  assert.equal((await users.search('张', 10)).length, 1)
  assert.equal((await users.search('', 2)).length, 2)
})

test('search 大小写不敏感：小写关键字命中大写工号（对齐 prisma 的 mode: insensitive）', async () => {
  const { users } = createFakeRepos()
  await users.upsertBySsoSub({ ssoSub: 'P202504000042', name: '冯佳瑞', dept: '', status: 'active', isAdmin: false })
  await users.upsertBySsoSub({ ssoSub: '202109100002', name: '邱未召', dept: '平台组', status: 'active', isAdmin: false })

  assert.equal((await users.search('p2025', 10)).length, 1, '小写工号前缀要能命中')
  assert.equal((await users.search('P2025', 10)).length, 1)
  assert.equal((await users.search('P202504000042', 10)).length, 1, '全串同样命中')
})

test('search 命中带前导空格的工号，且不修改存储值', async () => {
  const { users } = createFakeRepos()
  // 生产库真实形状：工号逐字保存，前导空格不被 trim
  await users.upsertBySsoSub({ ssoSub: ' P202504000042', name: '冯佳瑞', dept: '', status: 'active', isAdmin: false })

  assert.equal((await users.search('P2025', 10)).length, 1, 'contains 是子串匹配，前导空格不影响')
  assert.equal((await users.search('p2025', 10)).length, 1, '大小写与空格同时存在也要命中')
  assert.equal((await users.findBySsoSub(' P202504000042'))?.ssoSub, ' P202504000042', '原值不被改写')
})

test('findByIds 一次取回多个用户：缺失 id 不出现，重复与空数组都不报错', async () => {
  const { users } = createFakeRepos()
  const a = await users.upsertBySsoSub({ ssoSub: 'A', name: '甲', dept: '研发', status: 'active', isAdmin: false })
  const b = await users.upsertBySsoSub({ ssoSub: 'B', name: '乙', dept: '产品', status: 'active', isAdmin: false })

  const map = await users.findByIds([a.id, b.id, a.id, 'missing'])
  assert.equal(map.size, 2, '重复 id 只返回一次，缺失 id 不占位')
  assert.equal(map.get(a.id)?.name, '甲')
  assert.equal(map.get(b.id)?.dept, '产品')
  assert.equal(map.get('missing'), undefined)

  assert.equal((await users.findByIds([])).size, 0, '空数组返回空 Map，不打库')
})

test('search 默认只返回在职用户，includeInactive 才带出停用用户', async () => {
  const { users } = createFakeRepos()
  // 口径必须与 /api/departments 一致：默认只看在职，否则「全部同事」会多出离职的人
  await users.upsertBySsoSub({ ssoSub: 'a', name: '张三', dept: '平台组', status: 'active', isAdmin: false })
  await users.upsertBySsoSub({ ssoSub: 'b', name: '张三丰', dept: '平台组', status: 'inactive', isAdmin: false })

  assert.deepEqual(
    (await users.search('张', 10)).map((row) => row.ssoSub),
    ['a'],
    '缺省不含停用用户'
  )
  assert.deepEqual(
    (await users.search('', 10)).map((row) => row.ssoSub),
    ['a'],
    '空关键字同样只返回在职用户'
  )
  // 显式打开开关时才带出停用用户（留给日后查历史发送者/管理端）
  assert.deepEqual(
    (await users.search('张', 10, { includeInactive: true })).map((row) => row.ssoSub),
    ['a', 'b']
  )
})

test('markInactiveExcept 只停用不在列表里的人', async () => {
  const { users } = createFakeRepos()
  await users.upsertBySsoSub({ ssoSub: 'a', name: 'A', dept: '', status: 'active', isAdmin: false })
  await users.upsertBySsoSub({ ssoSub: 'b', name: 'B', dept: '', status: 'active', isAdmin: false })
  assert.equal(await users.markInactiveExcept(['a']), 1)
  assert.equal((await users.findBySsoSub('b'))?.status, 'inactive')
})

test('session 过期后查不到,deleteForUser 清空该用户全部会话', async () => {
  const { sessions } = createFakeRepos()
  const t1 = await sessions.create('u1', -1000)
  assert.equal(await sessions.find(t1), null)
  const t2 = await sessions.create('u1', 60_000)
  const t3 = await sessions.create('u1', 60_000)
  assert.notEqual(await sessions.find(t2), null)
  await sessions.deleteForUser('u1')
  assert.equal(await sessions.find(t2), null)
  assert.equal(await sessions.find(t3), null)
})
