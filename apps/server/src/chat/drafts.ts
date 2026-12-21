import type { Repos } from '../repos/types.ts'
import type { ChatDeps } from './conversations.ts'
import { ChatError } from './errors.ts'
import { MAX_TEXT_LENGTH, assertMember } from './messages.ts'

/**
 * 会话草稿的业务层。
 *
 * 草稿是「输入框里还没发出去的内容」，天然属于个人：同一会话里每个人各有一份，
 * 所以唯一键是 `(userId, conversationId)`，接口永远只读写当前登录人的那一行。
 * 空串视为删除（而不是存一条空草稿），否则草稿表会随使用时间无限增长。
 */

/** 草稿长度上限：与消息正文同一口径，多端续写的内容必须能原样发出去 */
export const MAX_DRAFT_LENGTH = MAX_TEXT_LENGTH

/** 草稿接口的响应形状：没有草稿时 `text` 为空串、`updatedAt` 为 null */
export interface DraftView {
  text: string
  updatedAt: string | null
}

type DraftDeps = ChatDeps & Pick<Repos, 'drafts'>

/** 把仓库行转成接口形状；时间统一 ISO 串，客户端直接 `Date.parse` */
function toView(row: { text: string; updatedAt: Date } | null): DraftView {
  if (row === null || row.text === '') return { text: '', updatedAt: null }
  return { text: row.text, updatedAt: row.updatedAt.toISOString() }
}

/**
 * 读取当前用户在某会话的草稿。
 * 非成员一律 404（与其它会话内接口一致，不泄露会话是否存在）。
 */
export async function readDraft(
  deps: DraftDeps,
  input: { conversationId: string; userId: string }
): Promise<DraftView> {
  await assertMember(deps, input.conversationId, input.userId)
  return toView(await deps.drafts.find(input.userId, input.conversationId))
}

/**
 * 写入/清空当前用户在某会话的草稿。
 *
 * - 空串 → 删除该行，返回 `{ text: '', updatedAt: null }`；
 * - 超过 4000 字 → 400（与消息正文同一上限，避免「能存不能发」）；
 * - 非成员 → 404，且**先判成员再看请求体**，不能用状态码差异探测会话。
 */
export async function writeDraft(
  deps: DraftDeps,
  input: { conversationId: string; userId: string; text: string }
): Promise<DraftView> {
  await assertMember(deps, input.conversationId, input.userId)

  if (input.text.length > MAX_DRAFT_LENGTH) {
    throw new ChatError(`草稿不能超过 ${MAX_DRAFT_LENGTH} 字`, 400)
  }
  if (input.text === '') {
    await deps.drafts.remove(input.userId, input.conversationId)
    return { text: '', updatedAt: null }
  }

  const row = await deps.drafts.save({
    userId: input.userId,
    conversationId: input.conversationId,
    text: input.text
  })
  return toView(row)
}
