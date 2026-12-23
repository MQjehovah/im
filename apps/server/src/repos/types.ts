/** 用户状态：与 SSO 目录同步结果一致，主动停用后为 inactive */
export type UserStatus = 'active' | 'inactive'

/** 用户类型：普通员工 / AI 机器人。机器人也是 User，复用成员与消息链路 */
export type UserType = 'human' | 'bot'

/** 仓储层对外暴露的用户行（只含业务字段，不含数据库内部细节） */
export interface UserRow {
  id: string
  /** SSO 的 sub，也就是工号；逐字保存，绝不 trim / toLowerCase */
  ssoSub: string
  name: string
  dept: string
  status: UserStatus
  /** human | bot；机器人行由管理接口创建，不参与目录同步 */
  type: UserType
  isAdmin: boolean
  /** 最近一次从 SSO 目录同步的时间 */
  syncedAt: Date
}

/** 以 ssoSub 为唯一键同步一个用户所需的数据 */
export interface UpsertUserInput {
  ssoSub: string
  name: string
  dept: string
  status: UserStatus
  isAdmin: boolean
  /** 缺省 human；机器人创建时显式传 bot */
  type?: UserType
}

/** 搜索选项：默认只查在职人员，`includeInactive` 留给日后「查历史发送者 / 管理端」 */
export interface SearchOptions {
  /**
   * 是否把已停用（离职）用户也算进结果，默认 false。
   * 通讯录与人数统计必须同一口径（都只看在职）：两个数字对不上，等于告诉用户「同事名单是错的」。
   */
  includeInactive?: boolean
}

export interface UserRepo {
  upsertBySsoSub(input: UpsertUserInput): Promise<UserRow>
  findBySsoSub(ssoSub: string): Promise<UserRow | null>
  findById(id: string): Promise<UserRow | null>
  /**
   * 批量按 id 取用户，返回 `id -> 行` 的 Map（缺失的 id 不出现在 Map 里）。
   * 消息列表 / 群成员列表必须用它一次取齐：逐条 `findById` 就是 N+1，500 人的群会打 500 次库。
   */
  findByIds(ids: string[]): Promise<Map<string, UserRow>>
  /** 按姓名或工号模糊搜索，默认只含在职用户（见 SearchOptions），按状态、姓名排序，最多返回 limit 条 */
  search(q: string, limit: number, options?: SearchOptions): Promise<UserRow[]>
  /** 统计各在职部门的用户数 */
  listDepartments(): Promise<Array<{ dept: string; count: number }>>
  /** 把不在 activeSsoSubs 里的在职用户标记为 inactive，返回受影响行数 */
  markInactiveExcept(activeSsoSubs: string[]): Promise<number>
  /** 软删机器人时把对应的 User 一并停用；用户不存在时静默返回 */
  updateStatus(id: string, status: UserStatus): Promise<void>
  count(): Promise<number>
  /** 统计在职用户数：目录骤降闸门的基线 */
  countActive(): Promise<number>
  /** 所有用户中最近一次目录同步的时间；没有任何用户时返回 null */
  latestSyncedAt(): Promise<Date | null>
}

/**
 * AI 机器人行：`userId` 指向一条 `User(type='bot')`。
 * 机器人发消息、进群、@ 都复用普通用户链路，Bot 表只额外存「怎么回答」。
 */
export type BotMode = 'external' | 'builtin'

export interface BotRow {
  id: string
  userId: string
  name: string
  /** 外部模式下不再使用的历史字段，保留以兼容旧数据 */
  systemPrompt: string
  /** 历史模型名；IM 已不再调用模型，保留以兼容旧数据 */
  model: string
  /** external = 投递 webhook；builtin 已下线，不再产生回复 */
  mode: BotMode
  /** external 模式的 webhook 地址；mode=external 时必填 */
  webhookUrl: string | null
  /** 可选 HMAC 密钥；未配置时不签名 */
  webhookSecret: string | null
  /** 回复所用的入站应用；payload 里只暴露 appId / keyPrefix */
  appId: string | null
  /** false = 已软删：不再触发，但历史消息的发送者仍能正常显示 */
  enabled: boolean
  createdAt: Date
}

export interface BotCreateInput {
  userId: string
  name: string
  systemPrompt: string
  model: string
  mode?: BotMode
  webhookUrl?: string | null
  webhookSecret?: string | null
  appId?: string | null
}

/** 部分更新：undefined = 不动；null 表示清空可空字段 */
export interface BotUpdateInput {
  name?: string
  systemPrompt?: string
  model?: string
  mode?: BotMode
  webhookUrl?: string | null
  webhookSecret?: string | null
  appId?: string | null
  enabled?: boolean
}

export interface BotRepo {
  create(input: BotCreateInput): Promise<BotRow>
  findById(id: string): Promise<BotRow | null>
  /** 按对应的 User.id 查机器人；触发时从 @ 列表 / 单聊对方反查 */
  findByUserId(userId: string): Promise<BotRow | null>
  /** 按绑定应用查机器人；供 App Key 鉴权的机器人工具接口反查身份 */
  findByAppId(appId: string): Promise<BotRow | null>
  /** 全部机器人，按创建时间倒序 */
  list(): Promise<BotRow[]>
  /** 部分更新；不存在返回 null */
  update(id: string, patch: BotUpdateInput): Promise<BotRow | null>
}

/**
 * 流程入口应用（业务系统接入凭证）。
 *
 * 对外只暴露 `keyPrefix`，**绝不暴露 keyHash**：后者虽不是明文，
 * 但拿到哈希等于拿到离线爆破的素材，管理接口没有理由下发它。
 */
export interface AppRow {
  id: string
  name: string
  keyHash: string
  keyPrefix: string
  enabled: boolean
  createdBy: string
  createdAt: Date
  lastUsedAt: Date | null
}

export interface AppCreateInput {
  name: string
  /** sha256(明文 key) 的 hex；明文只在调用方内存里存在一次 */
  keyHash: string
  /** 明文前 12 字符 */
  keyPrefix: string
  createdBy: string
}

/** 部分更新：undefined = 不动；轮换时同时替换 keyHash 与 keyPrefix */
export interface AppUpdateInput {
  name?: string
  enabled?: boolean
  keyHash?: string
  keyPrefix?: string
}

export interface AppRepo {
  create(input: AppCreateInput): Promise<AppRow>
  findById(id: string): Promise<AppRow | null>
  /** 按密钥哈希反查；**不过滤 enabled**，由调用方判断并统一回 401 */
  findByKeyHash(keyHash: string): Promise<AppRow | null>
  /** 全部应用，按创建时间倒序 */
  list(): Promise<AppRow[]>
  /** 部分更新；不存在返回 null */
  update(id: string, patch: AppUpdateInput): Promise<AppRow | null>
  /** 记录一次成功鉴权的调用时间 */
  touchLastUsed(id: string, at: Date): Promise<void>
}

