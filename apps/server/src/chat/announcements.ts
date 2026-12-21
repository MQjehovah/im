import type { ConversationRow, Repos } from '../repos/types.ts'
import { ChatError } from './errors.ts'

/**
 * 群公告（业务层）。
 *
 * 权限只有一条主线，与改名/拉人完全一致：
 * - 不是成员 → 404「会话不存在」（不泄露群是否存在）；
 * - 是成员但只是 member → 403；
 * - owner/admin 才能写。
 *
 * 公告存纯文本，长度上限 2000 字；空串 / 全空白视为「清空公告」，
 * 会话行落库为 NULL——前端据此判断「无公告时不占位」。
 * 旧 PATCH 同时同步公告历史表中的当前置顶已发布公告：
 * 非空更新/新建当前置顶行（正文变化清空已读），空内容只取消置顶并保留历史与已读。
 */

/** 公告长度上限（按字符计，emoji 等代理对算一个字，与前端 maxlength 口径一致） */
export const ANNOUNCEMENT_MAX_LENGTH = 2000

/** 群不存在 / 调用者不是成员：两种情况用同一句文案 */
const GROUP_NOT_FOUND = '会话不存在'

/** 业务层依赖：读角色、写会话行，并同步公告历史行 */
export type AnnouncementDeps = Pick<Repos, 'groups' | 'conversations' | 'announcements'>

/**
 * 规范化公告文本：trim 后为空返回 null（清空），超长 400。
 * 不做「静默截断」——用户写了 2001 字却只保存 2000 字，比直接报错更让人困惑。
 */
export function normalizeAnnouncement(raw: unknown): string | null {
  // 运行时兜底：调用方可能绕过 TS 传进非字符串（例如旧客户端）
  if (typeof raw !== 'string') {
    throw new ChatError('公告必须是字符串', 400)
  }
  const text = raw.trim()
  if (text === '') return null
  if (Array.from(text).length > ANNOUNCEMENT_MAX_LENGTH) {
    throw new ChatError(`群公告不能超过 ${ANNOUNCEMENT_MAX_LENGTH} 字`, 400)
  }
  return text
}

export interface SetAnnouncementInput {
  conversationId: string
  userId: string
  text: unknown
}

export interface SetAnnouncementResult {
  conversationId: string
  /** null 表示公告已被清空 */
  announcement: string | null
  /** 更新后的会话行：与改名接口同口径，前端可直接替换本地那一条 */
  conversation: ConversationRow
}

/**
 * 设置/清空群公告。
 *
 * 先判成员再判角色：非成员必须是 404，不能因为「不是 owner」而返回 403——
 * 否则 403 与 404 的差异就能用来探测群是否存在。
 */
export async function setGroupAnnouncement(
  deps: AnnouncementDeps,
  input: SetAnnouncementInput
): Promise<SetAnnouncementResult> {
  const role = await deps.groups.roleOf(input.conversationId, input.userId)
  if (role === null) {
    throw new ChatError(GROUP_NOT_FOUND, 404)
  }
  if (role === 'member') {
    throw new ChatError('只有群主或管理员可以修改群公告', 403)
  }

  const announcement = normalizeAnnouncement(input.text)
  const now = new Date()

  if (announcement === null) {
    // 清空：只把当前置顶的已发布公告取消置顶，保留历史行与已读回执
    const pinnedRow = await deps.announcements.findPinnedPublished(input.conversationId)
    if (pinnedRow !== null) {
      await deps.announcements.update(pinnedRow.id, { pinned: false })
    }
    await deps.groups.setAnnouncement(input.conversationId, null)
  } else {
    const pinnedRow = await deps.announcements.findPinnedPublished(input.conversationId)
    if (pinnedRow !== null) {
      if (pinnedRow.content !== announcement) {
        // 正文有变化才清空已读回执；只改正文，不动 status / pinned
        await deps.announcements.update(pinnedRow.id, {
          content: announcement,
          clearReads: true
        })
      }
      // 防线：确保不会有别的已发布公告同时处于置顶状态
      await deps.announcements.unpinPublished(input.conversationId, pinnedRow.id)
    } else {
      // 没有当前置顶公告：新建立即发布的置顶公告
      const created = await deps.announcements.create({
        conversationId: input.conversationId,
        authorId: input.userId,
        content: announcement,
        status: 'published',
        publishAt: now,
        publishedAt: now,
        pinned: true
      })
      await deps.announcements.unpinPublished(input.conversationId, created.id)
    }
    await deps.groups.setAnnouncement(input.conversationId, announcement)
  }

  const conversation = await deps.conversations.findById(input.conversationId)
  if (conversation === null) {
    // 是成员就一定有会话；仍按 404 处理，避免把内部不一致暴露出来
    throw new ChatError(GROUP_NOT_FOUND, 404)
  }
  return { conversationId: input.conversationId, announcement, conversation }
}
