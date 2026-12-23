import { computed, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import { api, ApiError } from '../api.ts'
import { wsUrl } from '../lib/base.ts'
import { notifyDesktop, setDesktopUnread } from '../lib/desktop.ts'
import {
  sortConversations as sortConversationList,
  type ConversationPrefsPatch
} from '../lib/conversationPrefs.ts'
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  normalizeNotificationSettings,
  notificationBody,
  shouldNotifyWithSettings,
  shouldPlaySound,
  shouldShowDesktop,
  type NotificationSettingsPatch,
  type UserNotificationSettings
} from '../lib/notificationPrefs.ts'
import { playMessageSound } from '../lib/sound.ts'
import {
  compressImage,
  formatFileSize,
  jpegFileName,
  type CompressedImage
} from '../lib/compressImage.ts'
import { contentText, truncatePreview, type MessageContent, type ReplyTo } from '../lib/content.ts'
import {
  applyConversationRemoved,
  applyConversationUpdated,
  isConversationSummary
} from '../lib/conversationSync.ts'
import type { ForwardDraft } from '../lib/forward.ts'
import { getDraft, setDraft } from '../lib/draft.ts'
import { resolveDraft } from '../lib/draftSync.ts'
import type {
  AnnouncementCurrentState,
  AnnouncementReadStats,
  GroupAnnouncement
} from '../lib/announcements.ts'
import { computeGap, type GapInfo } from '../lib/gap.ts'
import {
  mergeMessages,
  sortMessages,
  type AttachmentKind,
  type Message,
  type MessageReaction
} from '../lib/messageGroup.ts'
import { normalizeReactions, toggleReactionOp } from '../lib/reaction.ts'
import { uploadFileChunked } from '../lib/chunkUpload.ts'
import { createReconnecter, type Reconnecter } from '../lib/reconnect.ts'
import { applySelfRead } from '../lib/readReceipt.ts'
import { shouldShowReplyBar, type PendingReply } from '../lib/reply.ts'
import { isPresenceEntry } from '../lib/presence.ts'
import { isSystemMessage, systemMessageText } from '../lib/systemMessage.ts'
import { TYPING_TTL_MS, isTypingActive, shouldSendTyping } from '../lib/typing.ts'
import {
  advanceFrontier,
  initialUnreadPlan,
  remainingUnread,
  type UnreadMode
} from '../lib/unreadWindow.ts'
import { useCallStore } from './call.ts'
import { usePresenceStore } from './presence.ts'
import { useSessionStore } from './session.ts'

/** 单聊里的「对方」；群聊没有这个字段 */
export interface ConversationPeer {
  id: string
  name: string
  dept: string
}

/**
 * 会话列表项：字段与服务端 `GET /api/conversations` 一致。
 * 最后一条消息的摘要由服务端随列表一次返回（`lastMessage`），前端不再逐会话补拉。
 */
export interface Conversation {
  id: string
  type: string
  name: string
  lastSeq: number
  lastReadSeq: number
  unread: number
  /** 未读区间里有没有人 @ 我；未读为 0 时服务端恒为 false */
  hasMention: boolean
  /** 是否置顶（每人每会话独立，由服务端按当前用户下发） */
  pinned: boolean
  /** 置顶时间（ISO 串）；多个置顶按它倒序，未置顶为 null */
  pinnedAt: string | null
  /** 当前用户是否处于免打扰（服务端按当前时间算好） */
  muted: boolean
  /** 免打扰截止时间（ISO 串）；null 表示不静音 */
  mutedUntil: string | null
  /** 手动标记未读的时间（ISO 串）；非空时即使 unread 为 0 也显示为未读 */
  markedAt: string | null
  /** ISO 时间串：服务端 Date 经 JSON 序列化后的形状 */
  lastActivity: string
  peer?: ConversationPeer
  /** 最后一条消息的摘要；还没有消息时为 null（文案已由服务端截断/占位） */
  lastMessage: ConversationLastMessage | null
  /**
   * 单聊里对方已读到的 seq；群聊为 null。
   * 实时推进以 WS 的 `read` 事件为准（见 store 的 `peerReadSeq`）。
   */
  peerLastReadSeq: number | null
  /**
   * 群公告：服务端原样下发，`null` 表示没有公告。
   * 单聊恒为 null；实时变更以 WS 的 `conversation_updated` 事件为准。
   */
  announcement: string | null
  /**
   * 群成员数（含自己）：列表接口不返回，由前端按需补拉成员列表后写回。
   * 单聊没有这个字段。
   */
  memberCount?: number
}

/** 列表里的最后一条消息摘要，与 `GET /api/conversations` 的 `lastMessage` 一致 */
export interface ConversationLastMessage {
  seq: number
  /** 已渲染成单行的摘要：正文截断到 60 字，非文本给 `[图片]` 这类占位 */
  text: string
  senderId: string
  type: string
  /** ISO 时间串 */
  createdAt: string
}

/** 群成员角色，与服务端 `GroupRole` 一致 */
export type GroupRole = 'owner' | 'admin' | 'member'

/** 群成员列表项，与 `GET /api/conversations/:id/members` 返回的行一致 */
export interface GroupMember {
  id: string
  name: string
  /** 工号：@ 选择器按姓名或工号过滤成员 */
  ssoSub: string
  dept: string
  role: GroupRole
  /** 该成员已读到的 seq：群聊「N 人已读」用它批量计算，不为每条消息单独请求 */
  lastReadSeq: number
}

/** 群文件列表项，与 `GET /api/conversations/:id/files` 返回的行一致 */
export interface GroupFileItem {
  attachmentId: string
  name: string
  size: number
  mime: string
  /** image | file | voice */
  kind: AttachmentKind
  /** 上传者姓名（服务端已补齐） */
  uploaderName: string
  messageId: string
  /** 附件上传时间（ISO 串） */
  createdAt: string
}

/**
 * 群待办，与 `GET /api/conversations/:id/todos` 返回的行一致。
 * 服务端已按「未完成在前、已完成置底」排序，前端不再重排。
 */
export interface GroupTodo {
  id: string
  conversationId: string
  creatorId: string
  text: string
  assigneeId: string | null
  done: boolean
  doneBy: string | null
  /** 完成时间（ISO 串）；未完成时为 null */
  doneAt: string | null
  createdAt: string
}

/**
 * 收藏列表项，与 `GET /api/favorites` 返回的行一致。
 *
 * 内容是**快照**：原消息撤回或会话解散后，这些字段仍然可读（见服务端 schema 注释）。
 * `messageId` / `conversationId` / `seq` 只用于「跳回原消息」。
 */
export interface FavoriteItem {
  messageId: string
  conversationId: string
  conversationName: string
  type: string
  /** 正文快照（服务端已截断 200 字） */
  text: string
  senderName: string
  seq: number
  /** 原消息发送时间（ISO 串） */
  createdAt: string
  /** 收藏时间（ISO 串）；列表按它倒序 */
  favoritedAt: string
  note: string | null
}

/** 「跳到某条消息」的请求：收藏列表点击后交给 ChatView 执行 */
export interface JumpTarget {
  conversationId: string
  messageId: string
  seq: number
}

interface ConversationsResponse {
  conversations: Conversation[]
}

interface MessagesResponse {
  messages: Message[]
}

interface SendResponse {
  message: Message
  duplicate: boolean
}

interface ReadResponse {
  lastReadSeq: number
}

/** PATCH /api/conversations/:id/prefs 的响应：前端据此就地更新列表行 */
interface PrefsResponse {
  conversationId: string
  pinned: boolean
  pinnedAt: string | null
  muted: boolean
  mutedUntil: string | null
  marked: boolean
  markedAt: string | null
}

/** 服务端草稿：没有草稿时 text 为空串、updatedAt 为 null */
interface DraftResponse {
  text: string
  updatedAt: string | null
}

/** GET /api/conversations/:id/announcements 的响应 */
interface AnnouncementsResponse {
  announcements: GroupAnnouncement[]
  /** 下一页游标；null 表示到底 */
  nextCursor: string | null
  /** 当前置顶的已发布公告；没有时为 null */
  current: AnnouncementCurrentState | null
}

/** POST / PATCH 公告接口的响应：current 为会话当前置顶公告正文 */
interface AnnouncementMutationResponse {
  announcement: GroupAnnouncement
  current: string | null
}

interface RevokeResponse {
  ok: true
  message: Message
}

/** GET/PATCH /api/me/notification-settings 的响应；字段先按未知数据处理再 normalize */
interface NotificationSettingsResponse {
  settings?: Partial<UserNotificationSettings> | null
}

interface FavoritesResponse {
  items: FavoriteItem[]
  /** 下一页游标；null 表示到底 */
  nextBefore: string | null
}

interface FavoriteResponse {
  favorite: FavoriteItem
}

/** 转发结果：sent = 实际发出去的会话数，failed = 没发出去的会话数 */
export interface ForwardResult {
  sent: number
  failed: number
}

/** 实时通道状态：界面上用 `offline` 显示「正在自动重连」 */
export type RealtimeState = 'idle' | 'connecting' | 'connected' | 'offline'

/** 服务端 WS 事件：message / read / message_revoked / message_updated / conversation_updated / conversation_removed / todo_updated / presence_updated */
interface RawRealtimeEvent {
  type?: string
  conversationId?: string
  message?: Message
  messageId?: string
  userId?: string
  lastReadSeq?: number
  /** typing：正在输入的人的姓名 */
  name?: string
  /** conversation_updated：群公告变更（null 表示清空） */
  announcement?: string | null
  /** conversation_updated：成员变更后的名字/人数摘要（系统消息事件不带这个字段） */
  conversation?: unknown
  /** todo_updated：新增/勾选后的完整待办行 */
  todo?: GroupTodo
  /** message_reactions：最新回应聚合 */
  reactions?: unknown
  /** presence_updated：该用户最新的公开在线状态 */
  presence?: unknown
}

/** 服务端推来的消息行是否够用：缺字段的脏数据直接丢掉，别让界面渲染出 undefined */
function isMessage(value: unknown): value is Message {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Partial<Message>
  return (
    typeof row.id === 'string' &&
    typeof row.seq === 'number' &&
    typeof row.senderId === 'string' &&
    typeof row.createdAt === 'string' &&
    typeof row.content === 'object' &&
    row.content !== null &&
    (row.content.text === undefined || typeof row.content.text === 'string') &&
    (row.revokedAt === null || typeof row.revokedAt === 'string')
  )
}

/** 服务端的卡片/附件消息可能只有 content.card 没有 content.text，补齐空串；回应补成合法数组 */
function normalizeMessage(message: Message): Message {
  const content =
    typeof message.content?.text === 'string'
      ? message.content
      : ({ ...(message.content ?? {}), text: '' } as MessageContent)
  return {
    ...message,
    content,
    reactions: normalizeReactions(message.reactions),
    // 编辑时间缺省统一按未编辑处理，避免旧缓存与旧接口缺少该字段时形状不一致
    editedAt: message.editedAt ?? null
  }
}

/** 服务端推来的待办行是否够用：缺字段的脏数据直接丢掉 */
function isGroupTodo(value: unknown): value is GroupTodo {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Partial<GroupTodo>
  return (
    typeof row.id === 'string' &&
    typeof row.conversationId === 'string' &&
    typeof row.text === 'string' &&
    typeof row.done === 'boolean' &&
    typeof row.createdAt === 'string'
  )
}

/** 首屏拉取的历史条数，与服务端默认页大小一致 */
export const MESSAGE_PAGE_SIZE = 30

/**
 * 重连补拉最多连续拉几页（含最新的那一页）。
 * 缺口更大时剩下的交给界面上的「加载更多」，避免重连瞬间打出太多请求。
 */
export const MAX_BACKFILL_PAGES = 3

/** 与服务端 `MAX_TEXT_LENGTH` 保持一致；超长在客户端先拦，避免白跑一趟 */
export const MAX_TEXT_LENGTH = 4000

/** 草稿写服务端的防抖间隔：每次输入都 PUT 会把请求打爆，800ms 足够覆盖正常打字节奏 */
export const DRAFT_SYNC_DEBOUNCE_MS = 800

/** 与服务端上传上限一致：普通文件 1GB（分片）、图片 20MB、语音 10MB；超限先在客户端拦下 */
export const MAX_FILE_UPLOAD_BYTES = 1024 * 1024 * 1024
export const MAX_IMAGE_UPLOAD_BYTES = 20 * 1024 * 1024
export const MAX_VOICE_UPLOAD_BYTES = 10 * 1024 * 1024

/**
 * 点击引用块时，为了找到被引用的原消息最多往前翻几页。
 * 与重连补拉同一个上限：翻三页还找不到，基本就是已被删除或太久远。
 */
export const MAX_REPLY_FETCH_PAGES = 3

/** 语音时长上限（秒）：与服务端 `duration <= 600` 对齐，录音组件也按 60 秒自动停 */
export const MAX_VOICE_SECONDS = 60

/** 语音文件名：服务端按收到的名字存档；扩展名跟实际格式走，别让播放器按 .webm 猜错 */
function voiceFileName(mime: string): string {
  const base = mime.split(';')[0] ?? ''
  const extension = base.includes('ogg')
    ? 'ogg'
    : base.includes('mp4')
      ? 'm4a'
      : base.includes('wav')
        ? 'wav'
        : 'webm'
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')
  return `语音-${stamp}.${extension}`
}

/**
 * 待上传的附件内容。
 * 失败重试就靠它重来一次（用户不用重新选文件）；发送成功后立刻释放。
 */
interface PendingAttachment {
  blob: Blob
  /** 服务端按收到的名字存档，下载时作为建议文件名 */
  name: string
  kind: AttachmentKind
  mime: string
  width?: number
  height?: number
  duration?: number
  /** 图片的本地预览 blob: 地址 */
  localUrl?: string
  /** 普通文件分片上传会话（失败重试时用于续传已上传分片） */
  upload?: { uploadId: string; partSize: number; partsTotal: number }
}

/** 列表摘要的正文上限：与服务端 `LAST_MESSAGE_TEXT_MAX_LENGTH` 保持一致 */
const LAST_MESSAGE_TEXT_MAX_LENGTH = 60

/**
 * 取消息正文的列表摘要：与服务端 `repos/summary.ts` 同一口径。
 * 非文本按类型给中文占位（不带附件名/卡片标题，列表接口也不会多查两张表）。
 */
function messageText(message: Message): string {
  // 撤回的消息正文已被服务端清空：会话列表的摘要也不能露出原文
  if (message.revokedAt != null) return '[已撤回]'
  // 系统消息本身就是一句给人看的话（「XX 加入了群聊」），直接当摘要
  if (isSystemMessage(message)) return systemMessageText(message.content)
  if (message.type === 'image') return '[图片]'
  if (message.type === 'voice') return '[语音]'
  if (message.type === 'file') return '[文件]'
  if (message.type === 'card') return '[卡片]'
  const text = contentText(message.content)
  return text.trim() === '' ? '[空消息]' : text
}

/**
 * 把一条消息压成列表摘要（发送成功 / 收到推送时本地先用，省一次列表刷新）。
 * 形状与服务端 `lastMessage` 完全一致，刷新后不会出现文案跳变。
 */
function lastMessageOf(message: Message): ConversationLastMessage {
  return {
    seq: message.seq,
    text: truncatePreview(messageText(message), LAST_MESSAGE_TEXT_MAX_LENGTH),
    senderId: message.senderId,
    type: message.type,
    createdAt: message.createdAt
  }
}

/** 已落库（有服务端 seq）的消息的 seq 列表；乐观消息不参与缺口计算 */
function confirmedSeqs(list: readonly Message[]): number[] {
  const seqs: number[] = []
  for (const message of list) {
    if (message.status === 'pending' || message.status === 'failed') continue
    if (message.seq > 0) seqs.push(message.seq)
  }
  return seqs
}

