import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFakeRepos } from './fakes.ts'

// 群仓储的契约测试：跑内存 fake，真实 Prisma 实现必须与这里断言的行为一致。
// 重点是 joinedSeq 真正写入：入群时记录该会话当时的 lastSeq，而不是恒为 0。

const OWNER = 'user-owner'
const MEMBER = 'user-member'
const LATE = 'user-late'
const OUTSIDER = 'user-outsider'

/** 建一个群，返回仓储与群会话，省掉重复代码 */
async function seedGroup(memberIds: string[] = [MEMBER]) {
  const repos = createFakeRepos()
  const conversation = await repos.groups.createGroup({
    ownerId: OWNER,
    name: '测试群',
    memberIds
  })
  return { repos, conversation }
}

test('createGroup 创建群会话：type=group、name 生效、owner 入群为 owner、其他人为 member', async () => {
  const { repos, conversation } = await seedGroup()

  assert.equal(conversation.type, 'group')
  assert.equal(conversation.name, '测试群')
  assert.equal(conversation.lastSeq, 0, '新群还没有消息')
  assert.equal(conversation.status, 'active')
  assert.ok(conversation.createdAt instanceof Date)

  const members = await repos.groups.listMembers(conversation.id)
  assert.equal(members.length, 2)
  assert.equal(await repos.groups.roleOf(conversation.id, OWNER), 'owner')
  assert.equal(await repos.groups.roleOf(conversation.id, MEMBER), 'member')
  assert.equal(await repos.groups.countMembers(conversation.id), 2)
})

test('createGroup 对 memberIds 去重并排除 owner 自己', async () => {
  const repos = createFakeRepos()
  const conversation = await repos.groups.createGroup({
    ownerId: OWNER,
    name: '去重群',
    memberIds: [OWNER, MEMBER, MEMBER]
  })

  const members = await repos.groups.listMembers(conversation.id)
  assert.deepEqual(members.map((row) => row.userId).sort(), [OWNER, MEMBER].sort())
  assert.equal(await repos.groups.roleOf(conversation.id, OWNER), 'owner')
})

test('createGroup 时成员的 joinedSeq 等于创建时的 lastSeq（新群为 0）', async () => {
  const { repos, conversation } = await seedGroup()

  const members = await repos.groups.listMembers(conversation.id)
  assert.deepEqual(
    members.map((row) => row.joinedSeq),
    [0, 0],
    '新群 lastSeq 为 0，所有人的 joinedSeq 都应是 0'
  )
})

test('addMembers 重复加同一个人计入 skipped，不会重复插行', async () => {
  const { repos, conversation } = await seedGroup()

  const first = await repos.groups.addMembers(conversation.id, [LATE, MEMBER, LATE])
  assert.deepEqual(first, { added: 1, skipped: 1 }, 'LATE 新增 1 人；MEMBER 已在群内、LATE 重复只算一次跳过')
  assert.equal(await repos.groups.countMembers(conversation.id), 3)

  const again = await repos.groups.addMembers(conversation.id, [LATE])
  assert.deepEqual(again, { added: 0, skipped: 1 })
  assert.equal(await repos.groups.countMembers(conversation.id), 3, '不能重复插行')
  assert.deepEqual(
    (await repos.groups.listMembers(conversation.id)).map((row) => row.userId).sort(),
    [OWNER, MEMBER, LATE].sort()
  )
})

test('会话已有消息后加入的人，joinedSeq 等于当时的 lastSeq', async () => {
  const { repos, conversation } = await seedGroup()

  for (let i = 0; i < 7; i += 1) {
    await repos.messages.append({
      conversationId: conversation.id,
      senderId: OWNER,
      clientMsgId: `history-${i}`,
      type: 'text',
      content: { text: `第 ${i} 条` }
    })
  }
  assert.equal((await repos.conversations.findById(conversation.id))?.lastSeq, 7)

  await repos.groups.addMembers(conversation.id, [LATE])

  const late = (await repos.groups.listMembers(conversation.id)).find(
    (row) => row.userId === LATE
  )
  assert.ok(late)
  assert.equal(late.joinedSeq, 7, '入群时的 lastSeq 必须真正写入，而不是默认 0')
  // 后加入的人仍能看历史：joinedSeq 不作为可见性过滤条件
  const history = await repos.messages.list({ conversationId: conversation.id, limit: 20 })
  assert.equal(history.at(-1)?.seq, 7)
})

test('removeMember 返回是否真的删了一行，删不存在的返回 false', async () => {
  const { repos, conversation } = await seedGroup()

  assert.equal(await repos.groups.removeMember(conversation.id, MEMBER), true)
  assert.equal(await repos.groups.countMembers(conversation.id), 1)
  assert.equal(await repos.groups.roleOf(conversation.id, MEMBER), null)

  assert.equal(await repos.groups.removeMember(conversation.id, MEMBER), false, '已不在群里')
  assert.equal(await repos.groups.removeMember(conversation.id, OUTSIDER), false, '从未入群')
})

test('roleOf 对非成员返回 null，未知角色按 member 处理', async () => {
  const { repos, conversation } = await seedGroup()

  assert.equal(await repos.groups.roleOf(conversation.id, OUTSIDER), null)
  assert.equal(await repos.groups.roleOf('不存在的会话', OWNER), null)
  assert.equal(await repos.groups.roleOf(conversation.id, MEMBER), 'member')
})

test('renameGroup 改写群名', async () => {
  const { repos, conversation } = await seedGroup()

  await repos.groups.renameGroup(conversation.id, '新群名')
  assert.equal((await repos.conversations.findById(conversation.id))?.name, '新群名')
})

test('transferOwner 后旧 owner 变 admin、新 owner 变 owner', async () => {
  const { repos, conversation } = await seedGroup()

  await repos.groups.transferOwner(conversation.id, MEMBER)

  assert.equal(await repos.groups.roleOf(conversation.id, OWNER), 'admin')
  assert.equal(await repos.groups.roleOf(conversation.id, MEMBER), 'owner')
  assert.equal(await repos.groups.countMembers(conversation.id), 2, '转移群主不改变成员数')
})

test('transferOwner 目标不是成员时抛错，且旧 owner 不会被降级', async () => {
  const { repos, conversation } = await seedGroup()

  await assert.rejects(() => repos.groups.transferOwner(conversation.id, OUTSIDER))
  assert.equal(await repos.groups.roleOf(conversation.id, OWNER), 'owner', '事务必须整体回滚')
})

test('deactivate 把群标记为 inactive，会话行仍保留', async () => {
  const { repos, conversation } = await seedGroup()

  await repos.groups.deactivate(conversation.id)

  const row = await repos.conversations.findById(conversation.id)
  assert.ok(row, '不物理删除会话')
  assert.equal(row.status, 'inactive')
})
