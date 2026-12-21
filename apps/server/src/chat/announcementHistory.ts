import type {
  AnnouncementRow,
  AnnouncementUpdateInput,
  Repos
} from '../repos/types.ts'
import { normalizeAnnouncement } from './announcements.ts'
import { ChatError } from './errors.ts'
import { assertMember } from './messages.ts'

/**
 * 群公告历史（业务层）。
 *
 * 负责权限校验、定时发布、置顶联动与 `Conversation.announcement` 同步：
 * - `Conversation.announcement` 始终等于「当前置顶的已发布公告正文」；
 * - 同一会话最多只有一条 `status='published' && pinned=true` 的公告；
 * - 定时/已取消公告的 `pinned=true` 只是发布后的置顶意愿，不影响当前公告。
 *
 * 权限口径与旧公告接口保持一致：
 * - 非成员或会话不存在 → 404「会话不存在」（不泄露群是否存在）；
 * - 普通成员写操作 → 403「只有群主或管理员可以管理群公告」；
 * - 普通成员查看已读统计 → 403「只有群主或管理员可以查看公告已读情况」。
 */

export type AnnouncementDeps = Pick<Repos, 'groups' | 'conversations' | 'announcements'>

export const ANNOUNCEMENT_PAGE_LIMIT = 20
export const ANNOUNCEMENT_MAX_PAGE_LIMIT = 50

const GROUP_NOT_FOUND = '会话不存在'
const ANNOUNCEMENT_NOT_FOUND = '公告不存在'
const MANAGE_ADMIN_ONLY = '只有群主或管理员可以管理群公告'
const READS_ADMIN_ONLY = '只有群主或管理员可以查看公告已读情况'
const EMPTY_CONTENT = '公告内容不能为空'
const INVALID_PUBLISH_AT = '定时发布时间无效'
const INVALID_CURSOR = 'cursor 参数无效'
const READ_REQUIRES_PUBLISHED = '只有已发布的公告可以确认已读'
const CANCEL_REQUIRES_SCHEDULED = '只有定时公告可以取消'
const PUBLISHED_CANNOT_RESCHEDULE = '已发布公告不能修改定时时间'

/** 游标中的时间部分必须是带时区的 ISO 8601 时间串，防止过宽的 Date 解析放过垃圾输入 */
const ISO_CURSOR_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

export interface AnnouncementView extends AnnouncementRow {
  read: boolean
}

export interface AnnouncementCurrent {
  id: string
  content: string
  publishedAt: Date | null
  read: boolean
}

export interface AnnouncementListResult {
  announcements: AnnouncementView[]
  nextCursor: string | null
  current: AnnouncementCurrent | null
}

export interface ListAnnouncementsInput {
  conversationId: string
  userId: string
  limit?: number
  cursor?: string | null
}

export interface CreateAnnouncementInput {
  conversationId: string
  userId: string
  content: unknown
  publishAt?: unknown
  pinned?: boolean
  now?: Date
}

export interface UpdateAnnouncementInput {
  conversationId: string
  announcementId: string
  userId: string
  content?: unknown
  publishAt?: unknown
  pinned?: boolean
  cancel?: boolean
  now?: Date
}

export interface AnnouncementMutationResult {
  announcement: AnnouncementRow
  conversationAnnouncement: string | null
  conversationChanged: boolean
}

export interface AnnouncementReadStats {
  readCount: number
  totalMembers: number
  readUserIds: string[]
  unreadUserIds: string[]
}

export interface AnnouncementSweepHooks {
  onConversationUpdated?: (
    conversationId: string,
    announcement: string | null
  ) => void | Promise<void>
}

export interface SweepScheduledAnnouncementsInput {
  repos: Repos
  hooks?: AnnouncementSweepHooks
  now?: Date
}

/** 写操作权限：先判会话/成员（404），再判角色（403） */
async function assertCanManage(
  deps: AnnouncementDeps,
  conversationId: string,
  userId: string
): Promise<void> {
  const role = await deps.groups.roleOf(conversationId, userId)
  if (role === null) {
    throw new ChatError(GROUP_NOT_FOUND, 404)
  }
  if (role === 'member') {
    throw new ChatError(MANAGE_ADMIN_ONLY, 403)
  }
}

/** 公告正文校验：trim 后为空在历史接口里是 400（旧 PATCH 的清空语义不在这里） */
function requireAnnouncementContent(raw: unknown): string {
  const text = normalizeAnnouncement(raw)
  if (text === null) {
    throw new ChatError(EMPTY_CONTENT, 400)
  }
  return text
}

