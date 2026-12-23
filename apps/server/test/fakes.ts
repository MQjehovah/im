import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { AttachmentBindError } from '../src/repos/errors.ts'
import { lastMessageSummary } from '../src/repos/summary.ts'
import type {
  AnnouncementCreateInput,
  AnnouncementListInput,
  AnnouncementRepo,
  AnnouncementRow,
  AnnouncementUpdateInput,
  AppCreateInput,
  AppRepo,
  AppRow,
  AppUpdateInput,
  AppendMessageInput,
  AppendMessageResult,
  AppendMessageWithAttachmentInput,
  AppendMessageWithAttachmentResult,
  AttachmentRepo,
  AttachmentRow,
  AttachmentWithMessageRow,
  AuditAppendInput,
  AuditLogRow,
  AuditQueryInput,
  AuditRepo,
  BotCreateInput,
  BotRepo,
  BotRow,
  BotUpdateInput,
  CalendarEventCreateInput,
  CalendarEventPatch,
  CalendarEventRow,
  CalendarRepo,
  CallCreateInput,
  CallParticipantRole,
  CallParticipantRow,
  CallRepo,
  CallRow,
  CallStatusPatch,
  ConversationMemberRow,
  ConversationPrefsPatch,
  ConversationPrefsRow,
  ConversationRepo,
  ConversationRow,
  ConversationStatus,
  ConversationType,
  ConversationWithUnread,
  DailyBriefRepo,
  DailyBriefRow,
  DailyBriefSaveInput,
  DraftRepo,
  DraftRow,
  DriveItemCreateInput,
  DriveItemPatch,
  DriveItemRow,
  DriveRepo,
  FavoriteCreateInput,
  FavoriteListInput,
  FavoriteRepo,
  FavoriteRow,
  GroupMemberRow,
  GroupRepo,
  GroupRole,
  GroupTodoCreateInput,
  GroupTodoRepo,
  GroupTodoRow,
  MessageEditInput,
  MessageRepo,
  MessageRow,
  MessageSearchInput,
  MessageSearchRow,
  NotificationSettingPatch,
  NotificationSettingRepo,
  NotificationSettingRow,
  PresenceRepo,
  PresenceRow,
  PresenceUpsertInput,
  ReactionRepo,
  ReactionSummary,
  UploadRepo,
  UploadRow,
  Repos,
  SearchOptions,
  SessionRepo,
  SsoCredentialRepo,
  UpsertUserInput,
  UserRepo,
  UserRow
} from '../src/repos/types.ts'

/**
 * 内存版仓储，供不需要数据库的测试使用。
 * 与 `src/repos/prisma.ts` 实现同一套接口契约，语义保持一致；
 * 故意不 import `@prisma/client`，这样测试不依赖 prisma generate 或任何数据库连接。
 */

/** 与真实实现一致：Map 的键是 sha256(token) 的 hex，内存里也不留明文 token */
function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

/** 按「在职优先、再按姓名」排序，对齐 prisma 实现的 orderBy: [{ status: 'asc' }, { name: 'asc' }] */
function compareRows(a: UserRow, b: UserRow): number {
  if (a.status !== b.status) return a.status === 'active' ? -1 : 1
  return a.name.localeCompare(b.name)
}

interface FakeSession {
  userId: string
  expiresAt: Date
}

/** 会话在内存里的完整形状：对外只暴露 ConversationRow，directKey 留作幂等查找 */
interface FakeConversation {
  id: string
  type: ConversationType
  name: string
  /** 群公告；单聊与未设置时为 null */
  announcement: string | null
  lastSeq: number
  status: ConversationStatus
  createdAt: Date
  directKey: string | null
}

/** 内部多存一个 clientMsgId，用来实现与数据库唯一约束等价的去重 */
interface FakeMessage extends MessageRow {
  clientMsgId: string
}

function toConversationRow(row: FakeConversation): ConversationRow {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    announcement: row.announcement,
    lastSeq: row.lastSeq,
    status: row.status,
    createdAt: row.createdAt
  }
}

/** 未知角色按 member 处理，与 Prisma 实现的收窄口径一致 */
function toGroupRole(value: string): GroupRole {
  if (value === 'owner' || value === 'admin') return value
  return 'member'
}

function memberKey(conversationId: string, userId: string): string {
  return `${conversationId}:${userId}`
}

/** 通知偏好默认值：与 Prisma 模型默认值、接口默认响应保持一致 */
const NOTIFICATION_SETTING_DEFAULTS = {
  desktopEnabled: true,
  soundEnabled: true,
  mentionOnly: false,
  previewEnabled: true,
  dndEnabled: false,
  dndStart: '22:00',
  dndEnd: '08:00',
  dndAllowMentions: true
} as const