export interface SessionRepo {
  /** 创建会话，返回 base64url 编码的明文 token（库里只存其 sha256） */
  create(userId: string, ttlMs: number): Promise<string>
  /** 按明文 token 查找未过期会话 */
  find(token: string): Promise<{ userId: string; expiresAt: Date } | null>
  delete(token: string): Promise<void>
  deleteForUser(userId: string): Promise<void>
  /** 清理已过期会话，返回删除条数 */
  deleteExpired(now: Date): Promise<number>
}

/** 会话类型：单聊或群聊 */
export type ConversationType = 'direct' | 'group'

/** 会话状态：群最后一人退出后标记 inactive（不物理删除，历史仍可追溯） */
export type ConversationStatus = 'active' | 'inactive'

/**
 * 仓储层对外暴露的会话行。
 * `lastSeq` 是该会话已分配的最大消息序号，0 表示还没有消息；
 * 消息排序只认 `seq`，绝不用时间戳。
 */
export interface ConversationRow {
  id: string
  type: ConversationType
  /** 群聊名称；单聊为空串（展示名由前端按对方姓名生成） */
  name: string
  /**
   * 群公告（纯文本，最长 2000 字）；单聊与「从未设置过公告」的群都是 null。
   * 会话列表原样下发，前端据此在群会话顶部显示公告条。
   */
  announcement: string | null
  lastSeq: number
  /** active | inactive；inactive 表示群已无人，但仍保留行与历史 */
  status: ConversationStatus
  createdAt: Date
}

/** 群角色：owner 只有一人，admin 可做成员管理，member 只能退群 */
export type GroupRole = 'owner' | 'admin' | 'member'

/** 群成员行：`joinedSeq` 是入群时该会话的 `lastSeq`（不是 0 占位） */
export interface GroupMemberRow {
  userId: string
  role: GroupRole
  joinedSeq: number
  /**
   * 该成员已读到的 seq。前端只用它算群里的「N 人已读」，
   * 接口层（`GET /api/conversations/:id/members`）原样下发，不再为每条消息单独查一次。
   */
  lastReadSeq: number
}

/** 群数据操作；权限与人数上限由业务层判断，仓储层只负责落库 */
export interface GroupRepo {
  /** 建群并把 owner 与 memberIds 一起写入成员表；memberIds 去重且排除 owner 自己 */
  createGroup(input: {
    ownerId: string
    name: string
    memberIds: string[]
  }): Promise<ConversationRow>
  /** 批量拉人：已存在的计入 skipped，新人写入当前 lastSeq 作为 joinedSeq */
  addMembers(conversationId: string, userIds: string[]): Promise<{ added: number; skipped: number }>
  /** 移除成员；返回是否真的删了一行（不在群里返回 false） */
  removeMember(conversationId: string, userId: string): Promise<boolean>
  renameGroup(conversationId: string, name: string): Promise<void>
  /**
   * 设置群公告；`null` 表示清空（读取时与「从未设置」同义）。
   * 长度与权限（owner/admin）由业务层判断，仓储只负责落库。
   */
  setAnnouncement(conversationId: string, announcement: string | null): Promise<void>
  /** 按入群先后返回成员（joinedSeq 升序，同一批按 userId 升序） */
  listMembers(conversationId: string): Promise<GroupMemberRow[]>
  /** 非成员返回 null，避免暴露「群是否存在」 */
  roleOf(conversationId: string, userId: string): Promise<GroupRole | null>
  countMembers(conversationId: string): Promise<number>
  /** 群主转移：旧 owner 降为 admin，目标成员升为 owner；目标不在群里则抛错 */
  transferOwner(conversationId: string, toUserId: string): Promise<void>
  /** 群最后一人退出后把会话标记为 inactive；不物理删除，历史仍可追溯 */
  deactivate(conversationId: string): Promise<void>
}

/** 群公告状态：定时待发布 / 已发布 / 已取消 */
export type AnnouncementStatus = 'scheduled' | 'published' | 'canceled'

/** 群公告行 */
export interface AnnouncementRow {
  id: string
  conversationId: string
  authorId: string
  content: string
  status: AnnouncementStatus
  /** 定时发布时间；立即发布时为空 */
  publishAt: Date | null
  /** 实际发布时间；未发布时为空 */
  publishedAt: Date | null
  /** 是否置顶；同一会话最多只有一条已发布公告为 true */
  pinned: boolean
  createdAt: Date
  updatedAt: Date
}

export interface AnnouncementCreateInput {
  id?: string
  conversationId: string
  authorId: string
  content: string
  status: AnnouncementStatus
  publishAt: Date | null
  publishedAt: Date | null
  pinned: boolean
}

export interface AnnouncementUpdateInput {
  content?: string
  status?: AnnouncementStatus
  publishAt?: Date | null
  publishedAt?: Date | null
  pinned?: boolean
  /** 为 true 时在同一事务内清空该公告全部已读回执（仅编辑正文时使用） */
  clearReads?: boolean
}

export interface AnnouncementListInput {
  conversationId: string
  /** false 只返回 status='published'；true 返回全部状态（含定时与已取消） */
  includeScheduled: boolean
  limit: number
  /** keyset 游标：只返回严格早于 (createdAt, id) 的行 */
  before?: { createdAt: Date; id: string }
}

/** 群公告仓储；权限与正文校验由业务层负责 */
export interface AnnouncementRepo {
  create(input: AnnouncementCreateInput): Promise<AnnouncementRow>
  findById(id: string): Promise<AnnouncementRow | null>
  /** 该会话当前置顶的已发布公告（正常最多一条），按最新创建取 */
  findPinnedPublished(conversationId: string): Promise<AnnouncementRow | null>
  /** 部分更新；clearReads=true 时同事务清空已读；不存在返回 null */
  update(id: string, patch: AnnouncementUpdateInput): Promise<AnnouncementRow | null>
  /** 按 (createdAt DESC, id DESC) 返回，keyset 游标只返回严格更早的行 */
  listForConversation(input: AnnouncementListInput): Promise<AnnouncementRow[]>
  /** 把该会话已发布且置顶的公告取消置顶（可排除指定 id） */
  unpinPublished(conversationId: string, exceptId?: string): Promise<void>
  /** 已到发布时间（publishAt <= now）的定时公告 */
  listDueScheduled(now: Date): Promise<AnnouncementRow[]>
  /** 条件发布：仅当 status='scheduled' 时改为 published 并写 publishedAt；未命中返回 null */
  markPublishedIfScheduled(id: string, now: Date): Promise<AnnouncementRow | null>
  /** 记录已读（幂等：已存在不覆盖原 readAt） */
  markRead(announcementId: string, userId: string, at: Date): Promise<void>
  listReads(announcementId: string): Promise<Array<{ userId: string; readAt: Date }>>
  /** 在给定公告 id 集合里，返回该用户已读的公告 id 集合 */
  listReadAnnouncementIds(userId: string, announcementIds: string[]): Promise<Set<string>>
}