/** 解析定时发布时间：只接受可解析的非空字符串，数字/非法日期一律 400 */
function parseScheduledAt(raw: unknown): Date {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ChatError(INVALID_PUBLISH_AT, 400)
  }
  const date = new Date(raw.trim())
  if (Number.isNaN(date.getTime())) {
    throw new ChatError(INVALID_PUBLISH_AT, 400)
  }
  return date
}

/** 解析 `<ISO>|<id>` 游标；空值视为第一页，格式非法直接 400 */
function parseCursor(raw: unknown): { createdAt: Date; id: string } | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string') {
    throw new ChatError(INVALID_CURSOR, 400)
  }
  const separator = raw.indexOf('|')
  if (separator <= 0) {
    throw new ChatError(INVALID_CURSOR, 400)
  }
  const iso = raw.slice(0, separator)
  const id = raw.slice(separator + 1)
  if (id === '' || !ISO_CURSOR_PATTERN.test(iso)) {
    throw new ChatError(INVALID_CURSOR, 400)
  }
  const createdAt = new Date(iso)
  if (Number.isNaN(createdAt.getTime())) {
    throw new ChatError(INVALID_CURSOR, 400)
  }
  return { createdAt, id }
}

/** 分页条数夹到 [1, 50]，缺省或非法值回落默认 20 */
function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return ANNOUNCEMENT_PAGE_LIMIT
  return Math.min(ANNOUNCEMENT_MAX_PAGE_LIMIT, Math.max(1, Math.floor(limit)))
}

/**
 * 公告列表（含当前置顶公告与个人已读状态）。
 * 普通成员看不到 scheduled/canceled；owner/admin 可以看到全部状态。
 * 当前置顶公告可能不在本页，仍会单独返回并正确计算已读标记。
 */
export async function listAnnouncements(
  deps: AnnouncementDeps,
  input: ListAnnouncementsInput
): Promise<AnnouncementListResult> {
  const role = await deps.groups.roleOf(input.conversationId, input.userId)
  if (role === null) {
    throw new ChatError(GROUP_NOT_FOUND, 404)
  }

  const includeScheduled = role !== 'member'
  const limit = clampLimit(input.limit)
  const before = parseCursor(input.cursor)

  const [rows, pinned] = await Promise.all([
    deps.announcements.listForConversation({
      conversationId: input.conversationId,
      includeScheduled,
      limit,
      ...(before === undefined ? {} : { before })
    }),
    deps.announcements.findPinnedPublished(input.conversationId)
  ])

  const ids = rows.map((row) => row.id)
  if (pinned !== null && !ids.includes(pinned.id)) {
    ids.push(pinned.id)
  }
  const readIds = await deps.announcements.listReadAnnouncementIds(input.userId, ids)

  const announcements: AnnouncementView[] = rows.map((row) => ({
    ...row,
    read: readIds.has(row.id)
  }))
  const last = rows[rows.length - 1]
  const nextCursor =
    rows.length === limit && last !== undefined
      ? `${last.createdAt.toISOString()}|${last.id}`
      : null
  const current: AnnouncementCurrent | null =
    pinned === null
      ? null
      : {
          id: pinned.id,
          content: pinned.content,
          publishedAt: pinned.publishedAt,
          read: readIds.has(pinned.id)
        }

  return { announcements, nextCursor, current }
}

/**
 * 创建群公告。
 * - `publishAt` 缺失/为 null 或 `<= now`：立即发布；`pinned` 默认 true，置顶时取消其它置顶并同步会话公告；
 * - `publishAt > now`：创建为 scheduled，只保存 pinned 意愿，不改会话公告。
 */
export async function createAnnouncement(
  deps: AnnouncementDeps,
  input: CreateAnnouncementInput
): Promise<AnnouncementMutationResult> {
  await assertCanManage(deps, input.conversationId, input.userId)
  const content = requireAnnouncementContent(input.content)
  const now = input.now ?? new Date()
  const pinned = input.pinned ?? true

  let parsedPublishAt: Date | undefined
  if (input.publishAt !== undefined && input.publishAt !== null) {
    parsedPublishAt = parseScheduledAt(input.publishAt)
  }

  const beforeConversation = await deps.conversations.findById(input.conversationId)
  const beforeText = beforeConversation?.announcement ?? null

  if (parsedPublishAt !== undefined && parsedPublishAt.getTime() > now.getTime()) {
    const scheduled = await deps.announcements.create({
      conversationId: input.conversationId,
      authorId: input.userId,
      content,
      status: 'scheduled',
      publishAt: parsedPublishAt,
      publishedAt: null,
      pinned
    })
    return {
      announcement: scheduled,
      conversationAnnouncement: beforeText,
      conversationChanged: false
    }
  }

  if (pinned) {
    await deps.announcements.unpinPublished(input.conversationId)
  }
  const created = await deps.announcements.create({
    conversationId: input.conversationId,
    authorId: input.userId,
    content,
    status: 'published',
    publishAt: parsedPublishAt ?? null,
    publishedAt: now,
    pinned
  })
  if (pinned) {
    await deps.groups.setAnnouncement(input.conversationId, content)
  }

  const afterConversation = await deps.conversations.findById(input.conversationId)
  const afterText = afterConversation?.announcement ?? null
  return {
    announcement: created,
    conversationAnnouncement: afterText,
    conversationChanged: afterText !== beforeText
  }
}

