import { test, expect } from 'vitest'
import {
  CHAT_RECORD_TITLE,
  FORWARD_RECORD_LIMIT,
  FORWARD_SUMMARY_MAX_LENGTH,
  buildMergedForward,
  buildSingleForward,
  canForward,
  forwardDisabledReason,
  recordLabel
} from './forward.ts'
import type { Message } from './messageGroup.ts'

// 转发的纯函数：核心是「快照里只有正文 + 两个名字」，任何定位信息（原消息 id / 原会话 id）
// 都不能出现在要发出去的内容里；合并转发按 20 条上限与 50 字摘要截断。

interface MessageOptions {
  id?: string
  seq?: number
  type?: string
  text?: string
  senderName?: string
  createdAt?: string
  revokedAt?: string | null
  status?: Message['status']
  attachment?: Message['attachment']
  card?: Message['content']['card']
}

let sequence = 0

function makeMessage(options: MessageOptions = {}): Message {
  sequence += 1
  const id = options.id ?? `msg-${sequence}`
  return {
    id,
    seq: options.seq ?? sequence,
    senderId: 'user-a',
    sender: { id: 'user-a', name: options.senderName ?? '员工甲' },
    type: options.type ?? 'text',
    content: {
      text: options.text ?? '正文',
      ...(options.card !== undefined ? { card: options.card } : {})
    },
    createdAt: options.createdAt ?? '2026-12-01T06:32:00.000Z',
    revokedAt: options.revokedAt ?? null,
    status: options.status ?? 'sent',
    attachment: options.attachment ?? null
  }
}

test('单条转发：正文逐字复制，来源只留会话名与发送者名', () => {
  const message = makeMessage({ id: 'original-message-id', text: '今天的对账结果：全部通过' })

  const draft = buildSingleForward(message, {
    conversationName: '对账项目组',
    senderName: '员工甲'
  })

  expect(draft).not.toBeNull()
  expect(draft).toEqual({
    type: 'text',
    text: '今天的对账结果：全部通过',
    forwardFrom: { conversationName: '对账项目组', senderName: '员工甲' }
  })

  // 不允许出现原消息 id / 原会话 id：只比对要发出去的 body
  const body = JSON.stringify(draft)
  expect(body.includes(message.id)).toBe(false)
  expect(body.includes('conversationId')).toBe(false)
  expect(Object.keys(draft?.type === 'text' ? draft.forwardFrom : {}).sort()).toEqual([
    'conversationName',
    'senderName'
  ])
})

test('单条转发：卡片原样复制成卡片快照，并带上来源', () => {
  const message = makeMessage({
    type: 'card',
    text: '',
    card: { title: '对账提醒', fields: [{ label: '金额', value: '¥1,200' }] }
  })

  const draft = buildSingleForward(message, {
    conversationName: ' 财务同步群 ',
    senderName: ' 员工乙 '
  })

  expect(draft).toEqual({
    type: 'card',
    card: { title: '对账提醒', fields: [{ label: '金额', value: '¥1,200' }] },
    forwardFrom: { conversationName: '财务同步群', senderName: '员工乙' }
  })
})

test('单条转发：附件消息只带原附件 id，由服务端复制一条新附件行', () => {
  const image = makeMessage({
    type: 'image',
    text: '',
    attachment: {
      id: 'attachment-1',
      kind: 'image',
      name: '截图.png',
      size: 1024,
      mime: 'image/png',
      width: 800,
      height: 600,
      duration: null
    }
  })

  expect(canForward(image)).toBe(true)
  expect(forwardDisabledReason(image)).toBe('')

  const draft = buildSingleForward(image, { conversationName: '群', senderName: '甲' })
  expect(draft).toEqual({
    type: 'image',
    attachmentId: 'attachment-1',
    forwardFrom: { conversationName: '群', senderName: '甲' }
  })

  // 只带原附件 id：原消息 id / 原会话 id 都不能出现在要发出去的 body 里
  const body = JSON.stringify(draft)
  expect(body.includes(image.id)).toBe(false)
  expect(body.includes('conversationId')).toBe(false)

  // 附件元数据缺失（撤回后不下发 attachment）时没有可转发的对象
  const missing = makeMessage({ type: 'image', text: '' })
  expect(forwardDisabledReason(missing)).toContain('附件')
  expect(buildSingleForward(missing, { conversationName: '群', senderName: '甲' })).toBeNull()
})

test('单条转发：已撤回 / 发送中 / 空文本都不给入口', () => {
  const revoked = makeMessage({ revokedAt: '2026-12-01T06:40:00.000Z' })
  const pending = makeMessage({ status: 'pending' })
  const empty = makeMessage({ text: '   ' })

  expect(forwardDisabledReason(revoked)).toContain('已撤回')
  expect(forwardDisabledReason(pending)).toContain('还没发送成功')
  expect(forwardDisabledReason(empty)).toContain('空消息')
  expect(canForward(makeMessage())).toBe(true)
})

test('合并转发：摘要截断到 50 字并把附件压成占位文字', () => {
  const text = makeMessage({ seq: 1, text: 'a'.repeat(60) })
  const image = makeMessage({
    seq: 2,
    type: 'image',
    text: '',
    attachment: {
      id: 'attachment-2',
      kind: 'image',
      name: '图.png',
      size: 10,
      mime: 'image/png',
      width: 1,
      height: 1,
      duration: null
    }
  })

  const draft = buildMergedForward([text, image])

  expect(draft?.type).toBe('card')
  expect(draft?.card.title).toBe(CHAT_RECORD_TITLE)
  expect(draft?.card.fields).toHaveLength(2)

  const [first, second] = draft?.card.fields ?? []
  expect(Array.from(first?.value ?? '')).toHaveLength(FORWARD_SUMMARY_MAX_LENGTH + 1)
  expect(first?.value.endsWith('…')).toBe(true)
  expect(first?.label.startsWith('员工甲 ')).toBe(true)
  expect(first?.label).toMatch(/\d{2}:\d{2}$/)
  expect(second?.value).toBe('[图片]')
})

test('合并转发：超过 20 条只取前 20 条（按 seq 升序）', () => {
  const messages = Array.from({ length: 25 }, (_, index) =>
    makeMessage({ seq: index + 1, text: `第 ${index + 1} 条` })
  )

  const draft = buildMergedForward(messages)

  expect(draft?.card.fields).toHaveLength(FORWARD_RECORD_LIMIT)
  expect(draft?.card.fields?.[0]?.value).toBe('第 1 条')
  expect(draft?.card.fields?.[19]?.value).toBe('第 20 条')
})

test('合并转发：忽略已撤回消息，少于 2 条不给快照', () => {
  const alive = makeMessage({ seq: 1, text: '保留' })
  const revoked = makeMessage({ seq: 2, text: '已撤回', revokedAt: '2026-12-01T06:40:00.000Z' })

  expect(buildMergedForward([alive, revoked])).toBeNull()
  expect(buildMergedForward([])).toBeNull()

  const third = makeMessage({ seq: 3, text: '也保留' })
  const draft = buildMergedForward([revoked, alive, third])
  expect(draft?.card.fields?.map((field) => field.value)).toEqual(['保留', '也保留'])
})

test('快照标签：超长姓名先截断，整行不超过服务端 20 字上限', () => {
  const message = makeMessage({ senderName: '超级无敌长的部门负责人姓名很长' })
  const label = recordLabel(message)

  expect(Array.from(label).length).toBeLessThanOrEqual(20)
  expect(label).toContain('…')
  expect(label).toMatch(/\d{2}:\d{2}$/)
})