/** 会话成员行；`lastReadSeq` 只能前进，不能回退 */
export interface ConversationMemberRow {
  conversationId: string
  userId: string
  role: string
  /** 入群时的会话 `lastSeq`，用于日后「入群前的历史是否需要补」 */
  joinedSeq: number
  lastReadSeq: number
  /** 个人隐藏会话时间；NULL = 未隐藏（可选以兼容旧构造处） */
  hiddenAt?: Date | null
}

/**
 * 会话偏好：每人每会话一份，存在 `ConversationMember` 上。
 *
 * 必须是「用户 × 会话」维度：写在 `Conversation` 上会让一个人的置顶/静音
 * 影响同群所有人。列表与 PATCH 接口都只读写当前登录人的这一份。
 */
export interface ConversationPrefsRow {
  conversationId: string
  userId: string
  /** 置顶时间；null = 未置顶（按它倒序排列多个置顶） */
  pinnedAt: Date | null
  /** 免打扰截止时间；null = 不静音（永久用 now + 100 年表示） */
  mutedUntil: Date | null
  /** 手动标记未读的时间；null = 无标记 */
  markedAt: Date | null
}

/**
 * 偏好部分更新：**只写传入的字段**，`undefined` = 不动，`null` = 清空。
 * 这样 `{ pinned: true }` 不会顺手把免打扰关掉。
 */
export interface ConversationPrefsPatch {
  pinnedAt?: Date | null
  mutedUntil?: Date | null
  markedAt?: Date | null
}

/** 消息行；`seq` 由服务端在事务内分配，一旦分配永不改变 */
export interface MessageRow {
  id: string
  conversationId: string
  seq: number
  senderId: string
  type: string
  content: unknown
  createdAt: Date
  /** 最近一次编辑时间；为空表示未编辑过。编辑只改 content，seq、附件与收藏快照不受影响 */
  editedAt: Date | null
  /**
   * 撤回时间；为空表示正常消息。
   * 撤回不物理删除：`seq`、原文与附件行都保留（审计需要），只是读取时不再下发内容。
   */
  revokedAt: Date | null
}

/**
 * 会话列表里的「最后一条消息」摘要。
 *
 * 只给列表展示用的最小字段：正文已按类型渲染成单行文案（超长截断），
 * 附件文件名 / 卡片标题这类细节不回传，避免列表接口为一屏摘要多查两张表。
 */
export interface LastMessageSummary {
  seq: number
  /** 单行摘要：正文截断到 60 字，非文本类型给 `[图片]` 这类中文占位 */
  text: string
  senderId: string
  type: string
  createdAt: Date
}

/**
 * 已读位置与未读数由会话成员关系推导，供会话列表直接使用。
 *
 * `lastMessage` / `peerLastReadSeq` 都随列表一次算好：
 * - `lastMessage` 由仓储一条 `DISTINCT ON` 查询取回（空会话为 null），
 *   业务层直接用 `createdAt` 排序，不再逐会话 `findLast`；
 * - `peerLastReadSeq` 只对单聊有意义（群聊为 null）：群成员的已读位置走成员接口，
 *   塞进列表会让响应随群人数膨胀。
 */
export type ConversationWithUnread = ConversationRow & {
  lastReadSeq: number
  /** lastSeq - lastReadSeq，最小为 0 */
  unread: number
  /** 最后一条消息的摘要；还没有消息时为 null */
  lastMessage: LastMessageSummary | null
  /**
   * 单聊里对方的 userId；群聊为 null。
   * 业务层按它批量取用户资料（一次 `findByIds`），不再逐会话读成员表。
   */
  peerId: string | null
  /** 单聊里对方已读到的 seq；群聊为 null */
  peerLastReadSeq: number | null
  /** 当前用户在该会话的置顶时间；null = 未置顶 */
  pinnedAt: Date | null
  /** 当前用户的免打扰截止时间；null = 不静音 */
  mutedUntil: Date | null
  /** 当前用户手动标记未读的时间；null = 无标记 */
  markedAt: Date | null
}

export interface ConversationRepo {
  /** 同一对用户只会有一个单聊会话（参数顺序无关），已存在则返回既有行 */
  createDirect(a: string, b: string): Promise<ConversationRow>
  findById(id: string): Promise<ConversationRow | null>
  /**
   * 该用户参与的全部会话，按创建时间倒序。
   *
   * 每行额外带最后一条消息摘要与单聊对方的已读位置，实现必须是**常数条查询**
   * （不是逐会话查一次）：会话一多，循环里 `findLast` 就是 N+1。
   */
  listForUser(userId: string): Promise<ConversationWithUnread[]>
  isMember(conversationId: string, userId: string): Promise<boolean>
  memberIds(conversationId: string): Promise<string[]>
  /** 标记已读到 seq，返回新的 lastReadSeq；只前进，旧值不会覆盖新值 */
  markRead(conversationId: string, userId: string, seq: number): Promise<number>
  /**
   * 从该用户的会话列表隐藏会话（不影响其他成员/历史）。
   * 同时推进已读到最后一条、清空置顶与标记未读；非成员返回 false。
   */
  hideForUser(conversationId: string, userId: string, now: Date): Promise<boolean>
  /** 取消隐藏（幂等）；非成员静默无操作 */
  unhideForUser(conversationId: string, userId: string): Promise<void>
  /** 取当前用户在该会话的偏好；非成员返回 null */
  prefs(conversationId: string, userId: string): Promise<ConversationPrefsRow | null>
  /**
   * 部分更新偏好（只写传入的字段）；非成员返回 null，不创建也不报错。
   * 幂等性由业务层保证（例如 pinned 只在原本为 null 时写入时间）。
   */
  setPrefs(
    conversationId: string,
    userId: string,
    patch: ConversationPrefsPatch
  ): Promise<ConversationPrefsRow | null>
  /**
   * 清空「标记未读」。
   * - 传 `userId`：只清这个人（进会话 / 自己已读）；
   * - 不传：清该会话全部成员（有人发了新消息，手动标记已经没有意义）。
   */
  clearMarkedAt(conversationId: string, userId?: string): Promise<void>
}

