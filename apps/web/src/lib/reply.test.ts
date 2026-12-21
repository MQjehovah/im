import { test, expect } from 'vitest'
import type { Message } from './messageGroup.ts'
import {
  REPLY_PREVIEW_MAX_LENGTH,
  buildReply,
  isReplyTargetRevoked,
  replyPreviewText,
  shouldShowReplyBar,
  type PendingReply
} from './reply.ts'

// 引用回复的前端纯函数：生成引用快照、判断引用条是否该显示、撤回态判定。
// 服务端还会按原消息校准 seq / senderName，并剔除跨会话的 messageId。

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'm-1',
    seq: 12,
    senderId: 'user-a',
    sender: { id: 'user-a', name: '张三' },
    type: 'text',
    content: { text: '这是被引用的话' },
    createdAt: '2026-12-01T10:00:00.000Z',
    revokedAt: null,
    ...overrides
  }
}

test('buildReply 生成 { messageId, seq, senderName, preview }', () => {
  expect(buildReply({ message: makeMessage(), selfName: '我' })).toEqual({
    messageId: 'm-1',
    seq: 12,
    senderName: '张三',
    preview: '这是被引用的话'
  })
})

test('buildReply 的 preview 截断到 60 字', () => {
  const quote = buildReply({ message: makeMessage({ content: { text: '字'.repeat(80) } }) })
  expect(REPLY_PREVIEW_MAX_LENGTH).toBe(60)
  expect(quote?.preview).toBe(`${'字'.repeat(60)}…`)
})

test('buildReply 把多行正文压成一行，引用条只有一行高', () => {
  const quote = buildReply({
    message: makeMessage({ content: { text: '第一行\n第二行\t 第三行' } })
  })
  expect(quote?.preview).toBe('第一行 第二行 第三行')
})

test('buildReply 对附件/卡片消息给出类型占位', () => {
  expect(buildReply({ message: makeMessage({ type: 'image', content: { text: '' } }) })?.preview).toBe(
    '[图片]'
  )
  expect(
    buildReply({
      message: makeMessage({
        type: 'file',
        content: { text: '' },
        attachment: {
          id: 'a-1',
          kind: 'file',
          name: '方案.pdf',
          size: 10,
          mime: 'application/pdf',
          width: null,
          height: null,
          duration: null
        }
      })
    })?.preview
  ).toBe('[文件] 方案.pdf')
  expect(
    buildReply({
      message: makeMessage({ type: 'card', content: { text: '', card: { title: '审批单' } } })
    })?.preview
  ).toBe('[卡片] 审批单')
})

test('被引用的消息已撤回时 buildReply 返回 null（不产生引用）', () => {
  expect(
    buildReply({ message: makeMessage({ revokedAt: '2026-12-01T10:05:00.000Z' }) })
  ).toBeNull()
})

test('乐观消息（还没有服务端 seq）不产生引用', () => {
  expect(buildReply({ message: makeMessage({ seq: 0, status: 'pending' }) })).toBeNull()
})

test('sender 缺失时用 selfName 兜底，都缺时显示「对方」', () => {
  expect(buildReply({ message: makeMessage({ sender: undefined }), selfName: '李四' })?.senderName).toBe(
    '李四'
  )
  expect(buildReply({ message: makeMessage({ sender: undefined }) })?.senderName).toBe('对方')
})

test('shouldShowReplyBar 只在原会话里为 true，切会话后变 false', () => {
  const pending: PendingReply = {
    conversationId: 'c-1',
    replyTo: { messageId: 'm-1', seq: 12, senderName: '张三', preview: '原文' }
  }
  expect(shouldShowReplyBar(pending, 'c-1')).toBe(true)
  // 切换会话：上一段的引用条不能飘到新会话里
  expect(shouldShowReplyBar(pending, 'c-2')).toBe(false)
  expect(shouldShowReplyBar(pending, null)).toBe(false)
  expect(shouldShowReplyBar(null, 'c-1')).toBe(false)
  expect(
    shouldShowReplyBar({ ...pending, replyTo: { ...pending.replyTo, messageId: '' } }, 'c-1')
  ).toBe(false)
})

test('引用块只在目标已加载且确实撤回时显示「原消息已撤回」', () => {
  const quoted = makeMessage({
    id: 'm-3',
    seq: 13,
    content: {
      text: '回复上面',
      replyTo: { messageId: 'm-2', seq: 12, senderName: '张三', preview: '原文' }
    }
  })
  const revokedTarget = makeMessage({
    id: 'm-2',
    revokedAt: '2026-12-01T10:05:00.000Z',
    content: { text: '' }
  })

  expect(isReplyTargetRevoked(quoted, [revokedTarget, quoted])).toBe(true)
  // 目标不在本地窗口：无从判断，保持可点（点击时会先翻页找它）
  expect(isReplyTargetRevoked(quoted, [quoted])).toBe(false)
  // 目标还在：正常引用
  expect(isReplyTargetRevoked(quoted, [makeMessage({ id: 'm-2' }), quoted])).toBe(false)
  // 没有引用的消息永远不是撤回态
  expect(isReplyTargetRevoked(makeMessage(), [revokedTarget])).toBe(false)
})

test('replyPreviewText 不会给出空串', () => {
  expect(replyPreviewText(makeMessage({ content: { text: '   ' } }))).toBe('[空消息]')
  expect(replyPreviewText(makeMessage({ type: 'voice', content: { text: '' } }))).toBe('[语音]')
})