/**
 * 标签页是否可见。
 * 后台标签页不能推进已读：否则切到别的窗口后，对方发来的消息永远不会显示未读。
 * 非浏览器环境（单测、SSR）按可见处理。
 */
function isDocumentVisible(): boolean {
  if (typeof document === 'undefined') return true
  return document.visibilityState === 'visible'
}

/**
 * 客户端幂等键。
 * `crypto.randomUUID` 只在安全上下文（HTTPS/localhost）可用，而内网生产是明文 HTTP，
 * 那里会取到 undefined；退回 `getRandomValues` 按 RFC 4122 v4 拼一个即可，安全强度足够。
 */
function createClientMsgId(): string {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * 会话与消息状态。
 *
 * - 会话列表进入页面时拉一次；
 * - 打开会话拉最近一页历史；历史窗口有缺口时由 `gapInfo` 报告，`loadMoreHistory` 用
 *   `beforeSeq` 继续往前翻页；
 * - 发送是「乐观插入 pending → 成功替换 → 失败标记 failed 可重试」，幂等键用 `clientMsgId`；
 * - 登录后挂一条 `/ws` 长连接收增量，断线按 1s/2s/4s…（上限 30s）自动重连，
 *   每次重连成功都补拉会话列表与当前会话历史（最多 `MAX_BACKFILL_PAGES` 页，剩余缺口交给「加载更多」）。
 *
 * 消息按会话缓存：`messages` 只是当前打开会话的视图，切换会话不会把上一条的乐观消息写进另一个会话。
 */
export const useChatStore = defineStore('chat', () => {
  const conversations = ref<Conversation[]>([])
  /** 所有会话未读数之和：托盘 tooltip / 任务栏角标只关心这个总数 */
  const totalUnread = computed(() =>
    conversations.value.reduce((sum, conversation) => sum + Math.max(0, conversation.unread), 0)
  )
  // 未读变化同步给桌面壳（浏览器里 no-op）；immediate 保证登录/刷新后立即校准
  watch(totalUnread, (next) => setDesktopUnread(next), { immediate: true })
  const activeId = ref<string | null>(null)
  /** 按 conversationId 缓存的消息（升序） */
  const messagesByConversation = ref<Record<string, Message[]>>({})

  /**
   * 当前打开会话的连续已读 frontier：只按连续已加载的 seq 推进，
   * 不会跳过中间未加载的未读（见 `lib/unreadWindow.ts`）。
   */
  const readFrontierSeq = ref(0)
  /** 未读窗口模式：normal 正常；firstUnread 定位首条未读；latestSkipped 已跳到底部但中间仍有未读 */
  const unreadMode = ref<UnreadMode>('normal')
  /** 输入框聚焦请求计数：每次自增通知 ChatView 聚焦输入框（通话快捷回复等外部入口复用） */
  const focusComposerNonce = ref(0)

  const loadingConversations = ref(false)
  const loadingMessages = ref(false)
  /** 「加载更多」（往前翻历史）进行中 */
  const loadingMore = ref(false)
  const error = ref('')
  /**
   * 被动离开会话时的一句提示（目前只有「被移出群聊」）。
   * 与 `error` 分开：它不是错误、不该出现「重试」按钮，只放在右侧空状态里。
   */
  const systemNotice = ref('')

  /**
   * 当前用户的全局通知偏好（免打扰 / 提醒范围 / 预览 / 提示音）。
   * 登录后由 App 调 `loadNotificationSettings` 拉取，登出时 `reset` 回默认值，
   * 避免把上一个账号的偏好留给下一个人。
   */
  const notificationSettings = ref<UserNotificationSettings>({ ...DEFAULT_NOTIFICATION_SETTINGS })

  /**
   * 草稿按会话隔离，并且放在 store 里跨组件存活：
   * 放到 `ChatView` 的局部 ref 会随 `v-if` 卸载一起销毁，切到通讯录再回来就打好的字就没了。
   *
   * 内存里是「本地最新值」，同时以 800ms 防抖写一份到服务端：
   * 刷新页面或换端后由 `loadDraft` 从服务端恢复（合并规则见 `lib/draftSync.ts`）。
   */
  const drafts = ref<Record<string, string>>({})
  /** 本地最后输入时间（毫秒）：服务端 updatedAt 只有比它新才允许覆盖 */
  const draftUpdatedAt = ref<Record<string, number>>({})

  /**
   * 正在输入：conversationId → { userId, name, expiresAt }。
   * 只是一条 3 秒有效的瞬时状态，不落库；收到新事件就顺延，超时由定时器清掉。
   */
  const typingPeers = ref<Record<string, { userId: string; name: string; expiresAt: number }>>({})

  /**
   * 待发送的引用：带着会话 id 一起存，切会话/发送成功/关掉引用条时清空。
   * 只存 `replyTo` 的话，切到别的会话后引用条会跟着飘过去——与草稿串会话是同一类问题。
   */
  const pendingReply = ref<PendingReply | null>(null)

  /** 实时通道状态；`offline` 表示正在退避重连 */
  const realtimeState = ref<RealtimeState>('idle')
  /**
   * 单聊里对方已读到的 seq（conversationId → lastReadSeq）。
   *
   * 两个来源：列表接口的 `peerLastReadSeq`（首次锚点）与 WS 的 `read` 事件（实时推进）。
   * 界面只读它给「自己最后一条消息」标已读/未读；群聊不写这里，按成员算「N 人已读」。
   */
  const peerReadSeq = ref<Record<string, number>>({})

  /**
   * 群成员缓存：群信息面板与「N 人」徽标共用。
   * 会话列表接口不返回人数，列表刷新又会重建会话对象，所以缓存放在这里，
   * 刷新时用缓存把人数写回，避免每次进页面都为每个群重拉一遍成员。
   */
  const groupMembers = ref<Record<string, GroupMember[]>>({})

  /**
   * 群文件 / 群待办缓存：群信息面板按需拉取，切换标签页时不重复请求。
   * 用 force 刷新（打开面板、创建/勾选/删除之后）。
   */
  const groupFiles = ref<Record<string, GroupFileItem[]>>({})
  const groupTodos = ref<Record<string, GroupTodo[]>>({})

  /**
   * 群公告历史与当前置顶公告：按 conversationId 缓存。
   * 普通成员只能看到已发布公告，owner/admin 可见定时/已取消；由 `loadAnnouncements` 刷新。
   */
  const announcements = ref<Record<string, GroupAnnouncement[]>>({})
  const announcementsNextCursor = ref<Record<string, string | null>>({})
  const announcementCurrent = ref<Record<string, AnnouncementCurrentState | null>>({})
  const announcementsLoading = ref<Record<string, boolean>>({})
  /** 最近一次公告列表加载失败的中文提示（按会话）：面板据此显示错误条与重试，避免把失败误判为空列表 */
  const announcementsError = ref<Record<string, string>>({})

  /** 收藏列表（服务端已按收藏时间倒序） */
  const favorites = ref<FavoriteItem[]>([])
  const favoritesLoading = ref(false)
  /** 下一页游标；null 表示已经到底 */
  const favoritesNextBefore = ref<string | null>(null)
  /**
   * 已知「我收藏过」的消息 id 集合：消息气泡据此显示实心星。
   * 来源有两个（收藏列表 / 进入会话时按会话补拉），只增不减——取消收藏时单独删。
   */
  const favoriteIds = ref<Record<string, true>>({})

  /**
   * 待执行的「跳到某条消息」：收藏列表点击后写入，ChatView 消费一次并清空。
   * 放在 store 里而不是组件 props：收藏页与聊天页是 v-if 互斥的两个视图，
   * 切页时 ChatView 会重新挂载，靠 prop 传一次性动作容易丢。
   */
  const pendingJump = ref<JumpTarget | null>(null)

  /** 当前 WS 连接；同一时刻最多一条，重连时旧 socket 关闭后才会建新的 */
  let socket: WebSocket | null = null
  let reconnecter: Reconnecter | null = null
  /** 是否已经成功连上过：只有断线重连才需要补拉，首连由页面自己拉 */
  let hasConnected = false
  /** 实时通道世代号：stop/重新登录后，旧 socket 的事件一律丢弃 */
  let realtimeGeneration = 0

  /** 同一时刻只跑一份会话列表请求：ChatView 挂载与 App.openChat 会同时触发 */
  let conversationsInFlight: Promise<void> | null = null
  /** 同一会话同一时刻只拉一份历史（重复触发直接复用） */
  const openInFlight = new Map<string, Promise<void>>()
  /** 公告列表在途请求：同一会话同一种加载模式并发触发时复用，避免重复请求 */
  const announcementsInFlight = new Map<string, Promise<void>>()
  /** 公告列表请求序号：同一会话后发起的请求覆盖先前响应，防止迟到响应回写 */
  const announcementsLoadSeq = new Map<string, number>()
  /**
   * 待上传附件：`clientMsgId → 内容`。
   * 只有「附件还没成功发出去」的条目在这里；失败气泡点重试时从这里重来。
   */
  const outgoing = new Map<string, PendingAttachment>()
  /** 长传中的普通文件进度：clientMsgId → 0..100 */
  const uploadProgress = ref<Record<string, number>>({})
  const uploadControllers = new Map<string, AbortController>()
  /** 会话列表/历史请求的世代号：登出后让迟到的响应直接作废，别把上个账号的数据写回来 */
  let generation = 0

  /** 当前会话的消息；没有打开会话时是空数组 */
  const messages = computed<Message[]>(() => {
    const id = activeId.value
    if (id === null) return []
    return messagesByConversation.value[id] ?? []
  })

  /**
   * 当前会话的历史窗口缺口。
   * 更早的一侧、中间跳页、更新的一侧都算：界面据此显示「还有 N 条未加载 / 加载更多」。
   */
  const gapInfo = computed<GapInfo>(() => {
    const id = activeId.value
    if (id === null) {
      return computeGap({ localSeqs: [], lastSeq: 0, pageSize: MESSAGE_PAGE_SIZE })
    }
    const conversation = findConversation(id)
    return computeGap({
      localSeqs: confirmedSeqs(messagesByConversation.value[id] ?? []),
      lastSeq: conversation?.lastSeq ?? 0,
      pageSize: MESSAGE_PAGE_SIZE
    })
  })

  /** 当前打开会话的剩余未读数：基于最后一条 seq 与连续已读 frontier 的差值，无打开会话时为 0 */
  const unreadRemaining = computed<number>(() => {
    const id = activeId.value
    if (id === null) return 0
    const conversation = findConversation(id)
    if (conversation === undefined) return 0
    return remainingUnread({
      lastSeq: conversation.lastSeq,
      frontierSeq: readFrontierSeq.value
    })
  })

  /** 取某会话的草稿；没有打开会话时是空串 */
  function draftOf(id: string | null): string {
    return id === null ? '' : getDraft(drafts.value, id)
  }

  /** 每个会话一个防抖定时器：同一会话的新输入会把上一笔未发出的 PUT 取消掉 */
  const draftTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** 正在输入状态的自清理定时器：新事件会重置 */
  const typingTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** 每个会话上次发送 typing 的时间（毫秒）：与服务端同一 3 秒节流窗口 */
  const typingSentAt = new Map<string, number>()

  /** 把当前草稿整份写到服务端；失败静默（下次输入/进入会话还会再同步） */
  async function pushDraft(id: string, text: string): Promise<void> {
    const gen = generation
    try {
      await api.put<DraftResponse>(`/api/conversations/${encodeURIComponent(id)}/draft`, { text })
      if (gen !== generation) return
    } catch {
      // 草稿是辅助状态：网络抖动只丢一次同步，不打断聊天、也不弹错误横幅
    }
  }

  /** 800ms 后把最新草稿写服务端；空串（发送成功/手动清空）立刻写，别让旧草稿在换端后复活 */
  function scheduleDraftSync(id: string): void {
    const existing = draftTimers.get(id)
    if (existing !== undefined) {
      clearTimeout(existing)
      draftTimers.delete(id)
    }

    const text = draftOf(id)
    if (text === '') {
      void pushDraft(id, '')
      return
    }

    const timer = setTimeout(() => {
      draftTimers.delete(id)
      void pushDraft(id, draftOf(id))
    }, DRAFT_SYNC_DEBOUNCE_MS)
    draftTimers.set(id, timer)
  }

  /**
   * 写入/清空某会话的草稿（发送成功后写空串）。
   * 每次调用都刷新本地时间戳：这是「本地比服务端新」的判定依据，防止一次迟到的 GET 覆盖正在打的字。
   */
  function updateDraft(id: string, text: string): void {
    drafts.value = setDraft(drafts.value, id, text)
    draftUpdatedAt.value = { ...draftUpdatedAt.value, [id]: Date.now() }
    scheduleDraftSync(id)
    maybeSendTyping(id, text)
  }

  /**
   * 进入会话时用服务端草稿回填。
   * 只有服务端 `updatedAt` 严格比本地时间新才覆盖；本地正在输入时（时间戳更新）保持不动。
   */
  async function loadDraft(id: string): Promise<void> {
    const gen = generation
    try {
      const result = await api.get<DraftResponse>(
        `/api/conversations/${encodeURIComponent(id)}/draft`
      )
      if (gen !== generation || activeId.value !== id) return

      const serverUpdatedAt =
        result.updatedAt === null ? null : Date.parse(result.updatedAt)
      const choice = resolveDraft({
        local: draftOf(id),
        localUpdatedAt: draftUpdatedAt.value[id] ?? null,
        server: result.text,
        serverUpdatedAt:
          serverUpdatedAt !== null && Number.isFinite(serverUpdatedAt) ? serverUpdatedAt : null
      })
      if (choice.from !== 'server') return

      drafts.value = setDraft(drafts.value, id, choice.text)
      draftUpdatedAt.value = {
        ...draftUpdatedAt.value,
        [id]: choice.updatedAt ?? Date.now()
      }
    } catch {
      // 读草稿失败不影响读消息：输入框保持本地内容，下次进会话再试
    }
  }

  /**
   * 预填草稿（通话快捷回复等外部入口复用）。
   *
   * 先等 `loadDraft` 完成（让服务端草稿参与合并），再确认期间没有登出/切会话、
   * 且本地草稿 trim 为空才写入；本地已有内容时绝不覆盖，返回 false。
   * `updateDraft` 会同步本地草稿并安排服务端防抖写入，输入框随 draft 响应式更新。
   */
  async function prefillDraft(id: string, text: string): Promise<boolean> {
    if (activeId.value !== id) return false
    const gen = generation
    await loadDraft(id)
    // 请求期间登出或切到别的会话：不要把内容写到旧/别的会话草稿里
    if (gen !== generation || activeId.value !== id) return false
    if (draftOf(id).trim() !== '') return false
    updateDraft(id, text)
    return true
  }

  /** 请求聚焦输入框：自增计数，由 ChatView 监听后聚焦并把光标放到末尾 */
  function requestComposerFocus(): void {
    focusComposerNonce.value += 1
  }

  /** 发一次 typing 帧；socket 没连上就什么都不做（连接恢复后靠下一次输入再发） */
  function sendTypingFrame(id: string): void {
    if (typeof WebSocket === 'undefined') return
    const ws = socket
    if (ws === null || ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(JSON.stringify({ type: 'typing', conversationId: id }))
    } catch {
      // 发送失败只丢一条输入状态，不影响后续聊天
    }
  }

  /**
   * 输入框有内容且距上次超过 3 秒时发一次 typing。
   * 每次按键都调用也没关系：`shouldSendTyping` 会挡掉窗口内的重复帧。
   */
  function maybeSendTyping(id: string, text: string): void {
    const now = Date.now()
    const lastSentAt = typingSentAt.get(id) ?? null
    if (!shouldSendTyping({ lastSentAt, now, hasText: text.trim() !== '' })) return
    typingSentAt.set(id, now)
    sendTypingFrame(id)
  }

  /** 当前会话是否有人在输入；返回姓名，供标题下方显示「张三 正在输入…」 */
  function typingOf(id: string | null): string | null {
    if (id === null) return null
    const row = typingPeers.value[id]
    if (row === undefined) return null
    // 定时器之外的兜底：事件与渲染只差一帧时也不显示已经过期的状态
    return isTypingActive(row.expiresAt, Date.now()) ? row.name : null
  }

  /** 收到别人的 typing 事件：记下姓名并顺延 3 秒；自己的事件直接忽略 */
  function applyTypingPeer(conversationId: string, userId: string, name: string): void {
    if (userId === currentUserId()) return

    const expiresAt = Date.now() + TYPING_TTL_MS
    typingPeers.value = {
      ...typingPeers.value,
      [conversationId]: { userId, name, expiresAt }
    }

    const existing = typingTimers.get(conversationId)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      typingTimers.delete(conversationId)
      const current = typingPeers.value[conversationId]
      // 期间可能已经有新的人/新的事件进来：只清掉自己这一份
      if (current === undefined || current.expiresAt > Date.now()) return
      const next = { ...typingPeers.value }
      delete next[conversationId]
      typingPeers.value = next
    }, TYPING_TTL_MS)
    typingTimers.set(conversationId, timer)
  }

  /**
   * 当前会话的待发送引用；会话对不上（刚切走）或没有引用时为 null。
   * 界面只读它，不直接读 `pendingReply`，切会话后引用条自然消失。
   */
  const activeReply = computed<ReplyTo | null>(() => {
    const pending = pendingReply.value
    if (pending === null || !shouldShowReplyBar(pending, activeId.value)) return null
    return pending.replyTo
  })

  /** 记住「要引用哪条」；再点一次「回复」直接替换，不会叠成两条 */
  function setReply(conversationId: string, replyTo: ReplyTo): void {
    pendingReply.value = { conversationId, replyTo }
  }

  /** 清掉引用条：关闭按钮、Esc、发送成功、切换/退出会话都走这里 */
  function clearReply(): void {
    pendingReply.value = null
  }

  function currentUserId(): string {
    return useSessionStore().user?.id ?? ''
  }

  /**
   * 统一错误出口：401 说明会话过期，直接回到登录门；
   * 其它错误显示在聊天页顶部，不把浏览器的英文报错丢给用户。
   */
  function handleError(err: unknown, fallback: string): void {
    if (err instanceof ApiError && err.status === 401) {
      useSessionStore().user = null
      return
    }
    error.value = err instanceof ApiError ? err.message : fallback
  }

  function findConversation(id: string): Conversation | undefined {
    return conversations.value.find((item) => item.id === id)
  }

  /**
   * 与服务端同一套固定排序链（`lib/conversationPrefs.ts`）：
   * 置顶（pinnedAt 倒序）→ 有 @ 我 → 有未读 → 最近活动时间倒序。
   */
  function sortConversations(): void {
    conversations.value = sortConversationList(conversations.value)
  }

  function setMessages(id: string, next: Message[]): void {
    messagesByConversation.value[id] = next
  }

  /** 补人数时的并发上限：群多时不要一次性把请求全打出去 */
  const GROUP_COUNT_CONCURRENCY = 3

  /**
   * 拉群成员：默认走缓存；`force` 用于群信息面板打开与成员变动后刷新。
   * 成功后把人数写回会话列表项（列表接口本身不返回人数）。
   */
  async function loadGroupMembers(
    id: string,
    options: { force?: boolean } = {}
  ): Promise<GroupMember[]> {
    const cached = groupMembers.value[id]
    if (cached !== undefined && options.force !== true) {
      const conversation = findConversation(id)
      if (conversation !== undefined) conversation.memberCount = cached.length
      return cached
    }

    const result = await api.get<{ members: GroupMember[] }>(
      `/api/conversations/${encodeURIComponent(id)}/members`
    )
    groupMembers.value = { ...groupMembers.value, [id]: result.members }
    const conversation = findConversation(id)
    if (conversation !== undefined) conversation.memberCount = result.members.length
    return result.members
  }

  /**
   * 给列表里的群会话补人数。
   * 单个群失败只影响那一行的人数（留空），不让整个列表报错；
   * 已经缓存过的群直接用缓存，刷新列表时不会再打一次成员接口。
   */
  async function loadGroupMemberCounts(): Promise<void> {
    const targets = conversations.value.filter(
      (item) => item.type === 'group' && item.memberCount === undefined
    )
    let cursor = 0

    async function worker(): Promise<void> {
      while (cursor < targets.length) {
        const item = targets[cursor]
        cursor += 1
        if (item === undefined) continue
        try {
          await loadGroupMembers(item.id)
        } catch {
          // 人数只是展示信息：失败就留空，下次刷新再试
        }
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(GROUP_COUNT_CONCURRENCY, targets.length) }, () => worker())
    )
  }

  /**
   * 建群：成功后刷新会话列表并返回新会话 id（调用方据此跳进该群）。
   * 失败原样抛出，由弹窗显示中文提示；不在这里写全局横幅，避免提示藏在弹窗后面。
   */
  async function createGroup(name: string, memberIds: readonly string[]): Promise<string> {
    const result = await api.post<{ conversation: { id: string } }>(
      '/api/conversations/group',
      { name, memberIds: [...memberIds] }
    )
    const id = result.conversation.id
    await loadConversations()
    const conversation = findConversation(id)
    if (conversation !== undefined) {
      // 含群主自己；成员接口的补拉随后会再校准一次
      conversation.memberCount = memberIds.length + 1
    }
    return id
  }

  /** 拉人：返回服务端统计（added/skipped），成员缓存与人数同步刷新 */
  async function addGroupMembers(
    id: string,
    userIds: readonly string[]
  ): Promise<{ added: number; skipped: number }> {
    const result = await api.post<{ added: number; skipped: number }>(
      `/api/conversations/${encodeURIComponent(id)}/members`,
      { userIds: [...userIds] }
    )
    await loadGroupMembers(id, { force: true })
    return result
  }

  /** 踢人：成功后刷新成员与人数；被踢的人自己靠下次列表刷新消失 */
  async function removeGroupMember(id: string, userId: string): Promise<void> {
    await api.remove<{ ok: true }>(
      `/api/conversations/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`
    )
    await loadGroupMembers(id, { force: true })
  }

  /** 改名：只改本地列表里的那一条，不整表重拉 */
  async function renameGroup(id: string, name: string): Promise<string> {
    const result = await api.patch<{ conversation: { id: string; name: string } }>(
      `/api/conversations/${encodeURIComponent(id)}`,
      { name }
    )
    const conversation = findConversation(id)
    if (conversation !== undefined) {
      conversation.name = result.conversation.name
    }
    return result.conversation.name
  }

  /**
   * 群公告：只有 owner/admin 能调用（服务端判定）。
   * 成功后只改本地那一条会话，不整表重拉；WS 会再推给其他成员。
   */
  async function updateGroupAnnouncement(id: string, text: string): Promise<string | null> {
    const result = await api.patch<{ conversationId: string; announcement: string | null }>(
      `/api/conversations/${encodeURIComponent(id)}/announcement`,
      { text }
    )
    const conversation = findConversation(id)
    if (conversation !== undefined) {
      conversation.announcement = result.announcement
    }
    return result.announcement
  }

  /**
   * 加载群公告列表。
   * - `more: true` 按当前游标续页并按 id 去重追加；否则重载首页并替换缓存；
   * - 同步更新下一页游标与当前置顶公告的已读状态；
   * - 同一会话同一种模式并发调用复用同一个在途请求，迟到的旧响应直接丢弃。
   */
  function loadAnnouncements(
    conversationId: string,
    options: { more?: boolean } = {}
  ): Promise<void> {
    const more = options.more === true
    const cursor = announcementsNextCursor.value[conversationId] ?? null
    // 没有下一页游标时不做无意义的请求
    if (more && (cursor === null || cursor === '')) return Promise.resolve()

    const key = `${conversationId}:${more ? 'more' : 'first'}`
    const existing = announcementsInFlight.get(key)
    if (existing !== undefined) return existing

    const gen = generation
    const seq = (announcementsLoadSeq.get(conversationId) ?? 0) + 1
    announcementsLoadSeq.set(conversationId, seq)
    const task = runLoadAnnouncements(conversationId, more, cursor, gen, seq)
    announcementsInFlight.set(key, task)
    void task.finally(() => {
      if (announcementsInFlight.get(key) === task) announcementsInFlight.delete(key)
    })
    return task
  }

  /** 清除某会话的公告加载失败提示（新请求开始时调用；成功/失败以最新一次请求为准） */
  function clearAnnouncementsError(conversationId: string): void {
    if (!(conversationId in announcementsError.value)) return
    const next = { ...announcementsError.value }
    delete next[conversationId]
    announcementsError.value = next
  }

  async function runLoadAnnouncements(
    conversationId: string,
    more: boolean,
    cursor: string | null,
    gen: number,
    seq: number
  ): Promise<void> {
    announcementsLoading.value = { ...announcementsLoading.value, [conversationId]: true }
    clearAnnouncementsError(conversationId)
    try {
      const query =
        more && cursor !== null && cursor !== ''
          ? `?limit=20&cursor=${encodeURIComponent(cursor)}`
          : '?limit=20'
      const result = await api.get<AnnouncementsResponse>(
        `/api/conversations/${encodeURIComponent(conversationId)}/announcements${query}`
      )
      // 登出/切号，或同一会话又发起了更新的请求：丢弃迟到的旧响应
      if (gen !== generation || announcementsLoadSeq.get(conversationId) !== seq) return

      if (more) {
        const cached = announcements.value[conversationId] ?? []
        const seen = new Set(cached.map((item) => item.id))
        const merged = [...cached]
        for (const item of result.announcements) {
          if (seen.has(item.id)) continue
          seen.add(item.id)
          merged.push(item)
        }
        announcements.value = { ...announcements.value, [conversationId]: merged }
      } else {
        announcements.value = {
          ...announcements.value,
          [conversationId]: result.announcements
        }
      }
      announcementsNextCursor.value = {
        ...announcementsNextCursor.value,
        [conversationId]: result.nextCursor ?? null
      }
      announcementCurrent.value = {
        ...announcementCurrent.value,
        [conversationId]: result.current ?? null
      }
    } catch (err) {
      if (gen === generation && announcementsLoadSeq.get(conversationId) === seq) {
        handleError(err, '加载群公告失败，请稍后重试')
        // 401 会直接回登录门，不必在面板内保留错误；其它失败记录下来供公告面板显示错误条与重试
        if (!(err instanceof ApiError && err.status === 401)) {
          announcementsError.value = {
            ...announcementsError.value,
            [conversationId]:
              err instanceof ApiError ? err.message : '加载群公告失败，请稍后重试'
          }
        }
      }
    } finally {
      if (gen === generation && announcementsLoadSeq.get(conversationId) === seq) {
        announcementsLoading.value = { ...announcementsLoading.value, [conversationId]: false }
      }
    }
  }

  /** 写操作成功后强制重拉首页：不复用变更前发出的在途请求，避免拿到旧列表 */
  async function refreshAnnouncements(conversationId: string): Promise<void> {
    announcementsInFlight.delete(`${conversationId}:first`)
    await loadAnnouncements(conversationId)
  }

  /**
   * 发布群公告：POST 成功后刷新列表。
   * `publishAt` 为 null/空表示立即发布（不传字段）；服务端不接受 null，不能原样发送。
   */
  async function createAnnouncement(
    conversationId: string,
    input: { content: string; publishAt?: string | null; pinned?: boolean }
  ): Promise<boolean> {
    try {
      const body: Record<string, unknown> = { content: input.content }
      if (
        input.publishAt !== undefined &&
        input.publishAt !== null &&
        input.publishAt.trim() !== ''
      ) {
        body.publishAt = input.publishAt
      }
      if (input.pinned !== undefined) body.pinned = input.pinned
      await api.post<AnnouncementMutationResponse>(
        `/api/conversations/${encodeURIComponent(conversationId)}/announcements`,
        body
      )
      await refreshAnnouncements(conversationId)
      return true
    } catch (err) {
      handleError(err, '发布群公告失败，请稍后重试')
      return false
    }
  }

  /**
   * 编辑/置顶/取消/重新定时公告：PATCH 成功后刷新列表。
   * `publishAt` 为 null/空表示「立即发布」：服务端不接受 null，这里转换成当前时间 ISO 串。
   */
  async function updateAnnouncement(
    conversationId: string,
    announcementId: string,
    patch: { content?: string; publishAt?: string | null; pinned?: boolean; cancel?: boolean }
  ): Promise<boolean> {
    try {
      const body: Record<string, unknown> = {}
      if (patch.content !== undefined) body.content = patch.content
      if (patch.pinned !== undefined) body.pinned = patch.pinned
      if (patch.cancel !== undefined) body.cancel = patch.cancel
      if (patch.publishAt !== undefined) {
        body.publishAt =
          patch.publishAt === null || patch.publishAt.trim() === ''
            ? new Date().toISOString()
            : patch.publishAt
      }
      await api.patch<AnnouncementMutationResponse>(
        `/api/conversations/${encodeURIComponent(conversationId)}/announcements/${encodeURIComponent(announcementId)}`,
        body
      )
      await refreshAnnouncements(conversationId)
      return true
    } catch (err) {
      handleError(err, '更新群公告失败，请稍后重试')
      return false
    }
  }

  /** 确认公告已读：成功后同步缓存中该公告与当前置顶公告的已读标记 */
  async function markAnnouncementRead(
    conversationId: string,
    announcementId: string
  ): Promise<void> {
    try {
      await api.post<{ ok: true; readAt: string }>(
        `/api/conversations/${encodeURIComponent(conversationId)}/announcements/${encodeURIComponent(announcementId)}/read`
      )
      const cached = announcements.value[conversationId]
      if (cached !== undefined) {
        let changed = false
        const next = cached.map((item) => {
          if (item.id !== announcementId || item.read) return item
          changed = true
          return { ...item, read: true }
        })
        if (changed) {
          announcements.value = { ...announcements.value, [conversationId]: next }
        }
      }
      const current = announcementCurrent.value[conversationId]
      if (current !== undefined && current !== null && current.id === announcementId && !current.read) {
        announcementCurrent.value = {
          ...announcementCurrent.value,
          [conversationId]: { ...current, read: true }
        }
      }
    } catch (err) {
      handleError(err, '确认公告已读失败，请稍后重试')
    }
  }

  /** 查询公告已读统计（仅 owner/admin）：成功直接返回、不缓存；失败提示并返回 null */
  async function loadAnnouncementReads(
    conversationId: string,
    announcementId: string
  ): Promise<AnnouncementReadStats | null> {
    try {
      return await api.get<AnnouncementReadStats>(
        `/api/conversations/${encodeURIComponent(conversationId)}/announcements/${encodeURIComponent(announcementId)}/reads`
      )
    } catch (err) {
      handleError(err, '加载公告已读情况失败，请稍后重试')
      return null
    }
  }

  /**
   * 更新当前用户在该会话的偏好（置顶 / 免打扰 / 标记未读）。
   *
   * 服务端只改传了的字段并落库，前端拿响应就地更新那一行再重排：
   * 不整表重拉，避免列表在用户点完菜单后闪一下。
   */
  async function updateConversationPrefs(
    id: string,
    patch: ConversationPrefsPatch
  ): Promise<void> {
    try {
      const result = await api.patch<PrefsResponse>(
        `/api/conversations/${encodeURIComponent(id)}/prefs`,
        patch
      )
      const conversation = findConversation(id)
      if (conversation === undefined) return
      conversation.pinned = result.pinned
      conversation.pinnedAt = result.pinnedAt
      conversation.muted = result.muted
      conversation.mutedUntil = result.mutedUntil
      conversation.markedAt = result.markedAt
      sortConversations()
    } catch (err) {
      handleError(err, '更新会话设置失败，请稍后重试')
    }
  }

  /**
   * 加载当前用户的全局通知设置。
   * 登录后网络抖动很常见：失败只打一条 warn，保持默认值，不弹全局错误横幅吓用户。
   */
  async function loadNotificationSettings(): Promise<void> {
    const gen = generation
    try {
      const result = await api.get<NotificationSettingsResponse>('/api/me/notification-settings')
      // 请求期间登出/切号：迟到的响应不能写进新账号的状态
      if (gen !== generation) return
      notificationSettings.value = normalizeNotificationSettings(result.settings)
    } catch (err) {
      if (gen === generation) {
        console.warn('加载通知设置失败，使用默认通知设置', err)
      }
    }
  }

  /**
   * 更新当前用户的全局通知设置：先乐观更新，失败回滚并提示。
   * 服务端返回完整 settings，成功后用它替换本地值，保持 `updatedAt` 等字段一致。
   */
  async function updateNotificationSettings(
    patch: NotificationSettingsPatch
  ): Promise<boolean> {
    const previous = notificationSettings.value
    const gen = generation
    notificationSettings.value = normalizeNotificationSettings({ ...previous, ...patch })
    try {
      const result = await api.patch<NotificationSettingsResponse>(
        '/api/me/notification-settings',
        patch
      )
      // 请求期间登出/切号：不要用旧账号的响应覆盖新账号（reset 已恢复默认值）
      if (gen !== generation) return false
      notificationSettings.value = normalizeNotificationSettings(result.settings)
      return true
    } catch (err) {
      if (gen === generation) {
        notificationSettings.value = previous
        handleError(err, '保存通知设置失败，请稍后重试')
      }
      return false
    }
  }

  /** 群文件：默认走缓存；打开面板/刷新时传 force。服务端已按时间倒序。 */
  async function loadGroupFiles(
    id: string,
    options: { force?: boolean } = {}
  ): Promise<GroupFileItem[]> {
    const cached = groupFiles.value[id]
    if (cached !== undefined && options.force !== true) return cached

    const result = await api.get<{ files: GroupFileItem[] }>(
      `/api/conversations/${encodeURIComponent(id)}/files?limit=50`
    )
    groupFiles.value = { ...groupFiles.value, [id]: result.files }
    return result.files
  }

  /** 把一条待办写入缓存（存在则替换），并保持「未完成在前、已完成置底」 */
  function upsertTodo(conversationId: string, todo: GroupTodo): void {
    const current = groupTodos.value[conversationId] ?? []
    const next = current.some((item) => item.id === todo.id)
      ? current.map((item) => (item.id === todo.id ? todo : item))
      : [todo, ...current]
    next.sort(
      (x, y) =>
        Number(x.done) - Number(y.done) ||
        Date.parse(y.createdAt) - Date.parse(x.createdAt) ||
        y.id.localeCompare(x.id)
    )
    groupTodos.value = { ...groupTodos.value, [conversationId]: next }
  }

  /** 群待办：默认走缓存；增删改之后由对应方法自己更新缓存 */
  async function loadGroupTodos(
    id: string,
    options: { force?: boolean } = {}
  ): Promise<GroupTodo[]> {
    const cached = groupTodos.value[id]
    if (cached !== undefined && options.force !== true) return cached

    const result = await api.get<{ todos: GroupTodo[] }>(
      `/api/conversations/${encodeURIComponent(id)}/todos`
    )
    groupTodos.value = { ...groupTodos.value, [id]: result.todos }
    return result.todos
  }

  /** 创建待办：任何成员都可以；成功后插入缓存并返回新行 */
  async function createGroupTodo(
    id: string,
    text: string,
    assigneeId?: string
  ): Promise<GroupTodo> {
    const result = await api.post<{ todo: GroupTodo }>(
      `/api/conversations/${encodeURIComponent(id)}/todos`,
      assigneeId === undefined || assigneeId === ''
        ? { text }
        : { text, assigneeId }
    )
    upsertTodo(id, result.todo)
    return result.todo
  }

  /** 勾选 / 取消完成：服务端会校验「创建者或被指派人」 */
  async function setGroupTodoDone(id: string, todoId: string, done: boolean): Promise<GroupTodo> {
    const result = await api.patch<{ todo: GroupTodo }>(
      `/api/conversations/${encodeURIComponent(id)}/todos/${encodeURIComponent(todoId)}`,
      { done }
    )
    upsertTodo(id, result.todo)
    return result.todo
  }

  /** 删除待办：服务端会校验「创建者或群主/管理员」 */
  async function deleteGroupTodo(id: string, todoId: string): Promise<void> {
    await api.remove<{ ok: true }>(
      `/api/conversations/${encodeURIComponent(id)}/todos/${encodeURIComponent(todoId)}`
    )
    const current = groupTodos.value[id] ?? []
    groupTodos.value = {
      ...groupTodos.value,
      [id]: current.filter((item) => item.id !== todoId)
    }
  }

  /** 退群：成功后把该会话从本地列表、消息与草稿里整条清掉 */
  async function leaveGroup(id: string): Promise<{ transferredTo?: string }> {
    const result = await api.post<{ ok: true; transferredTo?: string }>(
      `/api/conversations/${encodeURIComponent(id)}/leave`
    )
    forgetConversation(id)
    return result
  }

  /**
   * 从本地状态里彻底移除一个会话：退群、被移出、或访问到已不存在的会话时调用。
   * 消息、草稿、成员缓存、已读位置一起清掉，避免切换账号/重新进群后看到上一段状态。
   */
  function forgetConversation(id: string): void {
    // 用纯函数移除：filter 出来的数组紧凑、不留空洞（被移出群聊与会话不存在共用同一条路径）
    conversations.value = applyConversationRemoved(conversations.value, id)

    const nextMessages = { ...messagesByConversation.value }
    delete nextMessages[id]
    messagesByConversation.value = nextMessages

    const nextDrafts = { ...drafts.value }
    delete nextDrafts[id]
    drafts.value = nextDrafts

    const nextDraftUpdatedAt = { ...draftUpdatedAt.value }
    delete nextDraftUpdatedAt[id]
    draftUpdatedAt.value = nextDraftUpdatedAt

    const draftTimer = draftTimers.get(id)
    if (draftTimer !== undefined) {
      clearTimeout(draftTimer)
      draftTimers.delete(id)
    }

    const typingTimer = typingTimers.get(id)
    if (typingTimer !== undefined) {
      clearTimeout(typingTimer)
      typingTimers.delete(id)
    }
    typingSentAt.delete(id)
    const nextTyping = { ...typingPeers.value }
    delete nextTyping[id]
    typingPeers.value = nextTyping

    const nextMembers = { ...groupMembers.value }
    delete nextMembers[id]
    groupMembers.value = nextMembers

    const nextFiles = { ...groupFiles.value }
    delete nextFiles[id]
    groupFiles.value = nextFiles

    const nextTodos = { ...groupTodos.value }
    delete nextTodos[id]
    groupTodos.value = nextTodos

    const nextAnnouncements = { ...announcements.value }
    delete nextAnnouncements[id]
    announcements.value = nextAnnouncements

    const nextAnnouncementCursors = { ...announcementsNextCursor.value }
    delete nextAnnouncementCursors[id]
    announcementsNextCursor.value = nextAnnouncementCursors

    const nextAnnouncementCurrent = { ...announcementCurrent.value }
    delete nextAnnouncementCurrent[id]
    announcementCurrent.value = nextAnnouncementCurrent

    const nextAnnouncementsLoading = { ...announcementsLoading.value }
    delete nextAnnouncementsLoading[id]
    announcementsLoading.value = nextAnnouncementsLoading

    const nextAnnouncementsError = { ...announcementsError.value }
    delete nextAnnouncementsError[id]
    announcementsError.value = nextAnnouncementsError

    announcementsInFlight.delete(`${id}:first`)
    announcementsInFlight.delete(`${id}:more`)
    // 删除序号让该会话此前在途的公告响应因序号不匹配被丢弃
    announcementsLoadSeq.delete(id)

    const nextPeerRead = { ...peerReadSeq.value }
    delete nextPeerRead[id]
    peerReadSeq.value = nextPeerRead

    // 引用条跟着会话走：会话没了，待发送的引用也不能留下
    if (pendingReply.value?.conversationId === id) pendingReply.value = null

    openInFlight.delete(id)
    if (activeId.value === id) {
      activeId.value = null
      loadingMessages.value = false
      loadingMore.value = false
      readFrontierSeq.value = 0
      unreadMode.value = 'normal'
    }
  }

  /**
   * 被移出群聊（服务端 `conversation_removed`）：
   * 整条会话连同消息缓存一起清掉；如果用户正看着它，退回空状态并说明原因。
   */
  function handleConversationRemoved(conversationId: string): void {
    if (activeId.value === conversationId) {
      systemNotice.value = '你已不在该群聊中'
    }
    forgetConversation(conversationId)
  }

  /**
   * 当前用户把会话从列表隐藏（本端删除成功或其它设备 `conversation_hidden` 事件）：
   * 与「被移出群聊」共用清理逻辑，但不提示群相关文案。
   */
  function handleConversationHidden(conversationId: string): void {
    if (activeId.value === conversationId) {
      systemNotice.value = ''
    }
    forgetConversation(conversationId)
  }

  /** 删除会话：仅从自己的列表隐藏，失败由上方错误横幅提示 */
  async function hideConversation(id: string): Promise<void> {
    try {
      await api.remove<{ ok: true }>(`/api/conversations/${encodeURIComponent(id)}`)
      handleConversationHidden(id)
    } catch (err) {
      handleError(err, '删除会话失败，请稍后重试')
    }
  }

  /** 拉取会话列表（服务端已按最近活动降序）；并发调用合并成一次 */
  function loadConversations(): Promise<void> {
    if (conversationsInFlight !== null) {
      return conversationsInFlight
    }
    const task = runLoadConversations()
    conversationsInFlight = task
    void task.finally(() => {
      if (conversationsInFlight === task) {
        conversationsInFlight = null
      }
    })
    return task
  }

  async function runLoadConversations(): Promise<void> {
    const gen = generation
    loadingConversations.value = true
    error.value = ''
    try {
      const result = await api.get<ConversationsResponse>('/api/conversations')
      if (gen !== generation) return
      conversations.value = result.conversations
      // 列表里的 peerLastReadSeq 是服务端的锚点：只前进，别让一次迟到的列表响应
      // 把 WS 已经推过来的「已读」拉回去
      const nextPeerRead = { ...peerReadSeq.value }
      for (const item of result.conversations) {
        if (item.peerLastReadSeq === null) continue
        nextPeerRead[item.id] = Math.max(nextPeerRead[item.id] ?? 0, item.peerLastReadSeq)
      }
      peerReadSeq.value = nextPeerRead
      await loadGroupMemberCounts()
    } catch (err) {
      if (gen === generation) handleError(err, '加载会话列表失败，请检查网络后重试')
    } finally {
      if (gen === generation) loadingConversations.value = false
    }
  }

  /**
   * 把已读 frontier 沿「连续已加载且已落库」的 seq 推进；只前进，旧值不回退。
   *
   * - 只有 frontier + 1 已加载时才越过它，未加载的未读不会被跳过；
   * - 仅当目标超过服务端已读位置时才 POST /read；
   * - 后台标签页不推进：切到别的窗口时收到的消息必须留在未读里，回到前台再由 visibilitychange 补一次。
   */
  async function markRead(): Promise<void> {
    const id = activeId.value
    if (id === null) return
    if (!isDocumentVisible()) return

    const conversation = findConversation(id)
    if (conversation === undefined) return

    // 用「已落库且连续」的消息 seq：列表里的 lastSeq / 已缓存的更新消息都不能越过未加载的未读
    const target = contiguousFrontier(id)

    if (target > conversation.lastReadSeq) {
      try {
        const { lastReadSeq } = await api.post<ReadResponse>(
          `/api/conversations/${encodeURIComponent(id)}/read`,
          { seq: target }
        )
        const nextRead = Math.max(conversation.lastReadSeq, lastReadSeq)
        conversation.lastReadSeq = nextRead
        conversation.unread = Math.max(0, conversation.lastSeq - nextRead)
        // 未读读完了：@ 提醒与手动标记一起就地消失（服务端 markRead 也会清 markedAt）
        if (conversation.unread === 0) conversation.hasMention = false
        conversation.markedAt = null
        if (activeId.value === id) {
          readFrontierSeq.value = Math.max(readFrontierSeq.value, nextRead)
          // 已读到头时任何非正常模式都结束（firstUnread / latestSkipped 都不该继续挂着未读条）
          if (unreadMode.value !== 'normal' && nextRead >= conversation.lastSeq) {
            unreadMode.value = 'normal'
          }
        }
      } catch (err) {
        // 已读推进失败不影响聊天本身，下次进入会话会再试
        handleError(err, '标记已读失败')
      }
      return
    }

    // 目标没有越过服务端已读位置：不重复 POST，但本地连续已读 frontier 仍要跟上已加载区间
    if (target > readFrontierSeq.value) readFrontierSeq.value = target
    conversation.unread = Math.max(0, conversation.lastSeq - conversation.lastReadSeq)
    if (unreadMode.value !== 'normal' && conversation.lastReadSeq >= conversation.lastSeq) {
      unreadMode.value = 'normal'
    }
  }

  /** 某会话已落库（sent 且有 seq）的消息 seq 列表：markRead / 未读分页共用 */
  function loadedSentSeqs(id: string): number[] {
    const seqs: number[] = []
    for (const message of messagesByConversation.value[id] ?? []) {
      if (message.status === 'sent' && message.seq > 0) seqs.push(message.seq)
    }
    return seqs
  }

  /** 当前会话从连续已读 frontier 起能连续接上的末尾：不能越过未加载的未读缺口 */
  function contiguousFrontier(id: string): number {
    return advanceFrontier({
      frontierSeq: readFrontierSeq.value,
      loadedSeqs: loadedSentSeqs(id)
    })
  }

  /**
   * 「加载后续未读」：仅在 `firstUnread` 模式下有效。
   * 从连续 frontier 之后接续拉一页并合并，再走 markRead 按连续区间推进。
   *
   * 游标不能取全局最大 sent seq：缓存里可能已有 WS 实时消息或跳转/回到最新拉来的
   * 较新消息，从那里接续会跳过中间未读缺口，导致 frontier 永远卡住。
   */
  async function loadNewerUnread(): Promise<void> {
    const id = activeId.value
    if (id === null || unreadMode.value !== 'firstUnread') return
    const gen = generation
    const afterSeq = Math.max(readFrontierSeq.value, contiguousFrontier(id))
    try {
      const result = await api.get<MessagesResponse>(
        `/api/conversations/${encodeURIComponent(id)}/messages?afterSeq=${afterSeq}&limit=${MESSAGE_PAGE_SIZE}`
      )
      if (gen !== generation || activeId.value !== id) return
      const history: Message[] = result.messages.map((message) =>
        normalizeMessage({ ...message, status: 'sent' })
      )
      setMessages(id, mergeMessages(history, messagesByConversation.value[id] ?? []))
      await markRead()
    } catch (err) {
      if (gen === generation) handleError(err, '加载未读消息失败，请稍后重试')
    }
  }

  /**
   * 「回到最新」：拉最新一页合并进窗口。
   * 不跳过中间未读：frontier 仍停在未读起点，若已读到头才切回 normal，否则标记 `latestSkipped`。
   */
  async function returnToLatest(): Promise<void> {
    const id = activeId.value
    if (id === null) return
    const gen = generation
    const history = await fetchHistory(id, null)
    if (gen !== generation || activeId.value !== id) return
    // 拉取失败保持原窗口与模式，别把未读状态改坏
    if (history === null) return
    const lastSeq = findConversation(id)?.lastSeq ?? 0
    unreadMode.value = readFrontierSeq.value >= lastSeq ? 'normal' : 'latestSkipped'
    // 中间有缺口时 markRead 不会越过；只有 frontier+1 已加载才会继续推进
    await markRead()
    if (
      gen === generation &&
      activeId.value === id &&
      readFrontierSeq.value >= (findConversation(id)?.lastSeq ?? 0)
    ) {
      unreadMode.value = 'normal'
    }
  }

  /**
   * 「回到未读起点」：从当前已读 frontier 之后重新拉一页未读，回到 `firstUnread` 模式。
   * frontier 已经追上最后一条时直接切回 normal，不再发请求。
   */
  async function returnToFirstUnread(): Promise<void> {
    const id = activeId.value
    if (id === null) return
    const lastSeq = findConversation(id)?.lastSeq ?? 0
    if (readFrontierSeq.value >= lastSeq) {
      unreadMode.value = 'normal'
      return
    }
    const gen = generation
    // 同样从连续 frontier 接续：缓存里可能已有更新的实时消息，不能按全局最大 seq 跳过未读缺口
    const afterSeq = Math.max(readFrontierSeq.value, contiguousFrontier(id))
    try {
      const result = await api.get<MessagesResponse>(
        `/api/conversations/${encodeURIComponent(id)}/messages?afterSeq=${afterSeq}&limit=${MESSAGE_PAGE_SIZE}`
      )
      if (gen !== generation || activeId.value !== id) return
      const history: Message[] = result.messages.map((message) =>
        normalizeMessage({ ...message, status: 'sent' })
      )
      setMessages(id, mergeMessages(history, messagesByConversation.value[id] ?? []))
      unreadMode.value = 'firstUnread'
      await markRead()
    } catch (err) {
      if (gen === generation) handleError(err, '加载未读消息失败，请稍后重试')
    }
  }

  /** `visibilitychange` 监听器；同一时刻最多一份，登出时摘掉 */
  let visibilityListener: (() => void) | null = null

  /** 回到前台时补一次已读：后台期间收到的消息此时才算真正被看到 */
  function startVisibilityWatcher(): void {
    if (typeof document === 'undefined' || visibilityListener !== null) return
    visibilityListener = () => {
      if (!isDocumentVisible()) return
      // markRead 只前进，并会用当前窗口的最大 seq 对齐
      void markRead()
    }
    document.addEventListener('visibilitychange', visibilityListener)
  }

  function stopVisibilityWatcher(): void {
    if (visibilityListener === null) return
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', visibilityListener)
    }
    visibilityListener = null
  }

  /**
   * 「加载更多」：补当前的缺口。
   *
   * - 缺更早的消息或中间有空洞：`beforeSeq=<fillBeforeSeq>` 往前翻一页；
   * - 只缺更新的消息（比如列表刷新后 lastSeq 变大）：拉最近一页。
   * 结果交给 `mergeMessages` 按 id 求并集，重复条目不会叠加。
   */
  async function loadMoreHistory(): Promise<void> {
    const id = activeId.value
    if (id === null || loadingMore.value) return
    const info = gapInfo.value
    if (!info.hasGap) return

    const gen = generation
    loadingMore.value = true
    try {
      const query =
        info.fillBeforeSeq === null
          ? `?limit=${MESSAGE_PAGE_SIZE}`
          : `?beforeSeq=${info.fillBeforeSeq}&limit=${MESSAGE_PAGE_SIZE}`
      const result = await api.get<MessagesResponse>(
        `/api/conversations/${encodeURIComponent(id)}/messages${query}`
      )
      if (gen !== generation || activeId.value !== id) return
      const history: Message[] = result.messages.map((message) =>
        normalizeMessage({ ...message, status: 'sent' })
      )
      setMessages(id, mergeMessages(history, messagesByConversation.value[id] ?? []))
      if (gen !== generation || activeId.value !== id) return
      // 补齐的页可能把未读前沿接成连续区间：按连续已加载范围推进已读；
      // markRead 不会越过剩余未加载的缺口，纯补更早历史也不会误推
      await markRead()
    } catch (err) {
      if (gen === generation) handleError(err, '加载更早的消息失败，请稍后重试')
    } finally {
      if (gen === generation) loadingMore.value = false
    }
  }

  /**
   * 拉一页历史并合并进本地窗口；供「点引用跳回原消息」使用。
   * 不走 `loadingMore` 全局状态：那是顶部「加载更多」按钮的文案，不该被一次跳转点亮。
   * 会话被切走（或登出）时返回 null，调用方据此放弃跳转；请求失败也返回 null，
   * 由调用方的轻提示统一告知「拉不到原消息」，不再往顶部错误条塞一条带「重试」的横幅。
   */
  async function fetchHistory(
    id: string,
    beforeSeq: number | null
  ): Promise<Message[] | null> {
    const gen = generation
    const query =
      beforeSeq === null
        ? `?limit=${MESSAGE_PAGE_SIZE}`
        : `?beforeSeq=${beforeSeq}&limit=${MESSAGE_PAGE_SIZE}`
    try {
      const result = await api.get<MessagesResponse>(
        `/api/conversations/${encodeURIComponent(id)}/messages${query}`
      )
      if (gen !== generation || activeId.value !== id) return null
      const history: Message[] = result.messages.map((message) =>
        normalizeMessage({
          ...message,
          status: 'sent'
        })
      )
      setMessages(id, mergeMessages(history, messagesByConversation.value[id] ?? []))
      return history
    } catch {
      return null
    }
  }

  /**
   * 确保某条消息在本地窗口里（点击引用块跳转前调用）。
   *
   * 方向按 `seq` 与当前窗口的 `computeGap` 结果判断，翻页游标和「加载更多」同源：
   * - 比窗口更新：先拉最近一页；
   * - 比窗口更早、或落在中间空洞：从 `fillBeforeSeq`（没有缺口时是已加载最小 seq）往前翻，
   *   最多 `MAX_REPLY_FETCH_PAGES` 页。
   *
   * 返回 true / false；翻到目标所在的那一页仍没有（多半已被删除）就提前收手。
   */
  async function ensureMessageLoaded(messageId: string, seq: number): Promise<boolean> {
    const id = activeId.value
    if (id === null) return false
    const loaded = (): boolean =>
      (messagesByConversation.value[id] ?? []).some((message) => message.id === messageId)
    if (loaded()) return true
    if (!Number.isInteger(seq) || seq <= 0) return false

    const snapshot = (): GapInfo =>
      computeGap({
        localSeqs: confirmedSeqs(messagesByConversation.value[id] ?? []),
        lastSeq: findConversation(id)?.lastSeq ?? 0,
        pageSize: MESSAGE_PAGE_SIZE
      })

    let pages = 0
    let info = snapshot()

    // 目标比窗口更新：只有最新一页可能包含它
    if (info.maxSeq > 0 && seq > info.maxSeq) {
      pages += 1
      if ((await fetchHistory(id, null)) === null) return loaded()
      if (loaded()) return true
      info = snapshot()
    }

    let cursor =
      info.minSeq > 0 && seq < info.minSeq ? info.minSeq : info.fillBeforeSeq
    while (pages < MAX_REPLY_FETCH_PAGES && cursor !== null) {
      pages += 1
      const history = await fetchHistory(id, cursor)
      if (history === null) return loaded()
      if (history.length === 0) break
      if (loaded()) return true

      const pageMin = history[0]?.seq ?? 0
      // 已经翻到目标所在的那一页还没找到 → 消息不在可加载范围（被删/被清）
      if (pageMin <= seq || pageMin <= 1 || pageMin >= cursor) break
      cursor = pageMin
    }
    return loaded()
  }

  /**
   * 重连后的历史补拉：从最新一页开始往回收，直到与本地已加载的窗口接上，
   * 或者达到 `MAX_BACKFILL_PAGES`（剩下的由「加载更多」补齐，界面同时会提示缺口）。
   */
  async function backfillConversation(id: string): Promise<void> {
    const gen = generation
    // 没有已落库的消息（空缓存，或只有还没确认的乐观消息）：走正常的首屏加载
    if (confirmedSeqs(messagesByConversation.value[id] ?? []).length === 0) {
      await openConversation(id)
      return
    }

    let beforeSeq: number | undefined
    for (let page = 0; page < MAX_BACKFILL_PAGES; page += 1) {
      const lastSeq = findConversation(id)?.lastSeq ?? 0
      const info = computeGap({
        localSeqs: confirmedSeqs(messagesByConversation.value[id] ?? []),
        lastSeq,
        pageSize: MESSAGE_PAGE_SIZE
      })
      // 已经接上（没有更新侧缺口，也没有中间跳页）就不用再拉
      if (!info.hasGap || (info.missingNewer === 0 && info.missingInternal === 0)) break

      const query =
        beforeSeq === undefined
          ? `?limit=${MESSAGE_PAGE_SIZE}`
          : `?beforeSeq=${beforeSeq}&limit=${MESSAGE_PAGE_SIZE}`
      const result = await api.get<MessagesResponse>(
        `/api/conversations/${encodeURIComponent(id)}/messages${query}`
      )
      if (gen !== generation || activeId.value !== id) return
      if (result.messages.length === 0) break

      const history: Message[] = result.messages.map((message) =>
        normalizeMessage({ ...message, status: 'sent' })
      )
      setMessages(id, mergeMessages(history, messagesByConversation.value[id] ?? []))

      const pageMin = history[0]?.seq ?? 0
      if (pageMin <= 1) break
      // beforeSeq 必须严格变小，否则会在同一页上空转
      if (beforeSeq !== undefined && pageMin >= beforeSeq) break
      beforeSeq = pageMin
    }

    await markRead()
  }

  /** 打开会话：拉最近一页历史，并把已读位置推进到最后一条；同一会话并发调用合并成一次 */
  function openConversation(id: string): Promise<void> {
    const existing = openInFlight.get(id)
    if (existing !== undefined) {
      return existing
    }
    const task = runOpenConversation(id)
    openInFlight.set(id, task)
    void task.finally(() => {
      if (openInFlight.get(id) === task) {
        openInFlight.delete(id)
      }
    })
    return task
  }

  async function runOpenConversation(id: string): Promise<void> {
    const gen = generation
    activeId.value = id
    // 切会话时先清掉上一会话的未读窗口状态，等首屏结果回来再按计划初始化，避免串会话闪一下
    readFrontierSeq.value = 0
    unreadMode.value = 'normal'
    // 用户主动打开别的会话：上一条「你已不在该群聊中」的提示该收起来了
    systemNotice.value = ''
    // 切会话：上一段没发出去的引用不能跟过来（与草稿隔离同一条规则）
    if (pendingReply.value?.conversationId !== id) pendingReply.value = null
    error.value = ''
    loadingMessages.value = true
    try {
      if (findConversation(id) === undefined) {
        // 刚由通讯录创建的单聊还不在列表里：先补列表（含对方姓名）
        await loadConversations()
      }
      if (gen !== generation || activeId.value !== id) return
      const conv = findConversation(id)
      const plan = initialUnreadPlan({
        unread: conv?.unread ?? 0,
        lastReadSeq: conv?.lastReadSeq ?? 0,
        pageSize: MESSAGE_PAGE_SIZE
      })
      // 未读超过一页时只拉「第一条未读之后」的一页，不直接把最新页全标已读
      const query =
        plan.mode === 'firstUnread'
          ? `?afterSeq=${plan.afterSeq ?? 0}&limit=${MESSAGE_PAGE_SIZE}`
          : `?limit=${MESSAGE_PAGE_SIZE}`
      const result = await api.get<MessagesResponse>(
        `/api/conversations/${encodeURIComponent(id)}/messages${query}`
      )
      // 快速连点会话/登出时丢弃迟到的响应，别把 A 的历史画到 B 上
      if (gen !== generation || activeId.value !== id) return
      const history: Message[] = result.messages.map((message) =>
        normalizeMessage({
          ...message,
          status: 'sent'
        })
      )
      // 不能直接用历史覆盖：GET 与刚发出的 POST 交叉时，POST 的那条可能不在历史里，
      // 覆盖会让它从界面消失（要刷新才回来）。按 id 求并集 + 稳定排序，见 mergeMessages。
      setMessages(id, mergeMessages(history, messagesByConversation.value[id] ?? []))
      if (plan.mode === 'firstUnread') {
        // 等待响应期间服务端已读位置可能被其它端推进：frontier 取两者较大值，避免回退
        readFrontierSeq.value = Math.max(
          plan.afterSeq ?? 0,
          findConversation(id)?.lastReadSeq ?? 0
        )
        unreadMode.value = 'firstUnread'
      } else {
        readFrontierSeq.value = findConversation(id)?.lastReadSeq ?? conv?.lastReadSeq ?? 0
        unreadMode.value = 'normal'
      }
      // 草稿回填不阻塞阅读：本地没有更新版本时才用服务端内容覆盖输入框
      void loadDraft(id)
      // 星标状态随会话一起补：失败静默，不影响读消息
      void loadFavoritesForConversation(id)
      await markRead()
      // 标记未读且没有新消息时，markRead 不会发请求（frontier 没有前进）；
      // 进会话本身就是「已看过」，这里补一次清除，避免列表一直挂着假未读。
      if (findConversation(id)?.markedAt != null) {
        await updateConversationPrefs(id, { markUnread: false })
      }
    } catch (err) {
      if (gen === generation && activeId.value === id) {
        // 404：会话不存在（典型是被移出群后列表还没刷新）。直接去掉这一行，
        // 别让用户反复点进一个已经无权访问的会话。
        if (err instanceof ApiError && err.status === 404) {
          forgetConversation(id)
        }
        handleError(err, '加载消息失败，请稍后重试')
      }
    } finally {
      if (gen === generation && activeId.value === id) {
        loadingMessages.value = false
      }
    }
  }

  /** 本地更新某条乐观消息的状态 */
  function setStatus(id: string, clientMsgId: string, status: Message['status']): void {
    const list = messagesByConversation.value[id]
    if (list === undefined) return
    const index = list.findIndex((message) => message.clientMsgId === clientMsgId)
    const current = index === -1 ? undefined : list[index]
    if (current === undefined) return
    list[index] = { ...current, status }
  }

  /** 用服务端返回的消息替换乐观消息（按 clientMsgId 对齐） */
  function replaceMessage(id: string, clientMsgId: string, next: Message): void {
    const list = messagesByConversation.value[id]
    if (list === undefined) return
    const index = list.findIndex((message) => message.clientMsgId === clientMsgId)
    if (index === -1) return

    // 重试命中幂等时（第一次其实已成功），历史里可能已经有同一条：先去掉重复副本，
    // 否则会出现两个 id 相同的消息（Vue 列表 key 冲突）和「重试多出一条」的错觉
    const deduped = list.filter((message, position) => position === index || message.id !== next.id)
    const target = deduped.findIndex((message) => message.clientMsgId === clientMsgId)
    if (target === -1) return
    deduped[target] = next
    // 重试成功时拿到的 seq 可能比它当前的显示位置新（失败气泡后面又发过新消息），
    // 重新按 seq 稳定排序，别让旧气泡顶着更大的 seq 排在前面
    messagesByConversation.value[id] = sortMessages(deduped)
  }

  /** 发送成功/重试命中幂等后，同步会话列表上的摘要、游标与排序 */
  function touchConversation(id: string, message: Message): void {
    const conversation = findConversation(id)
    if (conversation === undefined) return

    conversation.lastSeq = Math.max(conversation.lastSeq, message.seq)
    // 服务端在发消息成功时已把发送者的已读位置推进到该 seq，本地照做，未读数马上归零
    conversation.lastReadSeq = Math.max(conversation.lastReadSeq, message.seq)
    conversation.unread = Math.max(0, conversation.lastSeq - conversation.lastReadSeq)
    // 自己发的消息说明当前就在这个会话里：未读清零，@ 提醒一并清掉
    conversation.hasMention = false
    conversation.lastActivity = message.createdAt
    conversation.lastMessage = lastMessageOf(message)
    // 发送消息视为回到最新并已读：只同步当前打开会话的全局 frontier/mode
    if (activeId.value === id) {
      readFrontierSeq.value = conversation.lastReadSeq
      unreadMode.value = 'normal'
    }

    // 最近聊过的排最上面；服务端下次返回时也是同一顺序
    sortConversations()
  }

  /** 当前缓存里某条消息属于哪个会话：编辑接口按 messageId 调用，需要据此定位替换目标 */
  function findCachedMessageConversation(messageId: string): string | null {
    for (const [conversationId, list] of Object.entries(messagesByConversation.value)) {
      if (list.some((message) => message.id === messageId)) return conversationId
    }
    return null
  }

  /**
   * 消息编辑后的缓存同步（HTTP 响应与 WS `message_updated` 共用）：
   * 按 id 就地替换内容与 editedAt，保留本地字段（clientMsgId 等）；
   * 若正好是会话最后一条，摘要同步更新。不改未读、顺序与收藏快照。
   */
  function applyMessageUpdated(conversationId: string, incoming: Message): void {
    const message: Message = normalizeMessage({ ...incoming, status: 'sent' })
    const list = messagesByConversation.value[conversationId]
    if (list !== undefined) {
      const index = list.findIndex((item) => item.id === message.id)
      const current = index === -1 ? undefined : list[index]
      if (current !== undefined) {
        const next = [...list]
        next[index] = { ...current, ...message, status: 'sent' }
        setMessages(conversationId, next)
      }
    }
    const conversation = findConversation(conversationId)
    if (conversation !== undefined && conversation.lastMessage?.seq === message.seq) {
      conversation.lastMessage = {
        ...conversation.lastMessage,
        text: lastMessageOf(message).text
      }
    }
  }

  /**
   * 编辑自己的文本消息（PATCH /api/messages/:id，窗口/归属/状态以服务端校验为准）。
   * 成功后就地更新缓存与列表摘要；收藏是快照，不回溯更新也不调用收藏接口。
   */
  async function editMessage(
    messageId: string,
    text: string,
    mentions?: string[]
  ): Promise<boolean> {
    try {
      const result = await api.patch<{ message: Message }>(
        `/api/messages/${encodeURIComponent(messageId)}`,
        { text, ...(mentions === undefined ? {} : { mentions: [...mentions] }) }
      )
      const cachedId = findCachedMessageConversation(messageId)
      const responseCid = (result.message as Message & { conversationId?: unknown }).conversationId
      const conversationId = cachedId ?? (typeof responseCid === 'string' ? responseCid : null)
      if (conversationId !== null) {
        applyMessageUpdated(conversationId, result.message)
      }
      error.value = ''
      return true
    } catch (err) {
      handleError(err, '编辑消息失败，请稍后重试')
      return false
    }
  }

  /**
   * 把本地缓存里的某条消息就地改成撤回态（保留 `seq` 与排序位置）。
   * 乐观更新与 WS 事件共用：正文清空、附件置空，界面只显示「已撤回」占位。
   */
  function applyRevoked(conversationId: string, messageId: string, revokedAt?: string): void {
    const list = messagesByConversation.value[conversationId]
    if (list === undefined) return
    const index = list.findIndex((message) => message.id === messageId)
    const current = index === -1 ? undefined : list[index]
    if (current === undefined) return

    list[index] = {
      ...current,
      revokedAt: revokedAt ?? current.revokedAt ?? new Date().toISOString(),
      content: { text: '' },
      // 撤回后服务端不再下发 attachment，本地也一并去掉，避免继续渲染图片/文件
      attachment: null
    }

    // 撤回的是最后一条消息时，会话列表的摘要也要跟着变
    const conversation = findConversation(conversationId)
    if (conversation !== undefined && conversation.lastSeq === current.seq) {
      conversation.lastMessage = {
        seq: current.seq,
        text: '[已撤回]',
        senderId: current.senderId,
        type: current.type,
        createdAt: current.createdAt
      }
    }
  }

  /**
   * 撤回自己发的消息：先本地乐观更新，失败再回滚并提示。
   * 只负责 UI 状态；越权/超窗/已撤回等判定以服务端为准（前端菜单只是提前隐藏入口）。
   */
  async function recall(messageId: string): Promise<void> {
    const id = activeId.value
    if (id === null) return
    const list = messagesByConversation.value[id] ?? []
    const previous = list.find((message) => message.id === messageId)
    if (previous === undefined || previous.revokedAt != null) return
    // 还没有服务端 id/seq 的乐观消息不能撤回
    if (previous.seq <= 0) return

    applyRevoked(id, messageId)
    error.value = ''
    try {
      const result = await api.post<RevokeResponse>(
        `/api/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/revoke`
      )
      // 用服务端返回的时间戳覆盖乐观值，与其它端和刷新后的结果一致
      applyRevoked(id, messageId, result.message.revokedAt ?? undefined)
    } catch (err) {
      // 回滚：只有在本地仍是「我们刚改成的撤回态」时才恢复，避免覆盖期间刷新拿到的服务端数据
      const currentList = messagesByConversation.value[id]
      if (currentList !== undefined) {
        const target = currentList.findIndex((message) => message.id === messageId)
        const current = target === -1 ? undefined : currentList[target]
        if (current !== undefined && current.revokedAt != null && current.content.text === '') {
          currentList[target] = previous
        }
      }
      handleError(err, '撤回失败，请重试')
    }
  }

  /**
   * 真正发一次请求。`clientMsgId` 在重试时复用，服务端按它幂等：
   * 第一次其实成功、只是响应丢了时，重试拿到的是同一条消息，不会产生第二条。
   * `mentions` 是发送前从文本里重新扫出来的 userId（服务端仍会按成员过滤一次）。
   * `replyTo` 是引用快照：服务端会按原消息重新校准 seq / senderName。
   */
  async function deliver(
    id: string,
    clientMsgId: string,
    text: string,
    mentions: readonly string[] = [],
    replyTo: ReplyTo | null = null
  ): Promise<void> {
    try {
      const result = await api.post<SendResponse>(
        `/api/conversations/${encodeURIComponent(id)}/messages`,
        {
          clientMsgId,
          text,
          ...(mentions.length > 0 ? { mentions: [...mentions] } : {}),
          ...(replyTo !== null ? { replyTo } : {})
        }
      )
      const confirmed = normalizeMessage(result.message)
      replaceMessage(id, clientMsgId, { ...confirmed, status: 'sent' })
      touchConversation(id, confirmed)
      // 成功后收掉上一次失败留下的横幅（气泡自己也已经是 sent 了）
      error.value = ''
    } catch (err) {
      // 404：会话已不存在（典型是被移出群）。这条会话整个消失，别再留一个发不出去的空壳
      if (err instanceof ApiError && err.status === 404) {
        forgetConversation(id)
        error.value = '你已不在该会话中'
        return
      }
      setStatus(id, clientMsgId, 'failed')
      handleError(err, '消息发送失败，请重试')
    }
  }

  /**
   * 发送文本：先本地插入一条 pending 消息，再等服务端确认。
   * `mentions` 由调用方（输入区）在发送前用 `extractMentions` 从最终文本里还原；
   * 文本里的 `@姓名` 只用于显示，真正的提醒以这份 userId 列表为准。
   * `replyTo` 是本条消息要引用的快照（没有传 null）；发送后引用条立即清掉。
   * 返回 Promise 但不抛错（失败已写进消息状态），调用方可以先清空输入框。
   */
  async function send(
    text: string,
    mentions: readonly string[] = [],
    replyTo: ReplyTo | null = null
  ): Promise<void> {
    const id = activeId.value
    if (id === null) return
    // 空内容与超长在客户端先挡：服务端也会校验，但没必要为必输的错误发请求
    if (text.trim() === '') return
    if (text.length > MAX_TEXT_LENGTH) {
      error.value = `消息内容不能超过 ${MAX_TEXT_LENGTH} 字`
      return
    }

    // 还有未读窗口（定位首条未读/跳过中间未读）时，发送前先回到最新窗口，避免把新消息插在旧窗口里
    if (unreadMode.value !== 'normal') {
      await returnToLatest()
      // 等待期间切了会话：这条消息不再往原会话发，避免把内容发错地方
      if (activeId.value !== id) return
    }

    const uniqueMentions = [...new Set(mentions)]
    const clientMsgId = createClientMsgId()
    const optimistic: Message = {
      // 乐观消息还没有服务端 id/seq，替换时按 clientMsgId 对齐
      id: clientMsgId,
      seq: 0,
      senderId: currentUserId(),
      type: 'text',
      content: {
        text,
        // 乐观气泡也要能显示「自己被 @」的竖线，不能等服务端回来才亮
        ...(uniqueMentions.length > 0 ? { mentions: uniqueMentions } : {}),
        // 引用块在乐观气泡里也先画出来，等服务端回来再校准 senderName/preview
        ...(replyTo !== null ? { replyTo } : {})
      },
      createdAt: new Date().toISOString(),
      revokedAt: null,
      clientMsgId,
      status: 'pending'
    }
    setMessages(id, [...(messagesByConversation.value[id] ?? []), optimistic])
    // 引用只消费一次：失败重试由气泡自带的 content.replyTo 负责，引用条不必再挂着
    if (replyTo !== null && pendingReply.value?.conversationId === id) pendingReply.value = null
    await deliver(id, clientMsgId, text, uniqueMentions, replyTo)
  }

  /**
   * 把本地缓存里的转发结果登记好：目标会话已加载时直接插入消息，并更新摘要/游标/排序。
   * 转发没有乐观气泡（目标会话可能根本没打开），所以不复用 `replaceMessage`。
   */
  function applyForwarded(conversationId: string, message: Message): void {
    const confirmed: Message = normalizeMessage({ ...message, status: 'sent' })
    const cached = messagesByConversation.value[conversationId]
    if (cached !== undefined) {
      const without = cached.filter((item) => item.id !== confirmed.id)
      setMessages(conversationId, sortMessages([...without, confirmed]))
    }
    touchConversation(conversationId, confirmed)
  }

  /**
   * 转发到若干目标会话：每个目标发一条**普通消息**（服务端不需要新接口）。
   *
   * - `draft` 已经是内容快照（正文 / 卡片 / 附件 id + 只有名字的 `forwardFrom`），本函数不碰原消息；
   * - 每个目标用独立的 `clientMsgId`，互不干扰，失败也不会牵连已成功的会话；
   * - 不在目标会话里（404）就把该会话从列表移除，与发送普通消息的处理一致。
   */
  async function forward(
    targetIds: readonly string[],
    draft: ForwardDraft
  ): Promise<ForwardResult> {
    // 去重并丢掉空 id：重复勾选同一会话不应该转发两次
    const ids = [...new Set(targetIds)].filter((id) => id !== '')
    if (ids.length === 0) return { sent: 0, failed: 0 }

    let sent = 0
    let failed = 0
    let lastError = ''

    for (const id of ids) {
      const clientMsgId = createClientMsgId()
      let body: Record<string, unknown>
      if (draft.type === 'text') {
        body = { clientMsgId, text: draft.text, forwardFrom: draft.forwardFrom }
      } else if (draft.type === 'card') {
        body = {
          clientMsgId,
          type: 'card',
          card: draft.card,
          ...(draft.forwardFrom !== undefined ? { forwardFrom: draft.forwardFrom } : {})
        }
      } else {
        // 附件：只把原附件 id 交给服务端，由它鉴权后复制一条新附件行（对象不搬运）
        body = {
          clientMsgId,
          type: draft.type,
          forwardAttachmentId: draft.attachmentId,
          forwardFrom: draft.forwardFrom
        }
      }

      try {
        const result = await api.post<SendResponse>(
          `/api/conversations/${encodeURIComponent(id)}/messages`,
          body
        )
        applyForwarded(id, result.message)
        sent += 1
      } catch (err) {
        failed += 1
        if (err instanceof ApiError && err.status === 401) {
          handleError(err, '登录状态已失效，请重新登录')
          break
        }
        if (err instanceof ApiError && err.status === 404) {
          forgetConversation(id)
        }
        lastError = err instanceof ApiError ? err.message : '转发失败，请稍后重试'
      }
    }

    // 全部失败时把真实原因放到顶部提示；部分成功只由调用方给一句轻提示
    if (sent === 0 && lastError !== '') error.value = lastError
    return { sent, failed }
  }

  /* --- 收藏 --- */

  /** 把一批收藏项里的 messageId 并入「已收藏」集合（不改动其它条目） */
  function markFavoriteIds(items: readonly FavoriteItem[]): void {
    if (items.length === 0) return
    const next = { ...favoriteIds.value }
    for (const item of items) next[item.messageId] = true
    favoriteIds.value = next
  }

  /** 某条消息是否已收藏：气泡上的星标用它决定实心/空心 */
  function isFavorited(messageId: string): boolean {
    return favoriteIds.value[messageId] === true
  }

  /**
   * 拉收藏列表：`reset` 从头拉第一页，否则按游标接下一页。
   * 收藏是私有数据（服务端按 userId 过滤），失败只进顶部提示，不影响聊天。
   */
  async function loadFavorites(options: { reset?: boolean } = {}): Promise<void> {
    if (favoritesLoading.value) return
    const gen = generation
    const reset = options.reset ?? true
    if (reset) {
      favorites.value = []
      favoritesNextBefore.value = null
    }

    const before = reset ? null : favoritesNextBefore.value
    // 没有下一页游标时不做无意义的请求
    if (!reset && before === null) return

    const query =
      before === null ? '?limit=20' : `?limit=20&before=${encodeURIComponent(before)}`

    favoritesLoading.value = true
    try {
      const result = await api.get<FavoritesResponse>(`/api/favorites${query}`)
      // 登出/切号后迟到的响应直接丢掉
      if (gen !== generation) return
      favorites.value = reset ? result.items : [...favorites.value, ...result.items]
      favoritesNextBefore.value = result.nextBefore
      markFavoriteIds(result.items)
    } catch (err) {
      if (gen === generation) handleError(err, '加载收藏失败，请稍后重试')
    } finally {
      if (gen === generation) favoritesLoading.value = false
    }
  }

  /** 收藏列表「加载更多」：游标到底时是空操作 */
  async function loadMoreFavorites(): Promise<void> {
    await loadFavorites({ reset: false })
  }

  /**
   * 进入会话时补拉「这个会话里我收藏了哪几条」。
   * 只为星标状态服务：失败静默——收藏标记丢一次不影响读消息。
   */
  async function loadFavoritesForConversation(conversationId: string): Promise<void> {
    try {
      const result = await api.get<FavoritesResponse>(
        `/api/favorites?limit=100&conversationId=${encodeURIComponent(conversationId)}`
      )
      markFavoriteIds(result.items)
    } catch {
      // 忽略：星标是装饰性信息，不打断阅读
    }
  }

  /** 取消收藏（列表页与气泡共用）；失败时不改本地状态 */
  async function unfavorite(messageId: string): Promise<boolean> {
    try {
      await api.remove<{ ok: true }>(`/api/favorites/${encodeURIComponent(messageId)}`)
      const next = { ...favoriteIds.value }
      delete next[messageId]
      favoriteIds.value = next
      favorites.value = favorites.value.filter((item) => item.messageId !== messageId)
      return true
    } catch (err) {
      handleError(err, '取消收藏失败，请稍后重试')
      return false
    }
  }

  /**
   * 收藏 / 取消收藏一条消息。
   *
   * 收藏成功时把服务端返回的快照直接插到列表最前面（它是最新收藏），
   * 不必等下次打开收藏页再拉一次。返回切换后的状态；失败返回 null（错误已进顶部提示）。
   * 已撤回的消息不允许收藏（服务端 400），调用方负责给出提示。
   */
  async function toggleFavorite(message: Message): Promise<boolean | null> {
    if (isFavorited(message.id)) {
      return (await unfavorite(message.id)) ? false : null
    }

    try {
      const result = await api.post<FavoriteResponse>('/api/favorites', { messageId: message.id })
      markFavoriteIds([result.favorite])
      favorites.value = [
        result.favorite,
        ...favorites.value.filter((item) => item.messageId !== result.favorite.messageId)
      ]
      return true
    } catch (err) {
      handleError(err, '收藏失败，请稍后重试')
      return null
    }
  }

  /** 收藏列表点击：记录一次性跳转请求，由 ChatView 执行（切换会话 → 补历史 → 高亮） */
  function requestJump(target: JumpTarget): void {
    pendingJump.value = target
  }

  function clearJump(): void {
    pendingJump.value = null
  }

  /** 重试失败的消息：复用原 clientMsgId，服务端保证幂等 */
  /** 已加载消息的回应更新（HTTP 响应或 WS 事件共用）：按会话 + 消息 id 就地替换 */
  function applyMessageReactions(
    conversationId: string,
    messageId: string,
    reactions: unknown
  ): void {
    const list = messagesByConversation.value[conversationId]
    if (list === undefined) return
    if (!list.some((item) => item.id === messageId)) return
    const normalized = normalizeReactions(reactions)
    setMessages(
      conversationId,
      list.map((item) =>
        item.id === messageId ? { ...item, reactions: normalized } : item
      )
    )
  }

  const reactionPending = new Set<string>()

  /** 切换当前会话某条消息的某个 emoji 回应；服务端返回为准 */
  async function toggleReaction(messageId: string, emoji: string): Promise<void> {
    const conversationId = activeId.value
    if (conversationId === null) return
    const list = messagesByConversation.value[conversationId] ?? []
    const message = list.find((item) => item.id === messageId)
    if (message === undefined || message.revokedAt !== null) return
    const key = `${messageId}:${emoji}`
    if (reactionPending.has(key)) return
    reactionPending.add(key)
    try {
      const op = toggleReactionOp(message.reactions, emoji, currentUserId())
      const result = await api.post<{
        conversationId: string
        messageId: string
        reactions: MessageReaction[]
      }>(`/api/messages/${encodeURIComponent(messageId)}/reactions`, { emoji, op })
      applyMessageReactions(result.conversationId, result.messageId, result.reactions)
    } catch (err) {
      handleError(err, '表情回应失败，请重试')
    } finally {
      reactionPending.delete(key)
    }
  }

  async function retry(message: Message): Promise<void> {
    const id = activeId.value
    if (id === null || message.clientMsgId === undefined) return
    setStatus(id, message.clientMsgId, 'pending')
    error.value = ''
    if (message.type === 'file') {
      uploadProgress.value = { ...uploadProgress.value, [message.clientMsgId]: 0 }
    }
    if (message.type === 'text') {
      await deliver(
        id,
        message.clientMsgId,
        message.content.text,
        message.content.mentions ?? [],
        message.content.replyTo ?? null
      )
      return
    }
    await deliverAttachment(id, message.clientMsgId)
  }

  /**
   * 上传附件，返回服务端给的 `attachmentId`。
   * multipart 不能用 `api.post`（那是 JSON 封装）：`FormData` 的 content-type 连 boundary
   * 必须由浏览器自己生成，手写会导致服务端解析失败。
   */
  async function uploadAttachment(pending: PendingAttachment): Promise<string> {
    const form = new FormData()
    form.append('file', pending.blob, pending.name)
    form.append('kind', pending.kind)
    // 宽高/时长是可选的元数据，服务端会按 kind 校验，别给纯文件塞这些
    if (pending.width !== undefined) form.append('width', String(pending.width))
    if (pending.height !== undefined) form.append('height', String(pending.height))
    if (pending.duration !== undefined) form.append('duration', String(pending.duration))

    const result = await api.postForm<{ attachmentId: string }>('/api/attachments', form)
    return result.attachmentId
  }

  /**
   * 上传成功后才释放本地预览与待上传内容。
   * blob: 地址延迟一点点再 revoke：气泡刚换成服务端地址，浏览器可能还在用旧的 blob 画一帧，
   * 立刻 revoke 会闪一下坏图。
   */
  function releaseOutgoing(clientMsgId: string): void {
    const pending = outgoing.get(clientMsgId)
    if (pending !== undefined) {
      outgoing.delete(clientMsgId)
      const url = pending.localUrl
      if (url !== undefined) {
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
    }
    uploadControllers.delete(clientMsgId)
    if (uploadProgress.value[clientMsgId] !== undefined) {
      const next = { ...uploadProgress.value }
      delete next[clientMsgId]
      uploadProgress.value = next
    }
  }

  /** 普通文件走分片上传（≤1GB），支持进度回调、取消与用已有 uploadId 续传 */
  async function uploadFileAttachment(
    pending: PendingAttachment,
    clientMsgId: string
  ): Promise<string> {
    const controller = new AbortController()
    uploadControllers.set(clientMsgId, controller)
    const result = await uploadFileChunked({
      file: pending.blob,
      name: pending.name,
      mime: pending.mime,
      ...(pending.upload === undefined ? {} : { existingUploadId: pending.upload.uploadId }),
      signal: controller.signal,
      onProgress: (percent) => {
        uploadProgress.value = { ...uploadProgress.value, [clientMsgId]: percent }
      },
      onSession: (session) => {
        const current = outgoing.get(clientMsgId)
        if (current !== undefined) current.upload = { ...session }
      }
    })
    return result.attachmentId
  }

  /** 当前消息的普通文件上传进度（0..100）；非文件/无进度返回 null */
  function uploadProgressOf(message: Message): number | null {
    if (message.clientMsgId === undefined) return null
    const value = uploadProgress.value[message.clientMsgId]
    return value === undefined ? null : value
  }

  /** 取消正在上传的普通文件：中止请求、尽力结束服务端会话、移除乐观气泡 */
  async function cancelUpload(clientMsgId: string): Promise<void> {
    const controller = uploadControllers.get(clientMsgId)
    controller?.abort()
    const pending = outgoing.get(clientMsgId)
    if (pending?.upload !== undefined) {
      void api
        .remove(`/api/uploads/${encodeURIComponent(pending.upload.uploadId)}`)
        .catch(() => undefined)
    }
    const next = { ...messagesByConversation.value }
    let changed = false
    for (const [conversationId, list] of Object.entries(next)) {
      if (!list.some((item) => item.clientMsgId === clientMsgId)) continue
      next[conversationId] = list.filter((item) => item.clientMsgId !== clientMsgId)
      changed = true
    }
    if (changed) messagesByConversation.value = next
    releaseOutgoing(clientMsgId)
  }

  /**
   * 真正发一次附件：先传文件拿 `attachmentId`，再发一条带附件的消息。
   * 失败保留 `outgoing` 条目，气泡标 failed，点重试会从上传重新来（幂等键仍然是同一个）。
   */
  async function deliverAttachment(id: string, clientMsgId: string): Promise<void> {
    const pending = outgoing.get(clientMsgId)
    if (pending === undefined) {
      // 页面刷新后失败气泡不会留下（状态本来就在内存里），这里只是防御
      setStatus(id, clientMsgId, 'failed')
      error.value = '附件已失效，请重新选择文件发送'
      return
    }

    try {
      const attachmentId =
        pending.kind === 'file'
          ? await uploadFileAttachment(pending, clientMsgId)
          : await uploadAttachment(pending)
      const result = await api.post<SendResponse>(
        `/api/conversations/${encodeURIComponent(id)}/messages`,
        { clientMsgId, type: pending.kind, attachmentId }
      )
      const confirmed = normalizeMessage(result.message)
      replaceMessage(id, clientMsgId, { ...confirmed, status: 'sent' })
      touchConversation(id, confirmed)
      releaseOutgoing(clientMsgId)
      error.value = ''
    } catch (err) {
      setStatus(id, clientMsgId, 'failed')
      handleError(err, '附件发送失败，请重试')
    }
  }

  /**
   * 插入乐观气泡并开始上传。
   * `attachment.id` 此刻还是空串：上传完才有真 id，气泡先用 `localUrl` 渲染预览。
   */
  async function startAttachment(id: string, pending: PendingAttachment): Promise<void> {
    const clientMsgId = createClientMsgId()
    // 图片与语音都先用 blob: 预览：上传没完成时气泡里也能看/听，发送成功后释放
    const localUrl =
      pending.kind === 'image' || pending.kind === 'voice'
        ? URL.createObjectURL(pending.blob)
        : undefined
    outgoing.set(clientMsgId, { ...pending, localUrl })
    if (pending.kind === 'file') {
      uploadProgress.value = { ...uploadProgress.value, [clientMsgId]: 0 }
    }

    const optimistic: Message = {
      id: clientMsgId,
      seq: 0,
      senderId: currentUserId(),
      type: pending.kind,
      content: { text: '' },
      createdAt: new Date().toISOString(),
      revokedAt: null,
      attachment: {
        id: '',
        kind: pending.kind,
        name: pending.name,
        size: pending.blob.size,
        mime: pending.mime,
        width: pending.width ?? null,
        height: pending.height ?? null,
        duration: pending.duration ?? null
      },
      clientMsgId,
      status: 'pending',
      localUrl
    }
    setMessages(id, [...(messagesByConversation.value[id] ?? []), optimistic])
    await deliverAttachment(id, clientMsgId)
  }

  /**
   * 发送图片：先压到长边 1600 的 JPEG（带透明度的 PNG 会铺白底），再上传。
   * 压缩时间只影响本地乐观气泡出现的时机，压缩失败直接给中文提示，不上传半成品。
   */
  async function sendImage(file: File): Promise<void> {
    const id = activeId.value
    if (id === null) return
    if (file.size > MAX_IMAGE_UPLOAD_BYTES) {
      error.value = `图片不能超过 ${formatFileSize(MAX_IMAGE_UPLOAD_BYTES)}`
      return
    }

    let compressed: CompressedImage
    try {
      compressed = await compressImage(file)
    } catch {
      error.value = '图片处理失败，请换一张图片试试'
      return
    }

    await startAttachment(id, {
      blob: compressed.blob,
      name: jpegFileName(file.name),
      kind: 'image',
      mime: 'image/jpeg',
      width: compressed.width,
      height: compressed.height
    })
  }

  /** 发送文件：不限类型，只挡服务端的 50MB 上限与空文件 */
  async function sendFile(file: File): Promise<void> {
    const id = activeId.value
    if (id === null) return
    if (file.size === 0) {
      error.value = '不能发送空文件'
      return
    }
    if (file.size > MAX_FILE_UPLOAD_BYTES) {
      error.value = `文件不能超过 ${formatFileSize(MAX_FILE_UPLOAD_BYTES)}`
      return
    }

    const name = file.name.trim()
    await startAttachment(id, {
      blob: file,
      name: name === '' ? 'attachment' : name,
      kind: 'file',
      mime: file.type === '' ? 'application/octet-stream' : file.type
    })
  }

  /**
   * 发送语音：录音组件已经拿到音频与真实时长，这里只做上限兜底、上传、发 `type=voice`。
   * 时长按秒四舍五入（服务端存整数秒，气泡里也按整秒显示）。
   */
  async function sendVoice(blob: Blob, durationSeconds: number, mime: string): Promise<void> {
    const id = activeId.value
    if (id === null) return

    const type = mime.trim() === '' ? 'audio/webm' : mime
    if (!type.startsWith('audio/')) {
      error.value = '当前浏览器的录音格式不受支持，请更换浏览器'
      return
    }
    if (blob.size === 0) {
      error.value = '没有录到声音，请重试'
      return
    }
    if (blob.size > MAX_VOICE_UPLOAD_BYTES) {
      error.value = `语音不能超过 ${formatFileSize(MAX_VOICE_UPLOAD_BYTES)}`
      return
    }
    // 录音组件已经挡过一次「误触」，这里再兜一层：NaN/0 不能变成 `duration=NaN` 或 0
    const seconds = Number.isFinite(durationSeconds) ? durationSeconds : 0
    if (seconds < 1) {
      error.value = '录音太短，请按住按钮多说一会儿'
      return
    }

    const duration = Math.min(MAX_VOICE_SECONDS, Math.round(seconds))
    await startAttachment(id, {
      blob,
      name: voiceFileName(type),
      kind: 'voice',
      mime: type,
      duration
    })
  }

  /**
   * 处理一条服务端推送的消息。
   *
   * 服务端事件不带未读数，只能自己算：`message.seq - conversation.lastReadSeq`。
   * 当前打开会话的消息直接进时间线并推进已读；其他会话只更新摘要、未读数并置顶。
   */
  function applyIncomingMessage(conversationId: string, incoming: Message): void {
    const message: Message = normalizeMessage({ ...incoming, status: 'sent' })
    const cached = messagesByConversation.value[conversationId] ?? []
    // 自己发的消息会经服务端再回推一次（HTTP 响应已经把它换成 sent 了），按 id 去重
    if (!cached.some((item) => item.id === message.id)) {
      setMessages(conversationId, sortMessages([...cached, message]))
    }

    const conversation = findConversation(conversationId)
    if (conversation === undefined) {
      // 别人新开的会话：本地还没有这一行（对方姓名/未读数都缺），整表重拉最省事
      void loadConversations()
      return
    }

    conversation.lastSeq = Math.max(conversation.lastSeq, message.seq)
    conversation.lastActivity = message.createdAt
    conversation.lastMessage = lastMessageOf(message)
    // 有人发了新消息，服务端已清掉所有人的「标记未读」，本地跟着清
    conversation.markedAt = null

    // 自己发的消息不算未读（服务端在发送成功时已推进发送者的 lastReadSeq）
    if (message.senderId === currentUserId()) {
      conversation.lastReadSeq = Math.max(conversation.lastReadSeq, message.seq)
      // 多端发出的自己消息同样视为已回到最新：只在当前打开该会话时同步全局 frontier/mode
      if (activeId.value === conversationId) {
        readFrontierSeq.value = Math.max(readFrontierSeq.value, conversation.lastReadSeq)
        unreadMode.value = 'normal'
      }
    }

    if (
      activeId.value === conversationId &&
      isDocumentVisible() &&
      message.senderId !== currentUserId() &&
      unreadMode.value === 'normal'
    ) {
      // 正在看这个会话且标签页可见、且处于正常窗口：把已读推到新 seq（markRead 只前进，重复调用无副作用）。
      // 这里不先改 unread：markRead 成功后会把 lastReadSeq/unread 一起对齐，避免未读徽标闪一下。
      void markRead()
    } else {
      // 其他会话、或后台标签页：服务端事件不带未读数，自己算，等回到前台再由 markRead 归零
      conversation.unread = Math.max(0, conversation.lastSeq - conversation.lastReadSeq)
      // 未读期间的 @ 提醒：只看这条消息自己带的 mentions（服务端已按成员过滤）
      const mentioned = message.content.mentions?.includes(currentUserId()) ?? false
      if (conversation.unread > 0 && mentioned) {
        conversation.hasMention = true
      }
      // 桌面通知 / 提示音：不是当前会话、不是自己发的、且按全局设置判定要提醒才触发。
      // 判定统一交给 notificationPrefs：免打扰窗口、静音仅 @ 穿透、mentionOnly 等规则都在那里。
      // 系统消息不弹通知：成员增减在列表里能看到，弹窗提醒太吵。
      // Electron 里走原生通知（点击回传会话 id）；浏览器走 Web Notification（仅安全上下文）。
      if (!isSystemMessage(message) && activeId.value !== conversationId) {
        const settings = notificationSettings.value
        const isDirect = conversation.type === 'direct'
        const now = new Date()
        const notify = shouldNotifyWithSettings({
          muted: conversation.muted,
          mentioned,
          selfId: currentUserId(),
          senderId: message.senderId,
          isDirect,
          settings,
          now
        })
        if (notify && shouldShowDesktop(settings)) {
          const senderName = message.sender?.name?.trim() ?? ''
          const preview = messageText(message)
          // 展示名与列表/标题一致：单聊取对方姓名、群聊取群名；都为空时退回发送者或兜底文案。
          // 单聊会话的 name 恒为空串，不能直接拿去当通知标题，否则会被 notifyDesktop 静默丢弃。
          const peerName = conversation.peer?.name.trim() ?? ''
          const conversationName = conversation.name.trim()
          const title = peerName || conversationName || senderName || '新消息'
          notifyDesktop({
            title,
            body: notificationBody({
              senderName,
              text: preview,
              previewEnabled: settings.previewEnabled
            }),
            conversationId
          })
        }
        if (shouldPlaySound(notify, settings)) {
          playMessageSound()
        }
      }
    }

    sortConversations()
  }

  /**
   * 有人读了我发的消息。
   *
   * - **自己（同一账号的另一台设备）**：推进本设备的已读位置，重算未读与 @ 提醒；
   *   这里**不再发 POST /read**，否则两台设备会互相触发、形成回环；
   * - **单聊**：只记对方的已读位置（本会话只有一个对方），界面读 `peerReadSeq`；
   * - **群聊**：把成员缓存里对应那一位的 `lastReadSeq` 推到新值，
   *   回执按成员批量算「N 人已读」；成员还没加载时先丢掉，进群拉成员会拿到最新值。
   */
  function applyPeerRead(conversationId: string, userId: string, lastReadSeq: number): void {
    if (userId === currentUserId()) {
      // 多端已读：只更新本地状态（消息的可读性由 lastReadSeq 决定），绝不回发已读请求
      const conversation = findConversation(conversationId)
      if (conversation === undefined) return
      const next = applySelfRead({ conversation, lastReadSeq })
      conversation.lastReadSeq = next.lastReadSeq
      conversation.unread = next.unread
      conversation.hasMention = next.hasMention
      // 另一台设备已经读过：服务端会连同手动标记一起清掉
      conversation.markedAt = null
      if (activeId.value === conversationId) {
        readFrontierSeq.value = Math.max(
          readFrontierSeq.value,
          Math.min(next.lastReadSeq, conversation.lastSeq)
        )
        if (unreadMode.value !== 'normal' && next.lastReadSeq >= conversation.lastSeq) {
          unreadMode.value = 'normal'
        }
      }
      return
    }

    const conversation = findConversation(conversationId)
    if (conversation?.type === 'group') {
      const member = groupMembers.value[conversationId]?.find((item) => item.id === userId)
      if (member !== undefined && lastReadSeq > member.lastReadSeq) {
        member.lastReadSeq = lastReadSeq
      }
      return
    }

    const previous = peerReadSeq.value[conversationId] ?? 0
    if (lastReadSeq <= previous) return
    peerReadSeq.value = { ...peerReadSeq.value, [conversationId]: lastReadSeq }
  }

  /** 解析并分发一条 WS 文本帧；脏数据静默丢弃，不影响连接本身 */
  function handleRealtimePayload(raw: unknown): void {
    if (typeof raw !== 'string') return
    let payload: unknown
    try {
      payload = JSON.parse(raw)
    } catch {
      return
    }
    if (typeof payload !== 'object' || payload === null) return
    // 音视频通话/会议事件（call:invited / call:accepted / ...）交给 call store 状态机处理
    const payloadType = (payload as { type?: unknown }).type
    if (typeof payloadType === 'string' && payloadType.startsWith('call:')) {
      useCallStore().handleRealtimeEvent(payload)
      return
    }
    const event = payload as RawRealtimeEvent

    // 在线状态变更：本人或单聊对端更新手工/自定义状态后，直接写入 presence 缓存
    if (
      event.type === 'presence_updated' &&
      typeof event.userId === 'string' &&
      isPresenceEntry(event.presence)
    ) {
      usePresenceStore().applyEvent(event.userId, event.presence)
      return
    }
    if (event.type === 'message' && typeof event.conversationId === 'string') {
      if (!isMessage(event.message)) return
      applyIncomingMessage(event.conversationId, event.message)
      return
    }
    if (
      event.type === 'read' &&
      typeof event.conversationId === 'string' &&
      typeof event.userId === 'string' &&
      typeof event.lastReadSeq === 'number'
    ) {
      applyPeerRead(event.conversationId, event.userId, event.lastReadSeq)
      return
    }
    // 正在输入：不落库、不进消息列表，只更新标题下方的瞬时状态
    if (
      event.type === 'typing' &&
      typeof event.conversationId === 'string' &&
      typeof event.userId === 'string' &&
      typeof event.name === 'string'
    ) {
      applyTypingPeer(event.conversationId, event.userId, event.name)
      return
    }
    // 撤回事件只带 messageId：按 id 就地替换成撤回态，不整页重拉
    if (
      event.type === 'message_revoked' &&
      typeof event.conversationId === 'string' &&
      typeof event.messageId === 'string'
    ) {
      applyRevoked(event.conversationId, event.messageId)
      return
    }
    // 编辑事件：带完整消息视图，校验字段后按 id 就地替换正文与 editedAt
    if (event.type === 'message_updated' && typeof event.conversationId === 'string') {
      if (!isMessage(event.message)) return
      applyMessageUpdated(event.conversationId, event.message)
      return
    }
    if (
      event.type === 'message_reactions' &&
      typeof event.conversationId === 'string' &&
      typeof event.messageId === 'string'
    ) {
      applyMessageReactions(event.conversationId, event.messageId, event.reactions)
      return
    }
    // 群公告变更：只改标题下方公告条的数据源，不动消息列表
    if (event.type === 'conversation_updated' && typeof event.conversationId === 'string') {
      const conversationId = event.conversationId
      // 成员变更（拉人/踢人/退群/改名）：就地更新名字与人数
      if (isConversationSummary(event.conversation)) {
        const next = applyConversationUpdated(conversations.value, {
          conversationId,
          conversation: event.conversation
        })
        if (next === conversations.value) {
          // 刚被拉进一个本地还没加载过的群：拼不出一条完整会话行，整表重拉
          void loadConversations()
        } else {
          conversations.value = next
          // 成员列表失效（不在这里拉）：群信息面板打开时由它自己重拉，
          // 没打开就不该为一次拉人打一次成员接口。
          if (groupMembers.value[conversationId] !== undefined) {
            const nextMembers = { ...groupMembers.value }
            delete nextMembers[conversationId]
            groupMembers.value = nextMembers
          }
        }
      }
      // 公告与成员变更共用 conversation_updated：有 announcement 字段才动公告条
      if (typeof event.announcement === 'string' || event.announcement === null) {
        const conversation = findConversation(conversationId)
        if (conversation !== undefined) conversation.announcement = event.announcement
        // 正在查看该会话，或已经缓存过该会话的公告：顺带刷新公告历史与当前已读态。
        // loadAnnouncements 不会触发 WS 推送，不存在回环。
        if (
          activeId.value === conversationId ||
          announcements.value[conversationId] !== undefined
        ) {
          void loadAnnouncements(conversationId)
        }
      }
      return
    }
    // 被移出群聊：整条会话从列表与缓存里消失
    if (event.type === 'conversation_removed' && typeof event.conversationId === 'string') {
      handleConversationRemoved(event.conversationId)
      return
    }
    if (event.type === 'conversation_hidden' && typeof event.conversationId === 'string') {
      handleConversationHidden(event.conversationId)
      return
    }
    // 待办新增/勾选：有缓存就就地更新，没打开过面板则等下次拉取
    if (
      event.type === 'todo_updated' &&
      typeof event.conversationId === 'string' &&
      isGroupTodo(event.todo) &&
      groupTodos.value[event.conversationId] !== undefined
    ) {
      upsertTodo(event.conversationId, event.todo)
    }
  }

  /**
   * 断线重连成功后的补拉（两段式）：
   * 1. 会话列表——补齐断线期间别处产生的未读与顺序；
   * 2. 当前打开会话的历史——从最新一页往回收，尽量与本地窗口接上；
   *    缺口太大时只补到上限，剩下的由界面上的「加载更多」补齐并明确提示。
   */
  async function refreshAfterReconnect(): Promise<void> {
    const id = activeId.value
    await loadConversations()
    if (id !== null && activeId.value === id) {
      await backfillConversation(id)
    }
  }

  /**
   * 建一次 WS 连接。
   * 返回值只在连接结束时给出：`true` = 这次确实连上过（退避梯度归零），
   * `false` = 握手就没成功（服务端没起、`/ws` 落到 SPA 回退拿到 200 等），继续退避。
   */
  function openRealtimeSocket(gen: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let ws: WebSocket
      try {
        // 子路径部署时是 `wss://host/im/ws`（nginx 剥掉 /im 后服务端仍是 /ws）
        ws = new WebSocket(wsUrl())
      } catch {
        resolve(false)
        return
      }

      let connected = false
      let settled = false
      const finish = (value: boolean): void => {
        if (settled) return
        settled = true
        resolve(value)
      }

      socket = ws

      ws.onopen = (): void => {
        if (gen !== realtimeGeneration) {
          // stop 之后迟到的 open：关掉即可，别让这次连接的结果悬着不返回
          ws.close()
          finish(false)
          return
        }
        connected = true
        realtimeState.value = 'connected'
        if (hasConnected) {
          void refreshAfterReconnect()
        }
        hasConnected = true
      }

      ws.onmessage = (event: MessageEvent): void => {
        if (gen !== realtimeGeneration) return
        handleRealtimePayload(event.data)
      }

      ws.onerror = (): void => {
        // 握手失败（非 101）在浏览器里通常 error 后补 close；但顺序与次数不可靠，
        // 这里先按「没连上」收尾，close 再来时会被 settled 挡住，不会重复排重连
        if (ws.readyState !== WebSocket.OPEN) finish(false)
      }

      ws.onclose = (event: CloseEvent): void => {
        if (socket === ws) socket = null

        // 1008：服务端明确拒绝（未登录/会话失效）→ 不重连，直接回登录门
        if (event.code === 1008) {
          stopRealtime()
          useSessionStore().user = null
          finish(false)
          return
        }

        if (gen === realtimeGeneration) realtimeState.value = 'offline'
        finish(connected)
      }
    })
  }

  /**
   * 登录后挂上实时连接。
   * 重复调用是空操作（避免 App 重新渲染时开出第二条连接/两条重连链）。
   */
  function connectRealtime(): void {
    if (reconnecter !== null) return
    realtimeGeneration += 1
    const gen = realtimeGeneration
    realtimeState.value = 'connecting'
    hasConnected = false
    startVisibilityWatcher()
    reconnecter = createReconnecter({
      connect: () => openRealtimeSocket(gen),
      onBackoff: () => {
        if (gen === realtimeGeneration) realtimeState.value = 'offline'
      }
    })
    reconnecter.start()
  }

  /** 登出/账号切换时断开实时通道，并让所有在途连接的结果作废 */
  function stopRealtime(): void {
    const current = reconnecter
    reconnecter = null
    current?.stop()
    stopVisibilityWatcher()
    realtimeGeneration += 1
    hasConnected = false
    realtimeState.value = 'idle'
    const ws = socket
    socket = null
    if (ws !== null) {
      try {
        ws.close(1000, '客户端主动断开')
      } catch {
        // socket 可能已经在关闭中，忽略
      }
    }
  }

  /** 登出/切换账号时清空，避免把上一个账号的会话与消息留在界面上 */
  function reset(): void {
    // 先断实时通道：否则残留的 socket 会把上个账号的消息推回来
    stopRealtime()
    // 待上传的图片预览地址是 blob:，不 revoke 会一直占着内存
    for (const controller of uploadControllers.values()) controller.abort()
    uploadControllers.clear()
    uploadProgress.value = {}
    for (const pending of outgoing.values()) {
      if (pending.localUrl !== undefined) URL.revokeObjectURL(pending.localUrl)
    }
    outgoing.clear()
    // 让所有在途请求作废，迟到的响应不会再写回来
    generation += 1
    conversations.value = []
    activeId.value = null
    // 通知偏好是账号级数据：登出/切号必须回默认值，不能留给下一个账号
    notificationSettings.value = { ...DEFAULT_NOTIFICATION_SETTINGS }
    messagesByConversation.value = {}
    readFrontierSeq.value = 0
    unreadMode.value = 'normal'
    focusComposerNonce.value = 0
    loadingConversations.value = false
    loadingMessages.value = false
    loadingMore.value = false
    drafts.value = {}
    draftUpdatedAt.value = {}
    for (const timer of draftTimers.values()) clearTimeout(timer)
    draftTimers.clear()
    for (const timer of typingTimers.values()) clearTimeout(timer)
    typingTimers.clear()
    typingSentAt.clear()
    typingPeers.value = {}
    pendingReply.value = null
    error.value = ''
    systemNotice.value = ''
    peerReadSeq.value = {}
    groupMembers.value = {}
    groupFiles.value = {}
    groupTodos.value = {}
    announcements.value = {}
    announcementsNextCursor.value = {}
    announcementCurrent.value = {}
    announcementsLoading.value = {}
    announcementsError.value = {}
    announcementsInFlight.clear()
    announcementsLoadSeq.clear()
    favorites.value = []
    favoritesLoading.value = false
    favoritesNextBefore.value = null
    favoriteIds.value = {}
    pendingJump.value = null
    openInFlight.clear()
    conversationsInFlight = null
  }

  return {
    conversations,
    totalUnread,
    activeId,
    messages,
    gapInfo,
    readFrontierSeq,
    unreadMode,
    unreadRemaining,
    focusComposerNonce,
    notificationSettings,
    drafts,
    loadingConversations,
    loadingMessages,
    loadingMore,
    error,
    systemNotice,
    realtimeState,
    peerReadSeq,
    groupMembers,
    groupFiles,
    groupTodos,
    announcements,
    announcementsNextCursor,
    announcementCurrent,
    announcementsLoading,
    announcementsError,
    draftOf,
    updateDraft,
    prefillDraft,
    requestComposerFocus,
    typingOf,
    activeReply,
    setReply,
    clearReply,
    loadConversations,
    hideConversation,
    openConversation,
    loadMoreHistory,
    ensureMessageLoaded,
    loadGroupMembers,
    createGroup,
    addGroupMembers,
    removeGroupMember,
    renameGroup,
    updateGroupAnnouncement,
    loadAnnouncements,
    createAnnouncement,
    updateAnnouncement,
    markAnnouncementRead,
    loadAnnouncementReads,
    updateConversationPrefs,
    loadNotificationSettings,
    updateNotificationSettings,
    loadGroupFiles,
    loadGroupTodos,
    createGroupTodo,
    setGroupTodoDone,
    deleteGroupTodo,
    leaveGroup,
    send,
    sendImage,
    sendFile,
    sendVoice,
    cancelUpload,
    uploadProgressOf,
    forward,
    toggleReaction,
    retry,
    recall,
    editMessage,
    markRead,
    loadNewerUnread,
    returnToLatest,
    returnToFirstUnread,
    favorites,
    favoritesLoading,
    favoritesNextBefore,
    loadFavorites,
    loadMoreFavorites,
    loadFavoritesForConversation,
    isFavorited,
    toggleFavorite,
    unfavorite,
    pendingJump,
    requestJump,
    clearJump,
    connectRealtime,
    stopRealtime,
    reset
  }
})