export interface AppendMessageInput {
  conversationId: string
  senderId: string
  /** 客户端生成的幂等键，与 senderId、conversationId 组成唯一约束 */
  clientMsgId: string
  type: string
  content: unknown
}

export interface AppendMessageResult {
  message: MessageRow
  /** true 表示命中 clientMsgId 去重，返回的是已有消息，未消耗新的 seq */
  duplicate: boolean
}

export interface AppendMessageWithAttachmentInput extends AppendMessageInput {
  /**
   * 要绑到这条新消息上的附件 id（本人 + 尚未绑定）。
   * 有值时绑定必须成功，否则整笔事务回滚：消息不落库、`lastSeq` 一并退回。
   */
  attachmentId?: string
}

export interface AppendMessageWithAttachmentResult extends AppendMessageResult {
  /**
   * 新消息绑定的附件；duplicate 时是已有消息上的附件（只读，绝不重新绑定）。
   * 纯文本消息为 null。
   */
  attachment: AttachmentRow | null
}

/**
 * 一个会话的「未读区间」：`seq` 落在 `(afterSeq, upToSeq]` 的消息是当前用户还没读的。
 *
 * 由 `listForUser` 已经在内存里算好的 `lastReadSeq` / `lastSeq` 组装，
 * 查 @ 未读时不需要再读一次成员表。
 */
export interface UnreadMentionRange {
  conversationId: string
  afterSeq: number
  upToSeq: number
}

/**
 * 消息搜索结果行的存储层原值。
 *
 * 只带「查得到」的字段：会话展示名（单聊在库里是空串）、发送者姓名、命中的附件文件名。
 * 摘要截断、单聊对方姓名补齐这类展示逻辑留在业务层，两个实现（Prisma / 内存）才能共用一套口径。
 */
export interface MessageSearchRow {
  message: MessageRow
  /** 会话名原值；单聊为空串，由业务层按对方姓名补 */
  conversationName: string
  conversationType: ConversationType
  /** 发送者姓名；用户行缺失时为 null（业务层回落成「未知用户」） */
  senderName: string | null
  /** 这条消息最早的一条附件文件名；没有附件为 null */
  attachmentName: string | null
}

export interface MessageSearchInput {
  /** 当前用户 id：只有他作为成员的会话里的消息才会被查到（唯一的安全边界） */
  userId: string
  /** 已 trim 过的关键字；匹配正文或附件文件名（大小写不敏感） */
  q: string
  limit: number
  /** 兼容旧接口：只要 seq 小于它的消息；不传表示不限制。同时传 before 时以 before 为准 */
  beforeSeq?: number
  /** 只看指定会话（仍受 userId 成员关系约束，不能绕过权限边界） */
  conversationId?: string
  /** 只看指定发送者 */
  senderId?: string
  /** 起始时间（含） */
  from?: Date
  /** 结束时间（含） */
  to?: Date
  /**
   * keyset 分页游标：只返回严格早于 `(createdAt, id)` 的行。
   * 用游标而不是 offset：翻页期间有新消息写入时不会重复或漏行。
   */
  before?: { createdAt: Date; id: string }
}

/**
 * 收藏行。
 *
 * 除了「指向哪条消息」（messageId / conversationId），还带一份**快照**：
 * text / type / senderName / conversationName / seq / messageCreatedAt 都是收藏当时的值。
 * 原消息之后被撤回、原会话被解散，收藏仍然读得出当时的内容——
 * 这正是「把有价值的对话留下来」与「只存一个消息引用」的区别（见 schema.prisma 的注释）。
 */
export interface FavoriteRow {
  id: string
  userId: string
  /** 原消息 id：只用于去重与跳转 */
  messageId: string
  conversationId: string
  /** 收藏备注，最多 200 字 */
  note: string | null
  /** 正文快照（收藏时截断到 200 字） */
  text: string
  /** 消息类型快照 */
  type: string
  /** 发送者姓名快照 */
  senderName: string
  /** 会话展示名快照（单聊是对方姓名，群聊是群名） */
  conversationName: string
  /** 原消息 seq：跳转与展示用 */
  seq: number
  /** 原消息发送时间 */
  messageCreatedAt: Date
  /** 收藏时间：列表按它倒序 */
  createdAt: Date
}

export interface FavoriteCreateInput {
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
}

/**
 * 收藏列表的 keyset 游标。
 * 用 `(createdAt, id)` 二元组而不是 offset：收藏列表会因取消收藏而变短，
 * offset 翻页会跳过或重复行；同一毫秒内的多条也要有稳定顺序。
 */
export interface FavoriteCursor {
  createdAt: Date
  id: string
}

export interface FavoriteListInput {
  userId: string
  /** 只看某个会话的收藏（消息气泡显示「已收藏」时用）；不传表示全部 */
  conversationId?: string
  /** 最多返回条数 */
  limit: number
  /** 只返回严格早于该游标的行 */
  before?: FavoriteCursor
}

export interface FavoriteRepo {
  /**
   * 新建一条收藏。同一 `(userId, messageId)` 重复收藏不抛错也不覆盖：
   * 返回**已有那条**（幂等），调用方据此给出「已收藏」而不是报错。
   */
  create(input: FavoriteCreateInput): Promise<FavoriteRow>
  findByUserAndMessage(userId: string, messageId: string): Promise<FavoriteRow | null>
  /** 取消收藏；不存在时静默成功（幂等） */
  delete(userId: string, messageId: string): Promise<boolean>
  /** 我的收藏，按收藏时间倒序（同毫秒按 id 倒序，翻页稳定） */
  list(input: FavoriteListInput): Promise<FavoriteRow[]>
}

/**
 * 群待办：群成员都能创建；创建者或被指派人可以勾选完成。
 * 删除只允许创建者或群主/管理员（权限在业务层判断）。
 */
export interface GroupTodoRow {
  id: string
  conversationId: string
  creatorId: string
  /** 待办文本，最长 500 字 */
  text: string
  /** 被指派人；null 表示不指定 */
  assigneeId: string | null
  done: boolean
  /** 勾选完成的人；未完成时为 null */
  doneBy: string | null
  doneAt: Date | null
  createdAt: Date
}

export interface GroupTodoCreateInput {
  conversationId: string
  creatorId: string
  text: string
  assigneeId: string | null
}