/** 创建内存仓储；每次调用得到一份完全独立的数据 */
export function createFakeRepos(): Repos {
  // key 是 ssoSub，逐字作为键，不做任何规范化
  const userRows = new Map<string, UserRow>()
  const sessionRows = new Map<string, FakeSession>()
  const conversationRows = new Map<string, FakeConversation>()
  const memberRows = new Map<string, ConversationMemberRow>()
  // 会话偏好与成员行同 key（conversationId:userId）；没有条目时视作三个字段全 null
  const prefsRows = new Map<string, ConversationPrefsRow>()
  // 按插入顺序保存，list 时按 seq 排序，不依赖插入顺序
  const messageRows: FakeMessage[] = []
  // 消息表情回应：按插入顺序，聚合时按首次回应时间稳定排序
  const reactionRows: Array<{
    messageId: string
    userId: string
    emoji: string
    order: number
  }> = []
  let reactionOrder = 0
  // 收藏快照：独立于 messageRows，原消息被撤回/删除也不影响已收藏的内容
  const favoriteRows: FavoriteRow[] = []
  // 群待办：删除即真的删除（与消息的撤回语义不同）
  const todoRows: GroupTodoRow[] = []
  // 草稿：key 是 `${userId}:${conversationId}`，空串草稿不落库
  const draftRows = new Map<string, DraftRow>()
  // 通知偏好：userId -> 行；没有条目时视作未设置过
  const notificationSettingRows = new Map<string, NotificationSettingRow>()
  // 在线状态与自定义状态：userId -> 行；没有条目时视作默认 online 且无自定义状态
  const presenceRows = new Map<string, PresenceRow>()
  // 机器人：userId 唯一，enabled=false 表示软删
  const botRows = new Map<string, BotRow>()
  // 流程入口应用：id -> 行；keyHash 也要求唯一（与数据库唯一索引等价）
  const appRows = new Map<string, AppRow>()
  // 个人日程：id -> 行
  const calendarRows = new Map<string, CalendarEventRow>()
  // 个人云盘：id -> 行
  const driveRows = new Map<string, DriveItemRow>()
  // SSO 刷新令牌托管：userId -> 密文
  const ssoCredentialRows = new Map<string, string>()
  // AI 每日工作台缓存：`${userId}:${briefDate}` -> 行
  const dailyBriefRows = new Map<string, DailyBriefRow>()
  // 通话/会议：id -> 行
  const callRows = new Map<string, CallRow>()
  // 参与者：`${callId}:${userId}` -> 行
  const callParticipantRows = new Map<string, CallParticipantRow>()
  // 群公告：id -> 行
  const announcementRows = new Map<string, AnnouncementRow>()
  // 公告已读回执：`${announcementId}:${userId}` -> 行
  const announcementReadRows = new Map<
    string,
    { announcementId: string; userId: string; readAt: Date }
  >()

  const users: UserRepo = {
    async upsertBySsoSub(input: UpsertUserInput): Promise<UserRow> {
      const existing = userRows.get(input.ssoSub)
      const row: UserRow = {
        // 新建时才分配 id；重复同步保留原 id，避免引用该用户的会话失效
        id: existing?.id ?? randomUUID(),
        ssoSub: input.ssoSub,
        name: input.name,
        dept: input.dept,
        status: input.status,
        // 目录同步不传 type：保留已有的 bot 标记，绝不误改回 human
        type: input.type ?? existing?.type ?? 'human',
        isAdmin: input.isAdmin,
        syncedAt: new Date()
      }
      userRows.set(input.ssoSub, row)
      // 返回副本，避免调用方改动仓储内部状态
      return { ...row }
    },

    async findBySsoSub(ssoSub: string): Promise<UserRow | null> {
      const row = userRows.get(ssoSub)
      return row ? { ...row } : null
    },

    async findById(id: string): Promise<UserRow | null> {
      for (const row of userRows.values()) {
        if (row.id === id) return { ...row }
      }
      return null
    },

    async findByIds(ids: string[]): Promise<Map<string, UserRow>> {
      // 与 Prisma 同语义：缺失的 id 不出现在 Map 里，重复 id 只返回一次
      const wanted = new Set(ids)
      const result = new Map<string, UserRow>()
      for (const row of userRows.values()) {
        if (wanted.has(row.id)) result.set(row.id, { ...row })
      }
      return result
    },

    async search(q: string, limit: number, options: SearchOptions = {}): Promise<UserRow[]> {
      // 与 prisma 实现同语义：大小写不敏感的子串匹配（真实实现走 mode: 'insensitive'）。
      // 这里只在比较时 toLowerCase，存储值仍是逐字原值（工号可能带前导空格）。
      // status 口径同样与 prisma 一致：缺省只返回在职用户，否则两个实现会悄悄漂移。
      const needle = q.toLowerCase()
      const hit = [...userRows.values()].filter((row) => {
        if (options.includeInactive !== true && row.status !== 'active') return false
        return (
          needle === '' ||
          row.name.toLowerCase().includes(needle) ||
          row.ssoSub.toLowerCase().includes(needle)
        )
      })
      return hit
        .sort(compareRows)
        .slice(0, limit)
        .map((row) => ({ ...row }))
    },

    async listDepartments(): Promise<Array<{ dept: string; count: number }>> {
      const counts = new Map<string, number>()
      for (const row of userRows.values()) {
        if (row.status !== 'active') continue
        counts.set(row.dept, (counts.get(row.dept) ?? 0) + 1)
      }
      return [...counts.entries()].map(([dept, count]) => ({ dept, count }))
    },

    async markInactiveExcept(activeSsoSubs: string[]): Promise<number> {
      const keep = new Set(activeSsoSubs)
      let affected = 0
      for (const row of userRows.values()) {
        if (row.status === 'active' && !keep.has(row.ssoSub)) {
          row.status = 'inactive'
          affected += 1
        }
      }
      return affected
    },

    async updateStatus(id: string, status): Promise<void> {
      for (const row of userRows.values()) {
        if (row.id === id) row.status = status
      }
    },

    async count(): Promise<number> {
      return userRows.size
    },

    async countActive(): Promise<number> {
      let active = 0
      for (const row of userRows.values()) {
        if (row.status === 'active') active += 1
      }
      return active
    },

    async latestSyncedAt(): Promise<Date | null> {
      let latest: Date | null = null
      for (const row of userRows.values()) {
        if (latest === null || row.syncedAt.getTime() > latest.getTime()) latest = row.syncedAt
      }
      // 返回副本，避免调用方改动仓储内部状态
      return latest === null ? null : new Date(latest.getTime())
    }
  }

  const sessions: SessionRepo = {
    async create(userId: string, ttlMs: number): Promise<string> {
      // 32 字节随机数，base64url 后约 43 字符，足够抗猜测
      const token = randomBytes(32).toString('base64url')
      sessionRows.set(hashToken(token), { userId, expiresAt: new Date(Date.now() + ttlMs) })
      return token
    },

    async find(token: string): Promise<{ userId: string; expiresAt: Date } | null> {
      const row = sessionRows.get(hashToken(token))
      if (!row) return null
      // 过期判断：expiresAt <= now 即视为无效；真实实现同样在读取时过滤
      if (row.expiresAt.getTime() <= Date.now()) return null
      return { userId: row.userId, expiresAt: row.expiresAt }
    },

    async delete(token: string): Promise<void> {
      sessionRows.delete(hashToken(token))
    },

    async deleteForUser(userId: string): Promise<void> {
      for (const [key, row] of sessionRows.entries()) {
        if (row.userId === userId) sessionRows.delete(key)
      }
    },

    async deleteExpired(now: Date): Promise<number> {
      let removed = 0
      for (const [key, row] of sessionRows.entries()) {
        if (row.expiresAt.getTime() <= now.getTime()) {
          sessionRows.delete(key)
          removed += 1
        }
      }
      return removed
    }
  }

  const conversations: ConversationRepo = {
    async createDirect(a: string, b: string): Promise<ConversationRow> {
      // 与 Prisma 实现一致：两个 userId 排序后拼接，顺序不影响唯一性
      const directKey = [a, b].sort().join(':')
      for (const row of conversationRows.values()) {
        if (row.directKey === directKey) return toConversationRow(row)
      }

      const row: FakeConversation = {
        id: randomUUID(),
        type: 'direct',
        name: '',
        announcement: null,
        lastSeq: 0,
        status: 'active',
        createdAt: new Date(),
        directKey
      }
      conversationRows.set(row.id, row)
      for (const userId of [a, b]) {
        memberRows.set(memberKey(row.id, userId), {
          conversationId: row.id,
          userId,
          role: 'member',
          joinedSeq: 0,
          lastReadSeq: 0
        })
      }
      return toConversationRow(row)
    },

    async findById(id: string): Promise<ConversationRow | null> {
      const row = conversationRows.get(id)
      return row ? toConversationRow(row) : null
    },

    async listForUser(userId: string): Promise<ConversationWithUnread[]> {
      const result: ConversationWithUnread[] = []
      for (const member of memberRows.values()) {
        if (member.userId !== userId) continue
        if ((member.hiddenAt ?? null) !== null) continue
        const row = conversationRows.get(member.conversationId)
        if (!row) continue
        const prefs = prefsRows.get(memberKey(member.conversationId, userId))

        // 最后一条消息：内存里扫一遍取 seq 最大的那条（等价于 DISTINCT ON (conversationId) seq DESC）
        let last: FakeMessage | null = null
        for (const message of messageRows) {
          if (message.conversationId !== row.id) continue
          if (last === null || message.seq > last.seq) last = message
        }

        // 单聊对方：同样只遍历一次成员表，不按会话逐个查
        let peer: ConversationMemberRow | null = null
        if (row.type === 'direct') {
          for (const other of memberRows.values()) {
            if (other.conversationId !== row.id || other.userId === userId) continue
            if (peer === null || other.lastReadSeq > peer.lastReadSeq) peer = other
          }
        }

        result.push({
          ...toConversationRow(row),
          lastReadSeq: member.lastReadSeq,
          // 已读位置理论不会超过 lastSeq，兜底取 0，避免出现负未读数
          unread: Math.max(0, row.lastSeq - member.lastReadSeq),
          lastMessage: last === null ? null : lastMessageSummary(last),
          peerId: peer?.userId ?? null,
          peerLastReadSeq: peer?.lastReadSeq ?? null,
          // 偏好只读当前用户这一份：同群另一个人的置顶/静音不会混进来
          pinnedAt: prefs?.pinnedAt ?? null,
          mutedUntil: prefs?.mutedUntil ?? null,
          markedAt: prefs?.markedAt ?? null
        })
      }
      // 与 Prisma 实现一致：按创建时间倒序
      return result.sort(
        (x, y) => y.createdAt.getTime() - x.createdAt.getTime() || x.id.localeCompare(y.id)
      )
    },

    async isMember(conversationId: string, userId: string): Promise<boolean> {
      return memberRows.has(memberKey(conversationId, userId))
    },

    async memberIds(conversationId: string): Promise<string[]> {
      const ids: string[] = []
      for (const member of memberRows.values()) {
        if (member.conversationId === conversationId) ids.push(member.userId)
      }
      return ids
    },

    async markRead(conversationId: string, userId: string, seq: number): Promise<number> {
      const member = memberRows.get(memberKey(conversationId, userId))
      if (!member) return 0
      // 只前进：旧 seq 不会把已读位置拉回去
      if (seq > member.lastReadSeq) member.lastReadSeq = seq
      return member.lastReadSeq
    },

    async hideForUser(conversationId: string, userId: string, now: Date): Promise<boolean> {
      const member = memberRows.get(memberKey(conversationId, userId))
      if (!member) return false
      const conversation = conversationRows.get(conversationId)
      member.hiddenAt = now
      member.lastReadSeq = Math.max(member.lastReadSeq, conversation?.lastSeq ?? 0)
      const key = memberKey(conversationId, userId)
      const prefs = prefsRows.get(key) ?? {
        conversationId,
        userId,
        pinnedAt: null,
        mutedUntil: null,
        markedAt: null
      }
      prefsRows.set(key, { ...prefs, pinnedAt: null, markedAt: null })
      return true
    },

    async unhideForUser(conversationId: string, userId: string): Promise<void> {
      const member = memberRows.get(memberKey(conversationId, userId))
      if (member) member.hiddenAt = null
    },

    async prefs(conversationId: string, userId: string): Promise<ConversationPrefsRow | null> {
      if (!memberRows.has(memberKey(conversationId, userId))) return null
      return (
        prefsRows.get(memberKey(conversationId, userId)) ?? {
          conversationId,
          userId,
          pinnedAt: null,
          mutedUntil: null,
          markedAt: null
        }
      )
    },

    async setPrefs(
      conversationId: string,
      userId: string,
      patch: ConversationPrefsPatch
    ): Promise<ConversationPrefsRow | null> {
      if (!memberRows.has(memberKey(conversationId, userId))) return null
      const current = prefsRows.get(memberKey(conversationId, userId)) ?? {
        conversationId,
        userId,
        pinnedAt: null,
        mutedUntil: null,
        markedAt: null
      }
      // undefined = 不改：与 Prisma updateMany 的部分更新同语义
      const next: ConversationPrefsRow = {
        ...current,
        ...(patch.pinnedAt !== undefined ? { pinnedAt: patch.pinnedAt } : {}),
        ...(patch.mutedUntil !== undefined ? { mutedUntil: patch.mutedUntil } : {}),
        ...(patch.markedAt !== undefined ? { markedAt: patch.markedAt } : {})
      }
      prefsRows.set(memberKey(conversationId, userId), next)
      return next
    },

    async clearMarkedAt(conversationId: string, userId?: string): Promise<void> {
      for (const [key, row] of prefsRows.entries()) {
        if (row.conversationId !== conversationId) continue
        if (userId !== undefined && row.userId !== userId) continue
        prefsRows.set(key, { ...row, markedAt: null })
      }
    }
  }

  // 群操作全部同步完成（函数体内没有 await），在单线程里天然是原子的，
  // 与 Prisma 的 $transaction 同语义：要么全成功，要么不改动任何一行。
  const groups: GroupRepo = {
    async createGroup(input): Promise<ConversationRow> {
      const row: FakeConversation = {
        id: randomUUID(),
        type: 'group',
        name: input.name,
        announcement: null,
        lastSeq: 0,
        status: 'active',
        createdAt: new Date(),
        directKey: null
      }
      conversationRows.set(row.id, row)
      // owner 由 createGroup 显式写入，memberIds 去重并排除 owner 自己
      const memberIds = [...new Set(input.memberIds)].filter((id) => id !== input.ownerId)
      memberRows.set(memberKey(row.id, input.ownerId), {
        conversationId: row.id,
        userId: input.ownerId,
        role: 'owner',
        joinedSeq: 0,
        lastReadSeq: 0
      })
      for (const userId of memberIds) {
        memberRows.set(memberKey(row.id, userId), {
          conversationId: row.id,
          userId,
          role: 'member',
          joinedSeq: 0,
          lastReadSeq: 0
        })
      }
      return toConversationRow(row)
    },

    async addMembers(
      conversationId: string,
      userIds: string[]
    ): Promise<{ added: number; skipped: number }> {
      const conversation = conversationRows.get(conversationId)
      if (!conversation) throw new Error('会话不存在')

      const unique = [...new Set(userIds)]
      let added = 0
      let skipped = 0
      for (const userId of unique) {
        if (memberRows.has(memberKey(conversationId, userId))) {
          skipped += 1
          continue
        }
        memberRows.set(memberKey(conversationId, userId), {
          conversationId,
          userId,
          role: 'member',
          // 入群时的当前 lastSeq：已有 7 条消息就是 7，不是 0
          joinedSeq: conversation.lastSeq,
          lastReadSeq: 0
        })
        added += 1
      }
      return { added, skipped }
    },

    async removeMember(conversationId: string, userId: string): Promise<boolean> {
      const key = memberKey(conversationId, userId)
      // 偏好与成员行是一行（Prisma 里删行即删偏好），内存里同样一起清掉
      prefsRows.delete(key)
      return memberRows.delete(key)
    },

    async renameGroup(conversationId: string, name: string): Promise<void> {
      const conversation = conversationRows.get(conversationId)
      if (!conversation) throw new Error('会话不存在')
      conversation.name = name
    },

    async setAnnouncement(
      conversationId: string,
      announcement: string | null
    ): Promise<void> {
      const conversation = conversationRows.get(conversationId)
      // 与 Prisma 的 updateMany 同语义：会话不存在时静默返回
      if (conversation !== undefined) conversation.announcement = announcement
    },

    async listMembers(conversationId: string): Promise<GroupMemberRow[]> {
      const rows: GroupMemberRow[] = []
      for (const member of memberRows.values()) {
        if (member.conversationId !== conversationId) continue
        rows.push({
          userId: member.userId,
          role: toGroupRole(member.role),
          joinedSeq: member.joinedSeq,
          lastReadSeq: member.lastReadSeq
        })
      }
      // 与 Prisma 的 orderBy 一致：先按入群先后，再按 userId
      return rows.sort(
        (x, y) => x.joinedSeq - y.joinedSeq || x.userId.localeCompare(y.userId)
      )
    },

    async roleOf(conversationId: string, userId: string): Promise<GroupRole | null> {
      const member = memberRows.get(memberKey(conversationId, userId))
      return member ? toGroupRole(member.role) : null
    },

    async countMembers(conversationId: string): Promise<number> {
      let count = 0
      for (const member of memberRows.values()) {
        if (member.conversationId === conversationId) count += 1
      }
      return count
    },

    async transferOwner(conversationId: string, toUserId: string): Promise<void> {
      const target = memberRows.get(memberKey(conversationId, toUserId))
      // 目标不在群里：整体放弃，旧 owner 必须保持 owner（与 Prisma 事务回滚一致）
      if (!target) throw new Error('成员不存在')

      for (const member of memberRows.values()) {
        if (member.conversationId === conversationId && member.role === 'owner') {
          member.role = 'admin'
        }
      }
      target.role = 'owner'
    },

    async deactivate(conversationId: string): Promise<void> {
      const conversation = conversationRows.get(conversationId)
      // 会话不存在时静默返回：业务层已保证只有成员才能走到这里，重复标记也无害
      if (conversation !== undefined) conversation.status = 'inactive'
    }
  }

  const announcements: AnnouncementRepo = {
    async create(input: AnnouncementCreateInput): Promise<AnnouncementRow> {
      const now = new Date()
      const row: AnnouncementRow = {
        id: input.id ?? randomUUID(),
        conversationId: input.conversationId,
        authorId: input.authorId,
        content: input.content,
        status: input.status,
        publishAt: input.publishAt,
        publishedAt: input.publishedAt,
        pinned: input.pinned,
        // 创建时间由仓储生成，与 Prisma 的 @default(now()) 同语义
        createdAt: now,
        updatedAt: now
      }
      announcementRows.set(row.id, row)
      return { ...row }
    },

    async findById(id: string): Promise<AnnouncementRow | null> {
      const row = announcementRows.get(id)
      return row === undefined ? null : { ...row }
    },

    async findPinnedPublished(conversationId: string): Promise<AnnouncementRow | null> {
      const hit = [...announcementRows.values()]
        .filter(
          (row) =>
            row.conversationId === conversationId && row.status === 'published' && row.pinned
        )
        .sort(
          (x, y) => y.createdAt.getTime() - x.createdAt.getTime() || y.id.localeCompare(x.id)
        )[0]
      return hit === undefined ? null : { ...hit }
    },

    async update(id: string, patch: AnnouncementUpdateInput): Promise<AnnouncementRow | null> {
      const row = announcementRows.get(id)
      if (row === undefined) return null
      // 与 Prisma 事务同语义：清空已读与更新在同一步内完成，内存实现同步执行天然原子
      if (patch.clearReads === true) {
        for (const [key, read] of announcementReadRows.entries()) {
          if (read.announcementId === id) announcementReadRows.delete(key)
        }
      }
      if (patch.content !== undefined) row.content = patch.content
      if (patch.status !== undefined) row.status = patch.status
      if (patch.publishAt !== undefined) row.publishAt = patch.publishAt
      if (patch.publishedAt !== undefined) row.publishedAt = patch.publishedAt
      if (patch.pinned !== undefined) row.pinned = patch.pinned
      row.updatedAt = new Date()
      return { ...row }
    },

    async listForConversation(input: AnnouncementListInput): Promise<AnnouncementRow[]> {
      return [...announcementRows.values()]
        .filter((row) => row.conversationId === input.conversationId)
        .filter((row) => input.includeScheduled || row.status === 'published')
        .filter((row) => {
          if (input.before === undefined) return true
          // keyset：严格早于 (createdAt, id)
          const sameMs = row.createdAt.getTime() === input.before.createdAt.getTime()
          return sameMs
            ? row.id < input.before.id
            : row.createdAt.getTime() < input.before.createdAt.getTime()
        })
        .sort(
          (x, y) => y.createdAt.getTime() - x.createdAt.getTime() || y.id.localeCompare(x.id)
        )
        .slice(0, Math.max(1, Math.floor(input.limit)))
        .map((row) => ({ ...row }))
    },

    async unpinPublished(conversationId: string, exceptId?: string): Promise<void> {
      for (const row of announcementRows.values()) {
        if (row.conversationId !== conversationId) continue
        if (row.status !== 'published' || !row.pinned) continue
        if (exceptId !== undefined && row.id === exceptId) continue
        row.pinned = false
        row.updatedAt = new Date()
      }
    },

    async listDueScheduled(now: Date): Promise<AnnouncementRow[]> {
      return [...announcementRows.values()]
        .filter(
          (row) =>
            row.status === 'scheduled' &&
            row.publishAt !== null &&
            row.publishAt.getTime() <= now.getTime()
        )
        .sort(
          (x, y) =>
            (x.publishAt?.getTime() ?? 0) - (y.publishAt?.getTime() ?? 0) ||
            x.createdAt.getTime() - y.createdAt.getTime() ||
            x.id.localeCompare(y.id)
        )
        .map((row) => ({ ...row }))
    },

    async markPublishedIfScheduled(id: string, now: Date): Promise<AnnouncementRow | null> {
      const row = announcementRows.get(id)
      if (row === undefined || row.status !== 'scheduled') return null
      row.status = 'published'
      row.publishedAt = now
      row.updatedAt = new Date()
      return { ...row }
    },

    async markRead(announcementId: string, userId: string, at: Date): Promise<void> {
      const key = `${announcementId}:${userId}`
      // 幂等：已存在时不覆盖首次 readAt
      if (announcementReadRows.has(key)) return
      announcementReadRows.set(key, { announcementId, userId, readAt: at })
    },

    async listReads(announcementId: string): Promise<Array<{ userId: string; readAt: Date }>> {
      return [...announcementReadRows.values()]
        .filter((row) => row.announcementId === announcementId)
        .sort(
          (x, y) => x.readAt.getTime() - y.readAt.getTime() || x.userId.localeCompare(y.userId)
        )
        .map((row) => ({ userId: row.userId, readAt: row.readAt }))
    },

    async listReadAnnouncementIds(
      userId: string,
      announcementIds: string[]
    ): Promise<Set<string>> {
      const wanted = new Set(announcementIds)
      if (wanted.size === 0) return new Set()
      const found = new Set<string>()
      for (const row of announcementReadRows.values()) {
        if (row.userId === userId && wanted.has(row.announcementId)) found.add(row.announcementId)
      }
      return found
    }
  }

  // 附件：id -> 行。objectKey 不唯一：转发副本与原始附件共享同一个存储对象
  const attachmentRows = new Map<string, AttachmentRow>()
  let attachmentQueue: Promise<void> = Promise.resolve()
  function enqueueAttachment<T>(task: () => T | Promise<T>): Promise<T> {
    // 与消息 append 同理：内存实现用 Promise 链串行化，保证并发也能稳定判定「谁先绑」
    const run = attachmentQueue.then(task, task)
    attachmentQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  const attachments: AttachmentRepo = {
    async create(input): Promise<AttachmentRow> {
      return enqueueAttachment(() => {
        // 不检查 objectKey 重复：转发附件会新建一条行共享同一个存储对象
        const row: AttachmentRow = {
          ...input,
          id: randomUUID(),
          createdAt: new Date()
        }
        attachmentRows.set(row.id, row)
        return { ...row }
      })
    },

    async findById(id: string): Promise<AttachmentRow | null> {
      const row = attachmentRows.get(id)
      return row ? { ...row } : null
    },

    async attachToMessage(
      ids: string[],
      messageId: string,
      uploaderId: string
    ): Promise<number> {
      return enqueueAttachment(() => {
        let affected = 0
        for (const id of new Set(ids)) {
          const row = attachmentRows.get(id)
          // 与服务端 Prisma updateMany 同条件：本人 + 尚未绑定
          if (!row || row.uploaderId !== uploaderId || row.messageId !== null) continue
          row.messageId = messageId
          affected += 1
        }
        return affected
      })
    },

    async listByMessage(messageId: string): Promise<AttachmentRow[]> {
      return [...attachmentRows.values()]
        .filter((row) => row.messageId === messageId)
        .sort(
          (x, y) => x.createdAt.getTime() - y.createdAt.getTime() || x.id.localeCompare(y.id)
        )
        .map((row) => ({ ...row }))
    },

    async listByMessageIds(messageIds: string[]): Promise<Map<string, AttachmentRow[]>> {
      const grouped = new Map<string, AttachmentRow[]>()
      const wanted = new Set(messageIds)
      if (wanted.size === 0) return grouped

      const rows = [...attachmentRows.values()]
        .filter((row) => row.messageId !== null && wanted.has(row.messageId))
        .sort(
          (x, y) => x.createdAt.getTime() - y.createdAt.getTime() || x.id.localeCompare(y.id)
        )
      for (const row of rows) {
        // filter 已排除 null，这里只是让类型收窄
        if (row.messageId === null) continue
        const list = grouped.get(row.messageId)
        if (list === undefined) {
          grouped.set(row.messageId, [{ ...row }])
        } else {
          list.push({ ...row })
        }
      }
      return grouped
    },

    async listByConversation(input): Promise<AttachmentWithMessageRow[]> {
      const wanted = [...attachmentRows.values()]
        .filter((row) => row.messageId !== null)
        .filter((row) => input.kind === undefined || row.kind === input.kind)
        .filter((row) => {
          const message = messageRows.find((item) => item.id === row.messageId)
          // 已撤回的消息整条排除：撤回后附件不能再出现在群文件里
          return (
            message !== undefined &&
            message.conversationId === input.conversationId &&
            message.revokedAt === null
          )
        })
        .filter((row) => {
          if (input.before === undefined) return true
          // keyset：严格早于 (createdAt, id)
          const sameMs = row.createdAt.getTime() === input.before.createdAt.getTime()
          return sameMs
            ? row.id < input.before.id
            : row.createdAt.getTime() < input.before.createdAt.getTime()
        })
        .sort(
          (x, y) => y.createdAt.getTime() - x.createdAt.getTime() || y.id.localeCompare(x.id)
        )
        .slice(0, Math.max(1, input.limit))

      return wanted.flatMap((row) =>
        row.messageId === null
          ? []
          : [{ attachment: { ...row }, messageId: row.messageId }]
      )
    },

    async listOlderThanUnbound(cutoff: Date): Promise<AttachmentRow[]> {
      return [...attachmentRows.values()]
        .filter((row) => row.messageId === null && row.createdAt.getTime() < cutoff.getTime())
        .sort(
          (x, y) => x.createdAt.getTime() - y.createdAt.getTime() || x.id.localeCompare(y.id)
        )
        .map((row) => ({ ...row }))
    },

    async countByObjectKey(objectKey: string, excludeId: string): Promise<number> {
      // 与 Prisma 同口径：数「除自己之外」所有同 key 的行，绑定/未绑定都算引用
      let count = 0
      for (const row of attachmentRows.values()) {
        if (row.objectKey === objectKey && row.id !== excludeId) count += 1
      }
      return count
    },

    async deleteUnbound(id: string): Promise<boolean> {
      return enqueueAttachment(() => {
        const row = attachmentRows.get(id)
        if (!row || row.messageId !== null) return false
        attachmentRows.delete(id)
        return true
      })
    }
  }

  const uploadRows = new Map<string, UploadRow>()
  const uploads: UploadRepo = {
    async create(input): Promise<UploadRow> {
      const row: UploadRow = {
        ...input,
        status: 'pending',
        attachmentId: null,
        createdAt: new Date()
      }
      uploadRows.set(row.id, row)
      return { ...row }
    },
    async findById(id: string): Promise<UploadRow | null> {
      const row = uploadRows.get(id)
      return row === undefined ? null : { ...row }
    },
    async updateStatus(id, patch): Promise<UploadRow | null> {
      const row = uploadRows.get(id)
      if (row === undefined) return null
      row.status = patch.status
      if (patch.attachmentId !== undefined) row.attachmentId = patch.attachmentId
      return { ...row }
    },
    async claimForCompletion(id: string): Promise<UploadRow | null> {
      const row = uploadRows.get(id)
      if (row === undefined || row.status !== 'pending') return null
      row.status = 'completing'
      return { ...row }
    },
    async pendingUsage(uploaderId: string): Promise<{ count: number; bytes: number }> {
      const now = Date.now()
      let count = 0
      let bytes = 0
      for (const row of uploadRows.values()) {
        if (
          row.uploaderId === uploaderId &&
          row.status === 'pending' &&
          row.expiresAt.getTime() > now
        ) {
          count += 1
          bytes += row.size
        }
      }
      return { count, bytes }
    },
    async listExpiredPending(now: Date): Promise<UploadRow[]> {
      return [...uploadRows.values()]
        .filter(
          (row) =>
            (row.status === 'pending' || row.status === 'completing') &&
            row.expiresAt.getTime() < now.getTime()
        )
        .map((row) => ({ ...row }))
    },
    async listFinishedBefore(cutoff: Date): Promise<UploadRow[]> {
      return [...uploadRows.values()]
        .filter(
          (row) =>
            (row.status === 'completed' || row.status === 'aborted') &&
            row.expiresAt.getTime() < cutoff.getTime()
        )
        .map((row) => ({ ...row }))
    },
    async deleteById(id: string): Promise<void> {
      uploadRows.delete(id)
    }
  }

  const reactions: ReactionRepo = {
    async add(input): Promise<void> {
      const existing = reactionRows.find(
        (row) =>
          row.messageId === input.messageId &&
          row.userId === input.userId &&
          row.emoji === input.emoji
      )
      if (existing !== undefined) return
      reactionOrder += 1
      reactionRows.push({
        messageId: input.messageId,
        userId: input.userId,
        emoji: input.emoji,
        order: reactionOrder
      })
    },

    async remove(input): Promise<void> {
      for (let index = reactionRows.length - 1; index >= 0; index -= 1) {
        const row = reactionRows[index]
        if (
          row !== undefined &&
          row.messageId === input.messageId &&
          row.userId === input.userId &&
          row.emoji === input.emoji
        ) {
          reactionRows.splice(index, 1)
        }
      }
    },

    async listByMessageIds(messageIds: string[]): Promise<Map<string, ReactionSummary[]>> {
      const grouped = new Map<string, ReactionSummary[]>()
      const wanted = new Set(messageIds)
      if (wanted.size === 0) return grouped
      const sorted = reactionRows
        .filter((row) => wanted.has(row.messageId))
        .sort((x, y) => x.order - y.order)
      for (const row of sorted) {
        const list = grouped.get(row.messageId) ?? []
        let group = list.find((item) => item.emoji === row.emoji)
        if (group === undefined) {
          group = { emoji: row.emoji, userIds: [] }
          list.push(group)
          grouped.set(row.messageId, list)
        }
        if (!group.userIds.includes(row.userId)) group.userIds.push(row.userId)
      }
      return grouped
    }
  }

  /** 幂等重发时读已有消息的附件：优先这次带上来的 id，否则取最早绑定的一条（只读，不重绑） */
  function findBoundAttachment(
    messageId: string,
    attachmentId: string | undefined
  ): AttachmentRow | null {
    const rows = [...attachmentRows.values()]
      .filter((row) => row.messageId === messageId)
      .sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime() || x.id.localeCompare(y.id))
    const preferred =
      attachmentId === undefined ? undefined : rows.find((row) => row.id === attachmentId)
    const chosen = preferred ?? rows[0]
    return chosen === undefined ? null : { ...chosen }
  }

  // append 串行队列：内存实现没有数据库行锁，用一条 Promise 链模拟  // 「同一事务里取号再写入」，保证并发调用也不会拿到重复 seq。
  let appendQueue: Promise<void> = Promise.resolve()
  function enqueueAppend<T>(task: () => T | Promise<T>): Promise<T> {
    // 前一个任务失败也要继续排队，否则后续 append 永远挂住
    const run = appendQueue.then(task, task)
    appendQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  const messages: MessageRepo = {
    async append(input: AppendMessageInput): Promise<AppendMessageResult> {
      return enqueueAppend(() => {
        const conversation = conversationRows.get(input.conversationId)
        if (!conversation) throw new Error('会话不存在')

        // 与数据库唯一约束 (conversationId, senderId, clientMsgId) 等价
        const existing = messageRows.find(
          (row) =>
            row.conversationId === input.conversationId &&
            row.senderId === input.senderId &&
            row.clientMsgId === input.clientMsgId
        )
        if (existing) {
          const { clientMsgId: _clientMsgId, ...message } = existing
          return { message: { ...message }, duplicate: true }
        }

        // 先取号再写入，与 Prisma 实现的「自增 lastSeq → 插入消息」同序
        conversation.lastSeq += 1
        const row: FakeMessage = {
          id: randomUUID(),
          conversationId: input.conversationId,
          seq: conversation.lastSeq,
          senderId: input.senderId,
          clientMsgId: input.clientMsgId,
          type: input.type,
          content: input.content,
          createdAt: new Date(),
          editedAt: null,
          revokedAt: null
        }
        messageRows.push(row)
        for (const member of memberRows.values()) {
          if (member.conversationId === input.conversationId) member.hiddenAt = null
        }
        const { clientMsgId: _clientMsgId, ...message } = row
        return { message: { ...message }, duplicate: false }
      })
    },

    async appendWithAttachment(
      input: AppendMessageWithAttachmentInput
    ): Promise<AppendMessageWithAttachmentResult> {
      // 与 append 走同一条串行队列：内存实现没有数据库事务，
      // 把「取号 + 写消息 + 绑附件」放在一个不可中断的任务里，原子性天然成立
      return enqueueAppend(() => {
        const conversation = conversationRows.get(input.conversationId)
        if (!conversation) throw new Error('会话不存在')

        // 与数据库唯一约束 (conversationId, senderId, clientMsgId) 等价：
        // 命中即重发，只读出已有消息与其附件，绝不重新绑定
        const existing = messageRows.find(
          (row) =>
            row.conversationId === input.conversationId &&
            row.senderId === input.senderId &&
            row.clientMsgId === input.clientMsgId
        )
        if (existing) {
          const { clientMsgId: _clientMsgId, ...message } = existing
          return {
            message: { ...message },
            duplicate: true,
            attachment: findBoundAttachment(existing.id, input.attachmentId)
          }
        }

        // 先校验再写：校验失败时既不能消耗 seq，也不能留下消息行（等价于事务整笔回滚）
        let target: AttachmentRow | undefined
        if (input.attachmentId !== undefined) {
          const row = attachmentRows.get(input.attachmentId)
          if (row === undefined || row.uploaderId !== input.senderId || row.messageId !== null) {
            // 与 Prisma updateMany 影响行数不为 1 时的语义一致
            throw new AttachmentBindError(input.attachmentId)
          }
          target = row
        }

        // 先取号再写入，与 Prisma 实现的「自增 lastSeq → 插入消息 → 绑定附件」同序
        conversation.lastSeq += 1
        const row: FakeMessage = {
          id: randomUUID(),
          conversationId: input.conversationId,
          seq: conversation.lastSeq,
          senderId: input.senderId,
          clientMsgId: input.clientMsgId,
          type: input.type,
          content: input.content,
          createdAt: new Date(),
          editedAt: null,
          revokedAt: null
        }
        messageRows.push(row)

        // 绑定只改内存里这一行：与 updateMany 的「本人 + 未绑定」条件更新等价
        if (target !== undefined) target.messageId = row.id
        for (const member of memberRows.values()) {
          if (member.conversationId === input.conversationId) member.hiddenAt = null
        }

        const { clientMsgId: _clientMsgId, ...message } = row
        return {
          message: { ...message },
          duplicate: false,
          attachment: target === undefined ? null : { ...target }
        }
      })
    },

    async list(input: {
      conversationId: string
      beforeSeq?: number
      limit: number
    }): Promise<MessageRow[]> {
      const rows = messageRows
        .filter(
          (row) =>
            row.conversationId === input.conversationId &&
            (input.beforeSeq === undefined || row.seq < input.beforeSeq)
        )
        .sort((x, y) => x.seq - y.seq)
      // 取最近的 limit 条，仍按升序返回
      return rows.slice(Math.max(0, rows.length - input.limit)).map((row) => {
        const { clientMsgId: _clientMsgId, ...message } = row
        return { ...message }
      })
    },

    async listAfter(input: {
      conversationId: string
      afterSeq: number
      limit: number
    }): Promise<MessageRow[]> {
      // 与 Prisma 同语义：seq 严格大于 afterSeq，升序最多返回 limit 条
      return messageRows
        .filter(
          (row) => row.conversationId === input.conversationId && row.seq > input.afterSeq
        )
        .sort((x, y) => x.seq - y.seq)
        .slice(0, Math.max(0, Math.floor(input.limit)))
        .map((row) => {
          const { clientMsgId: _clientMsgId, ...message } = row
          return { ...message }
        })
    },

    async findLast(conversationId: string): Promise<MessageRow | null> {
      let last: FakeMessage | null = null
      for (const row of messageRows) {
        if (row.conversationId !== conversationId) continue
        if (!last || row.seq > last.seq) last = row
      }
      if (!last) return null
      const { clientMsgId: _clientMsgId, ...message } = last
      return { ...message }
    },

    async findById(id: string): Promise<MessageRow | null> {
      const row = messageRows.find((item) => item.id === id)
      if (!row) return null
      const { clientMsgId: _clientMsgId, ...message } = row
      return { ...message }
    },

    async findByIds(ids: string[]): Promise<MessageRow[]> {
      // 一次取齐、不做权限过滤：与 Prisma 实现同契约（调用方负责校验会话归属）
      const unique = new Set(ids)
      return messageRows
        .filter((row) => unique.has(row.id))
        .map((row) => {
          const { clientMsgId: _clientMsgId, ...message } = row
          return { ...message }
        })
    },

    async revoke(input: {
      messageId: string
      senderId: string
      now: Date
      windowMs: number
    }): Promise<MessageRow | null> {
      // 与 Prisma 的条件更新同语义：本人 + 未撤回 + 未超窗，任一不满足即返回 null。
      // 内存实现是同步的，不存在「检查与写入之间被抢」的窗口，天然等价于原子条件更新。
      const row = messageRows.find((item) => item.id === input.messageId)
      if (row === undefined) return null
      if (row.senderId !== input.senderId) return null
      if (row.revokedAt !== null) return null
      if (row.createdAt.getTime() < input.now.getTime() - input.windowMs) return null

      row.revokedAt = input.now
      const { clientMsgId: _clientMsgId, ...message } = row
      return { ...message }
    },

    async edit(input: MessageEditInput): Promise<MessageRow | null> {
      // 与 Prisma 的条件更新同语义：本人 + 文本消息 + 未撤回 + 未超窗，任一不满足即返回 null。
      // 内存实现同步完成检查与写入，不存在「检查后被撤回/超时」的竞争窗口。
      const row = messageRows.find((item) => item.id === input.messageId)
      if (row === undefined) return null
      if (row.senderId !== input.senderId) return null
      if (row.type !== 'text') return null
      if (row.revokedAt !== null) return null
      if (row.createdAt.getTime() < input.now.getTime() - input.windowMs) return null

      row.content = input.content
      row.editedAt = input.now
      const { clientMsgId: _clientMsgId, ...message } = row
      return { ...message }
    },

    async conversationIdsWithUnreadMention(input): Promise<Set<string>> {
      const found = new Set<string>()
      if (input.userId === '') return found
      const ranges = input.ranges.filter((range) => range.upToSeq > range.afterSeq)
      const mentionsUser = (content: unknown): boolean => {
        if (typeof content !== 'object' || content === null) return false
        const mentions = (content as { mentions?: unknown }).mentions
        return Array.isArray(mentions) && mentions.includes(input.userId)
      }

      for (const row of messageRows) {
        if (row.revokedAt !== null) continue
        if (!mentionsUser(row.content)) continue
        // 未读区间按会话匹配：同一会话取命中的那个区间即可
        const inUnread = ranges.some(
          (range) =>
            range.conversationId === row.conversationId &&
            row.seq > range.afterSeq &&
            row.seq <= range.upToSeq
        )
        if (inUnread) found.add(row.conversationId)
      }
      return found
    },

    async search(input: MessageSearchInput): Promise<MessageSearchRow[]> {
      // 与 Prisma 实现同口径：成员关系是唯一权限边界，撤回的消息不参与搜索，
      // 正文与附件文件名都按「大小写不敏感的子串」匹配（真实实现走 ILIKE）。
      const needle = input.q.toLowerCase()
      if (input.userId === '' || needle === '') return []

      const hits: MessageSearchRow[] = []
      for (const row of messageRows) {
        if (row.revokedAt !== null) continue
        // 非成员或已隐藏该会话的成员直接跳过：单聊里另一方的消息绝不能出现在这里
        const membership = memberRows.get(memberKey(row.conversationId, input.userId))
        if (!membership || (membership.hiddenAt ?? null) !== null) continue
        if (input.conversationId !== undefined && row.conversationId !== input.conversationId)
          continue
        if (input.senderId !== undefined && row.senderId !== input.senderId) continue
        // from/to 都是闭区间
        if (input.from !== undefined && row.createdAt.getTime() < input.from.getTime()) continue
        if (input.to !== undefined && row.createdAt.getTime() > input.to.getTime()) continue
        if (input.before !== undefined) {
          // keyset：严格早于 (createdAt, id)；与 Prisma 同语义，且优先于 beforeSeq
          const sameMs = row.createdAt.getTime() === input.before.createdAt.getTime()
          const beforePass = sameMs
            ? row.id < input.before.id
            : row.createdAt.getTime() < input.before.createdAt.getTime()
          if (!beforePass) continue
        } else if (input.beforeSeq !== undefined && row.seq >= input.beforeSeq) {
          continue
        }

        const conversation = conversationRows.get(row.conversationId)
        if (conversation === undefined) continue

        const attachments = [...attachmentRows.values()]
          .filter((item) => item.messageId === row.id)
          .sort(
            (x, y) => x.createdAt.getTime() - y.createdAt.getTime() || x.id.localeCompare(y.id)
          )
        const attachmentName = attachments[0]?.name ?? null
        const text =
          typeof row.content === 'object' && row.content !== null
            ? (row.content as { text?: unknown }).text
            : undefined
        const textHit = typeof text === 'string' && text.toLowerCase().includes(needle)
        const nameHit = attachmentName !== null && attachmentName.toLowerCase().includes(needle)
        if (!textHit && !nameHit) continue

        const sender =
          [...userRows.values()].find((user) => user.id === row.senderId)?.name ?? null
        const { clientMsgId: _clientMsgId, ...message } = row
        hits.push({
          message: { ...message },
          conversationName: conversation.name,
          conversationType: conversation.type,
          senderName: sender,
          attachmentName
        })
      }

      // 与 SQL 的 ORDER BY createdAt DESC, id DESC 一致：同一毫秒内的顺序也稳定
      return hits
        .sort(
          (x, y) =>
            y.message.createdAt.getTime() - x.message.createdAt.getTime() ||
            y.message.id.localeCompare(x.message.id)
        )
        .slice(0, Math.max(0, input.limit))
    }
  }

  const bots: BotRepo = {
    async create(input: BotCreateInput): Promise<BotRow> {
      // 与数据库唯一键 Bot_userId_key 等价
      for (const row of botRows.values()) {
        if (row.userId === input.userId) throw new Error('该用户已绑定机器人')
      }
      const row: BotRow = {
        id: randomUUID(),
        userId: input.userId,
        name: input.name,
        systemPrompt: input.systemPrompt,
        model: input.model,
        mode: input.mode ?? 'external',
        webhookUrl: input.webhookUrl ?? null,
        webhookSecret: input.webhookSecret ?? null,
        appId: input.appId ?? null,
        enabled: true,
        createdAt: new Date()
      }
      botRows.set(row.id, row)
      return { ...row }
    },

    async findById(id: string): Promise<BotRow | null> {
      const row = botRows.get(id)
      return row === undefined ? null : { ...row }
    },

    async findByUserId(userId: string): Promise<BotRow | null> {
      for (const row of botRows.values()) {
        if (row.userId === userId) return { ...row }
      }
      return null
    },

    async findByAppId(appId: string): Promise<BotRow | null> {
      const rows = [...botRows.values()]
        .filter((row) => row.appId === appId)
        .sort(
          (x, y) => y.createdAt.getTime() - x.createdAt.getTime() || y.id.localeCompare(x.id)
        )
      return rows[0] === undefined ? null : { ...rows[0] }
    },

    async list(): Promise<BotRow[]> {
      return [...botRows.values()]
        .sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime() || y.id.localeCompare(x.id))
        .map((row) => ({ ...row }))
    },

    async update(id: string, patch: BotUpdateInput): Promise<BotRow | null> {
      const row = botRows.get(id)
      if (row === undefined) return null
      if (patch.name !== undefined) row.name = patch.name
      if (patch.systemPrompt !== undefined) row.systemPrompt = patch.systemPrompt
      if (patch.model !== undefined) row.model = patch.model
      if (patch.mode !== undefined) row.mode = patch.mode
      if (patch.webhookUrl !== undefined) row.webhookUrl = patch.webhookUrl
      if (patch.webhookSecret !== undefined) row.webhookSecret = patch.webhookSecret
      if (patch.appId !== undefined) row.appId = patch.appId
      if (patch.enabled !== undefined) row.enabled = patch.enabled
      return { ...row }
    }
  }

  const apps: AppRepo = {
    async create(input: AppCreateInput): Promise<AppRow> {
      // 与数据库唯一键 App_keyHash_key 等价
      for (const row of appRows.values()) {
        if (row.keyHash === input.keyHash) throw new Error('密钥哈希已存在')
      }
      const row: AppRow = {
        id: randomUUID(),
        name: input.name,
        keyHash: input.keyHash,
        keyPrefix: input.keyPrefix,
        enabled: true,
        createdBy: input.createdBy,
        createdAt: new Date(),
        lastUsedAt: null
      }
      appRows.set(row.id, row)
      return { ...row }
    },

    async findById(id: string): Promise<AppRow | null> {
      const row = appRows.get(id)
      return row === undefined ? null : { ...row }
    },

    async findByKeyHash(keyHash: string): Promise<AppRow | null> {
      for (const row of appRows.values()) {
        if (row.keyHash === keyHash) return { ...row }
      }
      return null
    },

    async list(): Promise<AppRow[]> {
      return [...appRows.values()]
        .sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime() || y.id.localeCompare(x.id))
        .map((row) => ({ ...row }))
    },

    async update(id: string, patch: AppUpdateInput): Promise<AppRow | null> {
      const row = appRows.get(id)
      if (row === undefined) return null
      if (patch.name !== undefined) row.name = patch.name
      if (patch.enabled !== undefined) row.enabled = patch.enabled
      if (patch.keyHash !== undefined) row.keyHash = patch.keyHash
      if (patch.keyPrefix !== undefined) row.keyPrefix = patch.keyPrefix
      return { ...row }
    },

    async touchLastUsed(id: string, at: Date): Promise<void> {
      const row = appRows.get(id)
      if (row !== undefined) row.lastUsedAt = at
    }
  }

  // 审计：只增不改不删，按写入顺序保存；list 返回倒序（与 Prisma 一致）
  const auditRows: AuditLogRow[] = []

  const favorites: FavoriteRepo = {
    async create(input: FavoriteCreateInput): Promise<FavoriteRow> {
      // 与数据库唯一键 (userId, messageId) 等价：重复收藏返回已有那条，不覆盖快照与备注
      const existing = favoriteRows.find(
        (row) => row.userId === input.userId && row.messageId === input.messageId
      )
      if (existing !== undefined) return { ...existing }

      const row: FavoriteRow = {
        id: randomUUID(),
        userId: input.userId,
        messageId: input.messageId,
        conversationId: input.conversationId,
        note: input.note,
        text: input.text,
        type: input.type,
        senderName: input.senderName,
        conversationName: input.conversationName,
        seq: input.seq,
        messageCreatedAt: input.messageCreatedAt,
        // 收藏时间由仓储生成，与 Prisma 的 @default(now()) 同语义
        createdAt: new Date()
      }
      favoriteRows.push(row)
      return { ...row }
    },

    async findByUserAndMessage(userId: string, messageId: string): Promise<FavoriteRow | null> {
      const row = favoriteRows.find(
        (item) => item.userId === userId && item.messageId === messageId
      )
      return row === undefined ? null : { ...row }
    },

    async delete(userId: string, messageId: string): Promise<boolean> {
      // 幂等：不存在时返回 false，不抛错
      const index = favoriteRows.findIndex(
        (row) => row.userId === userId && row.messageId === messageId
      )
      if (index === -1) return false
      favoriteRows.splice(index, 1)
      return true
    },

    async list(input: FavoriteListInput): Promise<FavoriteRow[]> {
      return favoriteRows
        .filter((row) => row.userId === input.userId)
        .filter(
          (row) => input.conversationId === undefined || row.conversationId === input.conversationId
        )
        .filter((row) => {
          if (input.before === undefined) return true
          // keyset：严格早于 (createdAt, id)
          const sameMs = row.createdAt.getTime() === input.before.createdAt.getTime()
          return sameMs
            ? row.id < input.before.id
            : row.createdAt.getTime() < input.before.createdAt.getTime()
        })
        .sort(
          (x, y) => y.createdAt.getTime() - x.createdAt.getTime() || y.id.localeCompare(x.id)
        )
        .slice(0, Math.max(1, input.limit))
        .map((row) => ({ ...row }))
    }
  }

  const todos: GroupTodoRepo = {
    async create(input: GroupTodoCreateInput): Promise<GroupTodoRow> {
      const row: GroupTodoRow = {
        id: randomUUID(),
        conversationId: input.conversationId,
        creatorId: input.creatorId,
        text: input.text,
        assigneeId: input.assigneeId,
        done: false,
        doneBy: null,
        doneAt: null,
        // 创建时间由仓储生成，与 Prisma 的 @default(now()) 同语义
        createdAt: new Date()
      }
      todoRows.push(row)
      return { ...row }
    },

    async findById(id: string): Promise<GroupTodoRow | null> {
      const row = todoRows.find((item) => item.id === id)
      return row === undefined ? null : { ...row }
    },

    async list(input: { conversationId: string; done?: boolean }): Promise<GroupTodoRow[]> {
      return todoRows
        .filter((row) => row.conversationId === input.conversationId)
        .filter((row) => input.done === undefined || row.done === input.done)
        .sort(
          (x, y) =>
            // false < true：未完成在前，已完成置底
            Number(x.done) - Number(y.done) ||
            y.createdAt.getTime() - x.createdAt.getTime() ||
            y.id.localeCompare(x.id)
        )
        .map((row) => ({ ...row }))
    },

    async setDone(input: {
      id: string
      done: boolean
      doneBy: string | null
      doneAt: Date | null
    }): Promise<GroupTodoRow | null> {
      const row = todoRows.find((item) => item.id === input.id)
      if (row === undefined) return null
      row.done = input.done
      row.doneBy = input.doneBy
      row.doneAt = input.doneAt
      return { ...row }
    },

    async remove(id: string): Promise<boolean> {
      const index = todoRows.findIndex((row) => row.id === id)
      if (index === -1) return false
      todoRows.splice(index, 1)
      return true
    }
  }

  const drafts: DraftRepo = {
    async find(userId: string, conversationId: string): Promise<DraftRow | null> {
      const row = draftRows.get(`${userId}:${conversationId}`)
      return row === undefined ? null : { ...row }
    },

    async save(input: { userId: string; conversationId: string; text: string }): Promise<DraftRow> {
      const key = `${input.userId}:${input.conversationId}`
      // 与 Prisma 的 @updatedAt 同语义：每次覆盖都刷新时间
      const row: DraftRow = {
        userId: input.userId,
        conversationId: input.conversationId,
        text: input.text,
        updatedAt: new Date()
      }
      draftRows.set(key, row)
      return { ...row }
    },

    async remove(userId: string, conversationId: string): Promise<void> {
      draftRows.delete(`${userId}:${conversationId}`)
    }
  }

  const notificationSettings: NotificationSettingRepo = {
    async get(userId: string): Promise<NotificationSettingRow | null> {
      const row = notificationSettingRows.get(userId)
      return row === undefined ? null : { ...row }
    },

    async upsert(userId: string, patch: NotificationSettingPatch): Promise<NotificationSettingRow> {
      const existing = notificationSettingRows.get(userId)
      const base = existing ?? { ...NOTIFICATION_SETTING_DEFAULTS }
      const row: NotificationSettingRow = {
        userId,
        desktopEnabled: patch.desktopEnabled ?? base.desktopEnabled,
        soundEnabled: patch.soundEnabled ?? base.soundEnabled,
        mentionOnly: patch.mentionOnly ?? base.mentionOnly,
        previewEnabled: patch.previewEnabled ?? base.previewEnabled,
        dndEnabled: patch.dndEnabled ?? base.dndEnabled,
        dndStart: patch.dndStart ?? base.dndStart,
        dndEnd: patch.dndEnd ?? base.dndEnd,
        dndAllowMentions: patch.dndAllowMentions ?? base.dndAllowMentions,
        // 与 Prisma 的 @updatedAt 同语义：每次写入都刷新时间
        updatedAt: new Date()
      }
      notificationSettingRows.set(userId, row)
      return { ...row }
    }
  }

  const presence: PresenceRepo = {
    async find(userId: string): Promise<PresenceRow | null> {
      const row = presenceRows.get(userId)
      return row === undefined ? null : { ...row }
    },

    async findMany(userIds: string[]): Promise<Map<string, PresenceRow>> {
      // 与 Prisma 同语义：缺失的 id 不出现在 Map 里，重复 id 只返回一次
      const result = new Map<string, PresenceRow>()
      for (const userId of new Set(userIds)) {
        const row = presenceRows.get(userId)
        if (row !== undefined) result.set(userId, { ...row })
      }
      return result
    },

    async upsert(userId: string, patch: PresenceUpsertInput): Promise<PresenceRow> {
      const existing = presenceRows.get(userId)
      // 新建行缺省 status online、custom 全 null；undefined 字段保持原值
      const base: PresenceRow = existing ?? {
        userId,
        status: 'online',
        customStatus: null,
        customEmoji: null,
        customExpiresAt: null,
        updatedAt: new Date()
      }
      const row: PresenceRow = {
        userId,
        status: patch.status !== undefined ? patch.status : base.status,
        customStatus: patch.customStatus !== undefined ? patch.customStatus : base.customStatus,
        customEmoji: patch.customEmoji !== undefined ? patch.customEmoji : base.customEmoji,
        customExpiresAt:
          patch.customExpiresAt !== undefined ? patch.customExpiresAt : base.customExpiresAt,
        // 与 Prisma 的 @updatedAt 同语义：每次写入都刷新时间
        updatedAt: new Date()
      }
      presenceRows.set(userId, row)
      return { ...row }
    },

    async clearExpiredCustom(now: Date): Promise<number> {
      let affected = 0
      for (const [userId, row] of presenceRows) {
        // 与 Prisma 的 customExpiresAt <= now 同口径：NULL 不过期、不被清理
        if (row.customExpiresAt === null) continue
        if (row.customExpiresAt.getTime() > now.getTime()) continue
        presenceRows.set(userId, {
          ...row,
          customStatus: null,
          customEmoji: null,
          customExpiresAt: null,
          updatedAt: new Date()
        })
        affected += 1
      }
      return affected
    }
  }

  const audit: AuditRepo = {
    async append(input: AuditAppendInput): Promise<AuditLogRow> {
      const row: AuditLogRow = {
        id: randomUUID(),
        actorId: input.actorId,
        action: input.action,
        targetType: input.targetType,
        targetId: input.targetId ?? null,
        // 与 Prisma 的 jsonb 同口径：没传 detail 就是 null，而不是空对象
        detail: input.detail === undefined ? null : input.detail,
        ip: input.ip,
        // 倒序翻页依赖严格递减的次序；同一毫秒内的行用 id 兜底（见下方 sort）
        createdAt: new Date()
      }
      auditRows.push(row)
      return { ...row }
    },

    async list(input: AuditQueryInput): Promise<AuditLogRow[]> {
      const filtered = auditRows.filter((row) => {
        if (input.action !== undefined && row.action !== input.action) return false
        if (input.actorId !== undefined && row.actorId !== input.actorId) return false
        if (input.from !== undefined && row.createdAt.getTime() < input.from.getTime()) return false
        if (input.to !== undefined && row.createdAt.getTime() > input.to.getTime()) return false
        if (input.before !== undefined) {
          // keyset：严格早于 (createdAt, id)
          const sameMs = row.createdAt.getTime() === input.before.createdAt.getTime()
          if (sameMs ? row.id >= input.before.id : row.createdAt.getTime() > input.before.createdAt.getTime()) {
            return false
          }
        }
        return true
      })

      return filtered
        .sort(
          (x, y) => y.createdAt.getTime() - x.createdAt.getTime() || y.id.localeCompare(x.id)
        )
        .slice(0, Math.max(1, input.limit))
        .map((row) => ({ ...row }))
    }
  }

  const calls: CallRepo = {
    async create(input: CallCreateInput): Promise<CallRow> {
      const row: CallRow = {
        id: input.id,
        provider: input.provider,
        kind: input.kind,
        mode: input.mode,
        status: input.status,
        conversationId: input.conversationId,
        creatorId: input.creatorId,
        calleeId: input.calleeId,
        title: input.title,
        roomName: input.roomName,
        maxParticipants: input.maxParticipants,
        createdAt: new Date(),
        acceptedAt: null,
        endedAt: null,
        missedSeenAt: null
      }
      callRows.set(row.id, row)
      for (const item of input.participants) {
        const key = `${input.id}:${item.userId}`
        if (!callParticipantRows.has(key)) {
          callParticipantRows.set(key, {
            callId: input.id,
            userId: item.userId,
            role: item.role,
            joinedAt: null,
            leftAt: null,
            removed: false
          })
        }
      }
      return { ...row }
    },

    async findById(id: string): Promise<CallRow | null> {
      const row = callRows.get(id)
      return row === undefined ? null : { ...row }
    },

    async findByRoomName(roomName: string): Promise<CallRow | null> {
      for (const row of callRows.values()) {
        if (row.roomName === roomName) return { ...row }
      }
      return null
    },

    async findActiveOrRingingForConversation(conversationId: string): Promise<CallRow | null> {
      const hit = [...callRows.values()]
        .filter(
          (row) =>
            row.conversationId === conversationId &&
            (row.status === 'ringing' || row.status === 'active')
        )
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]
      return hit === undefined ? null : { ...hit }
    },

    async listRingingForCallee(calleeId: string, createdAfter: Date): Promise<CallRow[]> {
      return [...callRows.values()]
        .filter(
          (row) =>
            row.calleeId === calleeId &&
            row.status === 'ringing' &&
            row.createdAt.getTime() >= createdAfter.getTime()
        )
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .map((row) => ({ ...row }))
    },

    async listExpiredRinging(cutoff: Date): Promise<CallRow[]> {
      return [...callRows.values()]
        .filter(
          (row) => row.status === 'ringing' && row.createdAt.getTime() < cutoff.getTime()
        )
        .sort(
          (x, y) => x.createdAt.getTime() - y.createdAt.getTime() || x.id.localeCompare(y.id)
        )
        .map((row) => ({ ...row }))
    },

    async markMissedIfRinging(id: string, endedAt: Date): Promise<CallRow | null> {
      const row = callRows.get(id)
      if (row === undefined || row.status !== 'ringing') return null
      row.status = 'missed'
      row.endedAt = endedAt
      return { ...row }
    },

    async listHistoryForUser(input): Promise<CallRow[]> {
      const filter = input.filter ?? 'all'
      const visible = [...callRows.values()].filter((row) => {
        if (filter === 'missed') {
          return (
            row.kind === 'direct' &&
            row.calleeId === input.userId &&
            (row.status === 'missed' || row.status === 'cancelled')
          )
        }
        if (row.kind === 'direct') {
          return row.creatorId === input.userId || row.calleeId === input.userId
        }
        if (row.creatorId === input.userId) return true
        for (const participant of callParticipantRows.values()) {
          if (participant.callId === row.id && participant.userId === input.userId) return true
        }
        return false
      })
      const afterCursor = (row: CallRow): boolean => {
        if (input.before === undefined) return true
        const same = row.createdAt.getTime() === input.before.createdAt.getTime()
        return same
          ? row.id < input.before.id
          : row.createdAt.getTime() < input.before.createdAt.getTime()
      }
      return visible
        .filter(afterCursor)
        .sort(
          (x, y) => y.createdAt.getTime() - x.createdAt.getTime() || y.id.localeCompare(x.id)
        )
        .slice(0, Math.max(1, Math.floor(input.limit)))
        .map((row) => ({ ...row }))
    },

    async countUnseenMissed(userId: string): Promise<number> {
      let count = 0
      for (const row of callRows.values()) {
        if (
          row.kind === 'direct' &&
          row.calleeId === userId &&
          (row.status === 'missed' || row.status === 'cancelled') &&
          row.missedSeenAt === null
        ) {
          count += 1
        }
      }
      return count
    },

    async markMissedSeen(userId: string, now: Date): Promise<number> {
      let count = 0
      for (const row of callRows.values()) {
        if (
          row.kind === 'direct' &&
          row.calleeId === userId &&
          (row.status === 'missed' || row.status === 'cancelled') &&
          row.missedSeenAt === null
        ) {
          row.missedSeenAt = now
          count += 1
        }
      }
      return count
    },

    async updateStatus(id: string, patch: CallStatusPatch): Promise<CallRow | null> {
      const row = callRows.get(id)
      if (row === undefined) return null
      row.status = patch.status
      if (patch.acceptedAt !== undefined) row.acceptedAt = patch.acceptedAt
      if (patch.endedAt !== undefined) row.endedAt = patch.endedAt
      return { ...row }
    },

    async updateStatusFrom(
      id: string,
      from: CallRow['status'],
      patch: CallStatusPatch
    ): Promise<CallRow | null> {
      const row = callRows.get(id)
      if (row === undefined || row.status !== from) return null
      row.status = patch.status
      if (patch.acceptedAt !== undefined) row.acceptedAt = patch.acceptedAt
      if (patch.endedAt !== undefined) row.endedAt = patch.endedAt
      return { ...row }
    },

    async listParticipants(callId: string): Promise<CallParticipantRow[]> {
      return [...callParticipantRows.values()]
        .filter((row) => row.callId === callId)
        .sort((a, b) => {
          const at = a.joinedAt?.getTime() ?? Number.MAX_SAFE_INTEGER
          const bt = b.joinedAt?.getTime() ?? Number.MAX_SAFE_INTEGER
          if (at !== bt) return at - bt
          return a.userId.localeCompare(b.userId)
        })
        .map((row) => ({ ...row }))
    },

    async findParticipant(callId: string, userId: string): Promise<CallParticipantRow | null> {
      const row = callParticipantRows.get(`${callId}:${userId}`)
      return row === undefined ? null : { ...row }
    },

    async upsertParticipant(
      callId: string,
      userId: string,
      role: CallParticipantRole = 'member'
    ): Promise<CallParticipantRow> {
      const key = `${callId}:${userId}`
      const existing = callParticipantRows.get(key)
      if (existing !== undefined) return { ...existing }
      const row: CallParticipantRow = {
        callId,
        userId,
        role,
        joinedAt: null,
        leftAt: null,
        removed: false
      }
      callParticipantRows.set(key, row)
      return { ...row }
    },

    async markJoined(callId: string, userId: string): Promise<void> {
      const key = `${callId}:${userId}`
      let row = callParticipantRows.get(key)
      if (row === undefined) {
        row = { callId, userId, role: 'member', joinedAt: null, leftAt: null, removed: false }
        callParticipantRows.set(key, row)
      }
      row.joinedAt = row.joinedAt ?? new Date()
      row.leftAt = null
    },

    async markLeft(callId: string, userId: string): Promise<void> {
      const row = callParticipantRows.get(`${callId}:${userId}`)
      if (row !== undefined) row.leftAt = new Date()
    },

    async markRemoved(callId: string, userId: string): Promise<void> {
      const row = callParticipantRows.get(`${callId}:${userId}`)
      if (row !== undefined) {
        row.removed = true
        row.leftAt = new Date()
      }
    }
  }

  const calendar: CalendarRepo = {
    async create(input: CalendarEventCreateInput): Promise<CalendarEventRow> {
      const now = new Date()
      const row: CalendarEventRow = {
        id: randomUUID(),
        ownerId: input.ownerId,
        title: input.title,
        description: input.description,
        location: input.location,
        startAt: input.startAt,
        endAt: input.endAt,
        allDay: input.allDay,
        remindMinutes: input.remindMinutes,
        createdAt: now,
        updatedAt: now
      }
      calendarRows.set(row.id, row)
      return { ...row }
    },

    async findById(id: string): Promise<CalendarEventRow | null> {
      const row = calendarRows.get(id)
      return row === undefined ? null : { ...row }
    },

    async listInRange(ownerId: string, from: Date, to: Date): Promise<CalendarEventRow[]> {
      return [...calendarRows.values()]
        .filter(
          (row) =>
            row.ownerId === ownerId &&
            row.startAt.getTime() < to.getTime() &&
            row.endAt.getTime() > from.getTime()
        )
        .sort(
          (a, b) =>
            a.startAt.getTime() - b.startAt.getTime() || a.id.localeCompare(b.id)
        )
        .map((row) => ({ ...row }))
    },

    async update(id: string, patch: CalendarEventPatch): Promise<CalendarEventRow | null> {
      const row = calendarRows.get(id)
      if (row === undefined) return null
      if (patch.title !== undefined) row.title = patch.title
      if (patch.description !== undefined) row.description = patch.description
      if (patch.location !== undefined) row.location = patch.location
      if (patch.startAt !== undefined) row.startAt = patch.startAt
      if (patch.endAt !== undefined) row.endAt = patch.endAt
      if (patch.allDay !== undefined) row.allDay = patch.allDay
      if (patch.remindMinutes !== undefined) row.remindMinutes = patch.remindMinutes
      row.updatedAt = new Date()
      return { ...row }
    },

    async remove(id: string): Promise<boolean> {
      return calendarRows.delete(id)
    }
  }

  const drive: DriveRepo = {
    async create(input: DriveItemCreateInput): Promise<DriveItemRow> {
      const now = new Date()
      const row: DriveItemRow = {
        id: randomUUID(),
        ownerId: input.ownerId,
        parentId: input.parentId,
        kind: input.kind,
        name: input.name,
        size: input.size,
        mime: input.mime,
        objectKey: input.objectKey,
        deletedAt: null,
        createdAt: now,
        updatedAt: now
      }
      driveRows.set(row.id, row)
      return { ...row }
    },

    async findById(id: string): Promise<DriveItemRow | null> {
      const row = driveRows.get(id)
      return row === undefined ? null : { ...row }
    },

    async listChildren(
      ownerId: string,
      parentId: string | null,
      includeDeleted = false
    ): Promise<DriveItemRow[]> {
      return [...driveRows.values()]
        .filter(
          (row) =>
            row.ownerId === ownerId &&
            row.parentId === parentId &&
            (includeDeleted || row.deletedAt === null)
        )
        .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
        .map((row) => ({ ...row }))
    },

    async listAll(ownerId: string): Promise<DriveItemRow[]> {
      return [...driveRows.values()]
        .filter((row) => row.ownerId === ownerId)
        .sort(
          (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id)
        )
        .map((row) => ({ ...row }))
    },

    async update(id: string, patch: DriveItemPatch): Promise<DriveItemRow | null> {
      const row = driveRows.get(id)
      if (row === undefined) return null
      if (patch.name !== undefined) row.name = patch.name
      if (patch.parentId !== undefined) row.parentId = patch.parentId
      row.updatedAt = new Date()
      return { ...row }
    },

    async softDeleteMany(ids: string[], deletedAt: Date): Promise<number> {
      let count = 0
      for (const id of ids) {
        const row = driveRows.get(id)
        if (row !== undefined && row.deletedAt === null) {
          row.deletedAt = deletedAt
          row.updatedAt = deletedAt
          count += 1
        }
      }
      return count
    },

    async restoreMany(ids: string[]): Promise<number> {
      let count = 0
      for (const id of ids) {
        const row = driveRows.get(id)
        if (row !== undefined && row.deletedAt !== null) {
          row.deletedAt = null
          row.updatedAt = new Date()
          count += 1
        }
      }
      return count
    },

    async deleteMany(ids: string[]): Promise<number> {
      let count = 0
      for (const id of ids) {
        if (driveRows.delete(id)) count += 1
      }
      return count
    }
  }

  const ssoCredentials: SsoCredentialRepo = {
    async save(userId: string, refreshCipher: string): Promise<void> {
      ssoCredentialRows.set(userId, refreshCipher)
    },

    async find(userId: string): Promise<{ userId: string; refreshCipher: string } | null> {
      const refreshCipher = ssoCredentialRows.get(userId)
      return refreshCipher === undefined ? null : { userId, refreshCipher }
    },

    async remove(userId: string): Promise<void> {
      ssoCredentialRows.delete(userId)
    }
  }

  const dailyBriefs: DailyBriefRepo = {
    async findByUserDate(userId: string, briefDate: string): Promise<DailyBriefRow | null> {
      const row = dailyBriefRows.get(`${userId}:${briefDate}`)
      return row === undefined ? null : { ...row }
    },

    async save(input: DailyBriefSaveInput): Promise<DailyBriefRow> {
      const key = `${input.userId}:${input.briefDate}`
      const existing = dailyBriefRows.get(key)
      const now = new Date()
      const row: DailyBriefRow = {
        id: existing?.id ?? randomUUID(),
        userId: input.userId,
        briefDate: input.briefDate,
        payload: input.payload,
        generatedAt: now,
        updatedAt: now
      }
      dailyBriefRows.set(key, row)
      return { ...row }
    }
  }

  return {
    users,
    sessions,
    conversations,
    groups,
    announcements,
    messages,
    attachments,
    uploads,
    reactions,
    favorites,
    todos,
    drafts,
    notificationSettings,
    presence,
    bots,
    apps,
    calls,
    calendar,
    drive,
    ssoCredentials,
    dailyBriefs,
    audit
  }
}
