import { randomBytes } from 'node:crypto'
import { Prisma, type PrismaClient } from '@prisma/client'
import { hashToken } from '../db.ts'
import { AttachmentBindError } from './errors.ts'
import { lastMessageSummary } from './summary.ts'
import type {
  AnnouncementCreateInput,
  AnnouncementListInput,
  AnnouncementRepo,
  AnnouncementRow,
  AnnouncementStatus,
  AnnouncementUpdateInput,
  AppCreateInput,
  AppRepo,
  AppRow,
  AppUpdateInput,
  AppendMessageInput,
  AppendMessageResult,
  AppendMessageWithAttachmentInput,
  AppendMessageWithAttachmentResult,
  AttachmentKind,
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
  CallKind,
  CallMode,
  CallParticipantRole,
  CallParticipantRow,
  CallRepo,
  CallRow,
  CallStatus,
  CallStatusPatch,
  ConversationRepo,
  ConversationPrefsPatch,
  ConversationPrefsRow,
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
  DriveItemKind,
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
  LastMessageSummary,
  MessageEditInput,
  MessageRepo,
  MessageRow,
  MessageSearchInput,
  MessageSearchRow,
  NotificationSettingPatch,
  NotificationSettingRepo,
  NotificationSettingRow,
  PresenceManualStatus,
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
  UserRow,
  UserStatus,
  UserType
} from './types.ts'

function toUploadRow(row: {
  id: string
  uploaderId: string
  kind: string
  name: string
  mime: string
  size: number
  width: number | null
  height: number | null
  duration: number | null
  objectKey: string
  s3UploadId: string
  partSize: number
  status: string
  attachmentId: string | null
  createdAt: Date
  expiresAt: Date
}): UploadRow {
  const status =
    row.status === 'completed' || row.status === 'aborted' || row.status === 'completing'
      ? row.status
      : 'pending'
  return {
    id: row.id,
    uploaderId: row.uploaderId,
    kind: 'file',
    name: row.name,
    mime: row.mime,
    size: row.size,
    width: row.width,
    height: row.height,
    duration: row.duration,
    objectKey: row.objectKey,
    s3UploadId: row.s3UploadId,
    partSize: row.partSize,
    status,
    attachmentId: row.attachmentId,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt
  }
}

/** prisma 查询返回的用户行形状（status 在库里是 String，取出后需收窄） */
interface PrismaUserRecord {
  id: string
  ssoSub: string
  name: string
  dept: string
  status: string
  type: string
  isAdmin: boolean
  syncedAt: Date
}

/** 把库里的字符串状态收窄成联合类型；未知值按 active 处理，避免同步脏数据把用户判死 */
function toUserStatus(value: string): UserStatus {
  return value === 'inactive' ? 'inactive' : 'active'
}

/** 未知类型按 human 处理：脏数据不能凭空获得机器人能力 */
function toUserType(value: string): UserType {
  return value === 'bot' ? 'bot' : 'human'
}

function toUserRow(row: PrismaUserRecord): UserRow {
  return {
    id: row.id,
    ssoSub: row.ssoSub,
    name: row.name,
    dept: row.dept,
    status: toUserStatus(row.status),
    type: toUserType(row.type),
    isAdmin: row.isAdmin,
    syncedAt: row.syncedAt
  }
}

function toBotRow(row: {
  id: string
  userId: string
  name: string
  systemPrompt: string
  model: string
  mode: string
  webhookUrl: string | null
  webhookSecret: string | null
  appId: string | null
  enabled: boolean
  createdAt: Date
}): BotRow {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    systemPrompt: row.systemPrompt,
    model: row.model,
    mode: row.mode === 'builtin' ? 'builtin' : 'external',
    webhookUrl: row.webhookUrl,
    webhookSecret: row.webhookSecret,
    appId: row.appId,
    enabled: row.enabled,
    createdAt: row.createdAt
  }
}

function toAppRow(row: {
  id: string
  name: string
  keyHash: string
  keyPrefix: string
  enabled: boolean
  createdBy: string
  createdAt: Date
  lastUsedAt: Date | null
}): AppRow {
  return {
    id: row.id,
    name: row.name,
    keyHash: row.keyHash,
    keyPrefix: row.keyPrefix,
    enabled: row.enabled,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt
  }
}

/** prisma 查询返回的会话行形状（type 在库里是 String，取出后需收窄） */
interface PrismaConversationRecord {
  id: string
  type: string
  name: string
  /** 群公告；单聊与未设置时为 null */
  announcement: string | null
  lastSeq: number
  status: string
  createdAt: Date
}

/** prisma 查询返回的消息行形状 */
interface PrismaMessageRecord {
  id: string
  conversationId: string
  seq: number
  senderId: string
  type: string
  content: Prisma.JsonValue
  createdAt: Date
  editedAt: Date | null
  revokedAt: Date | null
}

function toConversationType(value: string): ConversationType {
  return value === 'group' ? 'group' : 'direct'
}

/** 未知状态按 active 处理：脏数据不能把还能用的群判死 */
function toConversationStatus(value: string): ConversationStatus {
  return value === 'inactive' ? 'inactive' : 'active'
}

/** 未知角色按 member 处理：宁可权限小，也不能让脏值凭空变成 admin */
function toGroupRole(value: string): GroupRole {
  if (value === 'owner' || value === 'admin') return value
  return 'member'
}

function toConversationRow(row: PrismaConversationRecord): ConversationRow {
  return {
    id: row.id,
    type: toConversationType(row.type),
    name: row.name,
    announcement: row.announcement,
    lastSeq: row.lastSeq,
    status: toConversationStatus(row.status),
    createdAt: row.createdAt
  }
}

function toMessageRow(row: PrismaMessageRecord): MessageRow {
  return {
    id: row.id,
    conversationId: row.conversationId,
    seq: row.seq,
    senderId: row.senderId,
    type: row.type,
    content: row.content,
    createdAt: row.createdAt,
    editedAt: row.editedAt,
    revokedAt: row.revokedAt
  }
}

/** prisma 查询返回的附件行形状（kind 在库里是 String，取出后需收窄） */
interface PrismaAttachmentRecord {
  id: string
  messageId: string | null
  uploaderId: string
  kind: string
  objectKey: string
  name: string
  size: number
  mime: string
  width: number | null
  height: number | null
  duration: number | null
  createdAt: Date
}

/** 未知 kind 按 file 处理：宁可当普通文件下载，也不要渲染出更危险的处理路径 */
function toAttachmentKind(value: string): AttachmentKind {
  if (value === 'image' || value === 'voice') return value
  return 'file'
}

function toAttachmentRow(row: PrismaAttachmentRecord): AttachmentRow {
  return {
    id: row.id,
    messageId: row.messageId,
    uploaderId: row.uploaderId,
    kind: toAttachmentKind(row.kind),
    objectKey: row.objectKey,
    name: row.name,
    size: row.size,
    mime: row.mime,
    width: row.width,
    height: row.height,
    duration: row.duration,
    createdAt: row.createdAt
  }
}

/** 唯一键冲突：createDirect 的 directKey 与消息的 clientMsgId 都靠它做幂等兜底 */
function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
}

/**
 * LIKE / ILIKE 模式里的元字符转义。
 * 用户搜 `100%` 或 `a_b` 时，`%` / `_` 必须是字面量——否则会变成通配符，
 * 结果里冒出根本没包含关键字的消息（而且 `%` 开头的模式也走不了三元组索引）。
 */
function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&')
}

/** `$queryRaw` 返回的搜索结果行（jsonb 用文本取回，不依赖驱动对 jsonb 的反序列化细节） */
interface RawSearchRecord {
  id: string
  conversationId: string
  seq: number
  senderId: string
  type: string
  contentText: string
  createdAt: Date
  editedAt: Date | null
  revokedAt: Date | null
  conversationName: string
  conversationType: string
  senderName: string | null
  attachmentName: string | null
}

/** 会话列表的「最后一条消息」原始行：与 RawSearchRecord 同样用 ::text 取回 content */
interface RawLastMessageRecord {
  conversationId: string
  seq: number
  senderId: string
  type: string
  contentText: string
  createdAt: Date
  revokedAt: Date | null
}

/** 把原始行里的 content 文本解析回对象；解析失败按空对象处理（脏数据不能打崩搜索） */
function parseContentText(value: string): unknown {
  try {
    return JSON.parse(value) as unknown
  } catch {
    return {}
  }
}

/** prisma 返回的审计行形状；detail 是 jsonb，可能为 NULL */
interface PrismaAuditRecord {
  id: string
  actorId: string
  action: string
  targetType: string
  targetId: string | null
  detail: Prisma.JsonValue | null
  ip: string
  createdAt: Date
}

/** 审计行原样映射：detail 已经是可序列化的 JSON，不需要再解析 */
function toAuditLogRow(row: PrismaAuditRecord): AuditLogRow {
  return {
    id: row.id,
    actorId: row.actorId,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    detail: row.detail,
    ip: row.ip,
    createdAt: row.createdAt
  }
}

/** prisma 返回的收藏行形状；与表结构一一对应，取出后直接映射 */
interface PrismaFavoriteRecord {
  id: string
  userId: string
  messageId: string
  conversationId: string
  note: string | null
  text: string
  type: string
  senderName: string
  conversationName: string
  seq: number
  messageCreatedAt: Date
  createdAt: Date
}

/** prisma 返回的群待办行形状：与表结构一一对应 */
interface PrismaGroupTodoRecord {
  id: string
  conversationId: string
  creatorId: string
  text: string
  assigneeId: string | null
  done: boolean
  doneBy: string | null
  doneAt: Date | null
  createdAt: Date
}

function toGroupTodoRow(row: PrismaGroupTodoRecord): GroupTodoRow {
  return {
    id: row.id,
    conversationId: row.conversationId,
    creatorId: row.creatorId,
    text: row.text,
    assigneeId: row.assigneeId,
    done: row.done,
    doneBy: row.doneBy,
    doneAt: row.doneAt,
    createdAt: row.createdAt
  }
}

/** prisma 返回的群公告行形状（status 在库里是 String，取出后需收窄） */
interface PrismaAnnouncementRecord {
  id: string
  conversationId: string
  authorId: string
  content: string
  status: string
  publishAt: Date | null
  publishedAt: Date | null
  pinned: boolean
  createdAt: Date
  updatedAt: Date
}

/** 未知状态按 published 处理，与默认值保持一致 */
function toAnnouncementStatus(value: string): AnnouncementStatus {
  if (value === 'scheduled' || value === 'canceled') return value
  return 'published'
}