export interface GroupTodoRepo {
  create(input: GroupTodoCreateInput): Promise<GroupTodoRow>
  /** 按 id 取单条；不存在返回 null（调用方还要核对 conversationId） */
  findById(id: string): Promise<GroupTodoRow | null>
  /**
   * 某会话的待办：**未完成在前、已完成置底**，同一组内按创建时间倒序（同毫秒按 id 倒序）。
   * `done` 传值时只看那一类（`?done=false` 用于「只看待办」）。
   */
  list(input: { conversationId: string; done?: boolean }): Promise<GroupTodoRow[]>
  /** 勾选/取消完成；不存在返回 null。doneBy/doneAt 由调用方给出，仓储不猜时间 */
  setDone(input: {
    id: string
    done: boolean
    doneBy: string | null
    doneAt: Date | null
  }): Promise<GroupTodoRow | null>
  /** 删除一条；不存在返回 false（幂等由调用方决定） */
  remove(id: string): Promise<boolean>
}

/**
 * 会话草稿行：每个人在每个会话里最多一条。
 * `updatedAt` 是跨端合并的唯一依据（较新者胜出），空串草稿不落库。
 */
export interface DraftRow {
  userId: string
  conversationId: string
  text: string
  updatedAt: Date
}

export interface DraftRepo {
  /** 取某个人的某会话草稿；没有返回 null */
  find(userId: string, conversationId: string): Promise<DraftRow | null>
  /** 新建或覆盖（按 userId + conversationId 幂等 upsert），返回落库后的行 */
  save(input: { userId: string; conversationId: string; text: string }): Promise<DraftRow>
  /** 删除一条草稿；不存在时静默成功（幂等） */
  remove(userId: string, conversationId: string): Promise<void>
}

/**
 * 用户通知偏好行：每人一行。
 * 没有行表示「从未改过设置」，对外按默认值处理，GET 不会提前写库。
 */
export interface NotificationSettingRow {
  userId: string
  desktopEnabled: boolean
  soundEnabled: boolean
  mentionOnly: boolean
  previewEnabled: boolean
  dndEnabled: boolean
  dndStart: string
  dndEnd: string
  dndAllowMentions: boolean
  updatedAt: Date
}

/** 通知偏好的部分更新：只写传入的字段，未传字段保持原值或库默认值 */
export type NotificationSettingPatch = Partial<
  Omit<NotificationSettingRow, 'userId' | 'updatedAt'>
>

export interface NotificationSettingRepo {
  get(userId: string): Promise<NotificationSettingRow | null>
  /** 不存在则按默认值 + patch 新建，已存在则只更新 patch 中的字段 */
  upsert(userId: string, patch: NotificationSettingPatch): Promise<NotificationSettingRow>
}

/** 手动在线状态：在线 / 忙碌 / 离开 / 勿扰（默认 online） */
export type PresenceManualStatus = 'online' | 'busy' | 'away' | 'dnd'

/**
 * 用户状态行：每人一行。
 * `customExpiresAt` 只作用于自定义文字/表情，过期后只清空自定义字段，不影响手动 `status`。
 */
export interface PresenceRow {
  userId: string
  status: PresenceManualStatus
  /** 自定义状态文字；null 表示未设置 */
  customStatus: string | null
  /** 自定义状态表情；null 表示未设置 */
  customEmoji: string | null
  /** 自定义状态过期时间；null 表示不过期 */
  customExpiresAt: Date | null
  updatedAt: Date
}

/** 状态部分更新：undefined = 不动；null 表示清空可空字段 */
export interface PresenceUpsertInput {
  status?: PresenceManualStatus
  customStatus?: string | null
  customEmoji?: string | null
  customExpiresAt?: Date | null
}

export interface PresenceRepo {
  find(userId: string): Promise<PresenceRow | null>
  /** 批量按 id 取状态行；缺失的 id 不出现在 Map 里，空 ids 返回空 Map */
  findMany(userIds: string[]): Promise<Map<string, PresenceRow>>
  /** 不存在则按缺省值（status online、custom 全 null）新建并应用 patch；undefined 字段不动 */
  upsert(userId: string, patch: PresenceUpsertInput): Promise<PresenceRow>
  /** 清空已过期（customExpiresAt <= now）的自定义字段，返回受影响行数；不改手动 status */
  clearExpiredCustom(now: Date): Promise<number>
}

/** 编辑消息所需参数：条件更新一次判掉「本人 + 文本消息 + 未撤回 + 仍在窗口内」 */
export interface MessageEditInput {
  messageId: string
  senderId: string
  /** 完整的消息内容对象（业务层负责保留原 content 中的其它字段） */
  content: unknown
  now: Date
  windowMs: number
}

