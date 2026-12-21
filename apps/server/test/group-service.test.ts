import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Repos, UserRow } from '../src/repos/types.ts'
import { ChatError } from '../src/chat/errors.ts'
import { createFakeRepos } from './fakes.ts'
import {
  addMembers,
  createGroup,
  GROUP_MEMBER_LIMIT,
  GROUP_NAME_MAX_LENGTH,
  leaveGroup,
  removeMember,
  renameGroup
} from '../src/chat/groups.ts'

// 群业务层测试：权限、人数上限、群名校验、群主转移。
// 两条铁律：
// 1. 非成员调任何群操作都是 404（不能泄露「这个群存在」），而不是 403。
// 2. 在群里的普通成员越权是 403，且群状态不能被改动。

async function seedUser(repos: Repos, label: string): Promise<UserRow> {
  return repos.users.upsertBySsoSub({
    ssoSub: label,
    name: label,
    dept: '研发',
    status: 'active',
    isAdmin: false
  })
}

/** 断言抛 ChatError 且状态码匹配；文案必须是中文（直接展示给用户） */
async function assertChatError(fn: () => Promise<unknown>, status: number): Promise<void> {
  await assert.rejects(fn, (error: unknown) => {
    assert.ok(error instanceof ChatError, '必须抛 ChatError')
    assert.equal(error.status, status)
    assert.match(error.message, /[\u4e00-\u9fa5]/, '错误文案必须是中文')
    return true
  })
}

/** 常见夹具：owner 建群，member 在群里，outsider 不在群里 */
async function seedGroup() {
  const repos = createFakeRepos()
  const owner = await seedUser(repos, 'owner')
  const member = await seedUser(repos, 'member')
  const outsider = await seedUser(repos, 'outsider')
  const conversation = await createGroup(repos, {
    userId: owner.id,
    name: '测试群',
    memberIds: [member.id]
  })
  return { repos, owner, member, outsider, conversationId: conversation.id }
}

test('createGroup: 建群成功，名字去空白，owner 是群主，其他人是成员', async () => {
  const repos = createFakeRepos()
  const owner = await seedUser(repos, 'owner')
  const a = await seedUser(repos, 'a')
  const b = await seedUser(repos, 'b')

  const conversation = await createGroup(repos, {
    userId: owner.id,
    name: '  产品群  ',
    memberIds: [a.id, b.id]
  })

  assert.equal(conversation.type, 'group')
  assert.equal(conversation.name, '产品群', '名字两端空白必须去掉')
  assert.equal(await repos.groups.roleOf(conversation.id, owner.id), 'owner')
  assert.equal(await repos.groups.roleOf(conversation.id, a.id), 'member')
  assert.equal(await repos.groups.countMembers(conversation.id), 3, '成员数含群主自己')
})

test('createGroup: 空 / 纯空白 / 超过 50 字的名字返回 400', async () => {
  const repos = createFakeRepos()
  const owner = await seedUser(repos, 'owner')

  for (const name of ['', '   ', 'a'.repeat(GROUP_NAME_MAX_LENGTH + 1)]) {
    await assertChatError(
      () => createGroup(repos, { userId: owner.id, name, memberIds: [] }),
      400
    )
  }

  // 恰好 50 字是合法的边界
  const ok = await createGroup(repos, {
    userId: owner.id,
    name: '好'.repeat(GROUP_NAME_MAX_LENGTH),
    memberIds: []
  })
  assert.equal(ok.name.length, GROUP_NAME_MAX_LENGTH)
})

test('createGroup: 成员里有不存在的人 → 404', async () => {
  const repos = createFakeRepos()
  const owner = await seedUser(repos, 'owner')

  await assertChatError(
    () => createGroup(repos, { userId: owner.id, name: '群', memberIds: ['no-such-user'] }),
    404
  )
})

test('createGroup: memberIds 含自己时去重，不报错也不重复入群', async () => {
  const repos = createFakeRepos()
  const owner = await seedUser(repos, 'owner')
  const a = await seedUser(repos, 'a')

  const conversation = await createGroup(repos, {
    userId: owner.id,
    name: '去重群',
    memberIds: [owner.id, owner.id, a.id, a.id]
  })

  assert.equal(await repos.groups.countMembers(conversation.id), 2)
  assert.equal(await repos.groups.roleOf(conversation.id, owner.id), 'owner')
})

test('createGroup: 含自己的总数 501 → 400（上限先于存在性校验）', async () => {
  const repos = createFakeRepos()
  const owner = await seedUser(repos, 'owner')
  // 这些 id 都不存在；能拿到 400 说明人数上限在存在性校验之前就被拦住
  const ghostIds = Array.from({ length: GROUP_MEMBER_LIMIT }, (_, i) => `ghost-${i}`)

  await assertChatError(
    () => createGroup(repos, { userId: owner.id, name: '大群', memberIds: ghostIds }),
    400
  )
})

