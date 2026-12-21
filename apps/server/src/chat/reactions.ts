import type { ReactionSummary, Repos } from '../repos/types.ts'
import { ChatError } from './errors.ts'

/**
 * 消息表情回应（Reaction）业务层。
 *
 * 校验口径：
 * - emoji 非空、不含空白/控制字符、≤16 个 Unicode 码点且 UTF-8 字节 ≤64；
 * - 单条消息不同 emoji 种类 ≤20、总回应数 ≤200；
 * - 只能操作自己所在会话里、未撤回的消息；非成员/不存在统一 404「消息不存在」。
 */
export const MAX_REACTION_EMOJI_CODE_POINTS = 16
export const MAX_REACTION_EMOJI_BYTES = 64
export const MAX_REACTION_KINDS = 20
export const MAX_REACTION_TOTAL = 200
export const REACTION_RATE_LIMIT = { limit: 60, windowMs: 10_000 } as const

export type { ReactionSummary }

export function normalizeReactionEmoji(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ChatError('表情不能为空', 400)
  }
  const emoji = raw.trim()
  if (emoji === '') {
    throw new ChatError('表情不能为空', 400)
  }
  // 空白（含换行/Tab）或控制字符：不允许把一段文本当表情存
  if (/[\s\u0000-\u001f\u007f]/.test(emoji)) {
    throw new ChatError('表情格式不正确', 400)
  }
  if (
    Array.from(emoji).length > MAX_REACTION_EMOJI_CODE_POINTS ||
    Buffer.byteLength(emoji, 'utf8') > MAX_REACTION_EMOJI_BYTES
  ) {
    throw new ChatError('表情过长', 400)
  }
  return emoji
}

export interface ToggleReactionInput {
  messageId: string
  userId: string
  emoji: unknown
  op: 'add' | 'remove'
}

export interface ToggleReactionResult {
  conversationId: string
  messageId: string
  reactions: ReactionSummary[]
}

/** 单进程内按消息串行化回应变更：保证种类/总数上限检查与写入原子，避免并发超限 */
const reactionLocks = new Map<string, Promise<void>>()

async function withReactionLock<T>(messageId: string, task: () => Promise<T>): Promise<T> {
  const previous = reactionLocks.get(messageId) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => current)
  reactionLocks.set(messageId, tail)
  await previous.catch(() => undefined)
  try {
    return await task()
  } finally {
    release()
    if (reactionLocks.get(messageId) === tail) reactionLocks.delete(messageId)
  }
}

export async function toggleMessageReaction(
  repos: Repos,
  input: ToggleReactionInput
): Promise<ToggleReactionResult> {
  const message = await repos.messages.findById(input.messageId)
  if (message === null) {
    throw new ChatError('消息不存在', 404)
  }
  // 先判成员再校验其它状态：非成员拿到的错误与「消息不存在」完全一致
  if (!(await repos.conversations.isMember(message.conversationId, input.userId))) {
    throw new ChatError('消息不存在', 404)
  }
  if (message.revokedAt !== null) {
    throw new ChatError('已撤回的消息不能添加表情回应', 400)
  }
  if (input.op !== 'add' && input.op !== 'remove') {
    throw new ChatError('表情操作只能是 add 或 remove', 400)
  }
  const emoji = normalizeReactionEmoji(input.emoji)

  return withReactionLock(message.id, async () => {
    if (input.op === 'add') {
      const current = await repos.reactions.listByMessageIds([message.id])
      const groups = current.get(message.id) ?? []
      const existing = groups.find((item) => item.emoji === emoji)
      const alreadyMine = existing?.userIds.includes(input.userId) ?? false
      if (!alreadyMine) {
        const total = groups.reduce((sum, item) => sum + item.userIds.length, 0)
        if (existing === undefined && groups.length >= MAX_REACTION_KINDS) {
          throw new ChatError('表情回应过多', 400)
        }
        if (total >= MAX_REACTION_TOTAL) {
          throw new ChatError('表情回应过多', 400)
        }
        await repos.reactions.add({ messageId: message.id, userId: input.userId, emoji })
      }
    } else {
      await repos.reactions.remove({ messageId: message.id, userId: input.userId, emoji })
    }

    const updated = await repos.reactions.listByMessageIds([message.id])
    return {
      conversationId: message.conversationId,
      messageId: message.id,
      reactions: updated.get(message.id) ?? []
    }
  })
}