export interface MessageRepo {
  append(input: AppendMessageInput): Promise<AppendMessageResult>
  /**
   * 原子地「取号 + 插消息 + 绑附件」，三件事在同一个事务里完成。
   *
   * - 绑定条件更新影响行数不为 1（不存在 / 不属于本人 / 已绑定）时抛
   *   `AttachmentBindError`，整笔回滚，不会留下渲染不出来的半截消息；
   * - 命中 clientMsgId 唯一键（P2002）时整笔回滚并按
   *   `(conversationId, senderId, clientMsgId)` 重查，返回 `duplicate: true`，
   *   已有消息上的附件只读、不重新绑定。
   */
  appendWithAttachment(
    input: AppendMessageWithAttachmentInput
  ): Promise<AppendMessageWithAttachmentResult>
  /** 取 beforeSeq 之前（不含）最近的 limit 条，按 seq 升序返回 */
  list(input: { conversationId: string; beforeSeq?: number; limit: number }): Promise<MessageRow[]>
  /** 取 seq 严格大于 afterSeq 的消息，按 seq 升序最多返回 limit 条（从第一条未读开始补拉） */
  listAfter(input: {
    conversationId: string
    afterSeq: number
    limit: number
  }): Promise<MessageRow[]>
  findLast(conversationId: string): Promise<MessageRow | null>
  /** 按 id 取单条消息；附件下载鉴权要靠它拿到 conversationId 再判成员 */
  findById(id: string): Promise<MessageRow | null>
  /**
   * 批量按 id 取消息（导出为文档用）。
   *
   * 一次 `in` 查询而不是逐条 `findById`：导出上限 200 条，逐条查就是 200 次往返。
   * **不做任何权限过滤**——调用方必须自己校验这些消息是否属于目标会话，
   * 见 `chat/export.ts`（任何一条对调用者不可见都整体 404）。
   */
  findByIds(ids: string[]): Promise<MessageRow[]>
  /**
   * 撤回消息：条件更新 `id + senderId + 未撤回 + createdAt >= now-windowMs`，
   * 命中则写入 `revokedAt = now` 并返回该行；一行都没命中返回 `null`
   * （消息不存在 / 不是本人 / 已撤回 / 已超出窗口，由业务层据此给出对应错误）。
   *
   * `seq` 与原文都不改：撤回只是标记，审计与客户端序号连续性都依赖这一点。
   */
  revoke(input: {
    messageId: string
    senderId: string
    now: Date
    windowMs: number
  }): Promise<MessageRow | null>
  /**
   * 编辑消息：条件更新 `id + senderId + type='text' + 未撤回 + createdAt >= now-windowMs`，
   * 命中则写入 `content` 与 `editedAt = now` 并返回更新后的行；未命中返回 `null`
   * （消息不存在 / 不是本人 / 非文本 / 已撤回 / 已超窗，由业务层据此给出对应错误）。
   *
   * 用条件更新而不是先读后写：与撤回/超时并发时只有真正满足条件的那一次会生效，
   * 已撤回的消息不会因为编辑重新露出内容。
   */
  edit(input: MessageEditInput): Promise<MessageRow | null>
  /**
   * 批量找出「未读区间内被 @ 到」的会话 id 集合。
   *
   * 为什么按区间一次性查而不是逐会话查：会话列表一次几十行，逐会话查 messages 就是 N+1；
   * 这里把每个会话的未读区间拼成一条 `OR` 查询，再在数据库侧用 jsonb 的
   * `content.mentions` 包含判断过滤——**不把消息正文拉进内存**（粗筛 + 内存过滤在群多、
   * 未读多时会把大量正文读出来，只为看一眼 mentions）。
   * 区间由 `listForUser` 现成的 `lastReadSeq` / `lastSeq` 提供，不额外读成员表。
   *
   * 撤回的消息不算：读取视图里它的 content 已被清空，再提醒一次没有意义。
   */
  conversationIdsWithUnreadMention(input: {
    userId: string
    ranges: readonly UnreadMentionRange[]
  }): Promise<Set<string>>
  /**
   * 搜索当前用户可见的历史消息，按 `(createdAt DESC, id DESC)` 返回。
   *
   * **权限边界只有一个**：join `ConversationMember` 且 `userId` 是当前用户——
   * 不能靠「先查出消息再逐条判成员」，那样一旦漏判就是跨会话泄漏。
   * 已撤回（`revokedAt` 非空）的消息不返回：撤回后正文与附件都不该再被搜到。
   *
   * 支持按会话、发送者、时间区间（闭区间）过滤，以及 `(createdAt, id)` keyset 游标翻页；
   * 匹配走 `ILIKE`（中文没有分词，PostgreSQL 的 FTS 配置对中文基本无效）；
   * 装了 `pg_trgm` 时由 GIN 三元组索引加速，没装也只是退化成顺序扫描。
   */
  search(input: MessageSearchInput): Promise<MessageSearchRow[]>
}

/** 附件类型：图片 / 普通文件 / 语音 */
export type AttachmentKind = 'image' | 'file' | 'voice'

/**
 * 附件行。`objectKey` 只由服务端生成，客户端无法指定；
 * `messageId` 为空表示刚上传、还没随消息发出去（超时未绑定即为孤儿对象）。
 *
 * `objectKey` **不唯一**：转发附件消息会新建一条附件行（新的 uploaderId / messageId），
 * 与原始行共享同一个存储对象。因此「对象还有人用吗」必须按 objectKey 查全部行，
 * 不能看到一行被删就顺手删对象。
 */
export interface AttachmentRow {
  id: string
  messageId: string | null
  uploaderId: string
  kind: AttachmentKind
  objectKey: string
  name: string
  size: number
  mime: string
  width: number | null
  height: number | null
  duration: number | null
  createdAt: Date
}

/** 附件行 + 它绑定的消息 id：群文件列表只返回已绑定消息的附件 */
export interface AttachmentWithMessageRow {
  attachment: AttachmentRow
  /** 一定非空：未绑定消息的附件不会出现在群文件列表里 */
  messageId: string
}

export type UploadStatus = 'pending' | 'completing' | 'completed' | 'aborted'

export interface UploadRow {
  id: string
  uploaderId: string
  kind: 'file'
  name: string
  mime: string
  size: number
  width: number | null
  height: number | null
  duration: number | null
  objectKey: string
  s3UploadId: string
  partSize: number
  status: UploadStatus
  attachmentId: string | null
  createdAt: Date
  expiresAt: Date
}

export interface UploadRepo {
  create(input: {
    id: string
    uploaderId: string
    kind: 'file'
    name: string
    mime: string
    size: number
    width: number | null
    height: number | null
    duration: number | null
    objectKey: string
    s3UploadId: string
    partSize: number
    expiresAt: Date
  }): Promise<UploadRow>
  findById(id: string): Promise<UploadRow | null>
  updateStatus(
    id: string,
    patch: { status: UploadStatus; attachmentId?: string | null }
  ): Promise<UploadRow | null>
  /** 原子占用合并权：pending -> completing；并发/重复 complete 只有一个成功 */
  claimForCompletion(id: string): Promise<UploadRow | null>
  pendingUsage(uploaderId: string): Promise<{ count: number; bytes: number }>
  listExpiredPending(now: Date): Promise<UploadRow[]>
  listFinishedBefore(cutoff: Date): Promise<UploadRow[]>
  deleteById(id: string): Promise<void>
}

/** 消息表情回应的聚合形状：emoji + 回应者 userIds（按首次回应时间升序） */
export interface ReactionSummary {
  emoji: string
  userIds: string[]
}

export interface ReactionRepo {
  /** 添加回应；同一 (messageId, userId, emoji) 幂等（已存在不报错、不覆盖 createdAt） */
  add(input: { messageId: string; userId: string; emoji: string }): Promise<void>
  /** 取消回应；不存在时静默成功 */
  remove(input: { messageId: string; userId: string; emoji: string }): Promise<void>
  /** 批量取多条消息的回应，按 messageId 分组；空 ids 返回空 Map */
  listByMessageIds(messageIds: string[]): Promise<Map<string, ReactionSummary[]>>
}