test('member 调加人 / 踢人 / 改名 → 403，且群不被改动', async () => {
  const { repos, member, conversationId, outsider } = await seedGroup()

  await assertChatError(
    () => addMembers(repos, { conversationId, userId: member.id, memberIds: [outsider.id] }),
    403
  )
  await assertChatError(
    () => removeMember(repos, { conversationId, userId: member.id, targetId: outsider.id }),
    403
  )
  await assertChatError(
    () => renameGroup(repos, { conversationId, userId: member.id, name: '新群名' }),
    403
  )

  assert.equal((await repos.conversations.findById(conversationId))?.name, '测试群')
  assert.equal(await repos.groups.countMembers(conversationId), 2)
})

test('非成员调加人 / 踢人 / 改名 / 退群 → 404（不是 403）', async () => {
  const { repos, conversationId, outsider, member } = await seedGroup()

  await assertChatError(
    () => addMembers(repos, { conversationId, userId: outsider.id, memberIds: [member.id] }),
    404
  )
  await assertChatError(
    () => removeMember(repos, { conversationId, userId: outsider.id, targetId: member.id }),
    404
  )
  await assertChatError(
    () => renameGroup(repos, { conversationId, userId: outsider.id, name: '新群名' }),
    404
  )
  await assertChatError(() => leaveGroup(repos, { conversationId, userId: outsider.id }), 404)
})

test('admin 可以拉人（原 owner 转移后降为 admin）', async () => {
  const repos = createFakeRepos()
  const oldOwner = await seedUser(repos, 'old-owner')
  const newOwner = await seedUser(repos, 'new-owner')
  const outsider = await seedUser(repos, 'outsider')
  const conversation = await createGroup(repos, {
    userId: oldOwner.id,
    name: '群',
    memberIds: [newOwner.id]
  })
  await repos.groups.transferOwner(conversation.id, newOwner.id)
  assert.equal(await repos.groups.roleOf(conversation.id, oldOwner.id), 'admin')

  const result = await addMembers(repos, {
    conversationId: conversation.id,
    userId: oldOwner.id,
    memberIds: [outsider.id]
  })
  assert.deepEqual(result, { added: 1, skipped: 0 })
})

test('addMembers: 重复加已在群里的人计入 skipped，不报错也不重复入群', async () => {
  const { repos, owner, outsider, conversationId } = await seedGroup()

  const first = await addMembers(repos, {
    conversationId,
    userId: owner.id,
    memberIds: [outsider.id]
  })
  assert.deepEqual(first, { added: 1, skipped: 0 })

  const again = await addMembers(repos, {
    conversationId,
    userId: owner.id,
    memberIds: [outsider.id]
  })
  assert.deepEqual(again, { added: 0, skipped: 1 })
  assert.equal(await repos.groups.countMembers(conversationId), 3)
})

test('addMembers: 被加的人不存在 → 404', async () => {
  const { repos, owner, conversationId } = await seedGroup()

  await assertChatError(
    () => addMembers(repos, { conversationId, userId: owner.id, memberIds: ['no-such-user'] }),
    404
  )
})

test('addMembers: 加到 500 上限后再加 → 400，成员数不变', async () => {
  const repos = createFakeRepos()
  const owner = await seedUser(repos, 'owner')
  const fillers: string[] = []
  for (let i = 0; i < GROUP_MEMBER_LIMIT - 1; i += 1) {
    fillers.push((await seedUser(repos, `fill-${i}`)).id)
  }
  const conversation = await createGroup(repos, {
    userId: owner.id,
    name: '满员群',
    memberIds: fillers
  })
  assert.equal(await repos.groups.countMembers(conversation.id), GROUP_MEMBER_LIMIT)

  const extra = await seedUser(repos, 'extra')
  await assertChatError(
    () => addMembers(repos, { conversationId: conversation.id, userId: owner.id, memberIds: [extra.id] }),
    400
  )
  assert.equal(await repos.groups.countMembers(conversation.id), GROUP_MEMBER_LIMIT)
})

test('removeMember: owner 踢普通成员成功，被踢的人不再是成员', async () => {
  const { repos, owner, member, conversationId } = await seedGroup()

  assert.deepEqual(
    await removeMember(repos, { conversationId, userId: owner.id, targetId: member.id }),
    { ok: true }
  )
  assert.equal(await repos.groups.roleOf(conversationId, member.id), null)
  assert.equal(await repos.groups.countMembers(conversationId), 1)
})

test('removeMember: 不能踢自己 → 400（退群请走 leaveGroup）', async () => {
  const { repos, owner, conversationId } = await seedGroup()

  await assertChatError(
    () => removeMember(repos, { conversationId, userId: owner.id, targetId: owner.id }),
    400
  )
  assert.equal(await repos.groups.roleOf(conversationId, owner.id), 'owner')
})

