import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFakeRepos } from './fakes.ts'
import { createObjectKey } from '../src/storage/s3.ts'
import type { AttachmentRow } from '../src/repos/types.ts'

// 附件仓储的契约测试：全部跑内存 fake，不连数据库、不连 MinIO。
// 真实 Prisma 实现必须与这里断言的行为一致。

const UPLOADER = 'user-a'
const OTHER = 'user-b'
const MESSAGE = 'message-1'

/** 造一条尚未绑定消息的附件 */
function uploadInput(overrides: Partial<Omit<AttachmentRow, 'id' | 'createdAt'>> = {}) {
  return {
    messageId: null,
    uploaderId: UPLOADER,
    kind: 'image' as const,
    objectKey: createObjectKey(),
    name: '截图.png',
    size: 1024,
    mime: 'image/png',
    width: 800,
    height: 600,
    duration: null,
    ...overrides
  }
}

test('create 后 findById 能取到，字段原样保存；不存在返回 null', async () => {
  const repos = createFakeRepos()
  const input = uploadInput()

  const created = await repos.attachments.create(input)

  assert.ok(created.id.length > 0)
  assert.ok(created.createdAt instanceof Date)
  assert.deepEqual(
    { ...created, id: undefined, createdAt: undefined },
    { ...input, id: undefined, createdAt: undefined }
  )

  const found = await repos.attachments.findById(created.id)
  assert.deepEqual(found, created)
  assert.equal(await repos.attachments.findById('不存在的附件'), null)
})

test('attachToMessage 只绑本人的未绑定附件，返回受影响条数', async () => {
  const repos = createFakeRepos()
  const mine = await repos.attachments.create(uploadInput({ name: '我的.png' }))
  const others = await repos.attachments.create(
    uploadInput({ uploaderId: OTHER, name: '别人的.png' })
  )
  const alreadyBound = await repos.attachments.create(
    uploadInput({ messageId: 'old-message', name: '已绑.png' })
  )

  const count = await repos.attachments.attachToMessage(
    [mine.id, others.id, alreadyBound.id, '不存在的附件'],
    MESSAGE,
    UPLOADER
  )

  assert.equal(count, 1, '只有本人的未绑定附件被绑定')
  assert.equal((await repos.attachments.findById(mine.id))?.messageId, MESSAGE)
  assert.equal(
    (await repos.attachments.findById(others.id))?.messageId,
    null,
    '别人的附件不能被绑走'
  )
  assert.equal(
    (await repos.attachments.findById(alreadyBound.id))?.messageId,
    'old-message',
    '已绑定的附件不能被重新绑定'
  )
})

test('attachToMessage 对已绑定的记录不重复绑，返回 0', async () => {
  const repos = createFakeRepos()
  const mine = await repos.attachments.create(uploadInput())

  assert.equal(await repos.attachments.attachToMessage([mine.id], MESSAGE, UPLOADER), 1)
  assert.equal(
    await repos.attachments.attachToMessage([mine.id], 'another-message', UPLOADER),
    0
  )
  assert.equal((await repos.attachments.findById(mine.id))?.messageId, MESSAGE, '原绑定不变')
})

test('listByMessage 返回该消息的全部附件，别的消息不受影响', async () => {
  const repos = createFakeRepos()
  const first = await repos.attachments.create(uploadInput({ name: '一.png' }))
  const second = await repos.attachments.create(
    uploadInput({ kind: 'file', name: '二.pdf', mime: 'application/pdf' })
  )
  const unbound = await repos.attachments.create(uploadInput({ name: '未绑定.png' }))

  await repos.attachments.attachToMessage([first.id, second.id], MESSAGE, UPLOADER)

  const rows = await repos.attachments.listByMessage(MESSAGE)
  assert.deepEqual(
    rows.map((row) => row.id).sort(),
    [first.id, second.id].sort()
  )
  assert.deepEqual(await repos.attachments.listByMessage('不存在的消息'), [])
  assert.equal((await repos.attachments.findById(unbound.id))?.messageId, null)
})

test('listByMessageIds 一次批量取多条消息的附件，按 messageId 分组', async () => {
  const repos = createFakeRepos()
  const one = await repos.attachments.create(uploadInput({ name: '一.png' }))
  const two = await repos.attachments.create(uploadInput({ name: '二.png' }))
  const three = await repos.attachments.create(uploadInput({ name: '三.png' }))

  await repos.attachments.attachToMessage([one.id, two.id], 'm-1', UPLOADER)
  await repos.attachments.attachToMessage([three.id], 'm-2', UPLOADER)

  const grouped = await repos.attachments.listByMessageIds(['m-1', 'm-2', 'm-3'])
  assert.deepEqual(
    grouped.get('m-1')?.map((row) => row.id).sort(),
    [one.id, two.id].sort()
  )
  assert.deepEqual(
    grouped.get('m-2')?.map((row) => row.id),
    [three.id]
  )
  assert.equal(grouped.has('m-3'), false, '没有附件的消息不出现在结果里')
  assert.equal((await repos.attachments.listByMessageIds([])).size, 0)
})

test('listOlderThanUnbound 只列出超时且未绑定的附件；deleteUnbound 不删已绑定行', async () => {
  const repos = createFakeRepos()
  const orphan = await repos.attachments.create(uploadInput({ name: '孤儿.png' }))
  const bound = await repos.attachments.create(uploadInput({ name: '已绑.png' }))
  await repos.attachments.attachToMessage([bound.id], MESSAGE, UPLOADER)

  // 用未来时间做 cutoff，两条都已「超时」，但只有未绑定的应被列出
  const rows = await repos.attachments.listOlderThanUnbound(new Date(Date.now() + 1000))
  assert.deepEqual(
    rows.map((row) => row.id),
    [orphan.id]
  )

  // 删除顺序由调用方保证：先删对象，再删未绑定的行
  assert.equal(await repos.attachments.deleteUnbound(orphan.id), true)
  assert.equal(await repos.attachments.findById(orphan.id), null)
  assert.equal(await repos.attachments.deleteUnbound(bound.id), false, '已绑定的不能被删')
  assert.ok(await repos.attachments.findById(bound.id), '已绑定的附件必须保留')

  // cutoff 早于创建时间时什么都不列出
  assert.deepEqual(await repos.attachments.listOlderThanUnbound(new Date(0)), [])
})

test('createObjectKey 生成 <yyyy>/<mm>/<uuid>，不含文件名且每次不同', () => {
  const key = createObjectKey(new Date(2026, 0, 5))
  assert.match(key, /^2026\/01\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.notEqual(key, createObjectKey(new Date(2026, 0, 5)))

  const december = createObjectKey(new Date(2026, 11, 31))
  assert.ok(december.startsWith('2026/12/'), '月份补零')
  assert.ok(!december.includes('..'), 'key 不能带路径穿越')
})