export interface AttachmentRepo {
  create(input: Omit<AttachmentRow, 'id' | 'createdAt'>): Promise<AttachmentRow>
  findById(id: string): Promise<AttachmentRow | null>
  /** 只绑「本人 + 尚未绑定」的记录，返回受影响条数；已绑定的不会一物多绑 */
  attachToMessage(ids: string[], messageId: string, uploaderId: string): Promise<number>
  listByMessage(messageId: string): Promise<AttachmentRow[]>
  /**
   * 群文件列表：某个会话里**仍可见**的附件消息（消息未撤回、附件已绑定）。
   *
   * 只取元数据，不碰对象存储；按附件 `createdAt` 倒序（同一毫秒按 id 倒序）翻页。
   * 权限（是否成员）由业务层先判——仓储刻意不做权限过滤，与 `search` 的边界口径不同：
   * 这里是「已确认成员后列出该会话的文件」，调用方不传 userId 就没有越权面。
   */
  listByConversation(input: {
    conversationId: string
    kind?: AttachmentKind
    limit: number
    /** keyset 游标：只返回严格早于 `(createdAt, id)` 的附件 */
    before?: { createdAt: Date; id: string }
  }): Promise<AttachmentWithMessageRow[]>
  /**
  /**
   * 批量取多条消息的附件，按 messageId 分组。
   * 消息列表必须用它一次查完——逐条 `listByMessage` 就是 N+1。
   * 没有附件的消息不会出现在 Map 里（调用方按 `get(id) ?? []` 处理）。
   */
  listByMessageIds(messageIds: string[]): Promise<Map<string, AttachmentRow[]>>
  /**
   * 列出 `cutoff` 之前创建、仍未绑定消息的附件（只读，不删除）。
   * 清理前必须先用 `countByObjectKey` 确认没有别的行引用同一个对象，
   * 否则会把转发副本仍在用的对象删掉。
   */
  listOlderThanUnbound(cutoff: Date): Promise<AttachmentRow[]>
  /**
   * 统计共享同一 `objectKey` 的**其它**附件行数（`excludeId` 通常是待清理的那一行）。
   * 转发副本与原始附件共享存储对象：返回值 > 0 表示对象仍被引用，绝不能删。
   */
  countByObjectKey(objectKey: string, excludeId: string): Promise<number>
  /** 删除一条仍未绑定消息的附件行；已绑定的不会被删。返回是否真的删掉了 */
  deleteUnbound(id: string): Promise<boolean>
}

/**
 * 审计日志行（设计文档 §6.4）。
 *
 * `detail` 只存元数据（id、数量、文件名），**绝不放消息正文**：
 * 审计表是给管理端/运维查「谁做了什么」，不是第二份聊天记录。
 */
export interface AuditLogRow {
  id: string
  /** 操作者用户 id；审计行不做外键级联，用户被清理后历史仍然可查 */
  actorId: string
  /** 动作名，例如 `conversation.member_add`、`attachment.download` */
  action: string
  /** 目标类型：conversation / attachment / user / directory */
  targetType: string
  /** 目标 id；无具体目标（例如目录同步）时为 null */
  targetId: string | null
  /** 元数据；不得包含消息正文 */
  detail: unknown
  /** 请求来源 IP */
  ip: string
  createdAt: Date
}

/** 追加一条审计记录所需的数据 */
export interface AuditAppendInput {
  actorId: string
  action: string
  targetType: string
  targetId?: string | null
  detail?: unknown
  ip: string
}

/** 审计查询条件：所有条件之间是「与」关系，结果按 createdAt、id 倒序 */
export interface AuditQueryInput {
  /** 精确匹配动作名 */
  action?: string
  /** 精确匹配操作者 id */
  actorId?: string
  /** 起始时间（含） */
  from?: Date
  /** 结束时间（含） */
  to?: Date
  /** 最多返回条数 */
  limit: number
  /**
   * keyset 分页游标：只返回严格早于 `(createdAt, id)` 的行。
   * 用游标而不是 offset：审计表只增不减，offset 越翻越慢，而且翻页期间新写入会让行错位。
   */
  before?: { createdAt: Date; id: string }
}

export interface AuditRepo {
  /** 追加一条；调用方负责吞掉异常（审计失败不能影响主流程） */
  append(input: AuditAppendInput): Promise<AuditLogRow>
  /** 按条件查最近的一页，createdAt 倒序（同毫秒按 id 倒序，保证分页稳定） */
  list(input: AuditQueryInput): Promise<AuditLogRow[]>
}

/** 通话类型：1 对 1 通话 / 群通话或会议 */
export type CallKind = 'direct' | 'meeting'

/** 通话媒体类型：语音 / 视频 */
export type CallMode = 'voice' | 'video'

/** 通话状态：振铃 / 进行中 / 已结束 / 主叫取消 / 被叫拒接 / 超时未接 */
export type CallStatus = 'ringing' | 'active' | 'ended' | 'cancelled' | 'rejected' | 'missed'

/** 参会者角色：主持人（会议创建者）/ 普通成员 */
export type CallParticipantRole = 'host' | 'member'

/** 通话/会议记录行 */
export interface CallRow {
  id: string
  /** RTC 提供方插件名（创建时的 CALLS_PROVIDER，缺省 livekit） */
  provider: string
  kind: CallKind
  mode: CallMode
  status: CallStatus
  /** 1 对 1 通话所在单聊；会议可为空或绑定一个会话 */
  conversationId: string | null
  creatorId: string
  /** 1 对 1 通话的被叫；会议为 null */
  calleeId: string | null
  title: string
  /** LiveKit 房间名（call-<id>），服务端生成 */
  roomName: string
  maxParticipants: number
  createdAt: Date
  acceptedAt: Date | null
  endedAt: Date | null
  /** 被叫查看未接来电的时间；NULL = 未查看（主叫/非未接行无意义） */
  missedSeenAt: Date | null
}

export interface CallHistoryCursor {
  createdAt: Date
  id: string
}

export interface CallParticipantRow {
  callId: string
  userId: string
  role: CallParticipantRole
  joinedAt: Date | null
  leftAt: Date | null
  /** 被主持人移出后为 true，会议结束前不可再次加入 */
  removed: boolean
}

export interface CallCreateInput {
  id: string
  provider: string
  kind: CallKind
  mode: CallMode
  status: CallStatus
  conversationId: string | null
  creatorId: string
  calleeId: string | null
  title: string
  roomName: string
  maxParticipants: number
  /** 随通话一起创建的参与者（创建者 / 会议创建者等） */
  participants: Array<{ userId: string; role: CallParticipantRole }>
}

/** 状态推进的部分更新：undefined = 不动，null = 清空 */
export interface CallStatusPatch {
  status: CallStatus
  acceptedAt?: Date | null
  endedAt?: Date | null
}