test('removeMember: 群主不能被踢 → 403；踢不在群里的人 → 404', async () => {
  const repos = createFakeRepos()
  const oldOwner = await seedUser(repos, 'old-owner')
  const newOwner = await seedUser(repos, 'new-owner')
  const outsider = await seedUser(repos, 'outsider')
  const conversation = await createGroup(repos, {
    userId: oldOwner.id,
    name: '群',
    memberIds: [newOwner.id]
  })
  await repos.groups.transferOwner(conversation.id, newOwner.id)

  // 原 owner 现在是 admin，踢不了群主
  await assertChatError(
    () => removeMember(repos, { conversationId: conversation.id, userId: oldOwner.id, targetId: newOwner.id }),
    403
  )
  // 踢一个存在但不在群里的人
  await assertChatError(
    () => removeMember(repos, { conversationId: conversation.id, userId: oldOwner.id, targetId: outsider.id }),
    404
  )
  assert.equal(await repos.groups.roleOf(conversation.id, newOwner.id), 'owner')
})

test('leaveGroup: 普通成员退出成功，该群不再出现在其会话列表', async () => {
  const { repos, member, conversationId } = await seedGroup()

  const result = await leaveGroup(repos, { conversationId, userId: member.id })
  assert.equal(result.transferredTo, null)
  assert.equal(await repos.groups.roleOf(conversationId, member.id), null)
  assert.equal((await repos.conversations.findById(conversationId))?.status, 'active')

  const list = await repos.conversations.listForUser(member.id)
  assert.equal(
    list.some((row) => row.id === conversationId),
    false,
    '退出后会话列表里不应再有这个群'
  )
})

test('leaveGroup: owner 退群时转给最早的普通成员，旧 owner 不再是成员', async () => {
  const { repos, owner, member, conversationId } = await seedGroup()

  const result = await leaveGroup(repos, { conversationId, userId: owner.id })

  assert.equal(result.transferredTo, member.id, '没有 admin 时转给最早的 member')
  assert.equal(await repos.groups.roleOf(conversationId, member.id), 'owner')
  assert.equal(await repos.groups.roleOf(conversationId, owner.id), null)
  assert.equal(await repos.groups.countMembers(conversationId), 1)
})

test('leaveGroup: owner 退群时优先转给 admin 而不是普通成员', async () => {
  const repos = createFakeRepos()
  const oldOwner = await seedUser(repos, 'old-owner')
  const newOwner = await seedUser(repos, 'new-owner')
  const plain = await seedUser(repos, 'plain')
  const conversation = await createGroup(repos, {
    userId: oldOwner.id,
    name: '群',
    memberIds: [newOwner.id]
  })
  // oldOwner 变成 admin，newOwner 成为群主；再拉一个普通成员
  await repos.groups.transferOwner(conversation.id, newOwner.id)
  await addMembers(repos, {
    conversationId: conversation.id,
    userId: newOwner.id,
    memberIds: [plain.id]
  })

  const result = await leaveGroup(repos, { conversationId: conversation.id, userId: newOwner.id })

  assert.equal(result.transferredTo, oldOwner.id, '有 admin 时优先转给 admin')
  assert.equal(await repos.groups.roleOf(conversation.id, oldOwner.id), 'owner')
  assert.equal(await repos.groups.roleOf(conversation.id, plain.id), 'member')
})

test('leaveGroup: 最后一人退出把群标记为 inactive，行仍保留', async () => {
  const repos = createFakeRepos()
  const owner = await seedUser(repos, 'owner')
  const conversation = await createGroup(repos, {
    userId: owner.id,
    name: '空群',
    memberIds: []
  })

  const result = await leaveGroup(repos, { conversationId: conversation.id, userId: owner.id })

  assert.equal(result.transferredTo, null)
  assert.equal(await repos.groups.countMembers(conversation.id), 0)
  const row = await repos.conversations.findById(conversation.id)
  assert.ok(row, '不物理删除会话，历史仍可追溯')
  assert.equal(row.status, 'inactive')
})

test('renameGroup: owner 改名成功并返回新会话行；1–50 字校验 → 400', async () => {
  const { repos, owner, conversationId } = await seedGroup()

  const renamed = await renameGroup(repos, {
    conversationId,
    userId: owner.id,
    name: '  新群名  '
  })
  assert.equal(renamed.name, '新群名')
  assert.equal((await repos.conversations.findById(conversationId))?.name, '新群名')

  for (const name of ['', '   ', 'a'.repeat(GROUP_NAME_MAX_LENGTH + 1)]) {
    await assertChatError(
      () => renameGroup(repos, { conversationId, userId: owner.id, name }),
      400
    )
  }
  assert.equal(
    (await repos.conversations.findById(conversationId))?.name,
    '新群名',
    '校验失败时不能改动群名'
  )
})
