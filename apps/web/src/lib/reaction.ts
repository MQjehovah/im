import type { MessageReaction } from './messageGroup.ts'

/** 过滤服务端/历史脏数据并统一补齐为合法数组；无数据回退 [] */
export function normalizeReactions(raw: unknown): MessageReaction[] {
  if (!Array.isArray(raw)) return []
  const result: MessageReaction[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const row = item as { emoji?: unknown; userIds?: unknown }
    if (typeof row.emoji !== 'string' || row.emoji.trim() === '') continue
    if (!Array.isArray(row.userIds)) continue
    const userIds = [...new Set(row.userIds.filter((id): id is string => typeof id === 'string' && id !== ''))]
    if (userIds.length === 0) continue
    result.push({ emoji: row.emoji, userIds })
  }
  return result
}

export function isMyReaction(
  reactions: readonly MessageReaction[] | undefined,
  emoji: string,
  selfId: string
): boolean {
  if (selfId === '') return false
  const group = (reactions ?? []).find((item) => item.emoji === emoji)
  return group?.userIds.includes(selfId) ?? false
}

export function toggleReactionOp(
  reactions: readonly MessageReaction[] | undefined,
  emoji: string,
  selfId: string
): 'add' | 'remove' {
  return isMyReaction(reactions, emoji, selfId) ? 'remove' : 'add'
}