export interface CallRepo {
  create(input: CallCreateInput): Promise<CallRow>
  findById(id: string): Promise<CallRow | null>
  findByRoomName(roomName: string): Promise<CallRow | null>
  /** 某会话最近一条 ringing/active 的通话（用于避免同一单聊重复发起） */
  findActiveOrRingingForConversation(conversationId: string): Promise<CallRow | null>
  /** 某个被叫在 createdAfter 之后收到的 ringing 通话（断线重连后补拉来电） */
  listRingingForCallee(calleeId: string, createdAfter: Date): Promise<CallRow[]>
  /** 到期仍 ringing 的通话（createdAt 严格早于 cutoff），按创建时间升序 */
  listExpiredRinging(cutoff: Date): Promise<CallRow[]>
  /** 条件收口 ringing -> missed；仅当仍为 ringing 时生效，返回更新后的行（未命中返回 null） */
  markMissedIfRinging(id: string, endedAt: Date): Promise<CallRow | null>
  /** 当前用户可见的通话历史（按 createdAt DESC, id DESC，keyset 分页） */
  listHistoryForUser(input: {
    userId: string
    filter?: 'all' | 'missed'
    before?: CallHistoryCursor
    limit: number
  }): Promise<CallRow[]>
  /** 当前用户作为被叫尚未查看的未接来电数量 */
  countUnseenMissed(userId: string): Promise<number>
  /** 标记当前用户所有未接来电为已查看，返回更新数量 */
  markMissedSeen(userId: string, now: Date): Promise<number>
  updateStatus(id: string, patch: CallStatusPatch): Promise<CallRow | null>
  /** 条件状态推进：仅当当前状态等于 from 时更新，防并发/过期请求覆盖已终结状态 */
  updateStatusFrom(id: string, from: CallStatus, patch: CallStatusPatch): Promise<CallRow | null>
  listParticipants(callId: string): Promise<CallParticipantRow[]>
  findParticipant(callId: string, userId: string): Promise<CallParticipantRow | null>
  /** 不存在则插入；已存在则原样返回（不覆盖角色） */
  upsertParticipant(callId: string, userId: string, role?: CallParticipantRole): Promise<CallParticipantRow>
  /** 记录加入：joinedAt 只在首次加入时写入，leftAt 清空 */
  markJoined(callId: string, userId: string): Promise<void>
  /** 记录离开：leftAt = 当前时间 */
  markLeft(callId: string, userId: string): Promise<void>
  /** 记录被移出：removed = true 且 leftAt = 当前时间 */
  markRemoved(callId: string, userId: string): Promise<void>
}

/** 个人日程行 */
export interface CalendarEventRow {
  id: string
  ownerId: string
  title: string
  description: string
  location: string
  startAt: Date
  endAt: Date
  allDay: boolean
  remindMinutes: number | null
  createdAt: Date
  updatedAt: Date
}

export interface CalendarEventCreateInput {
  ownerId: string
  title: string
  description: string
  location: string
  startAt: Date
  endAt: Date
  allDay: boolean
  remindMinutes: number | null
}

export interface CalendarEventPatch {
  title?: string
  description?: string
  location?: string
  startAt?: Date
  endAt?: Date
  allDay?: boolean
  remindMinutes?: number | null
}

export interface CalendarRepo {
  create(input: CalendarEventCreateInput): Promise<CalendarEventRow>
  findById(id: string): Promise<CalendarEventRow | null>
  /** 与 [from, to) 有交集的本人日程（startAt < to 且 endAt > from），按开始时间升序 */
  listInRange(ownerId: string, from: Date, to: Date): Promise<CalendarEventRow[]>
  update(id: string, patch: CalendarEventPatch): Promise<CalendarEventRow | null>
  remove(id: string): Promise<boolean>
}

/** 个人云盘条目类型：文件夹 / 文件 */
export type DriveItemKind = 'folder' | 'file'

export interface DriveItemRow {
  id: string
  ownerId: string
  parentId: string | null
  kind: DriveItemKind
  name: string
  size: number
  mime: string
  objectKey: string | null
  deletedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

export interface DriveItemCreateInput {
  ownerId: string
  parentId: string | null
  kind: DriveItemKind
  name: string
  size: number
  mime: string
  objectKey: string | null
}

export interface DriveItemPatch {
  name?: string
  parentId?: string | null
}

export interface DriveRepo {
  create(input: DriveItemCreateInput): Promise<DriveItemRow>
  findById(id: string): Promise<DriveItemRow | null>
  /** 某目录下的直接子项；默认只返回未删除项 */
  listChildren(ownerId: string, parentId: string | null, includeDeleted?: boolean): Promise<DriveItemRow[]>
  /** 某用户全部条目（含回收站），用于子树/容量/重名检查 */
  listAll(ownerId: string): Promise<DriveItemRow[]>
  update(id: string, patch: DriveItemPatch): Promise<DriveItemRow | null>
  softDeleteMany(ids: string[], deletedAt: Date): Promise<number>
  restoreMany(ids: string[]): Promise<number>
  deleteMany(ids: string[]): Promise<number>
}

/** 用户 SSO 刷新令牌托管（密文存储） */
export interface SsoCredentialRepo {
  save(userId: string, refreshCipher: string): Promise<void>
  find(userId: string): Promise<{ userId: string; refreshCipher: string } | null>
  remove(userId: string): Promise<void>
}

/** AI 每日工作台缓存行 */
export interface DailyBriefRow {
  id: string
  userId: string
  briefDate: string
  payload: unknown
  generatedAt: Date
  updatedAt: Date
}

export interface DailyBriefSaveInput {
  userId: string
  briefDate: string
  payload: unknown
}

export interface DailyBriefRepo {
  findByUserDate(userId: string, briefDate: string): Promise<DailyBriefRow | null>
  /** 按 (userId, briefDate) upsert，刷新 generatedAt */
  save(input: DailyBriefSaveInput): Promise<DailyBriefRow>
}

/** 一套仓储；真实实现走 Prisma，测试用内存 fake，二者同契约 */
export interface Repos {
  users: UserRepo
  sessions: SessionRepo
  conversations: ConversationRepo
  groups: GroupRepo
  /** 群公告与已读回执 */
  announcements: AnnouncementRepo
  messages: MessageRepo
  attachments: AttachmentRepo
  uploads: UploadRepo
  reactions: ReactionRepo
  favorites: FavoriteRepo
  /** 群待办：独立于消息表的小型协同数据 */
  todos: GroupTodoRepo
  /** 会话草稿：跨端续写（内存 + 服务端双写的前端负责合并） */
  drafts: DraftRepo
  /** 通知与免打扰偏好（每人一行） */
  notificationSettings: NotificationSettingRepo
  /** 用户在线状态与自定义状态（每人一行） */
  presence: PresenceRepo
  /** AI 机器人配置 */
  bots: BotRepo
  /** 流程入口应用（App Key 鉴权） */
  apps: AppRepo
  /** 音视频通话/会议记录 */
  calls: CallRepo
  /** 个人日程 */
  calendar: CalendarRepo
  /** 个人云盘 */
  drive: DriveRepo
  /** 用户 SSO 刷新令牌托管 */
  ssoCredentials: SsoCredentialRepo
  /** AI 每日工作台简报缓存 */
  dailyBriefs: DailyBriefRepo
  audit: AuditRepo
}