function toAnnouncementRow(row: PrismaAnnouncementRecord): AnnouncementRow {
  return {
    id: row.id,
    conversationId: row.conversationId,
    authorId: row.authorId,
    content: row.content,
    status: toAnnouncementStatus(row.status),
    publishAt: row.publishAt,
    publishedAt: row.publishedAt,
    pinned: row.pinned,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

/** prisma 返回的草稿行形状：只暴露合并需要的字段 */
interface PrismaDraftRecord {
  userId: string
  conversationId: string
  text: string
  updatedAt: Date
}

function toDraftRow(row: PrismaDraftRecord): DraftRow {
  return {
    userId: row.userId,
    conversationId: row.conversationId,
    text: row.text,
    updatedAt: row.updatedAt
  }
}

/** prisma 返回的状态行形状（status 在库里是 String，取出后需收窄） */
interface PrismaPresenceRecord {
  userId: string
  status: string
  customStatus: string | null
  customEmoji: string | null
  customExpiresAt: Date | null
  updatedAt: Date
}

/** 未知状态按 online 处理：脏数据不能把用户判成忙碌/勿扰 */
function toPresenceManualStatus(value: string): PresenceManualStatus {
  if (value === 'busy' || value === 'away' || value === 'dnd') return value
  return 'online'
}

function toPresenceRow(row: PrismaPresenceRecord): PresenceRow {
  return {
    userId: row.userId,
    status: toPresenceManualStatus(row.status),
    customStatus: row.customStatus,
    customEmoji: row.customEmoji,
    customExpiresAt: row.customExpiresAt,
    updatedAt: row.updatedAt
  }
}

function toFavoriteRow(row: PrismaFavoriteRecord): FavoriteRow {
  return {
    id: row.id,
    userId: row.userId,
    messageId: row.messageId,
    conversationId: row.conversationId,
    note: row.note,
    text: row.text,
    type: row.type,
    senderName: row.senderName,
    conversationName: row.conversationName,
    seq: row.seq,
    messageCreatedAt: row.messageCreatedAt,
    createdAt: row.createdAt
  }
}

/**
 * 幂等重发时取已有消息上的附件：优先客户端这次带上来的那一条，
 * 否则取最早绑上的那条（与历史脏数据「一条消息多个附件」的读取口径一致）。
 * 只读，不做任何绑定——重发绝不能改动既有消息的附件。
 */
async function findDuplicateAttachment(
  prisma: PrismaClient,
  messageId: string,
  attachmentId: string | undefined
): Promise<AttachmentRow | null> {
  const rows = await prisma.attachment.findMany({
    where: { messageId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
  })
  const preferred =
    attachmentId === undefined ? undefined : rows.find((row) => row.id === attachmentId)
  const chosen = preferred ?? rows[0]
  return chosen === undefined ? null : toAttachmentRow(chosen)
}

/** 把库里的字符串收窄成通话联合类型；未知值按最保守的兜底（不会把异常状态当成进行中） */
function toCallKind(value: string): CallKind {
  return value === 'meeting' ? 'meeting' : 'direct'
}

function toCallMode(value: string): CallMode {
  return value === 'voice' ? 'voice' : 'video'
}

function toCallStatus(value: string): CallStatus {
  if (
    value === 'ringing' ||
    value === 'active' ||
    value === 'ended' ||
    value === 'cancelled' ||
    value === 'rejected' ||
    value === 'missed'
  ) {
    return value
  }
  return 'ended'
}

function toCallParticipantRole(value: string): CallParticipantRole {
  return value === 'host' ? 'host' : 'member'
}

interface PrismaCallRecord {
  id: string
  provider: string
  kind: string
  mode: string
  status: string
  conversationId: string | null
  creatorId: string
  calleeId: string | null
  title: string
  roomName: string
  maxParticipants: number
  createdAt: Date
  acceptedAt: Date | null
  endedAt: Date | null
  missedSeenAt: Date | null
}

interface PrismaCallParticipantRecord {
  callId: string
  userId: string
  role: string
  joinedAt: Date | null
  leftAt: Date | null
  removed: boolean
}

function toCallRow(row: PrismaCallRecord): CallRow {
  return {
    id: row.id,
    provider: row.provider,
    kind: toCallKind(row.kind),
    mode: toCallMode(row.mode),
    status: toCallStatus(row.status),
    conversationId: row.conversationId,
    creatorId: row.creatorId,
    calleeId: row.calleeId,
    title: row.title,
    roomName: row.roomName,
    maxParticipants: row.maxParticipants,
    createdAt: row.createdAt,
    acceptedAt: row.acceptedAt,
    endedAt: row.endedAt,
    missedSeenAt: row.missedSeenAt
  }
}

function toCallParticipantRow(row: PrismaCallParticipantRecord): CallParticipantRow {
  return {
    callId: row.callId,
    userId: row.userId,
    role: toCallParticipantRole(row.role),
    joinedAt: row.joinedAt,
    leftAt: row.leftAt,
    removed: row.removed
  }
}

/**
 * 基于 Prisma 的仓储实现。
 * 所有 ssoSub 条件都逐字使用，不做 trim / toLowerCase，
 * 否则 " P202504000042" 这类带前导空格的工号会被拆成另一个人。
 */
function toDriveItemRow(row: {
  id: string
  ownerId: string
  parentId: string | null
  kind: string
  name: string
  size: number
  mime: string
  objectKey: string | null
  deletedAt: Date | null
  createdAt: Date
  updatedAt: Date
}): DriveItemRow {
  return {
    id: row.id,
    ownerId: row.ownerId,
    parentId: row.parentId,
    kind: toDriveItemKind(row.kind),
    name: row.name,
    size: row.size,
    mime: row.mime,
    objectKey: row.objectKey,
    deletedAt: row.deletedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

function toDriveItemKind(value: string): DriveItemKind {
  return value === 'folder' ? 'folder' : 'file'
}

export function createPrismaRepos(prisma: PrismaClient): Repos {
  const users: UserRepo = {
    async upsertBySsoSub(input: UpsertUserInput): Promise<UserRow> {
      const row = await prisma.user.upsert({
        where: { ssoSub: input.ssoSub },
        create: {
          ssoSub: input.ssoSub,
          name: input.name,
          dept: input.dept,
          status: input.status,
          type: input.type ?? 'human',
          isAdmin: input.isAdmin
        },
        update: {
          name: input.name,
          dept: input.dept,
          status: input.status,
          isAdmin: input.isAdmin,
          // 目录同步不传 type：绝不能把已有机器人误改回 human
          ...(input.type === undefined ? {} : { type: input.type }),
          // 每次同步都刷新同步时间，便于发现长时间未更新的账号
          syncedAt: new Date()
        }
      })
      return toUserRow(row)
    },

    async findBySsoSub(ssoSub: string): Promise<UserRow | null> {
      const row = await prisma.user.findUnique({ where: { ssoSub } })
      return row ? toUserRow(row) : null
    },

    async findById(id: string): Promise<UserRow | null> {
      const row = await prisma.user.findUnique({ where: { id } })
      return row ? toUserRow(row) : null
    },

    async findByIds(ids: string[]): Promise<Map<string, UserRow>> {
      // 空数组直接返回：Prisma 的 `in: []` 也能跑，但没必要多打一次库
      const unique = [...new Set(ids)]
      if (unique.length === 0) return new Map()
      const rows = await prisma.user.findMany({ where: { id: { in: unique } } })
      return new Map(rows.map((row) => [row.id, toUserRow(row)]))
    },

    async search(q: string, limit: number, options: SearchOptions = {}): Promise<UserRow[]> {
      // 空关键字表示不过滤，返回前 limit 条。
      // mode: 'insensitive' 让 Postgres 走 ILIKE：用户输小写工号（p2025）也要能命中
      // P202504000042。中文没有大小写，不受影响；存的是原值，比较才忽略大小写。
      //
      // status 过滤是口径统一的落点：/api/users 与 /api/departments 都是「在职」视角，
      // 否则出现第一个离职者时，左栏的「全部同事」会比「目录共 N 人」多出一个人。
      const where: Prisma.UserWhereInput = options.includeInactive ? {} : { status: 'active' }
      if (q !== '') {
        where.OR = [
          { name: { contains: q, mode: 'insensitive' as const } },
          { ssoSub: { contains: q, mode: 'insensitive' as const } }
        ]
      }
      const rows = await prisma.user.findMany({
        where,
        orderBy: [{ status: 'asc' }, { name: 'asc' }],
        take: limit
      })
      return rows.map(toUserRow)
    },

    async listDepartments(): Promise<Array<{ dept: string; count: number }>> {
      const groups = await prisma.user.groupBy({
        by: ['dept'],
        where: { status: 'active' },
        _count: true
      })
      return groups.map((group) => ({ dept: group.dept, count: group._count }))
    },

    async markInactiveExcept(activeSsoSubs: string[]): Promise<number> {
      const result = await prisma.user.updateMany({
        where: { ssoSub: { notIn: activeSsoSubs }, status: 'active' },
        data: { status: 'inactive' }
      })
      return result.count
    },

    async updateStatus(id: string, status: UserStatus): Promise<void> {
      // 用户不存在时 updateMany 静默返回，软删接口保持幂等
      await prisma.user.updateMany({ where: { id }, data: { status } })
    },

    async count(): Promise<number> {
      return prisma.user.count()
    },

    async countActive(): Promise<number> {
      return prisma.user.count({ where: { status: 'active' } })
    },

    async latestSyncedAt(): Promise<Date | null> {
      // _max 在空表上返回 null，正好对应「从未同步」
      const result = await prisma.user.aggregate({ _max: { syncedAt: true } })
      return result._max.syncedAt
    }
  }

  const sessions: SessionRepo = {
    async create(userId: string, ttlMs: number): Promise<string> {
      // 32 字节随机数，base64url 后约 43 字符。
      // 只在创建时把明文 token 返回给调用方（写 cookie 用），落库的是 sha256(token) 的 hex
      const token = randomBytes(32).toString('base64url')
      await prisma.session.create({
        data: { token: hashToken(token), userId, expiresAt: new Date(Date.now() + ttlMs) }
      })
      return token
    },

    async find(token: string): Promise<{ userId: string; expiresAt: Date } | null> {
      const row = await prisma.session.findUnique({
        where: { token: hashToken(token) },
        select: { userId: true, expiresAt: true }
      })
      if (!row) return null
      // 过期判断：expiresAt <= now 即视为无效，过期行由 deleteExpired 定时清理
      if (row.expiresAt.getTime() <= Date.now()) return null
      return { userId: row.userId, expiresAt: row.expiresAt }
    },

    async delete(token: string): Promise<void> {
      // deleteMany 而非 delete：token 不存在时不抛错，登出幂等
      await prisma.session.deleteMany({ where: { token: hashToken(token) } })
    },

    async deleteForUser(userId: string): Promise<void> {
      await prisma.session.deleteMany({ where: { userId } })
    },

    async deleteExpired(now: Date): Promise<number> {
      const result = await prisma.session.deleteMany({ where: { expiresAt: { lte: now } } })
      return result.count
    }
  }

  const conversations: ConversationRepo = {
    async createDirect(a: string, b: string): Promise<ConversationRow> {
      // 先查后建 + 唯一约束兜底：并发创建时第二个请求会撞 directKey，重查即可
      const directKey = [a, b].sort().join(':')
      const existing = await prisma.conversation.findUnique({ where: { directKey } })
      if (existing) return toConversationRow(existing)

      try {
        const row = await prisma.conversation.create({
          data: {
            type: 'direct',
            name: '',
            directKey,
            // 嵌套创建成员与会话在同一个事务里完成，不会出现半个会话
            members: { create: [{ userId: a }, { userId: b }] }
          }
        })
        return toConversationRow(row)
      } catch (error) {
        if (isUniqueViolation(error)) {
          const raced = await prisma.conversation.findUnique({ where: { directKey } })
          if (raced) return toConversationRow(raced)
        }
        throw error
      }
    },

    async findById(id: string): Promise<ConversationRow | null> {
      const row = await prisma.conversation.findUnique({ where: { id } })
      return row ? toConversationRow(row) : null
    },

    async listForUser(userId: string): Promise<ConversationWithUnread[]> {
      const members = await prisma.conversationMember.findMany({
        where: { userId, hiddenAt: null },
        include: { conversation: true }
      })
      if (members.length === 0) return []

      const conversationIds = members.map((member) => member.conversationId)

      // 每个会话的最后一条消息：一条 DISTINCT ON 查完，绝不在循环里 findLast（那就是 N+1）。
      // 选 DISTINCT ON 而不是「相关子查询 join」：它与 Message 上的 (conversationId, seq)
      // 唯一索引同序，每个会话读到第一行就停；子查询则要为每个会话各跑一次。
      // Prisma Client 表达不了 DISTINCT ON（distinct 只作用于选中列，无法与关联排序组合），
      // 所以走 $queryRaw；content 用 ::text 取回再解析，不依赖驱动对 jsonb 的处理细节。
      const lastRows = await prisma.$queryRaw<RawLastMessageRecord[]>`
        SELECT DISTINCT ON (m."conversationId")
          m."conversationId" AS "conversationId",
          m."seq"            AS "seq",
          m."senderId"       AS "senderId",
          m."type"           AS "type",
          m."content"::text  AS "contentText",
          m."createdAt"      AS "createdAt",
          m."revokedAt"      AS "revokedAt"
        FROM "Message" m
        WHERE m."conversationId" IN (${Prisma.join(conversationIds)})
        ORDER BY m."conversationId", m."seq" DESC
      `
      const lastByConversation = new Map<string, LastMessageSummary>()
      for (const row of lastRows) {
        lastByConversation.set(
          row.conversationId,
          lastMessageSummary({
            seq: row.seq,
            senderId: row.senderId,
            type: row.type,
            content: parseContentText(row.contentText),
            createdAt: row.createdAt,
            revokedAt: row.revokedAt
          })
        )
      }

      // 单聊对方的已读位置：一次 in 查询覆盖所有单聊，不逐会话读成员表。
      // 正常只有一行；历史脏数据出现多个「对方」时取已读最靠前的那个（orderBy desc + 首个）。
      const directIds = members
        .filter((member) => member.conversation.type === 'direct')
        .map((member) => member.conversationId)
      const peers = new Map<string, { peerId: string; lastReadSeq: number }>()
      if (directIds.length > 0) {
        const rows = await prisma.conversationMember.findMany({
          where: { conversationId: { in: directIds }, userId: { not: userId } },
          select: { conversationId: true, userId: true, lastReadSeq: true },
          orderBy: { lastReadSeq: 'desc' }
        })
        for (const row of rows) {
          if (!peers.has(row.conversationId)) {
            peers.set(row.conversationId, {
              peerId: row.userId,
              lastReadSeq: row.lastReadSeq
            })
          }
        }
      }

      return members
        .map((member) => {
          const peer = peers.get(member.conversationId)
          return {
            ...toConversationRow(member.conversation),
            lastReadSeq: member.lastReadSeq,
            // lastReadSeq 只前进，理论上不会大于 lastSeq，兜底取 0 防负数
            unread: Math.max(0, member.conversation.lastSeq - member.lastReadSeq),
            lastMessage: lastByConversation.get(member.conversationId) ?? null,
            peerId: peer?.peerId ?? null,
            peerLastReadSeq: peer?.lastReadSeq ?? null,
            // 偏好是当前用户这一行上的字段：同群别人的置顶/静音不会混进来
            pinnedAt: member.pinnedAt,
            mutedUntil: member.mutedUntil,
            markedAt: member.markedAt
          }
        })
        .sort(
          (x, y) =>
            y.createdAt.getTime() - x.createdAt.getTime() || x.id.localeCompare(y.id)
        )
    },

    async isMember(conversationId: string, userId: string): Promise<boolean> {
      const row = await prisma.conversationMember.findUnique({
        where: { conversationId_userId: { conversationId, userId } },
        select: { userId: true }
      })
      return row !== null
    },

    async memberIds(conversationId: string): Promise<string[]> {
      const rows = await prisma.conversationMember.findMany({
        where: { conversationId },
        select: { userId: true }
      })
      return rows.map((row) => row.userId)
    },

    async markRead(conversationId: string, userId: string, seq: number): Promise<number> {
      // 条件更新保证只前进：并发/乱序请求里旧 seq 不会覆盖新值
      const updated = await prisma.conversationMember.updateMany({
        where: {
          conversationId,
          userId,
          lastReadSeq: { lt: seq }
        },
        data: { lastReadSeq: seq }
      })
      if (updated.count > 0) return seq

      const current = await prisma.conversationMember.findUnique({
        where: { conversationId_userId: { conversationId, userId } },
        select: { lastReadSeq: true }
      })
      return current?.lastReadSeq ?? 0
    },

    async hideForUser(conversationId: string, userId: string, now: Date): Promise<boolean> {
      return await prisma.$transaction(async (tx) => {
        // 先锁会话行：与发消息事务（更新 lastSeq + 清 hiddenAt）串行化，
        // 避免「消息已落库但隐藏更新在之后提交」把会话重新藏起来
        try {
          await tx.conversation.update({
            where: { id: conversationId },
            data: { lastSeq: { increment: 0 } },
            select: { id: true }
          })
        } catch (error) {
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
            return false
          }
          throw error
        }
        const member = await tx.conversationMember.findUnique({
          where: { conversationId_userId: { conversationId, userId } },
          select: { lastReadSeq: true }
        })
        if (member === null) return false
        const conversation = await tx.conversation.findUnique({
          where: { id: conversationId },
          select: { lastSeq: true }
        })
        // 以会话当前 lastSeq 与成员已读位置的较大值为准：不把已读位置回退
        const lastReadSeq = Math.max(member.lastReadSeq, conversation?.lastSeq ?? 0)
        await tx.conversationMember.update({
          where: { conversationId_userId: { conversationId, userId } },
          data: { hiddenAt: now, markedAt: null, pinnedAt: null, lastReadSeq }
        })
        return true
      })
    },

    async unhideForUser(conversationId: string, userId: string): Promise<void> {
      await prisma.conversationMember.updateMany({
        where: { conversationId, userId, hiddenAt: { not: null } },
        data: { hiddenAt: null }
      })
    },

    async prefs(conversationId: string, userId: string): Promise<ConversationPrefsRow | null> {
      const row = await prisma.conversationMember.findUnique({
        where: { conversationId_userId: { conversationId, userId } },
        select: { conversationId: true, userId: true, pinnedAt: true, mutedUntil: true, markedAt: true }
      })
      return row ?? null
    },

    async setPrefs(
      conversationId: string,
      userId: string,
      patch: ConversationPrefsPatch
    ): Promise<ConversationPrefsRow | null> {
      // updateMany 只写传入的键，未传字段保持原值；非成员命中 0 行，返回 null
      const data: Prisma.ConversationMemberUpdateManyMutationInput = {}
      if (patch.pinnedAt !== undefined) data.pinnedAt = patch.pinnedAt
      if (patch.mutedUntil !== undefined) data.mutedUntil = patch.mutedUntil
      if (patch.markedAt !== undefined) data.markedAt = patch.markedAt

      const updated = await prisma.conversationMember.updateMany({
        where: { conversationId, userId },
        data
      })
      if (updated.count === 0) return null

      const row = await prisma.conversationMember.findUnique({
        where: { conversationId_userId: { conversationId, userId } },
        select: { conversationId: true, userId: true, pinnedAt: true, mutedUntil: true, markedAt: true }
      })
      return row
    },

    async clearMarkedAt(conversationId: string, userId?: string): Promise<void> {
      // 不传 userId 时清该会话所有成员：有人发新消息，手动标记已无意义
      await prisma.conversationMember.updateMany({
        where: userId === undefined ? { conversationId } : { conversationId, userId },
        data: { markedAt: null }
      })
    }
  }

  const groups: GroupRepo = {
    async createGroup(input): Promise<ConversationRow> {
      // 去重并排除 owner：owner 由下面的 create 显式插入为 owner，不能在 memberIds 里重复出现
      const memberIds = [...new Set(input.memberIds)].filter((id) => id !== input.ownerId)
      const row = await prisma.$transaction(async (tx) =>
        tx.conversation.create({
          data: {
            type: 'group',
            name: input.name,
            ownerId: input.ownerId,
            status: 'active',
            members: {
              // 新会话 lastSeq 为 0，joinedSeq 显式写 0，不依赖列默认值
              create: [
                { userId: input.ownerId, role: 'owner', joinedSeq: 0 },
                ...memberIds.map((userId) => ({ userId, role: 'member', joinedSeq: 0 }))
              ]
            }
          }
        })
      )
      return toConversationRow(row)
    },

    async addMembers(
      conversationId: string,
      userIds: string[]
    ): Promise<{ added: number; skipped: number }> {
      const unique = [...new Set(userIds)]
      return prisma.$transaction(async (tx) => {
        // lastSeq 必须在事务内读：在事务外先读再插，并发发消息时会把旧值写进 joinedSeq
        const conversation = await tx.conversation.findUnique({
          where: { id: conversationId },
          select: { lastSeq: true }
        })
        if (conversation === null) throw new Error('会话不存在')
        if (unique.length === 0) return { added: 0, skipped: 0 }

        // skipDuplicates 兜底并发重复入群；实际插入数用 count，报告才准确
        const inserted = await tx.conversationMember.createMany({
          data: unique.map((userId) => ({
            conversationId,
            userId,
            role: 'member',
            joinedSeq: conversation.lastSeq
          })),
          skipDuplicates: true
        })
        return { added: inserted.count, skipped: unique.length - inserted.count }
      })
    },

    async removeMember(conversationId: string, userId: string): Promise<boolean> {
      // deleteMany 而非 delete：不在群里时返回 false，不抛错
      const result = await prisma.conversationMember.deleteMany({
        where: { conversationId, userId }
      })
      return result.count > 0
    },

    async renameGroup(conversationId: string, name: string): Promise<void> {
      await prisma.conversation.update({ where: { id: conversationId }, data: { name } })
    },

    async setAnnouncement(
      conversationId: string,
      announcement: string | null
    ): Promise<void> {
      // updateMany 而非 update：会话已不存在时静默返回，与业务层的 404 判定不冲突
      await prisma.conversation.updateMany({
        where: { id: conversationId },
        data: { announcement }
      })
    },

    async listMembers(conversationId: string): Promise<GroupMemberRow[]> {
      const rows = await prisma.conversationMember.findMany({
        where: { conversationId },
        select: { userId: true, role: true, joinedSeq: true, lastReadSeq: true },
        // joinedSeq 相同（同一批入群）时按 userId 排，顺序稳定，避免前端列表抖动
        orderBy: [{ joinedSeq: 'asc' }, { userId: 'asc' }]
      })
      return rows.map((row) => ({
        userId: row.userId,
        role: toGroupRole(row.role),
        joinedSeq: row.joinedSeq,
        lastReadSeq: row.lastReadSeq
      }))
    },

    async roleOf(conversationId: string, userId: string): Promise<GroupRole | null> {
      const row = await prisma.conversationMember.findUnique({
        where: { conversationId_userId: { conversationId, userId } },
        select: { role: true }
      })
      return row === null ? null : toGroupRole(row.role)
    },

    async countMembers(conversationId: string): Promise<number> {
      return prisma.conversationMember.count({ where: { conversationId } })
    },

    async transferOwner(conversationId: string, toUserId: string): Promise<void> {
      await prisma.$transaction(async (tx) => {
        // 先确认目标在群里：不在就整体回滚，不能出现「旧 owner 已降级、新 owner 没升上」的群
        const target = await tx.conversationMember.findUnique({
          where: { conversationId_userId: { conversationId, userId: toUserId } },
          select: { userId: true }
        })
        if (target === null) throw new Error('成员不存在')

        // updateMany 而不是 update：旧 owner 是谁由数据库现状决定，避免多一次读
        await tx.conversationMember.updateMany({
          where: { conversationId, role: 'owner' },
          data: { role: 'admin' }
        })
        await tx.conversationMember.update({
          where: { conversationId_userId: { conversationId, userId: toUserId } },
          data: { role: 'owner' }
        })
      })
    },

    async deactivate(conversationId: string): Promise<void> {
      // 只改状态，不删行：历史消息与被踢/退群记录仍可追溯。
      // updateMany 而非 update：重复标记（或会话已被清理）时静默成功，与 fake 同语义。
      await prisma.conversation.updateMany({
        where: { id: conversationId },
        data: { status: 'inactive' }
      })
    }
  }

  const announcements: AnnouncementRepo = {
    async create(input: AnnouncementCreateInput): Promise<AnnouncementRow> {
      const row = await prisma.groupAnnouncement.create({
        data: {
          ...(input.id === undefined ? {} : { id: input.id }),
          conversationId: input.conversationId,
          authorId: input.authorId,
          content: input.content,
          status: input.status,
          publishAt: input.publishAt,
          publishedAt: input.publishedAt,
          pinned: input.pinned
        }
      })
      return toAnnouncementRow(row)
    },

    async findById(id: string): Promise<AnnouncementRow | null> {
      const row = await prisma.groupAnnouncement.findUnique({ where: { id } })
      return row === null ? null : toAnnouncementRow(row)
    },

    async findPinnedPublished(conversationId: string): Promise<AnnouncementRow | null> {
      const row = await prisma.groupAnnouncement.findFirst({
        where: { conversationId, status: 'published', pinned: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }]
      })
      return row === null ? null : toAnnouncementRow(row)
    },

    async update(id: string, patch: AnnouncementUpdateInput): Promise<AnnouncementRow | null> {
      return prisma.$transaction(async (tx) => {
        // 先确认公告存在：不存在时连已读回执也不碰，直接返回 null
        const existing = await tx.groupAnnouncement.findUnique({
          where: { id },
          select: { id: true }
        })
        if (existing === null) return null

        // 编辑正文时在同一事务里清空全部已读回执，避免出现「正文已改、旧已读还在」的中间态
        if (patch.clearReads === true) {
          await tx.groupAnnouncementRead.deleteMany({ where: { announcementId: id } })
        }

        const data: Prisma.GroupAnnouncementUpdateInput = {}
        if (patch.content !== undefined) data.content = patch.content
        if (patch.status !== undefined) data.status = patch.status
        if (patch.publishAt !== undefined) data.publishAt = patch.publishAt
        if (patch.publishedAt !== undefined) data.publishedAt = patch.publishedAt
        if (patch.pinned !== undefined) data.pinned = patch.pinned

        const row = await tx.groupAnnouncement.update({ where: { id }, data })
        return toAnnouncementRow(row)
      })
    },

    async listForConversation(input: AnnouncementListInput): Promise<AnnouncementRow[]> {
      const where: Prisma.GroupAnnouncementWhereInput = {
        conversationId: input.conversationId
      }
      // includeScheduled=false 时普通成员只能看到已发布公告（不含 scheduled 与 canceled）
      if (!input.includeScheduled) where.status = 'published'
      if (input.before !== undefined) {
        // keyset 分页：同一毫秒内可能有多条，用 (createdAt, id) 的严格小于组合
        where.OR = [
          { createdAt: { lt: input.before.createdAt } },
          { createdAt: input.before.createdAt, id: { lt: input.before.id } }
        ]
      }
      const rows = await prisma.groupAnnouncement.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: Math.max(1, Math.floor(input.limit))
      })
      return rows.map(toAnnouncementRow)
    },

    async unpinPublished(conversationId: string, exceptId?: string): Promise<void> {
      await prisma.groupAnnouncement.updateMany({
        where: {
          conversationId,
          status: 'published',
          pinned: true,
          ...(exceptId === undefined ? {} : { id: { not: exceptId } })
        },
        data: { pinned: false }
      })
    },

    async listDueScheduled(now: Date): Promise<AnnouncementRow[]> {
      const rows = await prisma.groupAnnouncement.findMany({
        where: { status: 'scheduled', publishAt: { lte: now } },
        orderBy: [{ publishAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }]
      })
      return rows.map(toAnnouncementRow)
    },

    async markPublishedIfScheduled(id: string, now: Date): Promise<AnnouncementRow | null> {
      // 条件更新防并发重复发布：定时器与 GET 前 sweep 同时扫到时只有一次能命中
      const updated = await prisma.groupAnnouncement.updateMany({
        where: { id, status: 'scheduled' },
        data: { status: 'published', publishedAt: now }
      })
      if (updated.count === 0) return null
      const row = await prisma.groupAnnouncement.findUnique({ where: { id } })
      return row === null ? null : toAnnouncementRow(row)
    },

    async markRead(announcementId: string, userId: string, at: Date): Promise<void> {
      // skipDuplicates 命中 (announcementId, userId) 主键：重复确认幂等且保留首次 readAt
      await prisma.groupAnnouncementRead.createMany({
        data: [{ announcementId, userId, readAt: at }],
        skipDuplicates: true
      })
    },

    async listReads(announcementId: string): Promise<Array<{ userId: string; readAt: Date }>> {
      const rows = await prisma.groupAnnouncementRead.findMany({
        where: { announcementId },
        select: { userId: true, readAt: true },
        orderBy: [{ readAt: 'asc' }, { userId: 'asc' }]
      })
      return rows.map((row) => ({ userId: row.userId, readAt: row.readAt }))
    },

    async listReadAnnouncementIds(
      userId: string,
      announcementIds: string[]
    ): Promise<Set<string>> {
      const unique = [...new Set(announcementIds)]
      if (unique.length === 0) return new Set()
      const rows = await prisma.groupAnnouncementRead.findMany({
        where: { userId, announcementId: { in: unique } },
        select: { announcementId: true }
      })
      return new Set(rows.map((row) => row.announcementId))
    }
  }

  const messages: MessageRepo = {
    async append(input: AppendMessageInput): Promise<AppendMessageResult> {
      try {
        return await prisma.$transaction(async (tx) => {
          // 原子自增拿号：并发发送靠 Postgres 行锁串行化，同一会话不会拿到重复 seq
          const conversation = await tx.conversation.update({
            where: { id: input.conversationId },
            data: { lastSeq: { increment: 1 } },
            select: { lastSeq: true }
          })

          const row = await tx.message.create({
            data: {
              conversationId: input.conversationId,
              seq: conversation.lastSeq,
              senderId: input.senderId,
              clientMsgId: input.clientMsgId,
              type: input.type,
              content: input.content as Prisma.InputJsonValue
            }
          })
          // 新消息会让隐藏了该会话的成员重新看到会话（历史消息保持完整）
          await tx.conversationMember.updateMany({
            where: { conversationId: input.conversationId, hiddenAt: { not: null } },
            data: { hiddenAt: null }
          })
          return { message: toMessageRow(row), duplicate: false }
        })
      } catch (error) {
        // 唯一键 (conversationId, senderId, clientMsgId) 冲突 = 重复发送。
        // 事务已回滚，自增的 lastSeq 一并撤销，不会再消耗序号。
        if (isUniqueViolation(error)) {
          const existing = await prisma.message.findUnique({
            where: {
              conversationId_senderId_clientMsgId: {
                conversationId: input.conversationId,
                senderId: input.senderId,
                clientMsgId: input.clientMsgId
              }
            }
          })
          if (existing) return { message: toMessageRow(existing), duplicate: true }
        }
        throw error
      }
    },

    async list(input: {
      conversationId: string
      beforeSeq?: number
      limit: number
    }): Promise<MessageRow[]> {
      // 先按 seq 倒序取「最近的 limit 条」，再反转成升序给调用方
      const rows = await prisma.message.findMany({
        where: {
          conversationId: input.conversationId,
          ...(input.beforeSeq === undefined ? {} : { seq: { lt: input.beforeSeq } })
        },
        orderBy: { seq: 'desc' },
        take: input.limit
      })
      return rows.reverse().map(toMessageRow)
    },

    async listAfter(input: {
      conversationId: string
      afterSeq: number
      limit: number
    }): Promise<MessageRow[]> {
      // seq 严格大于 afterSeq，直接按升序取最多 limit 条（从第一条未读开始补拉）
      const rows = await prisma.message.findMany({
        where: {
          conversationId: input.conversationId,
          seq: { gt: input.afterSeq }
        },
        orderBy: { seq: 'asc' },
        take: input.limit
      })
      return rows.map(toMessageRow)
    },

    async findLast(conversationId: string): Promise<MessageRow | null> {
      const row = await prisma.message.findFirst({
        where: { conversationId },
        orderBy: { seq: 'desc' }
      })
      return row ? toMessageRow(row) : null
    },

    async findById(id: string): Promise<MessageRow | null> {
      const row = await prisma.message.findUnique({ where: { id } })
      return row ? toMessageRow(row) : null
    },

    async findByIds(ids: string[]): Promise<MessageRow[]> {
      // 去重后一次 in 查询；空数组直接返回，别为「没有消息」多打一次库
      const unique = [...new Set(ids)]
      if (unique.length === 0) return []
      const rows = await prisma.message.findMany({ where: { id: { in: unique } } })
      return rows.map(toMessageRow)
    },

    async revoke(input: {
      messageId: string
      senderId: string
      now: Date
      windowMs: number
    }): Promise<MessageRow | null> {
      // 条件更新一次判掉「本人 + 未撤回 + 仍在窗口内」：
      // 先读再写会在并发重复撤回时两次都通过检查，导致后一次把 revokedAt 覆盖成更晚的时间。
      // 窗口下界用 gte：正好 5 分钟时仍允许（与前端 canRecall 的边界保持一致）。
      const earliest = new Date(input.now.getTime() - input.windowMs)
      const updated = await prisma.message.updateMany({
        where: {
          id: input.messageId,
          senderId: input.senderId,
          revokedAt: null,
          createdAt: { gte: earliest }
        },
        data: { revokedAt: input.now }
      })
      // 没命中（不存在 / 不是本人 / 已撤回 / 超时）就不必再读，由业务层决定错误文案
      if (updated.count === 0) return null

      const row = await prisma.message.findUnique({ where: { id: input.messageId } })
      return row ? toMessageRow(row) : null
    },

    async edit(input: MessageEditInput): Promise<MessageRow | null> {
      // 条件更新一次判掉「本人 + 文本消息 + 未撤回 + 仍在窗口内」：
      // 与撤回/超时并发时不会出现「检查通过后已被撤回仍写入」的窗口。
      // 窗口下界用 gte：正好 5 分钟时仍允许（与前端 canEditMessage 的边界保持一致）。
      const earliest = new Date(input.now.getTime() - input.windowMs)
      const updated = await prisma.message.updateMany({
        where: {
          id: input.messageId,
          senderId: input.senderId,
          type: 'text',
          revokedAt: null,
          createdAt: { gte: earliest }
        },
        data: {
          content: input.content as Prisma.InputJsonValue,
          editedAt: input.now
        }
      })
      // 没命中（不存在 / 不是本人 / 非文本 / 已撤回 / 超时）就不必再读，由业务层决定错误文案
      if (updated.count === 0) return null

      const row = await prisma.message.findUnique({ where: { id: input.messageId } })
      return row ? toMessageRow(row) : null
    },

    async appendWithAttachment(
      input: AppendMessageWithAttachmentInput
    ): Promise<AppendMessageWithAttachmentResult> {
      try {
        // 取号、插消息、绑附件在同一个事务里：任何一步失败都整笔回滚，
        // 不会出现「消息在、附件没绑」（前端渲染成空白气泡）或「lastSeq 涨了却查不到消息」
        return await prisma.$transaction(async (tx) => {
          // 原子自增拿号：与 append 同一套行锁语义，同一会话不会拿到重复 seq
          const conversation = await tx.conversation.update({
            where: { id: input.conversationId },
            data: { lastSeq: { increment: 1 } },
            select: { lastSeq: true }
          })

          const row = await tx.message.create({
            data: {
              conversationId: input.conversationId,
              seq: conversation.lastSeq,
              senderId: input.senderId,
              clientMsgId: input.clientMsgId,
              type: input.type,
              content: input.content as Prisma.InputJsonValue
            }
          })
          await tx.conversationMember.updateMany({
            where: { conversationId: input.conversationId, hiddenAt: { not: null } },
            data: { hiddenAt: null }
          })

          let attachment: AttachmentRow | null = null
          if (input.attachmentId !== undefined) {
            // 条件更新一次性完成「本人 + 未绑定」校验：不存在、别人的、已绑定的都不会命中
            const bound = await tx.attachment.updateMany({
              where: { id: input.attachmentId, uploaderId: input.senderId, messageId: null },
              data: { messageId: row.id }
            })
            // 影响行数不为 1 就抛错：事务回滚，刚插入的消息与自增的 lastSeq 一起撤销
            if (bound.count !== 1) throw new AttachmentBindError(input.attachmentId)

            const boundRow = await tx.attachment.findUnique({ where: { id: input.attachmentId } })
            if (boundRow === null) {
              // 刚被 updateMany 命中的行不可能读不到；真出现说明数据层不一致，宁可整笔失败
              throw new Error('附件绑定后行丢失')
            }
            attachment = toAttachmentRow(boundRow)
          }

          return { message: toMessageRow(row), duplicate: false, attachment }
        })
      } catch (error) {
        // 唯一键 (conversationId, senderId, clientMsgId) 冲突 = 重复发送。
        // 事务已回滚，自增的 lastSeq 一并撤销，不会再消耗序号。
        if (isUniqueViolation(error)) {
          const existing = await prisma.message.findUnique({
            where: {
              conversationId_senderId_clientMsgId: {
                conversationId: input.conversationId,
                senderId: input.senderId,
                clientMsgId: input.clientMsgId
              }
            }
          })
          if (existing) {
            return {
              message: toMessageRow(existing),
              duplicate: true,
              // 重发只读不重绑：已有消息上的附件原样返回
              attachment: await findDuplicateAttachment(prisma, existing.id, input.attachmentId)
            }
          }
        }
        throw error
      }
    },

    async conversationIdsWithUnreadMention(input): Promise<Set<string>> {
      // 未读为 0 的会话不进候选：没有未读就不可能有「未读期间被 @」
      const ranges = input.ranges.filter((range) => range.upToSeq > range.afterSeq)
      if (input.userId === '' || ranges.length === 0) return new Set()

      // 一次查完所有会话的未读区间：每个会话一个 (conversationId, seq 区间) 条件。
      // mentions 的包含判断交给 PostgreSQL 的 jsonb `@>`（Prisma 的 array_contains），
      // 不在内存里过滤——否则得把未读消息正文全读出来，群多时 IO 与内存都不划算。
      const rows = await prisma.message.findMany({
        where: {
          revokedAt: null,
          OR: ranges.map((range) => ({
            conversationId: range.conversationId,
            seq: { gt: range.afterSeq, lte: range.upToSeq }
          })),
          content: { path: ['mentions'], array_contains: input.userId }
        },
        select: { conversationId: true },
        distinct: ['conversationId']
      })
      return new Set(rows.map((row) => row.conversationId))
    },

    async search(input: MessageSearchInput): Promise<MessageSearchRow[]> {
      // 权限边界：JOIN ConversationMember 且 userId = 当前用户。
      // ConversationMember 主键是 (conversationId, userId)，所以一条消息最多命中一行，不会重复。
      // 匹配用 ILIKE：中文没有空格分词，FTS 帮不上忙；装了 pg_trgm 时走 GIN 三元组索引。
      const pattern = `%${escapeLikePattern(input.q)}%`
      // before（keyset 游标）优先于旧参数 beforeSeq：两者同时传入时忽略 beforeSeq
      const before = input.before ?? null
      const beforeSeq = before === null ? (input.beforeSeq ?? null) : null
      const conversationId = input.conversationId ?? null
      const senderId = input.senderId ?? null
      const from = input.from ?? null
      const to = input.to ?? null
      const beforeCreatedAt = before?.createdAt ?? null
      const beforeId = before?.id ?? null

      const rows = await prisma.$queryRaw<RawSearchRecord[]>`
        SELECT
          m."id"               AS "id",
          m."conversationId"   AS "conversationId",
          m."seq"              AS "seq",
          m."senderId"         AS "senderId",
          m."type"             AS "type",
          m."content"::text    AS "contentText",
          m."createdAt"        AS "createdAt",
          m."editedAt"         AS "editedAt",
          m."revokedAt"        AS "revokedAt",
          c."name"             AS "conversationName",
          c."type"             AS "conversationType",
          u."name"             AS "senderName",
          (
            SELECT a."name" FROM "Attachment" a
            WHERE a."messageId" = m."id"
            ORDER BY a."createdAt" ASC, a."id" ASC
            LIMIT 1
          )                    AS "attachmentName"
        FROM "Message" m
        JOIN "Conversation" c ON c."id" = m."conversationId"
        JOIN "ConversationMember" cm
          ON cm."conversationId" = m."conversationId" AND cm."userId" = ${input.userId}
        LEFT JOIN "User" u ON u."id" = m."senderId"
        WHERE m."revokedAt" IS NULL
          AND cm."hiddenAt" IS NULL
          AND (${beforeSeq}::int IS NULL OR m."seq" < ${beforeSeq}::int)
          AND (${conversationId}::text IS NULL OR m."conversationId" = ${conversationId}::text)
          AND (${senderId}::text IS NULL OR m."senderId" = ${senderId}::text)
          AND (${from}::timestamp(3) IS NULL OR m."createdAt" >= ${from}::timestamp(3))
          AND (${to}::timestamp(3) IS NULL OR m."createdAt" <= ${to}::timestamp(3))
          AND (
            ${beforeCreatedAt}::timestamp(3) IS NULL
            OR m."createdAt" < ${beforeCreatedAt}::timestamp(3)
            OR (
              m."createdAt" = ${beforeCreatedAt}::timestamp(3)
              AND m."id" < ${beforeId}::text
            )
          )
          AND (
            COALESCE(m."content"->>'text', '') ILIKE ${pattern}
            OR EXISTS (
              SELECT 1 FROM "Attachment" a2
              WHERE a2."messageId" = m."id" AND a2."name" ILIKE ${pattern}
            )
          )
        ORDER BY m."createdAt" DESC, m."id" DESC
        LIMIT ${input.limit}::int
      `

      return rows.map((row) => ({
        message: {
          id: row.id,
          conversationId: row.conversationId,
          seq: row.seq,
          senderId: row.senderId,
          type: row.type,
          content: parseContentText(row.contentText),
          createdAt: row.createdAt,
          editedAt: row.editedAt,
          revokedAt: row.revokedAt
        },
        conversationName: row.conversationName,
        conversationType: toConversationType(row.conversationType),
        senderName: row.senderName,
        attachmentName: row.attachmentName
      }))
    }
  }

  const attachments: AttachmentRepo = {
    async create(input): Promise<AttachmentRow> {
      const row = await prisma.attachment.create({
        data: {
          messageId: input.messageId,
          uploaderId: input.uploaderId,
          kind: input.kind,
          objectKey: input.objectKey,
          name: input.name,
          size: input.size,
          mime: input.mime,
          width: input.width,
          height: input.height,
          duration: input.duration
        }
      })
      return toAttachmentRow(row)
    },

    async findById(id: string): Promise<AttachmentRow | null> {
      const row = await prisma.attachment.findUnique({ where: { id } })
      return row ? toAttachmentRow(row) : null
    },

    async attachToMessage(
      ids: string[],
      messageId: string,
      uploaderId: string
    ): Promise<number> {
      if (ids.length === 0) return 0
      // 条件更新一次性完成「本人 + 未绑定」校验：别人的、已绑定的都不会被改动
      const result = await prisma.attachment.updateMany({
        where: { id: { in: ids }, uploaderId, messageId: null },
        data: { messageId }
      })
      return result.count
    },

    async listByMessage(messageId: string): Promise<AttachmentRow[]> {
      const rows = await prisma.attachment.findMany({
        where: { messageId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
      })
      return rows.map(toAttachmentRow)
    },

    async listByConversation(input): Promise<AttachmentWithMessageRow[]> {
      // 「消息未撤回」写在关系过滤里：撤回只改 revokedAt，附件行仍保留，
      // 那种附件不能再出现在群文件里（否则撤回就等于没撤回）。
      const where: Prisma.AttachmentWhereInput = {
        messageId: { not: null },
        message: { conversationId: input.conversationId, revokedAt: null }
      }
      if (input.kind !== undefined) where.kind = input.kind
      if (input.before !== undefined) {
        // keyset：同一毫秒内可能有多条，只比较 createdAt 会漏行
        where.OR = [
          { createdAt: { lt: input.before.createdAt } },
          { createdAt: input.before.createdAt, id: { lt: input.before.id } }
        ]
      }

      const rows = await prisma.attachment.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: Math.max(1, Math.floor(input.limit))
      })
      // messageId 条件已排除 NULL，这里只做类型收窄
      return rows.flatMap((row) =>
        row.messageId === null
          ? []
          : [{ attachment: toAttachmentRow(row), messageId: row.messageId }]
      )
    },

    async listByMessageIds(messageIds: string[]): Promise<Map<string, AttachmentRow[]>> {
      const grouped = new Map<string, AttachmentRow[]>()
      if (messageIds.length === 0) return grouped

      // 一次 in 查询取齐整页附件：消息列表不允许逐条查（N+1）
      const rows = await prisma.attachment.findMany({
        where: { messageId: { in: [...new Set(messageIds)] } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
      })
      for (const row of rows) {
        // messageId 为 null 的行不会命中 in 条件，这里只做类型收窄
        if (row.messageId === null) continue
        const attachment = toAttachmentRow(row)
        const list = grouped.get(row.messageId)
        if (list === undefined) {
          grouped.set(row.messageId, [attachment])
        } else {
          list.push(attachment)
        }
      }
      return grouped
    },

    async listOlderThanUnbound(cutoff: Date): Promise<AttachmentRow[]> {
      // 只查不删：清理方要先按 objectKey 确认没有其它引用，再删对象、最后删行
      // （顺序见 cleanupOrphanAttachments）。objectKey 因转发副本可以有多行共享。
      const rows = await prisma.attachment.findMany({
        where: { messageId: null, createdAt: { lt: cutoff } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
      })
      return rows.map(toAttachmentRow)
    },

    async countByObjectKey(objectKey: string, excludeId: string): Promise<number> {
      // 排除待清理的这一行，数它之外还有多少行（绑定/未绑定都算）：任何一行都是对象的引用
      return prisma.attachment.count({
        where: { objectKey, id: { not: excludeId } }
      })
    },

    async deleteUnbound(id: string): Promise<boolean> {
      // 条件删除：查与删之间若刚被消息绑定，deleteMany 会落空，而不是误删正在使用的附件
      const result = await prisma.attachment.deleteMany({
        where: { id, messageId: null }
      })
      return result.count > 0
    }
  }

  const uploads: UploadRepo = {
    async create(input): Promise<UploadRow> {
      const row = await prisma.upload.create({ data: { ...input, status: 'pending' } })
      return toUploadRow(row)
    },

    async findById(id: string): Promise<UploadRow | null> {
      const row = await prisma.upload.findUnique({ where: { id } })
      return row === null ? null : toUploadRow(row)
    },

    async updateStatus(id, patch): Promise<UploadRow | null> {
      const data: Prisma.UploadUpdateManyMutationInput = { status: patch.status }
      if (patch.attachmentId !== undefined) data.attachmentId = patch.attachmentId
      await prisma.upload.updateMany({ where: { id }, data })
      const row = await prisma.upload.findUnique({ where: { id } })
      return row === null ? null : toUploadRow(row)
    },

    async claimForCompletion(id: string): Promise<UploadRow | null> {
      const updated = await prisma.upload.updateMany({
        where: { id, status: 'pending' },
        data: { status: 'completing' }
      })
      if (updated.count === 0) return null
      const row = await prisma.upload.findUnique({ where: { id } })
      return row === null ? null : toUploadRow(row)
    },

    async pendingUsage(uploaderId: string): Promise<{ count: number; bytes: number }> {
      const now = new Date()
      const [count, sum] = await Promise.all([
        prisma.upload.count({
          where: { uploaderId, status: 'pending', expiresAt: { gt: now } }
        }),
        prisma.upload.aggregate({
          where: { uploaderId, status: 'pending', expiresAt: { gt: now } },
          _sum: { size: true }
        })
      ])
      return { count, bytes: sum._sum.size ?? 0 }
    },

    async listExpiredPending(now: Date): Promise<UploadRow[]> {
      const rows = await prisma.upload.findMany({
        where: { status: { in: ['pending', 'completing'] }, expiresAt: { lt: now } }
      })
      return rows.map(toUploadRow)
    },

    async listFinishedBefore(cutoff: Date): Promise<UploadRow[]> {
      const rows = await prisma.upload.findMany({
        where: { status: { in: ['completed', 'aborted'] }, expiresAt: { lt: cutoff } }
      })
      return rows.map(toUploadRow)
    },

    async deleteById(id: string): Promise<void> {
      await prisma.upload.deleteMany({ where: { id } })
    }
  }

  const reactions: ReactionRepo = {
    async add(input): Promise<void> {
      try {
        await prisma.messageReaction.create({
          data: { messageId: input.messageId, userId: input.userId, emoji: input.emoji }
        })
      } catch (error) {
        // 唯一键冲突 = 重复添加（幂等）；不覆盖已有 createdAt，保留首次回应顺序
        if (!isUniqueViolation(error)) throw error
      }
    },

    async remove(input): Promise<void> {
      await prisma.messageReaction.deleteMany({
        where: { messageId: input.messageId, userId: input.userId, emoji: input.emoji }
      })
    },

    async listByMessageIds(messageIds: string[]): Promise<Map<string, ReactionSummary[]>> {
      const grouped = new Map<string, ReactionSummary[]>()
      const unique = [...new Set(messageIds)]
      if (unique.length === 0) return grouped
      const rows = await prisma.messageReaction.findMany({
        where: { messageId: { in: unique } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
      })
      for (const row of rows) {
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

  const favorites: FavoriteRepo = {
    async create(input: FavoriteCreateInput): Promise<FavoriteRow> {
      try {
        const row = await prisma.favorite.create({
          data: {
            userId: input.userId,
            messageId: input.messageId,
            conversationId: input.conversationId,
            note: input.note,
            text: input.text,
            type: input.type,
            senderName: input.senderName,
            conversationName: input.conversationName,
            seq: input.seq,
            messageCreatedAt: input.messageCreatedAt
          }
        })
        return toFavoriteRow(row)
      } catch (error) {
        // 重复收藏命中 (userId, messageId) 唯一键：返回已有那条，不覆盖、不报错。
        // 用唯一键兜底而不是「先查后插」：两个并发请求同时收藏同一条时，先查后插会都通过检查。
        if (isUniqueViolation(error)) {
          const existing = await prisma.favorite.findUnique({
            where: { userId_messageId: { userId: input.userId, messageId: input.messageId } }
          })
          if (existing) return toFavoriteRow(existing)
        }
        throw error
      }
    },

    async findByUserAndMessage(userId: string, messageId: string): Promise<FavoriteRow | null> {
      const row = await prisma.favorite.findUnique({
        where: { userId_messageId: { userId, messageId } }
      })
      return row ? toFavoriteRow(row) : null
    },

    async delete(userId: string, messageId: string): Promise<boolean> {
      // deleteMany 而非 delete：不存在时静默成功（取消收藏是幂等的）
      const result = await prisma.favorite.deleteMany({ where: { userId, messageId } })
      return result.count > 0
    },

    async list(input: FavoriteListInput): Promise<FavoriteRow[]> {
      const where: Prisma.FavoriteWhereInput = { userId: input.userId }
      if (input.conversationId !== undefined) where.conversationId = input.conversationId
      if (input.before !== undefined) {
        // keyset 分页：同一毫秒内可能有多条，仅比较 createdAt 会漏行，
        // 因此用 (createdAt, id) 的严格小于组合（与审计列表同一套写法）
        where.OR = [
          { createdAt: { lt: input.before.createdAt } },
          { createdAt: input.before.createdAt, id: { lt: input.before.id } }
        ]
      }

      const rows = await prisma.favorite.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: Math.max(1, Math.floor(input.limit))
      })
      return rows.map(toFavoriteRow)
    }
  }

  const todos: GroupTodoRepo = {
    async create(input: GroupTodoCreateInput): Promise<GroupTodoRow> {
      const row = await prisma.groupTodo.create({
        data: {
          conversationId: input.conversationId,
          creatorId: input.creatorId,
          text: input.text,
          assigneeId: input.assigneeId
        }
      })
      return toGroupTodoRow(row)
    },

    async findById(id: string): Promise<GroupTodoRow | null> {
      const row = await prisma.groupTodo.findUnique({ where: { id } })
      return row === null ? null : toGroupTodoRow(row)
    },

    async list(input: { conversationId: string; done?: boolean }): Promise<GroupTodoRow[]> {
      const where: Prisma.GroupTodoWhereInput = { conversationId: input.conversationId }
      if (input.done !== undefined) where.done = input.done

      // done 升序 = 未完成在前（PostgreSQL 里 false < true），完成的待办置底；
      // 同一组内按创建时间倒序，最新的在上面
      const rows = await prisma.groupTodo.findMany({
        where,
        orderBy: [{ done: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }]
      })
      return rows.map(toGroupTodoRow)
    },

    async setDone(input: {
      id: string
      done: boolean
      doneBy: string | null
      doneAt: Date | null
    }): Promise<GroupTodoRow | null> {
      // updateMany 而非 update：不存在时返回 null 而不是抛 P2025，与 fake 同语义
      const updated = await prisma.groupTodo.updateMany({
        where: { id: input.id },
        data: { done: input.done, doneBy: input.doneBy, doneAt: input.doneAt }
      })
      if (updated.count === 0) return null
      const row = await prisma.groupTodo.findUnique({ where: { id: input.id } })
      return row === null ? null : toGroupTodoRow(row)
    },

    async remove(id: string): Promise<boolean> {
      const result = await prisma.groupTodo.deleteMany({ where: { id } })
      return result.count > 0
    }
  }

  const drafts: DraftRepo = {
    async find(userId: string, conversationId: string): Promise<DraftRow | null> {
      const row = await prisma.draft.findUnique({
        where: { userId_conversationId: { userId, conversationId } }
      })
      return row === null ? null : toDraftRow(row)
    },

    async save(input: { userId: string; conversationId: string; text: string }): Promise<DraftRow> {
      // upsert 而不是「先查后插」：两端同时输入时唯一键保证只留一条，
      // updatedAt 由 @updatedAt 在每次覆盖时刷新，客户端据此判定哪端更新。
      const row = await prisma.draft.upsert({
        where: {
          userId_conversationId: { userId: input.userId, conversationId: input.conversationId }
        },
        create: {
          userId: input.userId,
          conversationId: input.conversationId,
          text: input.text
        },
        update: { text: input.text }
      })
      return toDraftRow(row)
    },

    async remove(userId: string, conversationId: string): Promise<void> {
      // deleteMany 而非 delete：没有草稿时也静默成功（清空是幂等的）
      await prisma.draft.deleteMany({ where: { userId, conversationId } })
    }
  }

  const notificationSettings: NotificationSettingRepo = {
    async get(userId: string): Promise<NotificationSettingRow | null> {
      const row = await prisma.userNotificationSetting.findUnique({ where: { userId } })
      return row === null ? null : row
    },

    async upsert(userId: string, patch: NotificationSettingPatch): Promise<NotificationSettingRow> {
      // 部分更新：create 时未传字段走库默认值，update 时只写传入的字段；
      // updatedAt 由 @updatedAt 在每次写入时自动刷新
      const row = await prisma.userNotificationSetting.upsert({
        where: { userId },
        create: { userId, ...patch },
        update: patch
      })
      return row
    }
  }

  const presence: PresenceRepo = {
    async find(userId: string): Promise<PresenceRow | null> {
      const row = await prisma.userPresence.findUnique({ where: { userId } })
      return row === null ? null : toPresenceRow(row)
    },

    async findMany(userIds: string[]): Promise<Map<string, PresenceRow>> {
      const unique = [...new Set(userIds)]
      if (unique.length === 0) return new Map()
      const rows = await prisma.userPresence.findMany({ where: { userId: { in: unique } } })
      return new Map(rows.map((row) => [row.userId, toPresenceRow(row)]))
    },

    async upsert(userId: string, patch: PresenceUpsertInput): Promise<PresenceRow> {
      // create 分支补齐缺省值（status online、custom 全 null）；
      // update 分支只写 !== undefined 的字段，未传字段保持原值
      const update: Prisma.UserPresenceUpdateInput = {}
      if (patch.status !== undefined) update.status = patch.status
      if (patch.customStatus !== undefined) update.customStatus = patch.customStatus
      if (patch.customEmoji !== undefined) update.customEmoji = patch.customEmoji
      if (patch.customExpiresAt !== undefined) update.customExpiresAt = patch.customExpiresAt

      const row = await prisma.userPresence.upsert({
        where: { userId },
        create: {
          userId,
          status: patch.status ?? 'online',
          customStatus: patch.customStatus ?? null,
          customEmoji: patch.customEmoji ?? null,
          customExpiresAt: patch.customExpiresAt ?? null
        },
        update
      })
      return toPresenceRow(row)
    },

    async clearExpiredCustom(now: Date): Promise<number> {
      // 只清自定义字段与到期时间，绝不动手动 status；customExpiresAt 为 NULL 的行不会被 lte 命中
      const result = await prisma.userPresence.updateMany({
        where: { customExpiresAt: { lte: now } },
        data: { customStatus: null, customEmoji: null, customExpiresAt: null }
      })
      return result.count
    }
  }

  const bots: BotRepo = {
    async create(input: BotCreateInput): Promise<BotRow> {
      const row = await prisma.bot.create({
        data: {
          userId: input.userId,
          name: input.name,
          systemPrompt: input.systemPrompt,
          model: input.model,
          ...(input.mode === undefined ? {} : { mode: input.mode }),
          ...(input.webhookUrl === undefined ? {} : { webhookUrl: input.webhookUrl }),
          ...(input.webhookSecret === undefined ? {} : { webhookSecret: input.webhookSecret }),
          ...(input.appId === undefined ? {} : { appId: input.appId })
        }
      })
      return toBotRow(row)
    },

    async findById(id: string): Promise<BotRow | null> {
      const row = await prisma.bot.findUnique({ where: { id } })
      return row === null ? null : toBotRow(row)
    },

    async findByUserId(userId: string): Promise<BotRow | null> {
      const row = await prisma.bot.findUnique({ where: { userId } })
      return row === null ? null : toBotRow(row)
    },

    async findByAppId(appId: string): Promise<BotRow | null> {
      // appId 不是唯一键：多个机器人可共用一个应用，取最新创建的一个作为工具接口身份
      const row = await prisma.bot.findFirst({
        where: { appId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }]
      })
      return row === null ? null : toBotRow(row)
    },

    async list(): Promise<BotRow[]> {
      const rows = await prisma.bot.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })
      return rows.map(toBotRow)
    },

    async update(id: string, patch: BotUpdateInput): Promise<BotRow | null> {
      // updateMany 避免不存在时抛 P2025；部分更新只写传入字段
      await prisma.bot.updateMany({ where: { id }, data: patch })
      const row = await prisma.bot.findUnique({ where: { id } })
      return row === null ? null : toBotRow(row)
    }
  }

  const apps: AppRepo = {
    async create(input: AppCreateInput): Promise<AppRow> {
      const row = await prisma.app.create({
        data: {
          name: input.name,
          keyHash: input.keyHash,
          keyPrefix: input.keyPrefix,
          createdBy: input.createdBy
        }
      })
      return toAppRow(row)
    },

    async findById(id: string): Promise<AppRow | null> {
      const row = await prisma.app.findUnique({ where: { id } })
      return row === null ? null : toAppRow(row)
    },

    async findByKeyHash(keyHash: string): Promise<AppRow | null> {
      const row = await prisma.app.findUnique({ where: { keyHash } })
      return row === null ? null : toAppRow(row)
    },

    async list(): Promise<AppRow[]> {
      const rows = await prisma.app.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })
      return rows.map(toAppRow)
    },

    async update(id: string, patch: AppUpdateInput): Promise<AppRow | null> {
      // updateMany 避免不存在时抛 P2025；undefined 字段 Prisma 会自动忽略
      await prisma.app.updateMany({ where: { id }, data: patch })
      const row = await prisma.app.findUnique({ where: { id } })
      return row === null ? null : toAppRow(row)
    },

    async touchLastUsed(id: string, at: Date): Promise<void> {
      // 只更新 lastUsedAt：鉴权成功后的旁路记录，失败也不影响消息发送
      await prisma.app.updateMany({ where: { id }, data: { lastUsedAt: at } })
    }
  }

  const calls: CallRepo = {
    async create(input: CallCreateInput): Promise<CallRow> {
      const row = await prisma.call.create({
        data: {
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
          participants: {
            create: input.participants.map((item) => ({ userId: item.userId, role: item.role }))
          }
        }
      })
      return toCallRow(row)
    },

    async findById(id: string): Promise<CallRow | null> {
      const row = await prisma.call.findUnique({ where: { id } })
      return row === null ? null : toCallRow(row)
    },

    async findByRoomName(roomName: string): Promise<CallRow | null> {
      const row = await prisma.call.findUnique({ where: { roomName } })
      return row === null ? null : toCallRow(row)
    },

    async findActiveOrRingingForConversation(conversationId: string): Promise<CallRow | null> {
      const row = await prisma.call.findFirst({
        where: { conversationId, status: { in: ['ringing', 'active'] } },
        orderBy: { createdAt: 'desc' }
      })
      return row === null ? null : toCallRow(row)
    },

    async listRingingForCallee(calleeId: string, createdAfter: Date): Promise<CallRow[]> {
      const rows = await prisma.call.findMany({
        where: { calleeId, status: 'ringing', createdAt: { gte: createdAfter } },
        orderBy: { createdAt: 'desc' }
      })
      return rows.map(toCallRow)
    },

    async listExpiredRinging(cutoff: Date): Promise<CallRow[]> {
      const rows = await prisma.call.findMany({
        where: { status: 'ringing', createdAt: { lt: cutoff } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
      })
      return rows.map(toCallRow)
    },

    async markMissedIfRinging(id: string, endedAt: Date): Promise<CallRow | null> {
      const updated = await prisma.call.updateMany({
        where: { id, status: 'ringing' },
        data: { status: 'missed', endedAt }
      })
      if (updated.count === 0) return null
      const row = await prisma.call.findUnique({ where: { id } })
      return row === null ? null : toCallRow(row)
    },

    async listHistoryForUser(input): Promise<CallRow[]> {
      const membership: Prisma.CallWhereInput =
        input.filter === 'missed'
          ? {
              kind: 'direct',
              calleeId: input.userId,
              status: { in: ['missed', 'cancelled'] }
            }
          : {
              OR: [
                {
                  kind: 'direct',
                  OR: [{ creatorId: input.userId }, { calleeId: input.userId }]
                },
                {
                  kind: 'meeting',
                  OR: [
                    { creatorId: input.userId },
                    { participants: { some: { userId: input.userId } } }
                  ]
                }
              ]
            }
      const where: Prisma.CallWhereInput =
        input.before === undefined
          ? membership
          : {
              AND: [
                membership,
                {
                  OR: [
                    { createdAt: { lt: input.before.createdAt } },
                    { createdAt: input.before.createdAt, id: { lt: input.before.id } }
                  ]
                }
              ]
            }
      const rows = await prisma.call.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: Math.max(1, Math.floor(input.limit))
      })
      return rows.map(toCallRow)
    },

    async countUnseenMissed(userId: string): Promise<number> {
      return prisma.call.count({
        where: {
          kind: 'direct',
          calleeId: userId,
          status: { in: ['missed', 'cancelled'] },
          missedSeenAt: null
        }
      })
    },

    async markMissedSeen(userId: string, now: Date): Promise<number> {
      const result = await prisma.call.updateMany({
        where: {
          kind: 'direct',
          calleeId: userId,
          status: { in: ['missed', 'cancelled'] },
          missedSeenAt: null
        },
        data: { missedSeenAt: now }
      })
      return result.count
    },

    async updateStatus(id: string, patch: CallStatusPatch): Promise<CallRow | null> {
      const data: Prisma.CallUpdateManyMutationInput = { status: patch.status }
      if (patch.acceptedAt !== undefined) data.acceptedAt = patch.acceptedAt
      if (patch.endedAt !== undefined) data.endedAt = patch.endedAt
      // updateMany 避免记录不存在时抛 P2025；返回值由随后的一次查询补齐
      await prisma.call.updateMany({ where: { id }, data })
      const row = await prisma.call.findUnique({ where: { id } })
      return row === null ? null : toCallRow(row)
    },

    async updateStatusFrom(id: string, from: CallStatus, patch: CallStatusPatch): Promise<CallRow | null> {
      const data: Prisma.CallUpdateManyMutationInput = { status: patch.status }
      if (patch.acceptedAt !== undefined) data.acceptedAt = patch.acceptedAt
      if (patch.endedAt !== undefined) data.endedAt = patch.endedAt
      const updated = await prisma.call.updateMany({ where: { id, status: from }, data })
      if (updated.count === 0) return null
      const row = await prisma.call.findUnique({ where: { id } })
      return row === null ? null : toCallRow(row)
    },

    async listParticipants(callId: string): Promise<CallParticipantRow[]> {
      const rows = await prisma.callParticipant.findMany({
        where: { callId },
        orderBy: [{ joinedAt: 'asc' }, { userId: 'asc' }]
      })
      return rows.map(toCallParticipantRow)
    },

    async findParticipant(callId: string, userId: string): Promise<CallParticipantRow | null> {
      const row = await prisma.callParticipant.findUnique({
        where: { callId_userId: { callId, userId } }
      })
      return row === null ? null : toCallParticipantRow(row)
    },

    async upsertParticipant(
      callId: string,
      userId: string,
      role: CallParticipantRole = 'member'
    ): Promise<CallParticipantRow> {
      const row = await prisma.callParticipant.upsert({
        where: { callId_userId: { callId, userId } },
        create: { callId, userId, role },
        // 已存在时保持原角色（例如主持人再次加入不会降级成 member）
        update: {}
      })
      return toCallParticipantRow(row)
    },

    async markJoined(callId: string, userId: string): Promise<void> {
      const existing = await prisma.callParticipant.findUnique({
        where: { callId_userId: { callId, userId } }
      })
      const now = new Date()
      if (existing === null) {
        await prisma.callParticipant.create({
          data: { callId, userId, role: 'member', joinedAt: now }
        })
        return
      }
      await prisma.callParticipant.update({
        where: { callId_userId: { callId, userId } },
        data: { joinedAt: existing.joinedAt ?? now, leftAt: null }
      })
    },

    async markLeft(callId: string, userId: string): Promise<void> {
      await prisma.callParticipant.updateMany({
        where: { callId, userId },
        data: { leftAt: new Date() }
      })
    },

    async markRemoved(callId: string, userId: string): Promise<void> {
      await prisma.callParticipant.updateMany({
        where: { callId, userId },
        data: { removed: true, leftAt: new Date() }
      })
    }
  }

  const calendar: CalendarRepo = {
    async create(input: CalendarEventCreateInput): Promise<CalendarEventRow> {
      const row = await prisma.calendarEvent.create({ data: input })
      return row
    },

    async findById(id: string): Promise<CalendarEventRow | null> {
      const row = await prisma.calendarEvent.findUnique({ where: { id } })
      return row ?? null
    },

    async listInRange(ownerId: string, from: Date, to: Date): Promise<CalendarEventRow[]> {
      const rows = await prisma.calendarEvent.findMany({
        where: {
          ownerId,
          startAt: { lt: to },
          endAt: { gt: from }
        },
        orderBy: [{ startAt: 'asc' }, { id: 'asc' }]
      })
      return rows
    },

    async update(id: string, patch: CalendarEventPatch): Promise<CalendarEventRow | null> {
      const data: Prisma.CalendarEventUpdateManyMutationInput = {}
      if (patch.title !== undefined) data.title = patch.title
      if (patch.description !== undefined) data.description = patch.description
      if (patch.location !== undefined) data.location = patch.location
      if (patch.startAt !== undefined) data.startAt = patch.startAt
      if (patch.endAt !== undefined) data.endAt = patch.endAt
      if (patch.allDay !== undefined) data.allDay = patch.allDay
      if (patch.remindMinutes !== undefined) data.remindMinutes = patch.remindMinutes
      const result = await prisma.calendarEvent.updateMany({ where: { id }, data })
      if (result.count === 0) return null
      const row = await prisma.calendarEvent.findUnique({ where: { id } })
      return row ?? null
    },

    async remove(id: string): Promise<boolean> {
      const result = await prisma.calendarEvent.deleteMany({ where: { id } })
      return result.count > 0
    }
  }

  const drive: DriveRepo = {
    async create(input: DriveItemCreateInput): Promise<DriveItemRow> {
      const row = await prisma.driveItem.create({ data: input })
      return toDriveItemRow(row)
    },

    async findById(id: string): Promise<DriveItemRow | null> {
      const row = await prisma.driveItem.findUnique({ where: { id } })
      return row === null ? null : toDriveItemRow(row)
    },

    async listChildren(
      ownerId: string,
      parentId: string | null,
      includeDeleted = false
    ): Promise<DriveItemRow[]> {
      const rows = await prisma.driveItem.findMany({
        where: {
          ownerId,
          parentId,
          ...(includeDeleted ? {} : { deletedAt: null })
        },
        orderBy: [{ kind: 'asc' }, { name: 'asc' }, { id: 'asc' }]
      })
      return rows.map(toDriveItemRow)
    },

    async listAll(ownerId: string): Promise<DriveItemRow[]> {
      const rows = await prisma.driveItem.findMany({
        where: { ownerId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
      })
      return rows.map(toDriveItemRow)
    },

    async update(id: string, patch: DriveItemPatch): Promise<DriveItemRow | null> {
      const data: Prisma.DriveItemUpdateManyMutationInput = {}
      if (patch.name !== undefined) data.name = patch.name
      if (patch.parentId !== undefined) data.parentId = patch.parentId
      const result = await prisma.driveItem.updateMany({ where: { id }, data })
      if (result.count === 0) return null
      const row = await prisma.driveItem.findUnique({ where: { id } })
      return row === null ? null : toDriveItemRow(row)
    },

    async softDeleteMany(ids: string[], deletedAt: Date): Promise<number> {
      if (ids.length === 0) return 0
      const result = await prisma.driveItem.updateMany({
        where: { id: { in: ids }, deletedAt: null },
        data: { deletedAt }
      })
      return result.count
    },

    async restoreMany(ids: string[]): Promise<number> {
      if (ids.length === 0) return 0
      const result = await prisma.driveItem.updateMany({
        where: { id: { in: ids }, deletedAt: { not: null } },
        data: { deletedAt: null }
      })
      return result.count
    },

    async deleteMany(ids: string[]): Promise<number> {
      if (ids.length === 0) return 0
      const result = await prisma.driveItem.deleteMany({ where: { id: { in: ids } } })
      return result.count
    }
  }

  const ssoCredentials: SsoCredentialRepo = {
    async save(userId: string, refreshCipher: string): Promise<void> {
      await prisma.ssoCredential.upsert({
        where: { userId },
        create: { userId, refreshCipher },
        update: { refreshCipher }
      })
    },

    async find(userId: string): Promise<{ userId: string; refreshCipher: string } | null> {
      const row = await prisma.ssoCredential.findUnique({ where: { userId } })
      return row === null ? null : { userId: row.userId, refreshCipher: row.refreshCipher }
    },

    async remove(userId: string): Promise<void> {
      await prisma.ssoCredential.deleteMany({ where: { userId } })
    }
  }

  const dailyBriefs: DailyBriefRepo = {
    async findByUserDate(userId: string, briefDate: string): Promise<DailyBriefRow | null> {
      const row = await prisma.dailyBrief.findUnique({
        where: { userId_briefDate: { userId, briefDate } }
      })
      return row === null
        ? null
        : {
            id: row.id,
            userId: row.userId,
            briefDate: row.briefDate,
            payload: row.payload,
            generatedAt: row.generatedAt,
            updatedAt: row.updatedAt
          }
    },

    async save(input: DailyBriefSaveInput): Promise<DailyBriefRow> {
      const payload = input.payload as Prisma.InputJsonValue
      const row = await prisma.dailyBrief.upsert({
        where: { userId_briefDate: { userId: input.userId, briefDate: input.briefDate } },
        create: {
          userId: input.userId,
          briefDate: input.briefDate,
          payload,
          generatedAt: new Date()
        },
        update: {
          payload,
          generatedAt: new Date()
        }
      })
      return {
        id: row.id,
        userId: row.userId,
        briefDate: row.briefDate,
        payload: row.payload,
        generatedAt: row.generatedAt,
        updatedAt: row.updatedAt
      }
    }
  }

  const audit: AuditRepo = {
    async append(input: AuditAppendInput): Promise<AuditLogRow> {
      const row = await prisma.auditLog.create({
        data: {
          actorId: input.actorId,
          action: input.action,
          targetType: input.targetType,
          targetId: input.targetId ?? null,
          // undefined 表示「这条记录没有元数据」，写进 jsonb 的 NULL 与空对象语义不同，不能合并
          detail: input.detail === undefined ? undefined : (input.detail as Prisma.InputJsonValue),
          ip: input.ip
        }
      })
      return toAuditLogRow(row)
    },

    async list(input: AuditQueryInput): Promise<AuditLogRow[]> {
      const where: Prisma.AuditLogWhereInput = {}
      if (input.action !== undefined) where.action = input.action
      if (input.actorId !== undefined) where.actorId = input.actorId
      if (input.from !== undefined || input.to !== undefined) {
        where.createdAt = {
          ...(input.from === undefined ? {} : { gte: input.from }),
          ...(input.to === undefined ? {} : { lte: input.to })
        }
      }
      if (input.before !== undefined) {
        // keyset 分页：同一毫秒内可能有几十条（批量操作），只按 createdAt 比较会漏行，
        // 因此用 (createdAt, id) 组成严格小于的二元组
        where.OR = [
          { createdAt: { lt: input.before.createdAt } },
          { createdAt: input.before.createdAt, id: { lt: input.before.id } }
        ]
      }

      const rows = await prisma.auditLog.findMany({
        where,
        // createdAt 倒序；同一毫秒按 id 倒序，保证翻页顺序稳定可复现
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: Math.max(1, Math.floor(input.limit))
      })
      return rows.map(toAuditLogRow)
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