/**
 * 更新群公告（正文 / 定时时间 / 置顶 / 取消）。
 *
 * 先完成全部参数校验并算出最终状态，再落一次 `update`，
 * 保证正文变化与 `clearReads` 在同一次调用内完成，且校验失败不会留下半截修改。
 * 最后按最终状态同步 `Conversation.announcement`，用前后文本比较给出 `conversationChanged`。
 */
export async function updateAnnouncement(
  deps: AnnouncementDeps,
  input: UpdateAnnouncementInput
): Promise<AnnouncementMutationResult> {
  await assertCanManage(deps, input.conversationId, input.userId)

  const existing = await deps.announcements.findById(input.announcementId)
  if (existing === null || existing.conversationId !== input.conversationId) {
    throw new ChatError(ANNOUNCEMENT_NOT_FOUND, 404)
  }

  const now = input.now ?? new Date()
  const beforeConversation = await deps.conversations.findById(input.conversationId)
  const beforeText = beforeConversation?.announcement ?? null
  const pinnedBefore = await deps.announcements.findPinnedPublished(input.conversationId)
  const wasCurrentPinned = pinnedBefore?.id === existing.id

  let finalStatus = existing.status
  let finalPinned = existing.pinned
  let finalContent = existing.content
  let clearReads = false
  let cancelRequested = false
  let publishNow = false

  if (input.cancel === true) {
    if (existing.status !== 'scheduled') {
      throw new ChatError(CANCEL_REQUIRES_SCHEDULED, 400)
    }
    finalStatus = 'canceled'
    cancelRequested = true
  }

  let contentChanged = false
  if (input.content !== undefined) {
    const normalized = requireAnnouncementContent(input.content)
    if (normalized !== existing.content) {
      finalContent = normalized
      contentChanged = true
      // 只有已发布公告的正文变化才清空已读回执
      if (existing.status === 'published') {
        clearReads = true
      }
    }
  }

  let parsedPublishAt: Date | undefined
  if (input.publishAt !== undefined) {
    parsedPublishAt = parseScheduledAt(input.publishAt)
    if (existing.status === 'published') {
      throw new ChatError(PUBLISHED_CANNOT_RESCHEDULE, 400)
    }
  }

  if (parsedPublishAt !== undefined) {
    if (parsedPublishAt.getTime() > now.getTime()) {
      finalStatus = 'scheduled'
    } else {
      finalStatus = 'published'
      publishNow = true
    }
  }

  if (input.pinned !== undefined) {
    finalPinned = input.pinned
  }

  const patch: AnnouncementUpdateInput = {}
  if (cancelRequested) {
    patch.status = 'canceled'
  }
  if (contentChanged) {
    patch.content = finalContent
  }
  if (parsedPublishAt !== undefined) {
    patch.status = finalStatus
    patch.publishAt = parsedPublishAt
    patch.publishedAt = finalStatus === 'published' ? now : null
  }
  if (input.pinned !== undefined) {
    patch.pinned = input.pinned
  }
  if (clearReads) {
    patch.clearReads = true
  }

  // 会话公告联动：
  // - 发布/显式置顶且最终置顶 → 取消其它置顶并写入本公告正文；
  // - 当前置顶被显式取消置顶 → 更新后重查下一置顶（正常为 null）并同步；
  // - 编辑当前置顶已发布公告正文 → 同步新正文。
  const shouldPin =
    finalStatus === 'published' && finalPinned && (publishNow || input.pinned === true)
  const shouldUnpinCurrent =
    existing.status === 'published' && input.pinned === false && wasCurrentPinned
  const shouldSyncEditedContent =
    existing.status === 'published' &&
    contentChanged &&
    wasCurrentPinned &&
    finalPinned &&
    !shouldPin

  let announcement: AnnouncementRow = existing
  if (Object.keys(patch).length > 0) {
    const updated = await deps.announcements.update(input.announcementId, patch)
    if (updated === null) {
      throw new ChatError(ANNOUNCEMENT_NOT_FOUND, 404)
    }
    announcement = updated
  }

  let nextConversationText: string | null | undefined
  if (shouldPin) {
    await deps.announcements.unpinPublished(input.conversationId, announcement.id)
    nextConversationText = announcement.content
  } else if (shouldUnpinCurrent) {
    const nextPinned = await deps.announcements.findPinnedPublished(input.conversationId)
    nextConversationText = nextPinned?.content ?? null
  } else if (shouldSyncEditedContent) {
    nextConversationText = announcement.content
  }
  if (nextConversationText !== undefined) {
    await deps.groups.setAnnouncement(input.conversationId, nextConversationText)
  }

  const afterConversation = await deps.conversations.findById(input.conversationId)
  const afterText = afterConversation?.announcement ?? null
  return {
    announcement,
    conversationAnnouncement: afterText,
    conversationChanged: afterText !== beforeText
  }
}

/**
 * 确认已读：仅成员可操作，且只允许对已发布公告确认；重复确认幂等（保留首次已读时间）。
 * 返回本次调用的 `readAt`（规定返回 now）。
 */
export async function markAnnouncementRead(
  deps: AnnouncementDeps,
  input: {
    conversationId: string
    announcementId: string
    userId: string
    now?: Date
  }
): Promise<{ ok: true; readAt: Date }> {
  await assertMember(deps, input.conversationId, input.userId)

  const announcement = await deps.announcements.findById(input.announcementId)
  if (announcement === null || announcement.conversationId !== input.conversationId) {
    throw new ChatError(ANNOUNCEMENT_NOT_FOUND, 404)
  }
  if (announcement.status !== 'published') {
    throw new ChatError(READ_REQUIRES_PUBLISHED, 400)
  }

  const readAt = input.now ?? new Date()
  await deps.announcements.markRead(input.announcementId, input.userId, readAt)
  return { ok: true, readAt }
}

/**
 * 公告已读统计（仅 owner/admin 可查看）。
 * 已读用户只统计仍在群里的成员；已退群成员的旧回执不计入已读也不计入未读。
 */
export async function getAnnouncementReads(
  deps: AnnouncementDeps,
  input: { conversationId: string; announcementId: string; userId: string }
): Promise<AnnouncementReadStats> {
  const role = await deps.groups.roleOf(input.conversationId, input.userId)
  if (role === null) {
    throw new ChatError(GROUP_NOT_FOUND, 404)
  }
  if (role === 'member') {
    throw new ChatError(READS_ADMIN_ONLY, 403)
  }

  const announcement = await deps.announcements.findById(input.announcementId)
  if (announcement === null || announcement.conversationId !== input.conversationId) {
    throw new ChatError(ANNOUNCEMENT_NOT_FOUND, 404)
  }

  const [totalMembers, members, reads] = await Promise.all([
    deps.groups.countMembers(input.conversationId),
    deps.groups.listMembers(input.conversationId),
    deps.announcements.listReads(input.announcementId)
  ])

  const memberIds = new Set(members.map((member) => member.userId))
  const readUserIds: string[] = []
  const readSet = new Set<string>()
  for (const read of reads) {
    if (!memberIds.has(read.userId) || readSet.has(read.userId)) continue
    readSet.add(read.userId)
    readUserIds.push(read.userId)
  }
  const unreadUserIds = members
    .map((member) => member.userId)
    .filter((userId) => !readSet.has(userId))

  return {
    readCount: readUserIds.length,
    totalMembers,
    readUserIds,
    unreadUserIds
  }
}

/**
 * 发布到期的定时公告（由定时器或相关 GET 前调用）。
 * `markPublishedIfScheduled` 的条件更新保证并发/重复扫描时同一条只发布一次；
 * 置顶公告发布后取消旧置顶并同步 `Conversation.announcement`，再触发广播回调。
 * 回调失败只忽略异常，不中断后续到期公告的发布。
 */
export async function sweepScheduledAnnouncements(
  input: SweepScheduledAnnouncementsInput
): Promise<AnnouncementRow[]> {
  const { repos, hooks } = input
  const now = input.now ?? new Date()
  const due = await repos.announcements.listDueScheduled(now)
  const published: AnnouncementRow[] = []

  for (const candidate of due) {
    const row = await repos.announcements.markPublishedIfScheduled(candidate.id, now)
    if (row === null) continue
    published.push(row)
    if (!row.pinned) continue

    await repos.announcements.unpinPublished(row.conversationId, row.id)
    await repos.groups.setAnnouncement(row.conversationId, row.content)
    try {
      await hooks?.onConversationUpdated?.(row.conversationId, row.content)
    } catch {
      // 广播失败只影响推送，不能把已经发布的公告回滚或阻断其它公告
    }
  }

  return published
}
