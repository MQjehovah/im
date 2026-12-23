<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElButton, ElInput } from 'element-plus'
import AppEmptyArt from '../components/AppEmptyArt.vue'
import AppIcon from '../components/AppIcon.vue'
import CardMessage from '../components/CardMessage.vue'
import ConversationList from '../components/ConversationList.vue'
import EmojiPicker from '../components/EmojiPicker.vue'
import FilePreviewDialog from '../components/FilePreviewDialog.vue'
import ForwardDialog from '../components/ForwardDialog.vue'
import GroupDialog from '../components/GroupDialog.vue'
import MeetingDialog from '../components/MeetingDialog.vue'
import MessageAttachment from '../components/MessageAttachment.vue'
import MessageSearch from '../components/MessageSearch.vue'
import PresenceDot from '../components/PresenceDot.vue'
import SkeletonList from '../components/SkeletonList.vue'
import VoiceRecorder from '../components/VoiceRecorder.vue'
import { useLayout } from '../composables/useLayout.ts'
import { avatarTone } from '../lib/avatar.ts'
import { safeCard, type SafeCard } from '../lib/card.ts'
import type { ConversationPrefsPatch } from '../lib/conversationPrefs.ts'
import { contentText, isMentioned, truncatePreview, type ReplyTo } from '../lib/content.ts'
import { EMOJI_QUICK_REACTIONS, insertEmojiAtSelection } from '../lib/emoji.ts'
import { middleEllipsize } from '../lib/fileName.ts'
import {
  FORWARD_RECORD_LIMIT,
  buildMergedForward,
  buildSingleForward,
  forwardDisabledReason,
  type ForwardDraft
} from '../lib/forward.ts'
import { MAX_EXPORT_MESSAGES, exportFilename, toMarkdown } from '../lib/exportMarkdown.ts'
import {
  activeMentionQuery,
  extractMentions,
  filterMentionMembers,
  splitMentionText,
  type MentionMember,
  type MentionSegment
} from '../lib/mentions.ts'
import {
  continuesGroup,
  type Message,
  type MessageAttachmentInfo
} from '../lib/messageGroup.ts'
import { canEditMessage, editedLabel } from '../lib/messageEdit.ts'
import { formatMessageTime } from '../lib/messageTime.ts'
import { newDividerSeq } from '../lib/newDivider.ts'
import { presenceSummary, presenceSummaryTitle } from '../lib/presence.ts'
import { RECALL_WINDOW_MS, canRecall, recallLabel } from '../lib/recall.ts'
import {
  REPLY_REVOKED_LABEL,
  buildReply,
  isReplyTargetRevoked
} from '../lib/reply.ts'
import { groupReadCount, groupReadLabel, readState } from '../lib/readReceipt.ts'
import type { MessageSearchHit } from '../lib/search.ts'
import { isSystemMessage, systemMessageText } from '../lib/systemMessage.ts'
import { advanceFrontier } from '../lib/unreadWindow.ts'
import { useCallStore } from '../stores/call.ts'
import { useCallHistoryStore } from '../stores/callHistory.ts'
import { MAX_TEXT_LENGTH, useChatStore, type GroupMember } from '../stores/chat.ts'
import { usePresenceStore } from '../stores/presence.ts'
import { useSessionStore } from '../stores/session.ts'

/**
 * 聊天页：左侧会话列表 + 右侧历史消息与输入框。
 * 历史与发送走 HTTP；新消息由 App 登录后建立的 `/ws` 长连接推进 store。
 */

const chat = useChatStore()
const session = useSessionStore()
const call = useCallStore()
const callHistory = useCallHistoryStore()
const presence = usePresenceStore()
const { mobile, tablet } = useLayout()

/** 手机端当前显示列表还是聊天；由 App 用来决定是否隐藏底部 tab */
const emit = defineEmits<{
  paneChange: [pane: 'list' | 'chat']
  /** 会话列表右上角电话按钮：打开完整通话记录页（通话已并入消息体系） */
  openCalls: []
}>()

const mobilePane = ref<'list' | 'chat'>('list')
/** 平板两栏：列表可以手动收起，聊天区占满 */
const tabletListCollapsed = ref(false)
/** 手机顶部「更多」菜单（多选 / 群信息） */
const moreMenuOpen = ref(false)

/**
 * 手机「页面切换」用浏览器历史承载返回键：
 * - 从列表进聊天时 push 一条 `{ imChat: true }`；
 * - 浏览器返回 / 手势触发 popstate，只把视图切回列表；
 * - 不会在 popstate 里再次 push，避免把用户困在历史里。
 */
function pushChatEntry(): void {
  if (!mobile.value) return
  const state = window.history.state
  if (typeof state === 'object' && state !== null && (state as { imChat?: unknown }).imChat === true) {
    return
  }
  window.history.pushState({ imChat: true }, '', window.location.href)
}

function enterMobileChat(): void {
  if (!mobile.value) return
  const wasList = mobilePane.value === 'list'
  mobilePane.value = 'chat'
  if (wasList) pushChatEntry()
}

/** 顶部返回箭头：有我们压入的历史就交给浏览器，否则直接切回列表 */
function leaveMobileChat(): void {
  if (selectMode.value) {
    exitSelectMode()
    return
  }
  const state = window.history.state
  if (typeof state === 'object' && state !== null && (state as { imChat?: unknown }).imChat === true) {
    window.history.back()
    return
  }
  mobilePane.value = 'list'
}

function onPopState(): void {
  // 只有聊天视图需要响应：列表态按浏览器默认行为离开本页
  if (mobile.value && mobilePane.value === 'chat') {
    mobilePane.value = 'list'
  }
}

watch(mobilePane, (pane) => {
  emit('paneChange', pane)
})

/** 会话列表右键 / 悬停菜单改偏好：交给 store 落库、就地更新并重排 */
function updateConversationPrefs(id: string, patch: ConversationPrefsPatch): void {
  void chat.updateConversationPrefs(id, patch)
}

function hideConversation(id: string): void {
  void chat.hideConversation(id)
}

/**
 * 草稿按会话隔离，且存在 store 里：切到通讯录再回来（组件被 `v-if` 卸载）也不会丢。
 * 发送成功后清掉该会话的草稿。
 */
const draft = computed({
  get: () => chat.draftOf(chat.activeId),
  set: (text: string) => {
    if (chat.activeId === null) return
    chat.updateDraft(chat.activeId, text)
  }
})
const scroller = ref<HTMLElement | null>(null)

const currentUserId = computed(() => session.user?.id ?? '')

const activeConversation = computed(() => {
  const id = chat.activeId
  if (id === null) return null
  return chat.conversations.find((item) => item.id === id) ?? null
})

/** 单聊对方：只有单聊且有 peer 时才显示在线状态；群聊没有在线概念 */
const activePeer = computed(() => {
  const conversation = activeConversation.value
  if (conversation === null || conversation.type !== 'direct') return null
  return conversation.peer ?? null
})

const activePeerId = computed(() => activePeer.value?.id ?? '')

// 切换单聊时订阅对方状态；watchUsers 内部去重，无需手动清理
watch(
  activePeerId,
  (peerId) => {
    if (peerId !== '') presence.watchUsers([peerId])
  },
  { immediate: true }
)

const peerPresence = computed(() => presence.entryOf(activePeerId.value))

/** 标题：单聊用对方姓名，群聊回落到会话名 */
const activeTitle = computed(() => {
  const conversation = activeConversation.value
  if (conversation === null) return '会话'
  const peerName = conversation.peer?.name.trim()
  if (peerName !== undefined && peerName !== '') return peerName
  const name = conversation.name.trim()
  return name === '' ? '会话' : name
})

const activePeerDept = computed(() => {
  const dept = activeConversation.value?.peer?.dept.trim() ?? ''
  return dept === '' ? '' : dept
})

/** 群会话的人数（含自己）；单聊与还没补齐人数时是 0 */
const activeMemberCount = computed(() => {
  const conversation = activeConversation.value
  if (conversation === null || conversation.type !== 'group') return 0
  return conversation.memberCount ?? 0
})

/** 顶部副标题：群聊给人数，单聊给部门，都取不到时留空（不摆一行占位） */
const activeSubtitle = computed(() => {
  if (activeMemberCount.value > 0) return `${activeMemberCount.value} 位成员`
  if (activePeerDept.value !== '') return activePeerDept.value
  return activeConversation.value?.type === 'group' ? '群聊' : ''
})

/** 单聊里对方是谁已经写在顶部，气泡上不再重复姓名；只有群聊需要标发送者 */
const isGroupChat = computed(() => activeConversation.value?.type === 'group')

/** 正在输入提示：只在当前会话有效，3 秒无新事件由 store 自动清空 */
const activeTypingText = computed(() => {
  const name = chat.typingOf(chat.activeId)
  return name === null ? '' : `${name} 正在输入…`
})

/**
 * 群公告：只有群会话且有内容时才显示公告条；无公告不占位。
 * 默认折叠成 2 行，点击展开（切换会话时复位，避免把上一个群的展开状态带过去）。
 */
const activeAnnouncement = computed(() => {
  if (!isGroupChat.value) return ''
  return activeConversation.value?.announcement?.trim() ?? ''
})
const announcementExpanded = ref(false)
// 切会话或未读模式变化（例如回到最新/回到未读起点）时收起公告，避免把上一次的展开态带过去
watch(
  () => [chat.activeId, chat.unreadMode] as const,
  () => {
    announcementExpanded.value = false
  }
)

/**
 * 当前置顶公告的已读状态：仅当公告缓存里的 current 与公告条正文一致时才展示，
 * 避免公告刚切换、列表还没刷新完时把旧公告的已读状态标到新公告上。
 */
const activeAnnouncementCurrent = computed(() => {
  if (!isGroupChat.value) return null
  const id = chat.activeId
  if (id === null) return null
  const current = chat.announcementCurrent[id]
  if (current === null || current === undefined) return null
  if (current.content.trim() !== activeAnnouncement.value) return null
  return current
})

/** 公告条「已读确认」提交中：防止连点重复请求 */
const announcementReadBusy = ref(false)

async function confirmActiveAnnouncementRead(): Promise<void> {
  const id = chat.activeId
  const current = activeAnnouncementCurrent.value
  if (id === null || current === null || current.read || announcementReadBusy.value) return
  announcementReadBusy.value = true
  try {
    await chat.markAnnouncementRead(id, current.id)
  } finally {
    announcementReadBusy.value = false
  }
}

/**
 * 进入群会话时拉一次公告缓存：公告条的已读状态与群信息「公告」Tab 的未读角标都依赖它。
 * 同一会话并发调用由 store 合并；切换会话/离开单聊后不再触发。
 */
watch(
  () => {
    const conversation = activeConversation.value
    return conversation !== null && conversation.type === 'group' ? conversation.id : null
  },
  (id) => {
    if (id === null) return
    void chat.loadAnnouncements(id)
  },
  { immediate: true }
)

/**
 * 当前会话的成员：直接用 store 的群成员缓存（列表刷新时顺带补过），
 * @ 选择器与 @ 高亮都消费它，不额外发请求。
 */
const activeMembers = computed<GroupMember[]>(() => {
  const id = chat.activeId
  return id === null ? [] : (chat.groupMembers[id] ?? [])
})

/**
 * 消息里可能出现的 `@姓名`：群成员 + 单聊对方 + 自己。
 * 单聊不提供 @ 选择器，但粘贴进来的文本也可能带 `@某某`，高亮词表要全。
 */
const mentionNames = computed<string[]>(() => {
  const names = activeMembers.value.map((member) => member.name)
  const peerName = activeConversation.value?.peer?.name
  if (peerName !== undefined && peerName !== '') names.push(peerName)
  const selfName = session.user?.name
  if (selfName !== undefined && selfName !== '') names.push(selfName)
  return names
})

/** 正文分段：`@姓名` 单独成段，用强调色高亮；其余保持原样 */
function textSegments(message: Message): MentionSegment[] {
  return splitMentionText(contentText(message.content), mentionNames.value)
}

/** 自己是否在这条消息的 mentions 里（决定气泡左侧的强调竖线） */
function mentionsMe(message: Message): boolean {
  return isMentioned(message.content, currentUserId.value)
}

function dayKey(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

function dayStart(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/** 日期分隔：今天 / 昨天 / M月D日 / YYYY年M月D日 */
function dayLabel(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const days = Math.round((dayStart(now) - dayStart(date)) / 86_400_000)
  if (days === 0) return '今天'
  if (days === 1) return '昨天'
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日`
  }
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
}

/**
 * 气泡上方的称呼：
 * - 单聊保持原样（自己「我」、对方姓名）；
 * - 群聊用消息自带的 `sender.name`，自己的消息不显示（气泡靠右已经能区分）。
 */
function senderLabel(senderId: string, first: Message | undefined): string {
  const conversation = activeConversation.value
  if (conversation?.type === 'group') {
    if (senderId === currentUserId.value) return ''
    const name = first?.sender?.name.trim() ?? ''
    return name === '' ? '成员' : name
  }
  if (senderId === currentUserId.value) return '我'
  if (conversation?.peer?.id === senderId) {
    const peerName = conversation.peer.name.trim()
    return peerName === '' ? '对方' : peerName
  }
  return '对方'
}

interface DisplayItem {
  message: Message
  mine: boolean
  /** 引用快照：只有带了 `replyTo` 的消息才有 */
  quote: ReplyTo | null
  /** 被引用的消息已在本地且已撤回：显示灰字占位、不可点 */
  quoteRevoked: boolean
  /** 时间旁的「已编辑」标签：未编辑或已撤回时为 null */
  edited: string | null
}

interface DisplayGroup {
  kind: 'group'
  key: string
  label: string
  time: string
  mine: boolean
  /** 组首头像文字（组内取同一发送者，不会中途换人） */
  avatar: string
  /** 头像底色：按发送者 id 哈希，同一人永远同色 */
  avatarStyle: { background: string; color: string }
  items: DisplayItem[]
}

/** 撤回占位：居中的系统小字，不参与气泡分组 */
interface DisplayRevoked {
  kind: 'revoked'
  key: string
  text: string
}

/** 系统消息（群成员变更记录）：居中灰字，留白比日期分隔更大 */
interface DisplaySystem {
  kind: 'system'
  key: string
  text: string
}

/** 日期分隔：居中小标签 */
interface DisplayDay {
  kind: 'day'
  key: string
  label: string
}

/** 「以下是新消息」分隔线：进会话时按上次已读位置插一条 */
interface DisplayDivider {
  kind: 'divider'
  key: string
}

type DisplayRow = DisplayGroup | DisplayRevoked | DisplaySystem | DisplayDay | DisplayDivider

/**
 * 把一段连续同发送者（且间隔不超过 5 分钟、同一天）的消息转成一个气泡分组。
 * `withDay` 为 false 时时间只给 HH:mm：紧跟在日期分隔条下面时不再重复「今天/昨天」。
 */
function toDisplayGroup(messages: Message[], withDay: boolean, now: Date): DisplayGroup {
  const first = messages[0]
  const senderId = first?.senderId ?? ''
  const mine = senderId === currentUserId.value
  const senderName = first?.sender?.name.trim() ?? ''
  const fallbackName = mine
    ? (session.user?.name.trim() ?? '')
    : (activeConversation.value?.peer?.name.trim() ?? '')
  const avatar = (senderName !== '' ? senderName : fallbackName).charAt(0) || (mine ? '我' : '?')
  const tone = avatarTone(senderId === '' ? '' : senderId)

  return {
    kind: 'group',
    // 分组键用「发送者 + 首条 id」：连续发送时新增消息不会让整组重新挂载
    key: `${senderId}:${first?.id ?? ''}`,
    label: senderLabel(senderId, first),
    time:
      first === undefined ? '' : formatMessageTime(first.createdAt, now, { withDay }),
    mine,
    avatar,
    avatarStyle: { background: tone.bg, color: tone.fg },
    items: messages.map((message) => ({
      message,
      mine: message.senderId === currentUserId.value,
      quote: message.content.replyTo ?? null,
      quoteRevoked: isReplyTargetRevoked(message, chat.messages),
      edited: editedLabel(message.editedAt, message.revokedAt)
    }))
  }
}

/**
 * 撤回占位里「谁撤回的」。
 * 群聊用消息自带的 sender.name；单聊用对方姓名；都取不到时交给 recallLabel 回落成「对方」。
 */
function revokedByName(message: Message): string {
  const conversation = activeConversation.value
  if (conversation?.type === 'group') return message.sender?.name ?? ''
  if (conversation?.peer?.id === message.senderId) return conversation.peer.name
  return ''
}

/**
 * 进入会话时记下的「以下是新消息」锚点 seq（null = 不显示）。
 *
 * 读取发生在 `activeId` 变化的那一刻（flush: 'sync'），早于 `markRead` 推进已读，
 * 所以拿到的是「上次离开时的已读位置」。store 本身不需要为这条线加任何状态。
 */
const dividerSeq = ref<number | null>(null)

/**
 * @ 选择器状态：null = 关闭。
 * `start`/`end` 是从文本里定位的 `@查询` 区间，选中后整段替换成 `@姓名 `。
 *
 * 声明放在这里（而不是下面和 syncMentionPicker 放一起）：
 * 切会话的 watch 是 `immediate: true`，setup 期间就会执行，引用后面才声明的 const 会踩 TDZ。
 */
interface MentionPickerState {
  start: number
  end: number
  query: string
  /** 键盘上下选择的高亮项 */
  index: number
  items: MentionMember[]
}

const mentionPicker = ref<MentionPickerState | null>(null)
/** 拉成员缓存的世代号：期间又输入/切会话时，迟到的结果作废 */
let mentionLoadToken = 0

/**
 * 时间文案的刷新节拍（30 秒）。
 * 只为了让「刚刚」能自己走到「21:57」、跨零点时「今天/昨天」不挂在旧值上；
 * 分组 key 不变，所以重算只改文字，不会重建 DOM。
 */
const timeTick = ref(Date.now())
let timeTickTimer: ReturnType<typeof setInterval> | null = null

/**
 * 把原始消息转成模板直接消费的形状：日期分隔 + 新消息分隔 + 气泡分组 + 撤回占位。
 * 撤回消息会把当前分组截断，单独渲染成一行居中系统提示（不再显示原文/附件）。
 *
 * 分组的断点来自 `continuesGroup`（换人 / 超过 5 分钟 / 跨天），与气泡层的
 * `groupMessages` 用同一套判断，避免「界面按 A 切、数据按 B 切」。
 */
const displayRows = computed<DisplayRow[]>(() => {
  const rows: DisplayRow[] = []
  let pending: Message[] = []
  let lastDay = ''
  /** 刚刚插过日期分隔条的那一天：紧跟其后的组头只给 HH:mm，不重复「今天」 */
  let separatedDay = ''
  /** 还没插出去的「新消息」锚点；插过一次就清空 */
  let pendingDivider = dividerSeq.value
  // 时间文案依赖它：每 30 秒推一次，让「刚刚」能自己走到「21:57」
  const now = new Date(timeTick.value)

  const pushDay = (iso: string): void => {
    const key = dayKey(iso)
    if (key === '' || key === lastDay) return
    lastDay = key
    separatedDay = key
    rows.push({ kind: 'day', key: `day:${key}`, label: dayLabel(iso) })
  }

  const flush = (): void => {
    if (pending.length === 0) return
    const first = pending[0]
    const withDay = first === undefined || dayKey(first.createdAt) !== separatedDay
    rows.push(toDisplayGroup(pending, withDay, now))
    pending = []
  }

  for (const message of chat.messages) {
    // 系统消息：居中一行说明（谁进群/退群/改名），不参与气泡分组，也不显示头像
    if (isSystemMessage(message)) {
      flush()
      pushDay(message.createdAt)
      rows.push({
        kind: 'system',
        key: `system:${message.id}`,
        text: systemMessageText(message.content)
      })
      continue
    }

    if (message.revokedAt != null) {
      flush()
      pushDay(message.createdAt)
      rows.push({
        kind: 'revoked',
        key: `revoked:${message.id}`,
        text: recallLabel({
          mine: message.senderId === currentUserId.value,
          senderName: revokedByName(message)
        })
      })
      continue
    }

    // 新消息分隔线：落在第一条「比上次已读更新」的已落库消息上方
    if (
      pendingDivider !== null &&
      message.seq > 0 &&
      message.status !== 'pending' &&
      message.status !== 'failed' &&
      message.seq >= pendingDivider
    ) {
      flush()
      // 先放日期标签再放分隔线：否则「以下是新消息」会跑到「今天」上面
      pushDay(message.createdAt)
      rows.push({ kind: 'divider', key: `divider:${pendingDivider}` })
      pendingDivider = null
    }

    const last = pending[pending.length - 1]
    // 跨天时 continuesGroup 也会返回 false，所以日期分隔总是插在新组的上面
    if (last !== undefined && !continuesGroup(last, message)) flush()
    pushDay(message.createdAt)
    pending.push(message)
  }
  flush()
  return rows
})

/**
 * 已读回执：`messageId → 展示文案`，模板按消息 id 取（没命中就不渲染）。
 *
 * - **单聊**：只给「我发的最后一条已落库消息」标「已读 / 未读」——每条都标反而干扰阅读；
 * - **群聊**：我发的每一条都给聚合的「N 人已读」（群里不显示谁看了没回，避免社交压力），
 *   成员来自 store 的缓存，一次成员接口批量算完，不为每条消息单独请求；
 *   WS 的 `read` 事件会把缓存里的 lastReadSeq 推上去，回执随之更新。
 *
 * 撤回 / 发送中 / 失败的消息不参与（没有可比的 seq，撤回占位也不该带回执）。
 */
const readReceipts = computed<Map<string, string>>(() => {
  const receipts = new Map<string, string>()
  const selfId = currentUserId.value
  const list = chat.messages
  const label = (message: Message): string =>
    groupReadLabel(
      groupReadCount({ seq: message.seq, members: activeMembers.value, selfId })
    )

  /** 是否值得算：自己发的、已落库、未撤回 */
  const eligible = (message: Message): boolean =>
    message.senderId === selfId &&
    message.revokedAt == null &&
    (message.status === undefined || message.status === 'sent') &&
    message.seq > 0

  if (isGroupChat.value) {
    // 成员还没加载出来时先不显示：否则会把所有消息都标成「未读」，闪一下再变
    if (activeMembers.value.length === 0) return receipts
    for (const message of list) {
      if (eligible(message)) receipts.set(message.id, label(message))
    }
    return receipts
  }

  // 单聊：列表接口的锚点 + WS 推来的最新值，取更大的那个（列表响应可能比事件旧）
  const anchor = activeConversation.value?.peerLastReadSeq ?? 0
  const live = chat.activeId === null ? 0 : (chat.peerReadSeq[chat.activeId] ?? 0)
  const peerLastReadSeq = Math.max(anchor, live)
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index]
    if (message === undefined || !eligible(message)) continue
    receipts.set(message.id, readState({ myLastSeq: message.seq, peerLastReadSeq }))
    break
  }
  return receipts
})

/** 顶部缺口提示文案：优先说更早的消息，其次中间跳页，最后是更新的消息 */
const gapHint = computed(() => {
  const info = chat.gapInfo
  if (info.missingOlder > 0) return `还有 ${info.missingOlder} 条更早的消息未加载`
  if (info.missingInternal > 0) return `还有 ${info.missingInternal} 条消息未加载`
  if (info.missingNewer > 0) return `还有 ${info.missingNewer} 条更新的消息未加载`
  return ''
})

async function loadMore(): Promise<void> {
  // 往前翻页会把更早的消息插到时间线上方：记住插入前的视口位置，插完把内容「顶」回原处，
  // 否则用户正在看的那条会被新内容挤走
  const element = scroller.value
  const previousHeight = element?.scrollHeight ?? 0
  const previousTop = element?.scrollTop ?? 0
  await chat.loadMoreHistory()
  await nextTick()
  if (element !== null) {
    const added = element.scrollHeight - previousHeight
    if (added > 0) element.scrollTop = previousTop + added
  }
}

/** 「回到底部」的阈值：差一屏的一半以内就算已经在底部 */
const BOTTOM_THRESHOLD = 48

/** 是否贴在最新一条（用来决定要不要自动跟随新消息） */
const atBottom = ref(true)
/** 不在底部期间又来了几条新消息（按钮上的角标） */
const unseenCount = ref(0)

function distanceToBottom(): number {
  const element = scroller.value
  if (element === null) return 0
  return element.scrollHeight - element.scrollTop - element.clientHeight
}

function onScroll(): void {
  const inside = distanceToBottom() <= BOTTOM_THRESHOLD
  atBottom.value = inside
  if (inside) unseenCount.value = 0
}

async function scrollToBottom(): Promise<void> {
  await nextTick()
  const element = scroller.value
  if (element !== null) {
    element.scrollTop = element.scrollHeight
  }
  atBottom.value = true
  unseenCount.value = 0
}

/**
 * 滚动到「以下是新消息」分隔线：`firstUnread` 模式下打开会话或回到未读起点时定位。
 * 分隔线不存在（例如已读为 0 或窗口没覆盖到锚点）时回到顶部，也就是第一条未读。
 */
async function scrollToFirstUnreadDivider(): Promise<void> {
  await nextTick()
  const element = scroller.value
  if (element === null) return
  const divider = element.querySelector<HTMLElement>('[data-msg-divider]')
  if (divider !== null) {
    const offset =
      divider.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop
    element.scrollTop = Math.max(0, offset - 16)
  } else {
    element.scrollTop = 0
  }
  // 重新计算是否贴底：未读一页能铺满视口时不应该显示「回到最新」浮标
  onScroll()
}

/**
 * 当前窗口从已读前沿起「连续已加载」到的末尾 seq。
 * 与 store 的 `loadNewerUnread` 同一口径：只看 sent 且有 seq 的消息，
 * 缓存里来自 WS 或跳转的更新消息不能越过未加载的未读缺口。
 */
const contiguousLoadedEnd = computed<number>(() => {
  const seqs: number[] = []
  for (const message of chat.messages) {
    if (message.status === 'sent' && message.seq > 0) seqs.push(message.seq)
  }
  return advanceFrontier({ frontierSeq: chat.readFrontierSeq, loadedSeqs: seqs })
})

/** 首条未读模式且连续已加载区间尚未到达最后一条：列表底部给「加载后续未读」入口 */
const hasNewerUnread = computed<boolean>(
  () =>
    chat.unreadMode === 'firstUnread' &&
    chat.activeId !== null &&
    contiguousLoadedEnd.value < (activeConversation.value?.lastSeq ?? 0)
)

const loadingNewerUnread = ref(false)

async function loadNewerUnread(): Promise<void> {
  if (loadingNewerUnread.value) return
  loadingNewerUnread.value = true
  try {
    await chat.loadNewerUnread()
  } finally {
    loadingNewerUnread.value = false
  }
}

/** 未读条「回到最新」：拉最新一页，仍有较早未读时模式会切到 latestSkipped */
async function jumpToLatestUnread(): Promise<void> {
  await chat.returnToLatest()
  if (chat.unreadMode !== 'firstUnread') void scrollToBottom()
}

/** 未读条「回到未读起点」：从当前已读前沿重新拉一页未读 */
async function jumpToFirstUnread(): Promise<void> {
  await chat.returnToFirstUnread()
}

/** 「回到最新」按钮：滚到底并把未读角标清掉；首条未读模式下要先拉最新一页 */
function jumpToLatest(): void {
  if (chat.unreadMode === 'firstUnread') {
    void jumpToLatestUnread()
    return
  }
  void scrollToBottom()
}

// 切会话、来新消息（乐观插入/替换）都跟到底部。
// 用「最后一条消息的 id」判断而不是消息条数：往前翻历史会改变条数，但视口不该被拽到底部。
const lastMessageId = computed(() => chat.messages[chat.messages.length - 1]?.id ?? '')
watch(
  () => chat.activeId,
  () => {
    void scrollToBottom()
  }
)
watch(lastMessageId, () => {
  const last = chat.messages[chat.messages.length - 1]
  // 首条未读模式下用户正在看未读起点：别人发来的新消息不抢视口，只累计角标
  if (chat.unreadMode === 'firstUnread' && last?.senderId !== currentUserId.value) {
    if (last !== undefined) unseenCount.value += 1
    return
  }
  // 向上翻历史时新消息不抢视口：只累计角标，让用户自己点「回到最新」
  if (atBottom.value || last?.senderId === currentUserId.value) {
    void scrollToBottom()
    return
  }
  if (last !== undefined) unseenCount.value += 1
})

// 未读窗口定位：首次加载完成/回到未读起点时定位到分隔线；离开 firstUnread 回到最新时滚到底部
watch(
  () => [chat.activeId, chat.unreadMode, chat.loadingMessages] as const,
  ([id, mode, loading], previous) => {
    if (id === null || loading) return
    const previousId = previous?.[0]
    const previousMode = previous?.[1]
    const previousLoading = previous?.[2]
    if (mode === 'firstUnread') {
      if (previousMode !== 'firstUnread' || previousId !== id || previousLoading === true) {
        void scrollToFirstUnreadDivider()
      }
      return
    }
    if (previousMode === 'firstUnread') void scrollToBottom()
  }
)

/**
 * 进会话时抓一次「上次已读位置」，算新消息分隔线的锚点。
 * `flush: 'sync'` 很关键：必须早于 store 里 markRead 推进 lastReadSeq。
 */
watch(
  () => chat.activeId,
  (id) => {
    unseenCount.value = 0
    atBottom.value = true
    // 切会话时关掉上一段文本里的 @ 选择器，避免把成员插到另一个会话
    mentionPicker.value = null
    if (id === null) {
      dividerSeq.value = null
      return
    }
    const conversation = chat.conversations.find((item) => item.id === id)
    dividerSeq.value =
      conversation === undefined
        ? null
        : newDividerSeq({
            lastReadSeq: conversation.lastReadSeq,
            lastSeq: conversation.lastSeq
          })

    // 群聊的「N 人已读」要用成员缓存：没有缓存时补拉一次
    //（列表加载时通常已经补过，这里命中缓存不会多发请求）
    if (conversation?.type === 'group') {
      void chat.loadGroupMembers(id).catch(() => {
        // 成员拉不到只影响回执与 @ 选择器，不打断聊天
      })
    }
  },
  { flush: 'sync', immediate: true }
)

function selectConversation(id: string): void {
  // 手机：先切到聊天视图再拉历史，返回箭头/浏览器返回都能回到列表
  enterMobileChat()
  void chat.openConversation(id)
}

/**
 * 外部入口（收藏跳转、通讯录「发消息」、桌面通知）也会改 `activeId`：
 * 手机上此时应该直接进入聊天视图，而不是停在列表页。
 */
watch(
  () => chat.activeId,
  (id) => {
    if (mobile.value && id !== null) enterMobileChat()
  }
)

/** 弹窗状态：null = 关闭；建群与群信息共用 `GroupDialog` */
type GroupDialogState =
  | { mode: 'create' }
  | { mode: 'info'; conversationId: string; tab?: 'announcements' }
const groupDialog = ref<GroupDialogState | null>(null)

function openCreateGroup(): void {
  groupDialog.value = { mode: 'create' }
}

function openGroupInfo(): void {
  const id = chat.activeId
  if (id === null) return
  groupDialog.value = { mode: 'info', conversationId: id }
}

/** 公告条「全部公告」：打开群信息并直接定位到「公告」Tab */
function openGroupAnnouncements(): void {
  const id = chat.activeId
  if (id === null) return
  groupDialog.value = { mode: 'info', conversationId: id, tab: 'announcements' }
}

function closeGroupDialog(): void {
  groupDialog.value = null
}

/** 发起会议弹窗：从会话列表顶部或群聊头部打开；群聊时预填群名并默认通知该群 */
const meetingDialogOpen = ref(false)
const meetingDefaultTitle = computed(() => {
  const conversation = activeConversation.value
  if (conversation === null || conversation.type !== 'group') return ''
  const name = conversation.name.trim()
  return `${name === '' ? '群聊' : name}的会议`
})
const meetingDefaultConversationId = computed(() =>
  activeConversation.value?.type === 'group' ? activeConversation.value.id : null
)

function openMeetingDialog(): void {
  meetingDialogOpen.value = true
}

/** 单聊头部：发起 1 对 1 语音/视频通话 */
function startDirectCall(mode: 'voice' | 'video'): void {
  const conversation = activeConversation.value
  if (conversation === null || conversation.type !== 'direct') return
  void call.startDirectCall(conversation.id, mode)
}

/** 建群成功：关弹窗并跳进新群（store 已把新会话补进列表） */
function onGroupCreated(conversationId: string): void {
  groupDialog.value = null
  void chat.openConversation(conversationId)
}

/** 退群成功：store 已把会话从列表里移除，这里只需关弹窗 */
function onGroupLeft(): void {
  groupDialog.value = null
}

/** ElInput 组件实例：拿内部 textarea 的光标位置，@ 查询从光标往前算 */
const composerRef = ref<InstanceType<typeof ElInput> | null>(null)

function composerTextarea(): HTMLTextAreaElement | null {
  const instance = composerRef.value as unknown as { textarea?: HTMLTextAreaElement } | null
  return instance?.textarea ?? null
}

/**
 * 外部入口（通话页未接快捷回复等）请求聚焦输入框：
 * `draft` 是 store 草稿的计算属性，预填文案已同步到输入框；
 * 这里等 DOM 更新后聚焦并把光标移到末尾，只聚焦、不自动发送。
 * 不加 immediate：非立即监听不会在首次挂载时抢焦点。
 */
watch(
  () => chat.focusComposerNonce,
  () => {
    void nextTick(() => {
      const el = composerTextarea()
      if (el === null) return
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
    })
  }
)

/**
 * 输入变化后重新判断「光标是否还在一个 @ 查询里」。
 *
 * 成员从 store 缓存取；缓存没命中时才补拉一次（`loadGroupMembers` 自带缓存，
 * 已加载过的群不会重复请求）。拉取期间用户继续输入或切换会话时，
 * 用世代号 + 文本比对丢弃这次结果。
 */
async function syncMentionPicker(text: string, caret: number): Promise<void> {
  const conversation = activeConversation.value
  if (conversation === null || conversation.type !== 'group') {
    mentionPicker.value = null
    return
  }

  const token = activeMentionQuery(text, caret)
  if (token === null) {
    mentionPicker.value = null
    return
  }

  const conversationId = conversation.id
  let members = chat.groupMembers[conversationId]
  if (members === undefined) {
    const seq = ++mentionLoadToken
    try {
      members = await chat.loadGroupMembers(conversationId)
    } catch {
      members = []
    }
    if (seq !== mentionLoadToken || chat.activeId !== conversationId || draft.value !== text) return
  }

  // 自己不需要 @ 自己；后续可以在这里按在线状态等再过滤
  const items = filterMentionMembers(
    members.filter((member) => member.id !== currentUserId.value),
    token.query
  )
  mentionPicker.value =
    items.length === 0
      ? null
      : { start: token.start, end: Math.min(caret, text.length), query: token.query, index: 0, items }
}

function onDraftInput(): void {
  const element = composerTextarea()
  if (element === null) return
  void syncMentionPicker(draft.value, element.selectionStart)
}

/** 下拉项的第二行：工号 · 部门，缺哪段就跳过哪段 */
function memberMeta(member: MentionMember): string {
  return [member.ssoSub ?? '', member.dept ?? ''].filter((part) => part !== '').join(' · ')
}

/** 上下键移动高亮、Esc 关闭；Enter 由 onEnter 处理（选择优先于发送） */
function onComposerKeydown(event: Event | KeyboardEvent): void {
  if (!(event instanceof KeyboardEvent)) return
  if (event.isComposing) return

  const picker = mentionPicker.value
  if (picker !== null) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      const size = picker.items.length
      picker.index = (picker.index + step + size) % size
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      // 只关选择器：这一下 Esc 不应该顺带清掉引用条（交给下一次 Esc）
      event.stopPropagation()
      mentionPicker.value = null
    }
    return
  }

  // 编辑态优先：Esc 先退出编辑并恢复进入编辑前的草稿；没有编辑时才轮到引用条
  if (event.key === 'Escape' && editing.value !== null) {
    event.preventDefault()
    event.stopPropagation()
    cancelEdit()
    return
  }

  // 引用条也认 Esc：光标就在输入框里，按一下就能取消这次引用
  if (event.key === 'Escape' && chat.activeReply !== null) {
    event.preventDefault()
    event.stopPropagation()
    cancelReply()
  }
}

/**
 * 选中成员：把光标前的 `@查询` 替换成 `@姓名 `（尾随空格让 token 立即结束），
 * 再把光标放到空格后面，用户可以直接接着打字。
 */
function chooseMention(member: MentionMember | undefined): void {
  const picker = mentionPicker.value
  if (picker === null || member === undefined) return

  const text = draft.value
  const before = text.slice(0, picker.start)
  const after = text.slice(picker.end)
  const inserted = `@${member.name} `
  draft.value = before + inserted + after
  mentionPicker.value = null

  void nextTick(() => {
    const element = composerTextarea()
    if (element === null) return
    const position = before.length + inserted.length
    element.focus()
    element.setSelectionRange(position, position)
  })
}

/** Shift+Enter 换行；Enter 发送。中文输入法组合期间的 Enter 是选词，不能抢 */
function onEnter(event: Event | KeyboardEvent): void {
  // Element Plus 的 keydown 监听同时声明了 Event | KeyboardEvent，这里收窄回键盘事件
  if (!(event instanceof KeyboardEvent)) return
  if (event.isComposing || event.shiftKey) return
  // @ 选择器打开时，Enter 是「确认成员」，不能顺手把消息发出去
  if (mentionPicker.value !== null) {
    event.preventDefault()
    chooseMention(mentionPicker.value.items[mentionPicker.value.index])
    return
  }
  event.preventDefault()
  void submit()
}

/** 待确认的粘贴内容：先预览，点发送/按 Enter 才真正上传 */
interface PendingPaste {
  id: string
  file: File
  /** 图片的 blob: 预览地址；非图片为空串 */
  url: string
  /** 非图片时显示的文件名（中间省略） */
  label: string
}

const pendingPastes = ref<PendingPaste[]>([])
let pasteSeq = 0

function addPaste(file: File): void {
  pasteSeq += 1
  const isImage = file.type.startsWith('image/')
  pendingPastes.value = [
    ...pendingPastes.value,
    {
      id: `paste-${pasteSeq}`,
      file,
      url: isImage ? URL.createObjectURL(file) : '',
      label: middleEllipsize(file.name.trim() === '' ? '粘贴的文件' : file.name, 18)
    }
  ]
}

function removePaste(id: string): void {
  const target = pendingPastes.value.find((item) => item.id === id)
  if (target !== undefined && target.url !== '') URL.revokeObjectURL(target.url)
  pendingPastes.value = pendingPastes.value.filter((item) => item.id !== id)
}

function clearPastes(): void {
  for (const item of pendingPastes.value) {
    if (item.url !== '') URL.revokeObjectURL(item.url)
  }
  pendingPastes.value = []
}

/* --- 消息编辑 --- */

/** 编辑态：正在编辑的消息 id + 进入编辑前输入框里的草稿（取消时恢复） */
const editing = ref<{ messageId: string; savedDraft: string } | null>(null)

/** 可编辑判定：本人、文本、未撤回、已落库、发送 5 分钟内（规则与服务端/纯函数一致） */
function isEditableMessage(message: Message): boolean {
  return canEditMessage({
    senderId: message.senderId,
    selfId: currentUserId.value,
    type: message.type,
    createdAt: message.createdAt,
    revokedAt: message.revokedAt,
    // pending 表示本地乐观消息尚未落库：映射成非 sent 状态让判定直接拒绝
    status: message.status === 'pending' ? 'sending' : message.status,
    now: Date.now()
  })
}

/** 正在编辑的原消息：编辑条上的预览与「消息内容不能为空」校验都以它为准 */
const editingMessage = computed<Message | null>(() => {
  const state = editing.value
  if (state === null) return null
  return chat.messages.find((message) => message.id === state.messageId) ?? null
})

const editingPreview = computed(() => {
  const message = editingMessage.value
  if (message === null) return ''
  const preview = truncatePreview(contentText(message.content), 60)
  return preview === '' ? '（无文字内容）' : preview
})

/** 聚焦输入框并把光标放到文本末尾（进入编辑时方便直接接着改） */
function focusComposerAtEnd(): void {
  void nextTick(() => {
    const textarea = composerTextarea()
    if (textarea === null) return
    textarea.focus()
    const end = textarea.value.length
    textarea.setSelectionRange(end, end)
  })
}

/**
 * 进入编辑：编辑与引用互斥（先取消引用），表情/ @ 选择器一并收起。
 * 进入编辑前的输入框内容存进 savedDraft，取消时原样恢复。
 */
function startEdit(message: Message): void {
  if (!isEditableMessage(message)) return
  if (chat.activeId === null) return
  chat.clearReply()
  composerEmojiOpen.value = false
  mentionPicker.value = null
  // 连续点另一条消息的「编辑」时保留最早进入编辑前的草稿，取消后仍恢复它
  const savedDraft = editing.value !== null ? editing.value.savedDraft : draft.value
  editing.value = { messageId: message.id, savedDraft }
  draft.value = contentText(message.content)
  focusComposerAtEnd()
}

/** 取消编辑：恢复进入编辑前的草稿并回到输入框 */
function cancelEdit(): void {
  const state = editing.value
  if (state === null) return
  editing.value = null
  mentionPicker.value = null
  draft.value = state.savedDraft
  focusComposerAtEnd()
}

/** 保存编辑：文本为空给提示；成功退出编辑并清空输入，失败保持编辑态 */
async function saveEdit(): Promise<void> {
  const state = editing.value
  const conversationId = chat.activeId
  if (state === null || conversationId === null) return
  const text = draft.value
  if (text.trim() === '') {
    showHint('消息内容不能为空')
    return
  }
  const mentions = await draftMentions(conversationId, text)
  // 等成员缓存期间切了会话或退出了编辑：放弃这次保存，避免改错消息
  if (chat.activeId !== conversationId || editing.value?.messageId !== state.messageId) return
  const ok = await chat.editMessage(state.messageId, text, mentions)
  if (!ok) return
  // 保存期间又切了会话/换了编辑目标：不要清掉新状态
  if (chat.activeId !== conversationId || editing.value?.messageId !== state.messageId) return
  editing.value = null
  draft.value = ''
  mentionPicker.value = null
  void nextTick(() => composerTextarea()?.focus())
}

const canSend = computed(() => {
  // 编辑态只要求文本非空：待发送的粘贴附件不计入，也不会随保存发出
  if (editing.value !== null) return draft.value.trim() !== ''
  return draft.value.trim() !== '' || pendingPastes.value.length > 0
})

/**
 * 从最终文本里还原本次要提醒的 userId。
 *
 * 采用「发送前重新扫描」而不是维护一份增量列表：删字/撤销/粘贴都不用额外同步，
 * 文本就是唯一真相。群成员缓存没命中时补拉一次（`loadGroupMembers` 自带缓存），
 * 单聊没有 @ 选择器，文本里即使有 `@某某` 也不会被算成提醒。
 */
async function draftMentions(conversationId: string, text: string): Promise<string[]> {
  if (!text.includes('@')) return []
  let members = chat.groupMembers[conversationId]
  if (members === undefined && activeConversation.value?.type === 'group') {
    try {
      members = await chat.loadGroupMembers(conversationId)
    } catch {
      members = []
    }
  }
  return extractMentions(text, members ?? [])
}

async function submit(): Promise<void> {
  const conversationId = chat.activeId
  if (conversationId === null) return
  // 编辑态下只保存修改：不发送新消息，也不处理待发送的粘贴附件
  if (editing.value !== null) {
    await saveEdit()
    return
  }
  const text = draft.value
  const pastes = pendingPastes.value
  if (text.trim() === '' && pastes.length === 0) return

  // 引用快照在 await 之前取：拉成员期间切了会话，这次发送本就该放弃
  const replyTo = chat.activeReply
  // 成员缓存可能需要补拉：先算 mentions，期间切了会话就放弃这次发送
  const mentions = text.trim() === '' ? [] : await draftMentions(conversationId, text)
  if (chat.activeId !== conversationId) return

  // 先清空输入区，消息体已经交给 store 的乐观插入；失败时气泡上能重试
  if (text.trim() !== '') draft.value = ''
  mentionPicker.value = null
  clearPastes()
  if (text.trim() !== '') await chat.send(text, mentions, replyTo)
  for (const item of pastes) {
    if (item.file.type.startsWith('image/')) {
      await chat.sendImage(item.file)
    } else {
      await chat.sendFile(item.file)
    }
  }
}

function reload(): void {
  if (chat.activeId === null) {
    void chat.loadConversations()
    return
  }
  void chat.openConversation(chat.activeId)
}

/** 能否显示「撤回」入口：自己的、已落库的、未撤回的、5 分钟内的消息；系统消息永远不能撤回 */
function isRecallable(message: Message): boolean {
  if (isSystemMessage(message)) return false
  if (message.revokedAt != null) return false
  if (message.status !== undefined && message.status !== 'sent') return false
  return canRecall({
    senderId: message.senderId,
    selfId: currentUserId.value,
    createdAt: message.createdAt,
    now: Date.now(),
    windowMs: RECALL_WINDOW_MS
  })
}

/** 有文字才给复制入口；纯附件消息（图片/文件/语音）不复制空串 */
function canCopy(message: Message): boolean {
  return contentText(message.content).trim() !== ''
}

/** 复制后的短暂反馈（'已复制' / '复制失败'），1.4 秒后自动消失 */
const copyState = ref<{ id: string; text: string } | null>(null)
let copyTimer: ReturnType<typeof setTimeout> | null = null

async function copyMessage(message: Message): Promise<void> {
  const text = contentText(message.content)
  if (text.trim() === '') return
  let ok = false
  try {
    await navigator.clipboard.writeText(text)
    ok = true
  } catch {
    // 非安全上下文（内网明文 HTTP）可能没有 clipboard：明确告诉用户，不静默失败
    ok = false
  }
  copyState.value = { id: message.id, text: ok ? '已复制' : '复制失败' }
  if (copyTimer !== null) clearTimeout(copyTimer)
  copyTimer = setTimeout(() => {
    copyState.value = null
    copyTimer = null
  }, 1400)
}

/* --- 引用回复 --- */

/** 由一条消息生成引用快照；已撤回 / 还没落库的消息返回 null（不给「回复」入口） */
function replyTargetOf(message: Message): ReplyTo | null {
  return buildReply({ message, selfName: session.user?.name ?? '' })
}

function canQuote(message: Message): boolean {
  return replyTargetOf(message) !== null
}

/**
 * 点悬停操作里的「回复」：把引用快照交给 store（带会话 id），
 * 输入区上方出现引用条，光标自动回到输入框。
 */
function startReply(message: Message): void {
  const conversationId = chat.activeId
  if (conversationId === null) return
  const replyTo = replyTargetOf(message)
  if (replyTo === null) return
  // 引用与编辑互斥：正在编辑时先退出编辑并恢复原草稿，再挂引用条
  if (editing.value !== null) cancelEdit()
  // 引用条与 @ 选择器同时出现会打架：先关掉选择器
  mentionPicker.value = null
  chat.setReply(conversationId, replyTo)
  void nextTick(() => composerTextarea()?.focus())
}

/** 关闭引用条（点关闭、按 Esc；发送后由 store 一并清掉） */
function cancelReply(): void {
  chat.clearReply()
  void nextTick(() => composerTextarea()?.focus())
}

/** 跳转高亮时长：约 1.2s 的浅色闪烁，过了就摘掉 class，不在列表里长期染色 */
const HIGHLIGHT_MS = 1200
const highlightId = ref<string | null>(null)
let highlightTimer: ReturnType<typeof setTimeout> | null = null

function highlightMessage(messageId: string): void {
  highlightId.value = messageId
  if (highlightTimer !== null) clearTimeout(highlightTimer)
  highlightTimer = setTimeout(() => {
    highlightId.value = null
    highlightTimer = null
  }, HIGHLIGHT_MS)
}

/** 引用跳转失败 / 转发结果等轻提示（几秒后自动消失） */
const replyHint = ref('')
let replyHintTimer: ReturnType<typeof setTimeout> | null = null

function showHint(text: string): void {
  replyHint.value = text
  if (replyHintTimer !== null) clearTimeout(replyHintTimer)
  replyHintTimer = setTimeout(() => {
    replyHint.value = ''
    replyHintTimer = null
  }, 2600)
}

function messageElement(messageId: string): HTMLElement | null {
  const root = scroller.value
  if (root === null) return null
  // 消息 id 是 uuid/cuid，本身不含选择器特殊字符；仍然用 CSS.escape 兜底
  const escaped =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(messageId)
      : messageId
  return root.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`)
}

/**
 * 点气泡里的引用块：滚动到原消息并短暂高亮。
 * 原消息不在已加载窗口里时，先按 seq 方向补拉（最多 3 页）；拉不到给一句提示。
 */
async function jumpToQuote(message: Message): Promise<void> {
  const quote = message.content.replyTo
  if (quote === undefined) return

  const conversationId = chat.activeId
  if (conversationId === null) return

  let target = chat.messages.find((item) => item.id === quote.messageId)
  if (target === undefined) {
    const loaded = await chat.ensureMessageLoaded(quote.messageId, quote.seq)
    // 期间切了会话：这次跳转作废（新会话里没有这条引用）
    if (chat.activeId !== conversationId) return
    if (!loaded) {
      showHint('原消息已不在可加载范围内')
      return
    }
    target = chat.messages.find((item) => item.id === quote.messageId)
  }

  if (target === undefined) {
    showHint('原消息已不在可加载范围内')
    return
  }
  // 期间被撤回了：既没有可滚动的气泡，也不该假装跳到了原文
  if (target.revokedAt != null) {
    showHint('原消息已撤回')
    return
  }

  await nextTick()
  const element = messageElement(quote.messageId)
  if (element === null) {
    showHint('原消息已不在可加载范围内')
    return
  }
  element.scrollIntoView({ block: 'center', behavior: 'smooth' })
  // 主动跳走时退出「贴底」状态，免得下一条新消息又把视口拽回底部
  atBottom.value = false
  highlightMessage(quote.messageId)
}

/* --- 消息搜索 --- */

/** 搜索浮层是否打开：盖在左侧会话列表上，三栏布局本身不动 */
const searchOpen = ref(false)
/** 搜索浮层实例：全局快捷键 Ctrl/Cmd+K 打开或聚焦它的输入框 */
const searchRef = ref<InstanceType<typeof MessageSearch> | null>(null)

/** 事件目标是否是可输入控件：在输入框里按快捷键不抢键 */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName.toLowerCase()
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true
  return target.isContentEditable
}

/** 全局搜索快捷键：Ctrl/Cmd+K（不带 Alt）；搜索未打开则打开并聚焦，已打开则聚焦输入框 */
function onSearchShortcutKeydown(event: KeyboardEvent): void {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return
  if (event.key.toLowerCase() !== 'k') return
  if (isEditableTarget(event.target)) return
  event.preventDefault()
  if (!searchOpen.value) {
    searchOpen.value = true
    void nextTick(() => searchRef.value?.focus())
    return
  }
  searchRef.value?.focus()
}

/**
 * 点搜索结果：切到该会话 → 按 seq 补历史直到目标消息进本地窗口 → 滚动 + 1.2s 高亮。
 *
 * 「补历史」和「闪烁」都不在这里重新实现：`ensureMessageLoaded`（引用跳转时加的）负责
 * 按缺口方向翻页，`highlightMessage` 负责到期自动摘掉高亮。这里只多做一件前置的事——
 * 先切会话，否则翻页会翻到上一个会话的历史里。
 */
async function openSearchResult(hit: MessageSearchHit): Promise<void> {
  searchOpen.value = false
  const conversationId = hit.conversationId

  if (chat.activeId !== conversationId) {
    await chat.openConversation(conversationId)
  }
  // 会话已不存在（被移出群/已登出）：store 会把这一行忘掉，这里给一句提示收尾
  if (chat.activeId !== conversationId) {
    showHint('会话已不可用')
    return
  }

  const loaded = await chat.ensureMessageLoaded(hit.messageId, hit.seq)
  // 期间又切走了：这次跳转作废（新会话里没有这条消息）
  if (chat.activeId !== conversationId) return
  if (!loaded) {
    showHint('消息已不在可加载范围内')
    return
  }

  await nextTick()
  const element = messageElement(hit.messageId)
  if (element === null) {
    showHint('消息已不在可加载范围内')
    return
  }
  element.scrollIntoView({ block: 'center', behavior: 'smooth' })
  atBottom.value = false
  highlightMessage(hit.messageId)
}

/* --- 收藏列表跳转 --- */

/**
 * 收藏列表点的「跳到原消息」：切会话 → 按 seq 补历史 → 滚动 + 高亮。
 *
 * 一次性请求放在 store 的 `pendingJump` 里：收藏页与聊天页是 v-if 互斥的两个视图，
 * 切页时 ChatView 才挂载，`immediate` 的 watch 保证挂载时就能把这次跳转消费掉。
 */
async function handlePendingJump(): Promise<void> {
  const target = chat.pendingJump
  if (target === null) return

  const { conversationId, messageId, seq } = target
  if (chat.activeId !== conversationId) {
    await chat.openConversation(conversationId)
  }
  // 会话已不可用（被移出群 / 已登出）：直接收掉这次请求，别让它卡在 store 里
  if (chat.activeId !== conversationId) {
    chat.clearJump()
    showHint('会话已不可用')
    return
  }

  const loaded = await chat.ensureMessageLoaded(messageId, seq)
  // 期间又切走了：这次跳转作废，请求留给下一次进入会话（不清空）
  if (chat.activeId !== conversationId) return
  chat.clearJump()
  if (!loaded) {
    showHint('消息已不在可加载范围内')
    return
  }

  await nextTick()
  const element = messageElement(messageId)
  if (element === null) {
    showHint('消息已不在可加载范围内')
    return
  }
  element.scrollIntoView({ block: 'center', behavior: 'smooth' })
  atBottom.value = false
  highlightMessage(messageId)
}

watch(
  () => chat.pendingJump,
  () => {
    void handlePendingJump()
  },
  { immediate: true }
)

// 切会话：上一次的跳转高亮与提示不该留在新会话里
watch(
  () => chat.activeId,
  () => {
    if (highlightTimer !== null) {
      clearTimeout(highlightTimer)
      highlightTimer = null
    }
    highlightId.value = null
    if (replyHintTimer !== null) {
      clearTimeout(replyHintTimer)
      replyHintTimer = null
    }
    replyHint.value = ''
  }
)

/* --- 转发（单条 + 合并） --- */

/** 单条转发弹窗的目标消息；null = 关闭 */
const forwardTarget = ref<Message | null>(null)
/** 合并转发弹窗开关：打开时用当前选中的消息构造快照 */
const mergingForward = ref(false)
/** 多选模式：勾选消息后可合并转发，或导出为 Markdown */
const selectMode = ref(false)
const selectedIds = ref<string[]>([])
/**
 * 一次最多勾选多少条：导出上限 200（与服务端一致）。
 * 合并转发另有 20 条的快照上限，超出时按钮会禁用并说明原因。
 */
const MAX_SELECTED_MESSAGES = MAX_EXPORT_MESSAGES
/** 聊天记录展开：只读本地 `card.fields`，不发请求；null = 关闭 */
const recordViewer = ref<SafeCard | null>(null)

const selectedMessages = computed<Message[]>(() =>
  chat.messages.filter((message) => selectedIds.value.includes(message.id))
)

/**
 * 转发来源里的发送者名：优先消息自带的名字（服务端都会下发），
 * 缺失时自己用当前账号姓名、对方用会话标题兜底。
 */
function forwardSenderName(message: Message): string {
  const fromMessage = message.sender?.name.trim() ?? ''
  if (fromMessage !== '') return fromMessage
  if (message.senderId === currentUserId.value) return session.user?.name.trim() ?? '我'
  return activeTitle.value
}

function canForwardMessage(message: Message): boolean {
  return forwardDisabledReason(message) === ''
}

/** 打开单条转发的目标选择弹窗；已撤回 / 尚未发送成功等消息只提示原因，不给入口 */
function startForward(message: Message): void {
  const reason = forwardDisabledReason(message)
  if (reason !== '') {
    showHint(reason)
    return
  }
  forwardTarget.value = message
}

function closeForwardDialog(): void {
  forwardTarget.value = null
  mergingForward.value = false
}

function enterSelectMode(): void {
  selectMode.value = true
  selectedIds.value = []
}

function exitSelectMode(): void {
  selectMode.value = false
  selectedIds.value = []
}

function isSelected(id: string): boolean {
  return selectedIds.value.includes(id)
}

/** 多选模式下点消息切换勾选；已撤回的消息不给选（快照里没有内容） */
function toggleSelected(message: Message): void {
  if (!selectMode.value) return
  if (message.revokedAt != null) {
    showHint('已撤回的消息不能合并转发')
    return
  }
  if (isSelected(message.id)) {
    selectedIds.value = selectedIds.value.filter((id) => id !== message.id)
    return
  }
  if (selectedIds.value.length >= MAX_SELECTED_MESSAGES) {
    showHint(`一次最多选择 ${MAX_SELECTED_MESSAGES} 条`)
    return
  }
  selectedIds.value = [...selectedIds.value, message.id]
}

function startMergedForward(): void {
  if (selectedMessages.value.length < 2) {
    showHint('请至少选择 2 条消息')
    return
  }
  if (selectedMessages.value.length > FORWARD_RECORD_LIMIT) {
    showHint(`合并转发最多 ${FORWARD_RECORD_LIMIT} 条，请减少选择或改用导出`)
    return
  }
  mergingForward.value = true
}

/** 由当前单条/选中的消息构造快照；构造不出时由调用方给提示，不静默失败 */
function currentForwardDraft(): ForwardDraft | null {
  const target = forwardTarget.value
  if (target !== null) {
    return buildSingleForward(target, {
      conversationName: activeTitle.value,
      senderName: forwardSenderName(target)
    })
  }
  return buildMergedForward(selectedMessages.value, { selfName: session.user?.name ?? '' })
}

/**
 * 弹窗确认：构造内容快照并逐会话发送（转发就是一条普通消息，服务端不需要新接口）。
 * 成功后退出多选；部分失败用轻提示说明数量，全部失败的具体原因由 store 放到顶部提示。
 */
async function confirmForward(ids: string[]): Promise<void> {
  const draft = currentForwardDraft()
  closeForwardDialog()
  if (draft === null) {
    showHint('没有可转发的消息')
    return
  }

  const result = await chat.forward(ids, draft)
  if (result.sent > 0) {
    showHint(
      result.failed > 0
        ? `已转发到 ${result.sent} 个会话，${result.failed} 个失败`
        : `已转发到 ${result.sent} 个会话`
    )
    exitSelectMode()
    return
  }
  if (result.failed > 0) showHint('转发失败，请稍后重试')
}

/** 卡片内容经 safeCard 收敛：结构不合法返回 null，卡片组件内部降级为「[卡片消息]」 */
function cardOf(message: Message): SafeCard | null {
  return safeCard(message.content.card)
}

/**
 * 点卡片：多选模式下切换勾选；否则只对「聊天记录」打开本地快照弹窗。
 * 动作按钮在组件内部处理（@click.stop 不会冒泡到这里）。
 */
function onCardClick(message: Message): void {
  if (selectMode.value) {
    toggleSelected(message)
    return
  }
  openRecord(message)
}

/** 点「聊天记录」气泡：打开本地快照弹窗（不发请求） */
function openRecord(message: Message): void {
  const card = safeCard(message.content.card)
  if (card === null || !card.record) return
  recordViewer.value = card
}

function closeRecordViewer(): void {
  recordViewer.value = null
}

/** 星标：已收藏的显示实心星；点一次收藏 / 取消收藏，失败原因进顶部提示 */
async function toggleFavorite(message: Message): Promise<void> {
  if (message.revokedAt != null) {
    showHint('已撤回的消息不能收藏')
    return
  }
  const result = await chat.toggleFavorite(message)
  if (result === null) return
  showHint(result ? '已收藏' : '已取消收藏')
}

/**
 * 导出选中的消息：本地生成 Markdown 并触发下载。
 *
 * 格式与服务端 `POST /api/conversations/:id/export` 逐字一致（两边各有固定格式测试）；
 * 这里不绕服务端跑一趟，是因为选中的消息本来就在本地窗口里——
 * 少一次网络往返，也不会因为导出失败让人以为「消息没了」。
 */
function exportSelection(): void {
  const messages = selectedMessages.value
  if (messages.length === 0) {
    showHint('请先选择要导出的消息')
    return
  }
  const markdown = toMarkdown(messages, { conversationName: activeTitle.value })
  downloadText(exportFilename(activeTitle.value, new Date()), markdown)
  showHint(`已导出 ${messages.length} 条消息`)
}

/** 触发浏览器下载：Blob + 临时 a 标签，避免 Markdown 被当成页面渲染 */
function downloadText(filename: string, text: string): void {
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  // download 属性只影响文件名，不会让浏览器跳走
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  // 延迟释放：个别浏览器在 click 返回后才真正读取 blob
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

// 切会话：编辑态、多选、转发弹窗与聊天记录展开都不该跟到新会话
watch(
  () => chat.activeId,
  (_id, previousId) => {
    const state = editing.value
    editing.value = null
    // 进入编辑前的原草稿写回旧会话（而不是把旧草稿带进新会话，也不让编辑内容留在旧会话草稿里）
    if (state !== null && previousId !== null && previousId !== undefined) {
      chat.updateDraft(previousId, state.savedDraft)
    }
    exitSelectMode()
    closeForwardDialog()
    closeRecordViewer()
  }
)

/** 气泡菜单：鼠标右键（撤回）与触屏长按（撤回/回复/转发/收藏/复制）共用 */
interface MessageMenuState {
  x: number
  y: number
  message: Message
  source: 'context' | 'longpress'
}

const messageMenu = ref<MessageMenuState | null>(null)

const MESSAGE_LONG_PRESS_MS = 480
let messageLongPressTimer: ReturnType<typeof setTimeout> | null = null
let messageLongPressOrigin: { x: number; y: number; pointerId: number } | null = null
/** 长按结束后浏览器还会补一个 click，别让它把刚打开的菜单立刻关掉 */
let suppressNextWindowClick = false
let suppressMessageClick = false

function clearMessageLongPress(): void {
  if (messageLongPressTimer !== null) {
    clearTimeout(messageLongPressTimer)
    messageLongPressTimer = null
  }
  messageLongPressOrigin = null
}

function openMessageMenu(event: MouseEvent, message: Message): void {
  // 桌面右键保持原行为：不可撤回的消息不拦原生菜单
  if (!isRecallable(message)) return
  event.preventDefault()
  messageMenu.value = { x: event.clientX, y: event.clientY, message, source: 'context' }
}

/** 触屏长按：不依赖 hover，任何一条已落库消息都能弹出操作菜单 */
function openLongPressMenu(x: number, y: number, message: Message): void {
  if (message.revokedAt != null || isSystemMessage(message)) return
  const width = 220
  const height = 300
  messageMenu.value = {
    x: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
    y: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
    message,
    source: 'longpress'
  }
}

function onMessagePointerDown(event: PointerEvent, message: Message): void {
  if (event.pointerType === 'mouse' || selectMode.value) return
  if (message.revokedAt != null || isSystemMessage(message)) return
  clearMessageLongPress()
  const { clientX, clientY, pointerId } = event
  messageLongPressOrigin = { x: clientX, y: clientY, pointerId }
  messageLongPressTimer = setTimeout(() => {
    messageLongPressTimer = null
    suppressNextWindowClick = true
    suppressMessageClick = true
    openLongPressMenu(clientX, clientY, message)
    if (typeof navigator.vibrate === 'function') navigator.vibrate(10)
  }, MESSAGE_LONG_PRESS_MS)
}

/** 手指移动超过 10px 视为滚动，取消长按 */
function onMessagePointerMove(event: PointerEvent): void {
  const origin = messageLongPressOrigin
  if (origin === null || messageLongPressTimer === null) return
  if (event.pointerId !== origin.pointerId) return
  if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 10) {
    clearMessageLongPress()
  }
}

function cancelMessageLongPress(): void {
  clearMessageLongPress()
}

function onMessageClick(message: Message): void {
  if (suppressMessageClick) {
    suppressMessageClick = false
    return
  }
  toggleSelected(message)
}

function closeMessageMenu(): void {
  clearMessageLongPress()
  messageMenu.value = null
}

/** 点菜单：先关菜单再执行动作，避免操作期间菜单还盖在消息上 */
function runMessageMenuAction(action: (message: Message) => void): void {
  const target = messageMenu.value?.message
  closeMessageMenu()
  if (target !== undefined) action(target)
}

function favoriteFromMenu(message: Message): void {
  void toggleFavorite(message)
}

function copyFromMenu(message: Message): void {
  void copyMessage(message)
}

function recallFromMenu(): void {
  const target = messageMenu.value?.message
  closeMessageMenu()
  if (target !== undefined) void chat.recall(target.id)
}

function onWindowClick(): void {
  if (suppressNextWindowClick) {
    suppressNextWindowClick = false
    return
  }
  closeMessageMenu()
  moreMenuOpen.value = false
}

/** 有附件（图片/文件/语音）的消息走附件气泡，文本气泡只渲染文字 */
function hasAttachment(message: Message): boolean {
  return message.attachment !== null && message.attachment !== undefined
}

/** 附件消息也可以带一句说明（服务端允许 text 与附件同时存在） */
function hasCaption(message: Message): boolean {
  return hasAttachment(message) && contentText(message.content).trim() !== ''
}

const imageInput = ref<HTMLInputElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)

function pickImage(): void {
  if (editing.value !== null) return
  imageInput.value?.click()
}

function pickFile(): void {
  if (editing.value !== null) return
  fileInput.value?.click()
}

/** 选完立刻把 value 清空：否则再选同一个文件不会触发 change */
function onImagePicked(event: Event): void {
  const input = event.target as HTMLInputElement | null
  if (input === null) return
  const file = input.files?.[0] ?? null
  input.value = ''
  if (file === null || editing.value !== null) return
  void chat.sendImage(file)
}

function onFilePicked(event: Event): void {
  const input = event.target as HTMLInputElement | null
  if (input === null) return
  const file = input.files?.[0] ?? null
  input.value = ''
  if (file === null || editing.value !== null) return
  void chat.sendFile(file)
}

/** 录音结束：上传 + 发 `type=voice`，失败/过短等提示由组件与 store 各自负责 */
function onVoiceRecorded(payload: { blob: Blob; duration: number; mime: string }): void {
  if (editing.value !== null) return
  void chat.sendVoice(payload.blob, payload.duration, payload.mime)
}

/**
 * 粘贴：截图/剪贴板里的文件先进入输入区预览，确认（发送）后才上传。
 * 纯文字粘贴（`files` 为空）不能拦，否则输入框里粘不了字。
 * 编辑态只允许改文字：粘贴的附件一律忽略，避免混入编辑。
 */
function onPaste(event: ClipboardEvent): void {
  const files = event.clipboardData?.files
  if (files === undefined || files.length === 0) return
  event.preventDefault()
  if (editing.value !== null) return
  for (const file of Array.from(files)) addPaste(file)
}

/** 拖拽：整块聊天区高亮，松手即走上传流程 */
const dragging = ref(false)
let dragDepth = 0

function hasFilePayload(event: DragEvent): boolean {
  const types = event.dataTransfer?.types
  if (types === undefined) return false
  return Array.from(types).includes('Files')
}

function onDragEnter(event: DragEvent): void {
  if (chat.activeId === null || editing.value !== null || !hasFilePayload(event)) return
  dragDepth += 1
  dragging.value = true
}

function onDragOver(event: DragEvent): void {
  if (chat.activeId === null || editing.value !== null || !hasFilePayload(event)) return
  event.preventDefault()
  if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy'
}

function onDragLeave(): void {
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) dragging.value = false
}

async function onDrop(event: DragEvent): Promise<void> {
  dragDepth = 0
  dragging.value = false
  if (chat.activeId === null || editing.value !== null) return
  const files = event.dataTransfer?.files
  if (files === undefined || files.length === 0) return
  for (const file of Array.from(files)) {
    if (file.type.startsWith('image/')) {
      await chat.sendImage(file)
    } else {
      await chat.sendFile(file)
    }
  }
}

/** 图片放大预览：点图片打开，点遮罩/关闭按钮/ESC 关掉 */
const lightboxSrc = ref<string | null>(null)
const filePreview = ref<MessageAttachmentInfo | null>(null)

function openFilePreview(message: Message): void {
  filePreview.value = message.attachment ?? null
}

/** 输入框表情选择器与消息回应浮层（互斥；切换会话时关闭） */
const composerEmojiOpen = ref(false)
const reactionPicker = ref<{ messageId: string; x: number; y: number } | null>(null)
let composerSelection: { start: number; end: number } | null = null

function openComposerEmoji(): void {
  if (editing.value !== null) return
  if (composerEmojiOpen.value) {
    composerEmojiOpen.value = false
    return
  }
  const textarea = composerTextarea()
  const length = draft.value.length
  composerSelection = {
    start: textarea?.selectionStart ?? length,
    end: textarea?.selectionEnd ?? length
  }
  reactionPicker.value = null
  closeMessageMenu()
  composerEmojiOpen.value = true
}

function insertComposerEmoji(emoji: string): void {
  if (editing.value !== null) return
  const length = draft.value.length
  const selection = composerSelection ?? { start: length, end: length }
  const result = insertEmojiAtSelection(draft.value, emoji, selection.start, selection.end)
  draft.value = result.text
  composerEmojiOpen.value = false
  composerSelection = { start: result.caret, end: result.caret }
  void nextTick(() => {
    const textarea = composerTextarea()
    if (textarea === null) return
    textarea.focus()
    textarea.setSelectionRange(result.caret, result.caret)
  })
}

function openReactionPicker(message: Message, event: MouseEvent): void {
  if (message.revokedAt != null || isSystemMessage(message)) return
  const target = event.currentTarget as HTMLElement | null
  const rect = target?.getBoundingClientRect()
  const width = 328
  const height = 390
  const fallbackX = window.innerWidth / 2 - width / 2
  const fallbackY = window.innerHeight / 2 - height / 2
  const rawX = rect === undefined ? fallbackX : rect.left
  const rawY = rect === undefined ? fallbackY : rect.bottom + 6
  composerEmojiOpen.value = false
  closeMessageMenu()
  reactionPicker.value = {
    messageId: message.id,
    x: Math.max(8, Math.min(rawX, window.innerWidth - width - 8)),
    y: Math.max(8, Math.min(rawY, window.innerHeight - height - 8))
  }
}

function chooseReaction(emoji: string): void {
  const picker = reactionPicker.value
  reactionPicker.value = null
  if (picker === null) return
  void chat.toggleReaction(picker.messageId, emoji)
}

function reactFromMenu(emoji: string): void {
  const target = messageMenu.value?.message
  closeMessageMenu()
  if (target !== undefined) void chat.toggleReaction(target.id, emoji)
}

function reactionTitle(emoji: string, userIds: readonly string[]): string {
  const names = userIds.map((id) => {
    if (id === currentUserId.value) return '我'
    if (chat.activeId !== null) {
      const member = chat.groupMembers[chat.activeId]?.find((item) => item.id === id)
      if (member !== undefined) return member.name
    }
    if (activeConversation.value?.peer?.id === id) return activeConversation.value.peer.name
    return '成员'
  })
  const unique = [...new Set(names)]
  return `${emoji} ${userIds.length} 人：${unique.join('、')}`
}

watch(
  () => chat.activeId,
  () => {
    composerEmojiOpen.value = false
    reactionPicker.value = null
  }
)

function openLightbox(src: string): void {
  lightboxSrc.value = src
}

function closeLightbox(): void {
  lightboxSrc.value = null
}

function onLightboxKeydown(event: KeyboardEvent): void {
  // 搜索浮层打开时 Esc 只作用于浮层：别让背后的编辑态/引用条被一并取消
  if (searchOpen.value) return
  if (event.key !== 'Escape') return
  if (lightboxSrc.value !== null) {
    closeLightbox()
    closeMessageMenu()
    return
  }
  if (messageMenu.value !== null) {
    closeMessageMenu()
    return
  }
  // 聊天记录展开：Esc 先关它
  if (recordViewer.value !== null) {
    closeRecordViewer()
    return
  }
  // 焦点不在输入框时 Esc 也能退出编辑/取消引用（输入框内的 Esc 由 onComposerKeydown 处理）
  if (mentionPicker.value !== null) {
    mentionPicker.value = null
    return
  }
  if (editing.value !== null) {
    cancelEdit()
    return
  }
  if (chat.activeReply !== null) chat.clearReply()
}

onMounted(() => {
  window.addEventListener('keydown', onLightboxKeydown)
  window.addEventListener('keydown', onSearchShortcutKeydown)
  window.addEventListener('click', onWindowClick)
  window.addEventListener('popstate', onPopState)
  // 从通讯录「发消息」/ 收藏跳转进来时 activeId 可能已就绪：手机上直接进聊天视图
  if (mobile.value && chat.activeId !== null) {
    mobilePane.value = 'chat'
    pushChatEntry()
  }
  timeTickTimer = setInterval(() => {
    timeTick.value = Date.now()
  }, 30_000)
  void (async () => {
    await chat.loadConversations()
    // 进页面补一次当前会话：App 重渲染/从通讯录切回来时，本地窗口可能已经挂了一天
    if (chat.activeId !== null) {
      await chat.openConversation(chat.activeId)
    }
  })()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onLightboxKeydown)
  window.removeEventListener('keydown', onSearchShortcutKeydown)
  window.removeEventListener('click', onWindowClick)
  window.removeEventListener('popstate', onPopState)
  // 组件卸载（如切到通讯录）时若还在编辑：把原草稿写回当前会话，别让编辑内容留在草稿里
  if (editing.value !== null && chat.activeId !== null) {
    chat.updateDraft(chat.activeId, editing.value.savedDraft)
    editing.value = null
  }
  clearMessageLongPress()
  if (timeTickTimer !== null) {
    clearInterval(timeTickTimer)
    timeTickTimer = null
  }
  // 没发出去的预览地址要释放，否则 blob: 一直占着内存
  clearPastes()
  if (copyTimer !== null) {
    clearTimeout(copyTimer)
    copyTimer = null
  }
  if (highlightTimer !== null) {
    clearTimeout(highlightTimer)
    highlightTimer = null
  }
  if (replyHintTimer !== null) {
    clearTimeout(replyHintTimer)
    replyHintTimer = null
  }
})
</script>

<template>
  <main
    class="chat"
    :class="{
      'chat--mobile': mobile,
      'chat--mobile-chat': mobile && mobilePane === 'chat',
      'chat--tablet-collapsed': tablet && tabletListCollapsed && chat.activeId !== null
    }"
  >
    <!-- 左侧一栏：会话列表 + 搜索浮层（浮层盖在列表上，不挤动右侧聊天区） -->
    <div class="chat__side">
      <ConversationList
        :conversations="chat.conversations"
        :active-id="chat.activeId"
        :loading="chat.loadingConversations"
        :drafts="chat.drafts"
        :group-members="chat.groupMembers"
        :missed-count="callHistory.unseenMissedCount"
        @select="selectConversation"
        @create-group="openCreateGroup"
        @meeting="openMeetingDialog"
        @calls="emit('openCalls')"
        @search="searchOpen = true"
        @prefs="updateConversationPrefs"
        @hide="hideConversation"
      />
      <MessageSearch
        v-if="searchOpen"
        ref="searchRef"
        :conversation-id="chat.activeId"
        @close="searchOpen = false"
        @select="openSearchResult"
      />
    </div>

    <section
      class="chat__main"
      @dragenter="onDragEnter"
      @dragover="onDragOver"
      @dragleave="onDragLeave"
      @drop.prevent="onDrop"
    >
      <header v-if="chat.activeId !== null" class="chat__head">
        <!-- 手机：返回列表；平板：收起 / 展开会话列表 -->
        <button
          v-if="mobile"
          type="button"
          class="chat__back"
          title="返回会话列表"
          aria-label="返回会话列表"
          @click="leaveMobileChat"
        >
          <AppIcon name="chevron-left" :size="22" />
        </button>
        <button
          v-else-if="tablet"
          type="button"
          class="chat__list-toggle"
          :title="tabletListCollapsed ? '展开会话列表' : '收起会话列表'"
          :aria-label="tabletListCollapsed ? '展开会话列表' : '收起会话列表'"
          @click="tabletListCollapsed = !tabletListCollapsed"
        >
          <AppIcon name="chat" :size="18" />
        </button>

        <div class="chat__head-text">
          <div class="chat__title-row">
            <h1 class="chat__title im-truncate">{{ activeTitle }}</h1>
            <PresenceDot
              v-if="activePeer !== null"
              :status="peerPresence.status"
              :size="9"
              class="chat__presence"
            />
          </div>
          <!-- 副标题优先级：正在输入 > 单聊对方状态 > 原副标题（群人数/部门） -->
          <p v-if="activeTypingText !== ''" class="chat__subtitle chat__typing im-truncate">
            {{ activeTypingText }}
          </p>
          <p
            v-else-if="activePeer !== null"
            class="chat__subtitle chat__presence-text im-truncate"
            :title="presenceSummaryTitle(peerPresence)"
          >
            {{ presenceSummary(peerPresence) }}
          </p>
          <p v-else-if="activeSubtitle !== ''" class="chat__subtitle im-truncate">
            {{ activeSubtitle }}
          </p>
        </div>
        <div class="chat__head-actions">
          <!-- 音视频通话：单聊点一下发起语音/视频；群聊发起会议（桌面按钮、手机收进「更多」） -->
          <template v-if="!selectMode && activeConversation !== null">
            <template v-if="activeConversation.type === 'direct'">
              <button
                type="button"
                class="im-icon-btn"
                title="语音通话"
                aria-label="语音通话"
                @click="startDirectCall('voice')"
              >
                <AppIcon name="phone" :size="18" />
              </button>
              <button
                type="button"
                class="im-icon-btn"
                title="视频通话"
                aria-label="视频通话"
                @click="startDirectCall('video')"
              >
                <AppIcon name="video" :size="18" />
              </button>
            </template>
            <ElButton
              v-else-if="!mobile"
              text
              class="chat__group-btn"
              title="在群里发起会议"
              @click="openMeetingDialog"
            >
              <AppIcon name="video" :size="16" />
              <span class="chat__group-label">会议</span>
            </ElButton>
          </template>
          <!-- 桌面：多选 / 群信息各占一个按钮；手机收进「更多」菜单 -->
          <ElButton
            v-if="!selectMode && !mobile"
            text
            class="chat__group-btn"
            title="多选消息后转发或导出"
            @click="enterSelectMode"
          >
            <AppIcon name="check" :size="16" />
            <span class="chat__group-label">多选</span>
          </ElButton>
          <ElButton
            v-if="activeConversation?.type === 'group' && !mobile"
            text
            class="chat__group-btn"
            title="查看成员、改名或退群"
            @click="openGroupInfo"
          >
            <AppIcon name="group" :size="16" />
            <span class="chat__group-label">群信息</span>
          </ElButton>

          <div v-if="mobile" class="chat__more-wrap">
            <button
              type="button"
              class="im-icon-btn"
              title="更多"
              aria-label="更多"
              :aria-expanded="moreMenuOpen"
              @click.stop="moreMenuOpen = !moreMenuOpen"
            >
              <AppIcon name="more" :size="20" />
            </button>
            <div v-if="moreMenuOpen" class="chat__more-menu" @click.stop>
              <button
                v-if="!selectMode"
                type="button"
                class="chat__more-item"
                @click="moreMenuOpen = false; enterSelectMode()"
              >
                多选
              </button>
              <button
                v-if="activeConversation?.type === 'group' && !selectMode"
                type="button"
                class="chat__more-item"
                @click="moreMenuOpen = false; openMeetingDialog()"
              >
                发起会议
              </button>
              <button
                v-if="activeConversation?.type === 'group'"
                type="button"
                class="chat__more-item"
                @click="moreMenuOpen = false; openGroupInfo()"
              >
                群信息
              </button>
            </div>
          </div>
        </div>
      </header>

      <!-- 未选会话时也保留一条顶部边界，左右两栏的横线才对得齐 -->
      <header v-else class="chat__head chat__head--blank" aria-hidden="true"></header>

      <!-- 群公告条：默认最多 2 行，超长省略；点击展开。没有公告时整条不渲染。外层用普通容器，避免嵌套 button -->
      <div
        v-if="activeAnnouncement !== ''"
        class="announce-bar"
        :class="{ 'is-expanded': announcementExpanded }"
      >
        <button
          type="button"
          class="announce-bar__toggle"
          :aria-expanded="announcementExpanded"
          :title="announcementExpanded ? '点击收起群公告' : '点击展开群公告'"
          @click="announcementExpanded = !announcementExpanded"
        >
          <AppIcon name="inbox" :size="15" class="announce-bar__icon" />
          <span class="announce-bar__text">
            <span class="announce-bar__label">群公告</span>
            <span class="announce-bar__content" :class="{ 'is-clamped': !announcementExpanded }">
              {{ activeAnnouncement }}
            </span>
          </span>
          <AppIcon
            name="chevron-down"
            :size="14"
            class="announce-bar__chevron"
            :class="{ 'is-up': announcementExpanded }"
          />
        </button>
        <div class="announce-bar__actions">
          <button
            v-if="activeAnnouncementCurrent !== null && !activeAnnouncementCurrent.read"
            type="button"
            class="announce-bar__action announce-bar__action--primary"
            :disabled="announcementReadBusy"
            @click="confirmActiveAnnouncementRead"
          >
            {{ announcementReadBusy ? '确认中…' : '已读确认' }}
          </button>
          <span
            v-else-if="activeAnnouncementCurrent !== null"
            class="announce-bar__read"
            title="你已确认阅读当前公告"
          >
            <AppIcon name="check" :size="12" /> 已读
          </span>
          <button
            type="button"
            class="announce-bar__action"
            title="查看全部历史公告"
            @click="openGroupAnnouncements"
          >
            全部公告
          </button>
        </div>
      </div>

      <div v-if="chat.error !== ''" class="notice notice--danger" role="alert">
        <AppIcon name="warning" :size="15" />
        <span class="notice__text im-break">{{ chat.error }}</span>
        <button type="button" class="notice__action" @click="reload">重试</button>
      </div>

      <!-- 退避重连期间给个明确提示：消息不会丢，恢复后会自动补拉 -->
      <div v-if="chat.realtimeState === 'offline'" class="notice notice--warning">
        <AppIcon name="clock" :size="15" />
        <span class="notice__text">实时连接已断开，正在自动重连，期间消息可能延迟。</span>
      </div>

      <!-- 未读窗口条：未读超过一页时进入首条未读；回到最新后若仍有较早未读则给「回到未读起点」 -->
      <div
        v-if="chat.activeId !== null && chat.unreadMode !== 'normal'"
        class="unread-bar"
        role="status"
      >
        <span class="unread-bar__text im-num">还有 {{ chat.unreadRemaining }} 条未读</span>
        <div class="unread-bar__actions">
          <button
            v-if="chat.unreadMode === 'firstUnread'"
            type="button"
            class="unread-bar__btn unread-bar__btn--primary"
            @click="jumpToLatestUnread"
          >
            回到最新
          </button>
          <button
            v-else
            type="button"
            class="unread-bar__btn unread-bar__btn--primary"
            @click="jumpToFirstUnread"
          >
            回到未读起点
          </button>
        </div>
      </div>

      <div class="chat__body">
        <div ref="scroller" class="chat__scroll im-scroll" @scroll.passive="onScroll">
        <div v-if="chat.activeId === null" class="empty">
          <AppEmptyArt variant="chat" :size="116" class="empty__art" />
          <!-- 被移出群聊：会话已被移除，这里说明一句；否则是常规的「还没选会话」 -->
          <p class="empty__title">
            {{ chat.systemNotice !== '' ? chat.systemNotice : '还没有选择会话' }}
          </p>
          <p v-if="chat.systemNotice === ''" class="empty__text">
            从左侧列表选一个会话开始聊。<br />找不到人的话，去通讯录按姓名或工号搜索。
          </p>
        </div>

        <SkeletonList v-else-if="chat.loadingMessages" variant="message" :rows="6" />

        <div v-else-if="chat.messages.length === 0" class="empty">
          <AppEmptyArt variant="messages" :size="108" class="empty__art" />
          <p class="empty__title">还没有消息</p>
          <p class="empty__text">在下方输入框打个招呼。Enter 发送，Shift+Enter 换行。</p>
        </div>

        <div v-else class="chat__stream">
          <!-- 历史窗口有缺口：明确告诉用户还有多少条没加载，并给出往前翻的入口 -->
          <div v-if="chat.gapInfo.hasGap" class="chat__gap">
            <span class="chat__gap-text">{{ gapHint }}</span>
            <button type="button" class="chat__gap-action" @click="loadMore">
              {{ chat.loadingMore ? '加载中…' : '加载更多' }}
            </button>
          </div>

          <template v-for="row in displayRows" :key="row.key">
            <!-- 日期分隔：居中小标签 -->
            <p v-if="row.kind === 'day'" class="msg-day">
              <span>{{ row.label }}</span>
            </p>

            <!-- 系统消息（谁进群/退群/改名）：居中灰字，上下留白比日期分隔更明显 -->
            <p v-else-if="row.kind === 'system'" class="msg-system-note">
              <span>{{ row.text }}</span>
            </p>

            <!-- 新消息分隔：只在进入会话且确实有未读时出现一次 -->
            <p v-else-if="row.kind === 'divider'" class="msg-divider" data-msg-divider>
              <span>以下是新消息</span>
            </p>

            <!-- 撤回占位：居中系统小字，原文与附件都不再渲染 -->
            <p v-else-if="row.kind === 'revoked'" class="msg-system">
              <span>{{ row.text }}</span>
            </p>

            <div v-else class="msg-group" :class="{ 'is-mine': row.mine }">
              <div
                v-for="(item, index) in row.items"
                :key="item.message.id"
                class="msg-item"
                :class="{
                  'msg-item--head': index === 0,
                  'msg-item--highlight': highlightId === item.message.id,
                  'msg-item--select': selectMode,
                  'is-selected': selectMode && isSelected(item.message.id)
                }"
                :data-message-id="item.message.id"
                @contextmenu="openMessageMenu($event, item.message)"
                @pointerdown="onMessagePointerDown($event, item.message)"
                @pointerup="cancelMessageLongPress"
                @pointermove="onMessagePointerMove"
                @pointercancel="cancelMessageLongPress"
                @click="onMessageClick(item.message)"
              >
                <!-- 多选模式的勾选框：放在头像外侧，单聊/群聊都对齐 -->
                <span v-if="selectMode" class="msg-pick" aria-hidden="true">
                  <AppIcon v-if="isSelected(item.message.id)" name="check" :size="12" />
                </span>

                <!-- 只有组首带头像；组内其余消息留一块与头像等宽的空位，
                     否则气泡左边缘会往左跳，整组看起来参差不齐 -->
                <div class="msg-lead" aria-hidden="true">
                  <span
                    v-if="index === 0"
                    class="msg-avatar"
                    :style="row.avatarStyle"
                  >{{ row.avatar }}</span>
                </div>

                <div class="msg-content">
                  <!-- 头像/名字/时间只在组首出现一次；组内消息不再重复 -->
                  <p v-if="index === 0" class="msg-meta">
                    <span
                      v-if="!row.mine && isGroupChat && row.label !== ''"
                      class="msg-sender"
                    >
                      {{ row.label }}
                    </span>
                    <span v-if="row.time !== ''" class="msg-time im-num">{{ row.time }}</span>
                    <span v-if="item.edited !== null" class="msg__edited">{{ item.edited }}</span>
                  </p>

                  <!-- 图片/文件/语音走附件气泡；内容按 attachmentId 取，文本气泡只放文字 -->
                  <MessageAttachment
                    v-if="hasAttachment(item.message)"
                    :message="item.message"
                    :mine="item.mine"
                    :progress="chat.uploadProgressOf(item.message)"
                    @preview="openLightbox"
                    @preview-file="openFilePreview"
                    @cancel-upload="chat.cancelUpload"
                  />
                  <!-- 卡片消息（含合并转发的聊天记录）：标题 / 正文 / 字段表，全部走 {{ }} 转义。
                       结构不合法时组件内部降级为「[卡片消息]」；聊天记录点整卡本地展开全部快照。 -->
                  <CardMessage
                    v-else-if="item.message.type === 'card'"
                    :card="cardOf(item.message)"
                    :mine="item.mine"
                    :conversation-id="chat.activeId ?? ''"
                    :message-id="item.message.id"
                    :forward-from="item.message.content.forwardFrom"
                    @hint="showHint"
                    @click.stop="onCardClick(item.message)"
                  />
                  <!-- 文本气泡：顶部是来源 / 引用块（点击跳回原消息），下面是正文 -->
                  <!-- 正文用 {{ }} 插值：Vue 默认转义，绝不走 v-html -->
                  <p
                    v-else
                    class="msg-bubble im-break"
                    :class="[
                      item.mine ? 'msg-bubble--out' : 'msg-bubble--in',
                      { 'msg-bubble--mentioned': mentionsMe(item.message) }
                    ]"
                  >
                    <!-- 转发来源只显示名字：没有原消息 id，也就没有「跳回原消息」的入口 -->
                    <span v-if="item.message.content.forwardFrom" class="msg-forward">
                      来自「{{ item.message.content.forwardFrom.conversationName }}」的转发
                    </span>
                    <button
                      v-if="item.quote !== null && !item.quoteRevoked"
                      type="button"
                      class="msg-quote"
                      title="跳转到原消息"
                      @click.stop="jumpToQuote(item.message)"
                    >
                      <span class="msg-quote__name">{{ item.quote.senderName }}</span>
                      <span class="msg-quote__text im-truncate">{{ item.quote.preview }}</span>
                    </button>
                    <span v-else-if="item.quote !== null" class="msg-quote msg-quote--revoked">
                      <span class="msg-quote__text im-truncate">{{ REPLY_REVOKED_LABEL }}</span>
                    </span>
                    <template
                      v-for="(segment, segmentIndex) in textSegments(item.message)"
                      :key="segmentIndex"
                    >
                      <span v-if="segment.mention" class="msg-mention">{{ segment.text }}</span>
                      <template v-else>{{ segment.text }}</template>
                    </template>
                  </p>

                  <!-- 附件消息可以带一句说明，单独一行小字，不挤进图片/文件名里 -->
                  <p v-if="hasCaption(item.message)" class="msg-caption im-break">
                    <template
                      v-for="(segment, segmentIndex) in textSegments(item.message)"
                      :key="segmentIndex"
                    >
                      <span v-if="segment.mention" class="msg-mention">{{ segment.text }}</span>
                      <template v-else>{{ segment.text }}</template>
                    </template>
                  </p>

                  <!-- 组内后续消息不重复显示时间行，被编辑过仍在气泡下方标出 -->
                  <span
                    v-if="index > 0 && item.edited !== null"
                    class="msg__edited msg__edited--sub"
                  >{{ item.edited }}</span>

                  <!-- 表情回应聚合：只对未撤回且确有回应的消息显示；点击胶囊切换自己的回应 -->
                  <div
                    v-if="
                      item.message.revokedAt == null &&
                      (item.message.reactions?.length ?? 0) > 0
                    "
                    class="msg-reactions"
                    :class="{ 'msg-reactions--mine': item.mine }"
                  >
                    <button
                      v-for="reaction in item.message.reactions"
                      :key="reaction.emoji"
                      type="button"
                      class="msg-reaction"
                      :class="{ 'is-mine': reaction.userIds.includes(currentUserId) }"
                      :title="reactionTitle(reaction.emoji, reaction.userIds)"
                      :aria-label="reactionTitle(reaction.emoji, reaction.userIds)"
                      :aria-pressed="reaction.userIds.includes(currentUserId)"
                      @click.stop="chat.toggleReaction(item.message.id, reaction.emoji)"
                    >
                      <span class="msg-reaction__emoji">{{ reaction.emoji }}</span>
                      <span class="msg-reaction__count im-num">{{ reaction.userIds.length }}</span>
                    </button>
                  </div>

                  <!-- 发送状态：极小的一枚点/一行字，绝对定位在气泡外侧，不参与行高 -->
                  <span
                    v-if="item.message.status === 'pending'"
                    class="msg-state msg-state--pending"
                    title="发送中…"
                  >
                    <span class="msg-state__dot" aria-hidden="true" />
                  </span>
                  <button
                    v-else-if="item.message.status === 'failed'"
                    type="button"
                    class="msg-state msg-state--failed"
                    title="发送失败 · 点击重试"
                    aria-label="发送失败，点击重试"
                    @click="chat.retry(item.message)"
                  >
                    <span class="msg-state__dot" aria-hidden="true" />
                    <span class="msg-state__text">发送失败 · 点击重试</span>
                  </button>

                  <!-- 已读回执：单聊只在「我发的最后一条」下方出现；群聊是我发的每条都给聚合人数。
                       文案由 readReceipts 批量算好，这里只做一次 id 查表。 -->
                  <p
                    v-if="readReceipts.has(item.message.id)"
                    class="msg-receipt"
                    :class="{ 'is-read': readReceipts.get(item.message.id) !== '未读' }"
                  >
                    {{ readReceipts.get(item.message.id) }}
                  </p>

                  <!-- 悬停操作：右侧（自己的消息在左侧）浮出，不在气泡里常驻按钮。
                       发送中/失败时让位给状态提示，避免两枚控件抢同一个位置 -->
                  <div
                    v-if="
                      (item.message.status === undefined || item.message.status === 'sent') &&
                      !selectMode
                    "
                    class="msg-actions"
                    :class="item.mine ? 'msg-actions--out' : 'msg-actions--in'"
                  >
                    <span
                      v-if="copyState !== null && copyState.id === item.message.id"
                      class="msg-actions__toast"
                    >{{ copyState.text }}</span>
                    <!-- 收藏：已收藏显示实心星；撤回的消息不给入口（服务端也不接受） -->
                    <button
                      v-if="item.message.revokedAt == null"
                      type="button"
                      class="msg-action"
                      :class="{ 'msg-action--active': chat.isFavorited(item.message.id) }"
                      :title="
                        chat.isFavorited(item.message.id) ? '取消收藏' : '收藏这条消息'
                      "
                      :aria-label="
                        chat.isFavorited(item.message.id) ? '取消收藏' : '收藏这条消息'
                      "
                      :aria-pressed="chat.isFavorited(item.message.id)"
                      @click.stop="toggleFavorite(item.message)"
                    >
                      <AppIcon
                        :name="chat.isFavorited(item.message.id) ? 'star-filled' : 'star'"
                        :size="14"
                      />
                    </button>
                    <button
                      v-if="canForwardMessage(item.message)"
                      type="button"
                      class="msg-action"
                      title="转发这条消息"
                      aria-label="转发这条消息"
                      @click.stop="startForward(item.message)"
                    >
                      <AppIcon name="forward" :size="14" />
                    </button>
                    <!-- 已撤回 / 发送中 / 附件元数据缺失等消息：入口禁用并把原因写进 title -->
                    <button
                      v-else
                      type="button"
                      class="msg-action msg-action--disabled"
                      :title="forwardDisabledReason(item.message)"
                      :aria-label="`转发不可用：${forwardDisabledReason(item.message)}`"
                      aria-disabled="true"
                      @click.stop="startForward(item.message)"
                    >
                      <AppIcon name="forward" :size="14" />
                    </button>
                    <button
                      v-if="canQuote(item.message)"
                      type="button"
                      class="msg-action"
                      title="引用这条消息回复"
                      aria-label="引用这条消息回复"
                      @click.stop="startReply(item.message)"
                    >
                      <AppIcon name="reply" :size="14" />
                    </button>
                    <button
                      v-if="isEditableMessage(item.message)"
                      type="button"
                      class="msg-action"
                      title="编辑这条消息"
                      aria-label="编辑这条消息"
                      @click.stop="startEdit(item.message)"
                    >
                      <AppIcon name="edit" :size="14" />
                    </button>
                    <button
                      v-if="canCopy(item.message)"
                      type="button"
                      class="msg-action"
                      title="复制这条消息"
                      aria-label="复制这条消息"
                      @click.stop="copyMessage(item.message)"
                    >
                      <AppIcon name="copy" :size="14" />
                    </button>
                    <button
                      v-if="item.message.revokedAt == null"
                      type="button"
                      class="msg-action"
                      title="添加表情回应"
                      aria-label="添加表情回应"
                      @click.stop="openReactionPicker(item.message, $event)"
                    >
                      <AppIcon name="smile" :size="14" />
                    </button>
                    <button
                      v-if="isRecallable(item.message)"
                      type="button"
                      class="msg-action"
                      title="撤回这条消息"
                      aria-label="撤回这条消息"
                      @click.stop="chat.recall(item.message.id)"
                    >
                      <AppIcon name="undo" :size="14" />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </template>

          <!-- 首条未读模式：当前窗口还没覆盖到最后一条时，在列表底部给「加载后续未读」 -->
          <div v-if="hasNewerUnread" class="chat__gap chat__unread-more">
            <span class="chat__gap-text">后面还有未加载的未读消息</span>
            <button
              type="button"
              class="chat__gap-action"
              :disabled="loadingNewerUnread"
              @click="loadNewerUnread"
            >
              {{ loadingNewerUnread ? '加载中…' : '加载后续未读' }}
            </button>
          </div>
        </div>
      </div>

      <!-- 回到最新：向上翻历史时出现；有新消息进来时带上条数 -->
        <button
          v-if="chat.activeId !== null && !atBottom"
          type="button"
          class="chat__jump"
          :title="unseenCount > 0 ? `${unseenCount} 条新消息，回到最新` : '回到最新'"
          @click="jumpToLatest"
        >
          <AppIcon name="chevron-down" :size="16" />
          <span>{{ unseenCount > 0 ? `${unseenCount} 条新消息` : '回到最新' }}</span>
        </button>
      </div>
      <!-- 引用跳转失败等轻提示：几秒后自动消失，不占一行常驻空间 -->
      <div v-if="replyHint !== ''" class="chat__hint" role="status">{{ replyHint }}</div>

      <!-- 拖拽整块聊天区时的高亮提示：松手直接走上传 -->
      <div v-if="dragging" class="chat__drop" aria-hidden="true">
        <span class="chat__drop-inner">
          <AppIcon name="image" :size="24" />
          <span class="chat__drop-title">松开以发送</span>
          <span class="chat__drop-text">图片直接发，其它文件按文件发送</span>
        </span>
      </div>

      <footer v-if="chat.activeId !== null" class="composer">
        <div class="composer__panel">
          <!-- 多选工具条：2 条以上可合并转发（快照上限 20 条），任意条数可导出 Markdown（上限 200 条） -->
          <div v-if="selectMode" class="select-bar">
            <span class="select-bar__text im-num">
              已选 {{ selectedIds.length }} 条
            </span>
            <div class="select-bar__actions">
              <ElButton
                size="small"
                type="primary"
                :disabled="
                  selectedIds.length < 2 || selectedIds.length > FORWARD_RECORD_LIMIT
                "
                :title="
                  selectedIds.length > FORWARD_RECORD_LIMIT
                    ? `合并转发最多 ${FORWARD_RECORD_LIMIT} 条，请减少选择或改用导出`
                    : '把选中的消息合并成一条聊天记录转发'
                "
                @click="startMergedForward"
              >
                合并转发
              </ElButton>
              <ElButton
                size="small"
                :disabled="selectedIds.length === 0"
                title="导出为 Markdown 文档"
                @click="exportSelection"
              >
                导出
              </ElButton>
              <ElButton size="small" text @click="exitSelectMode">取消</ElButton>
            </div>
          </div>

          <!-- 编辑条：与引用条互斥；显示正在编辑的原消息预览，保存/取消都回到输入框 -->
          <div v-if="editing !== null" class="reply-bar edit-bar">
            <div class="reply-bar__body">
              <span class="reply-bar__name">正在编辑消息：</span>
              <span class="reply-bar__text im-truncate">{{ editingPreview }}</span>
            </div>
            <div class="edit-bar__actions">
              <button
                type="button"
                class="edit-bar__btn edit-bar__btn--primary"
                title="保存修改（Enter）"
                @click="saveEdit"
              >
                保存
              </button>
              <button
                type="button"
                class="edit-bar__btn"
                title="取消编辑（Esc）"
                @click="cancelEdit"
              >
                取消
              </button>
            </div>
          </div>

          <!-- 引用条：贴输入框上方一条，右侧关闭按钮；发送成功 / Esc / 关闭 / 切会话都会清掉 -->
          <div v-if="chat.activeReply !== null && editing === null" class="reply-bar">
            <div class="reply-bar__body">
              <span class="reply-bar__name">回复 {{ chat.activeReply.senderName }}：</span>
              <span class="reply-bar__text im-truncate">{{ chat.activeReply.preview }}</span>
            </div>
            <button
              type="button"
              class="reply-bar__close"
              title="取消引用"
              aria-label="取消引用"
              @click="cancelReply"
            >
              <AppIcon name="close" :size="12" />
            </button>
          </div>

          <!-- @ 选择器：定位在输入框上方，键盘上下 + 回车确认 + Esc 关闭 -->
          <div
            v-if="mentionPicker !== null"
            class="mention-picker"
            role="listbox"
            aria-label="选择要提醒的成员"
          >
            <p class="mention-picker__head">选择要提醒的成员</p>
            <ul class="mention-picker__list">
              <li v-for="(member, index) in mentionPicker.items" :key="member.id">
                <button
                  type="button"
                  class="mention-picker__item"
                  :class="{ 'is-active': index === mentionPicker.index }"
                  role="option"
                  :aria-selected="index === mentionPicker.index"
                  @mousedown.prevent="chooseMention(member)"
                  @mouseenter="mentionPicker.index = index"
                >
                  <span class="mention-picker__name im-truncate">{{ member.name }}</span>
                  <span class="mention-picker__meta im-truncate">{{ memberMeta(member) }}</span>
                </button>
              </li>
            </ul>
          </div>

          <!-- 粘贴预览：先确认再发，避免截错图直接发到群里；编辑态不展示也不处理 -->
          <div v-if="pendingPastes.length > 0 && editing === null" class="composer__pastes">
            <div v-for="item in pendingPastes" :key="item.id" class="paste">
              <img v-if="item.url !== ''" :src="item.url" alt="" class="paste__img" />
              <span v-else class="paste__file">
                <AppIcon name="file" :size="16" />
                <span class="paste__name im-truncate">{{ item.label }}</span>
              </span>
              <button
                type="button"
                class="paste__remove"
                title="移除"
                aria-label="移除这条待发送内容"
                @click="removePaste(item.id)"
              >
                <AppIcon name="close" :size="12" />
              </button>
            </div>
            <span class="composer__paste-hint">确认后随消息发出</span>
          </div>

          <EmojiPicker
            v-if="composerEmojiOpen"
            class="composer__emoji-picker"
            title="插入表情"
            @select="insertComposerEmoji"
            @close="composerEmojiOpen = false"
          />

          <ElInput
            ref="composerRef"
            v-model="draft"
            class="composer__input"
            type="textarea"
            :autosize="{ minRows: 1, maxRows: 5 }"
            resize="none"
            :maxlength="MAX_TEXT_LENGTH"
            :placeholder="editing !== null ? '编辑消息' : '输入消息'"
            @input="onDraftInput"
            @keydown="onComposerKeydown"
            @keydown.enter="onEnter"
            @paste="onPaste"
          />

          <div class="composer__bar">
            <div class="composer__tools">
              <!-- 编辑态只允许改文字：图片/文件/语音/表情入口整体收起，避免附件混入编辑 -->
              <template v-if="editing === null">
                <!-- 真正的 file input 藏起来，按钮只是触发选择框 -->
                <input
                  ref="imageInput"
                  type="file"
                  accept="image/*"
                  class="composer__file"
                  @change="onImagePicked"
                />
                <input
                  ref="fileInput"
                  type="file"
                  class="composer__file"
                  @change="onFilePicked"
                />
                <button
                  type="button"
                  class="im-icon-btn"
                  title="发送图片（也可以直接粘贴或拖进来）"
                  aria-label="发送图片"
                  @click="pickImage"
                >
                  <AppIcon name="image" />
                </button>
                <button
                  type="button"
                  class="im-icon-btn"
                  title="发送文件"
                  aria-label="发送文件"
                  @click="pickFile"
                >
                  <AppIcon name="file" />
                </button>
                <VoiceRecorder @recorded="onVoiceRecorded" />
                <button
                  type="button"
                  class="im-icon-btn"
                  :class="{ 'is-active': composerEmojiOpen }"
                  title="插入表情"
                  aria-label="插入表情"
                  :aria-expanded="composerEmojiOpen"
                  @click.stop="openComposerEmoji"
                >
                  <AppIcon name="smile" />
                </button>
              </template>
              <span v-else class="composer__editing-tip">编辑中仅可修改文字</span>
            </div>

            <div class="composer__actions">
              <span class="composer__count im-num">
                {{ draft.length }} / {{ MAX_TEXT_LENGTH }}
              </span>
              <ElButton
                type="primary"
                class="composer__send"
                :disabled="!canSend"
                @click="submit"
              >
                {{ editing !== null ? '保存' : '发送' }}
              </ElButton>
            </div>
          </div>
        </div>

        <p class="composer__hint">
          {{
            editing !== null
              ? 'Enter 保存 · Esc 取消编辑'
              : 'Enter 发送 · Shift+Enter 换行 · 截图可直接粘贴 · @ 提醒成员'
          }}
        </p>
      </footer>
    </section>
  </main>

  <!-- 消息表情回应浮层：与输入框选择器共用 EmojiPicker，点击外部/选择后关闭 -->
  <Teleport to="body">
    <div
      v-if="reactionPicker !== null"
      class="reaction-popover"
      :style="{ left: `${reactionPicker.x}px`, top: `${reactionPicker.y}px` }"
    >
      <EmojiPicker title="表情回应" @select="chooseReaction" @close="reactionPicker = null" />
    </div>
  </Teleport>

  <!-- 文件在线预览：PDF/文本/视频/音频/图片（仅安全类型），下载按钮保留 -->
  <FilePreviewDialog
    v-if="filePreview !== null"
    :attachment="filePreview"
    @close="filePreview = null"
  />

  <!-- 图片放大：点遮罩/关闭按钮或按 ESC 关掉，不引入新依赖 -->
  <Teleport to="body">
    <div
      v-if="lightboxSrc !== null"
      class="lightbox"
      role="dialog"
      aria-modal="true"
      aria-label="图片预览"
      @click="closeLightbox"
    >
      <img :src="lightboxSrc" alt="图片预览" class="lightbox__img" @click.stop />
      <button type="button" class="lightbox__close" title="关闭图片预览" aria-label="关闭图片预览" @click="closeLightbox">
        <AppIcon name="close" :size="18" />
        <span>关闭</span>
      </button>
    </div>
  </Teleport>

  <!-- 消息菜单：桌面右键只给「撤回」；触屏长按弹出完整操作（回复/转发/收藏/复制/撤回） -->
  <Teleport to="body">
    <div
      v-if="messageMenu !== null"
      class="menu-mask"
      :class="{ 'is-sheet': messageMenu.source === 'longpress' && mobile }"
      @click="closeMessageMenu"
      @contextmenu.prevent="closeMessageMenu"
    >
      <div
        class="menu"
        :class="{ 'menu--sheet': messageMenu.source === 'longpress' && mobile }"
        :style="
          messageMenu.source === 'context'
            ? { left: `${messageMenu.x}px`, top: `${messageMenu.y}px` }
            : undefined
        "
        @click.stop
      >
        <template v-if="messageMenu.source === 'longpress'">
          <div v-if="messageMenu.message.revokedAt == null" class="menu__reactions" aria-label="快捷表情回应">
            <button
              v-for="emoji in EMOJI_QUICK_REACTIONS"
              :key="emoji"
              type="button"
              class="menu__reaction-btn"
              :title="`回应 ${emoji}`"
              :aria-label="`回应 ${emoji}`"
              @click="reactFromMenu(emoji)"
            >
              {{ emoji }}
            </button>
          </div>
          <button
            v-if="canQuote(messageMenu.message)"
            type="button"
            class="menu__item"
            @click="runMessageMenuAction(startReply)"
          >
            回复
          </button>
          <button
            v-if="isEditableMessage(messageMenu.message)"
            type="button"
            class="menu__item"
            @click="runMessageMenuAction(startEdit)"
          >
            编辑
          </button>
          <button
            v-if="canForwardMessage(messageMenu.message)"
            type="button"
            class="menu__item"
            @click="runMessageMenuAction(startForward)"
          >
            转发
          </button>
          <button
            v-if="messageMenu.message.revokedAt == null"
            type="button"
            class="menu__item"
            @click="runMessageMenuAction(favoriteFromMenu)"
          >
            {{ chat.isFavorited(messageMenu.message.id) ? '取消收藏' : '收藏' }}
          </button>
          <button
            v-if="canCopy(messageMenu.message)"
            type="button"
            class="menu__item"
            @click="runMessageMenuAction(copyFromMenu)"
          >
            复制
          </button>
          <button
            v-if="isRecallable(messageMenu.message)"
            type="button"
            class="menu__item menu__item--danger"
            @click="recallFromMenu"
          >
            撤回
          </button>
        </template>
        <button v-else type="button" class="menu__item" @click="recallFromMenu">撤回</button>
      </div>
    </div>
  </Teleport>

  <!-- 转发目标选择：单条转发与合并转发共用；只选会话，消息内容由调用方生成快照 -->
  <ForwardDialog
    v-if="forwardTarget !== null || mergingForward"
    :mode="forwardTarget !== null ? 'single' : 'merged'"
    :record-count="selectedMessages.length"
    :conversations="chat.conversations"
    @close="closeForwardDialog"
    @confirm="confirmForward"
  />

  <!-- 聊天记录展开：全部内容来自消息里的 card.fields 快照，本地渲染，不再请求服务端 -->
  <Teleport to="body">
    <div
      v-if="recordViewer !== null"
      class="record"
      role="dialog"
      aria-modal="true"
      :aria-label="recordViewer.title"
      @click.self="closeRecordViewer"
    >
      <div class="record__panel">
        <header class="record__head">
          <div class="record__head-text">
            <h2 class="record__title im-break" :title="recordViewer.title">{{ recordViewer.title }}</h2>
            <p class="record__meta im-num">共 {{ recordViewer.fields.length }} 条</p>
          </div>
          <button
            type="button"
            class="im-icon-btn"
            title="关闭"
            aria-label="关闭"
            @click="closeRecordViewer"
          >
            <AppIcon name="close" :size="18" />
          </button>
        </header>

        <div class="record__body im-scroll">
          <p v-if="recordViewer.text !== ''" class="record__text im-break">
            {{ recordViewer.text }}
          </p>
          <ul v-if="recordViewer.fields.length > 0" class="record__list">
            <li
              v-for="(field, index) in recordViewer.fields"
              :key="index"
              class="record__item"
            >
              <span class="record__label im-truncate" :title="field.label">{{ field.label }}</span>
              <span class="record__value im-break">{{ field.value }}</span>
            </li>
          </ul>
          <div v-if="recordViewer.actions.length > 0" class="record__actions">
            <button
              v-for="(action, index) in recordViewer.actions"
              :key="index"
              type="button"
              class="record__action"
              disabled
              title="下一阶段支持"
            >{{ action.label }}</button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>

  <!-- 建群 / 群信息：两个模式共用一个弹窗组件，成员选择复用通讯录列表 -->
  <GroupDialog
    v-if="groupDialog !== null"
    :mode="groupDialog.mode"
    :conversation-id="groupDialog.mode === 'info' ? groupDialog.conversationId : null"
    :initial-tab="groupDialog.mode === 'info' ? groupDialog.tab : undefined"
    @close="closeGroupDialog"
    @created="onGroupCreated"
    @left="onGroupLeft"
  />

  <!-- 发起会议：填主题并可选通知群聊 -->
  <MeetingDialog
    v-if="meetingDialogOpen"
    :default-title="meetingDefaultTitle"
    :default-conversation-id="meetingDefaultConversationId"
    @close="meetingDialogOpen = false"
  />
</template>

<style scoped>
.chat {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
}

/* 左侧栏：会话列表 + 绝对定位的搜索浮层；宽度由 ConversationList 自己固定 */
.chat__side {
  position: relative;
  display: flex;
  flex: none;
}

.chat__main {
  position: relative;
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  background: var(--im-bg-app);
}

/* --- 顶部栏 --- */
.chat__head {
  display: flex;
  height: var(--im-header-height);
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-4);
  padding: 0 12px 0 16px;
  border-bottom: 1px solid var(--im-border);
  background: var(--im-bg-surface);
  z-index: var(--im-z-header);
}

.chat__head-text {
  display: flex;
  min-width: 0;
  align-items: baseline;
  gap: var(--im-space-3);
}

/* 标题行：姓名与单聊状态点作为一组，状态点随姓名垂直居中 */
.chat__title-row {
  display: flex;
  min-width: 0;
  flex: 0 1 auto;
  align-items: center;
  gap: 6px;
}

.chat__presence {
  flex: none;
}

.chat__title {
  min-width: 0;
  font-size: var(--im-font-16);
  font-weight: var(--im-weight-semibold);
  line-height: var(--im-leading-16);
}

.chat__subtitle {
  flex: none;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

/* 自定义状态最多 60 字：允许收缩并省略，避免把标题与操作区挤出屏幕。
   放在 .chat__subtitle 之后并提高特异性，确保覆盖其 flex: none。 */
.chat__subtitle.chat__presence-text {
  min-width: 0;
  flex: 0 1 auto;
}

/* 正在输入：用强调色与常规人数/部门副标题区分，不占额外行高 */
.chat__typing {
  color: var(--im-accent);
}

.chat__group-btn {
  flex: none;
  height: 30px;
  gap: 5px;
  padding: 0 8px;
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
}

/* 顶部右侧的按钮组：多选 + 群信息，保持同一条基线 */
.chat__head-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 2px;
}

.chat__group-btn:hover {
  color: var(--im-accent);
  background: var(--im-accent-soft);
}

.chat__group-label {
  font-size: var(--im-font-13);
}

/* --- 群公告条 --- */
.announce-bar {
  display: flex;
  width: 100%;
  flex: none;
  align-items: flex-start;
  gap: var(--im-space-3);
  padding: 4px 12px 4px 8px;
  border-bottom: 1px solid var(--im-warning-border);
  background: var(--im-warning-soft);
  color: var(--im-warning);
  font-size: var(--im-font-12);
  line-height: 18px;
  text-align: left;
}

.announce-bar__toggle {
  display: flex;
  min-width: 0;
  flex: 1;
  align-items: flex-start;
  gap: var(--im-space-3);
  padding: 3px 4px;
  color: inherit;
  line-height: inherit;
  text-align: left;
}

.announce-bar__toggle:hover {
  filter: brightness(0.96);
}

.announce-bar__icon {
  flex: none;
  margin-top: 2px;
}

.announce-bar__text {
  display: flex;
  min-width: 0;
  flex: 1;
  align-items: baseline;
  gap: var(--im-space-3);
}

.announce-bar__label {
  flex: none;
  font-weight: var(--im-weight-medium);
}

.announce-bar__content {
  min-width: 0;
  flex: 1;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* 折叠态：最多 2 行，超出省略 */
.announce-bar__content.is-clamped {
  display: -webkit-box;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.announce-bar__chevron {
  flex: none;
  margin-top: 2px;
  transition: transform 0.15s ease;
}

.announce-bar__chevron.is-up {
  transform: rotate(180deg);
}

.announce-bar__actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--im-space-2);
  margin-top: 1px;
}

.announce-bar__action {
  display: inline-flex;
  min-height: 26px;
  align-items: center;
  justify-content: center;
  padding: 0 8px;
  border: 1px solid var(--im-warning-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  color: var(--im-warning);
  font-size: var(--im-font-12);
  line-height: 1;
  white-space: nowrap;
}

.announce-bar__action:hover:not(:disabled) {
  border-color: var(--im-warning);
  background: var(--im-warning-soft);
}

.announce-bar__action--primary {
  border-color: var(--im-warning);
  background: var(--im-warning);
  color: #ffffff;
  font-weight: var(--im-weight-medium);
}

.announce-bar__action--primary:hover:not(:disabled) {
  background: var(--im-warning);
  filter: brightness(0.94);
}

.announce-bar__action:disabled {
  cursor: progress;
  opacity: 0.7;
}

.announce-bar__read {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 2px;
  padding: 0 4px;
  font-weight: var(--im-weight-medium);
  white-space: nowrap;
}

/* 手机：操作按钮换到第二行，按钮触控高度 ≥44px，避免挤占公告正文 */
@media (max-width: 767px) {
  .announce-bar {
    flex-wrap: wrap;
    padding: 4px 12px 6px;
  }

  .announce-bar__toggle {
    flex-basis: 100%;
  }

  .announce-bar__actions {
    width: 100%;
    justify-content: flex-end;
    margin-top: 0;
  }

  .announce-bar__action {
    min-height: 44px;
    padding: 0 12px;
  }
}

/* --- 未读窗口条：公告条下方、消息区上方 --- */
.unread-bar {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-3);
  padding: 6px 16px;
  border-bottom: 1px solid var(--im-accent-border);
  background: var(--im-accent-soft);
  color: var(--im-accent);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.unread-bar__text {
  min-width: 0;
  flex: 1;
  font-weight: var(--im-weight-medium);
}

.unread-bar__actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--im-space-2);
}

.unread-bar__btn {
  flex: none;
  min-height: 26px;
  padding: 0 10px;
  border: 1px solid var(--im-accent-border);
  border-radius: var(--im-radius-full);
  background: var(--im-bg-surface);
  color: var(--im-accent);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-medium);
  transition:
    background-color var(--im-duration) var(--im-ease),
    border-color var(--im-duration) var(--im-ease);
}

.unread-bar__btn:hover {
  border-color: var(--im-accent);
  background: var(--im-accent-soft-hover);
}

.unread-bar__btn--primary {
  border-color: var(--im-accent);
  background: var(--im-accent);
  color: #ffffff;
}

.unread-bar__btn--primary:hover {
  border-color: var(--im-accent-hover);
  background: var(--im-accent-hover);
}

.unread-bar__btn:active {
  transform: translateY(1px);
}

/* --- 内联提示条 --- */
.notice {
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--im-space-3);
  padding: 7px 16px;
  border-bottom: 1px solid transparent;
  font-size: var(--im-font-13);
  line-height: var(--im-leading-13);
}

.notice--danger {
  border-bottom-color: var(--im-danger-border);
  background: var(--im-danger-soft);
  color: var(--im-danger);
}

.notice--warning {
  border-bottom-color: var(--im-warning-border);
  background: var(--im-warning-soft);
  color: var(--im-warning);
}

.notice__text {
  min-width: 0;
  flex: 1;
}

.notice__action {
  flex: none;
  padding: 1px 8px;
  border: 1px solid currentColor;
  border-radius: var(--im-radius-sm);
  font-size: var(--im-font-12);
  line-height: 18px;
  transition:
    background-color var(--im-duration) var(--im-ease),
    opacity var(--im-duration) var(--im-ease);
}

.notice__action:hover {
  background: var(--im-wash-strong);
}

.notice__action:active {
  transform: translateY(1px);
}

/* --- 消息滚动区 --- */
.chat__body {
  position: relative;
  display: flex;
  min-height: 0;
  flex: 1;
}

.chat__scroll {
  min-height: 0;
  flex: 1;
  padding: 14px 20px 16px;
}

.chat__stream {
  display: flex;
  max-width: 920px;
  margin: 0 auto;
  flex-direction: column;
}

.chat__gap {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--im-space-3);
  margin-bottom: var(--im-space-4);
  padding: 5px 12px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
}

.chat__gap-action {
  color: var(--im-accent);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-medium);
}

.chat__gap-action:hover {
  text-decoration: underline;
}

.chat__gap-action:disabled {
  cursor: wait;
  opacity: 0.6;
  text-decoration: none;
}

.chat__unread-more {
  margin-top: var(--im-space-4);
  margin-bottom: 0;
}

/* --- 日期分隔 / 新消息分隔 / 系统提示 --- */
.msg-day {
  display: flex;
  justify-content: center;
  margin: 10px 0;
}

.msg-day > span,
.msg-system > span {
  padding: 2px 8px;
  border-radius: var(--im-radius-sm);
  background: var(--im-gray-100);
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.msg-system {
  display: flex;
  justify-content: center;
  margin: 8px 0;
}

/* 系统消息：没有背景块与边框，靠更大的上下留白与日期分隔区分开，
   文字本身是灰色小字，不抢气泡的视觉焦点 */
.msg-system-note {
  display: flex;
  justify-content: center;
  padding: 0 32px;
  margin: 20px 0;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 18px;
  text-align: center;
  word-break: break-word;
}

/* 新消息分隔：一条细线 + 一行小字，比日期标签更轻，不抢气泡 */
.msg-divider {
  display: flex;
  align-items: center;
  gap: var(--im-space-3);
  margin: 14px 0 4px;
  color: var(--im-accent);
  font-size: var(--im-font-12);
  line-height: 16px;
}

.msg-divider::before,
.msg-divider::after {
  content: "";
  height: 1px;
  flex: 1;
  background: var(--im-accent-border);
}

.msg-divider > span {
  flex: none;
}

/* --- 消息分组 --- */
.msg-group {
  display: flex;
  flex-direction: column;
  margin-top: 10px;
}

.msg-group:first-child {
  margin-top: 0;
}

/* 一行 = 头像列 + 内容列；自己的消息整行反向，头像落到右侧 */
.msg-item {
  position: relative;
  display: flex;
  min-width: 0;
  gap: var(--im-space-2);
}

.msg-group.is-mine .msg-item {
  flex-direction: row-reverse;
}

/* 组内消息紧凑排列：4–6px，不再被时间戳行撑开 */
.msg-item + .msg-item {
  margin-top: 5px;
}

.msg-lead {
  width: 34px;
  flex: none;
}

/* 组首的 meta 行（名字/时间）高 19px，头像跟着气泡一起下沉，不被 meta 顶到上面 */
.msg-item--head .msg-lead {
  padding-top: 20px;
}

.msg-avatar {
  display: grid;
  width: 34px;
  height: 34px;
  place-items: center;
  border-radius: 9px;
  background: var(--im-bg-avatar);
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-semibold);
  user-select: none;
}

.msg-content {
  position: relative;
  display: flex;
  /* 气泡最宽占消息区 62%，再长也换行：一行 90+ 字的速度没人读得下去 */
  max-width: min(560px, 62%);
  min-width: 0;
  flex-direction: column;
  align-items: flex-start;
}

.msg-group.is-mine .msg-content {
  align-items: flex-end;
}

.msg-meta {
  display: flex;
  align-items: baseline;
  gap: var(--im-space-2);
  margin-bottom: 3px;
  padding: 0 2px;
  line-height: 16px;
}

.msg-sender {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
}

.msg-time {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

/* 「已编辑」：紧跟时间的一枚灰字标签，不抢发送者与时间的层级 */
.msg__edited {
  flex: none;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  line-height: 16px;
}

/* 组内后续消息没有时间行，标签落在气泡下方 */
.msg__edited--sub {
  margin-top: 2px;
  padding: 0 2px;
  line-height: 14px;
}

.msg-bubble {
  max-width: 100%;
  padding: 9px 12px;
  border-radius: var(--im-radius-md);
  color: var(--im-text);
  font-size: var(--im-font-14);
  line-height: 1.6;
  white-space: pre-wrap;
}

.msg-bubble--in {
  border: 1px solid var(--im-border-weak);
  background: var(--im-bg-bubble-in);
}

.msg-bubble--out {
  border: 1px solid var(--im-accent);
  background: var(--im-accent);
  color: #ffffff;
}

/* 自己被 @ 的消息：左侧一条竖线，扫一眼就能在长列表里定位 */
.msg-bubble--mentioned {
  border-left: 3px solid var(--im-accent);
}

.msg-group.is-mine .msg-bubble--mentioned {
  border-left-color: rgba(255, 255, 255, 0.72);
}

/* 正文里的 @姓名：强调色 + 稍加字重，保持可读性 */
.msg-mention {
  color: var(--im-accent);
  font-weight: var(--im-weight-semibold);
}

.msg-group.is-mine .msg-mention {
  color: #ffffff;
  text-decoration: underline;
  text-decoration-color: rgba(255, 255, 255, 0.5);
  text-underline-offset: 3px;
}

/* --- 引用块：气泡内顶部一条 2px 竖线 + 灰底小字，整块可点 --- */
.msg-quote {
  display: flex;
  max-width: 100%;
  align-items: baseline;
  gap: 4px;
  margin: -2px 0 7px;
  padding: 5px 9px;
  border-left: 3px solid var(--im-accent-border);
  border-radius: 4px 10px 10px 4px;
  background: rgba(238, 243, 251, 0.85);
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-regular);
  line-height: var(--im-leading-12);
  text-align: left;
  white-space: normal;
  transition: background-color var(--im-duration) var(--im-ease);
}

.msg-group.is-mine .msg-quote {
  border-left-color: rgba(255, 255, 255, 0.65);
  background: rgba(255, 255, 255, 0.16);
  color: rgba(255, 255, 255, 0.82);
}

.msg-group.is-mine .msg-quote__name {
  color: #ffffff;
}

button.msg-quote {
  cursor: pointer;
}

button.msg-quote:hover {
  background: var(--im-gray-100);
}

button.msg-quote:focus-visible {
  outline: 2px solid var(--im-accent);
  outline-offset: 1px;
}

.msg-quote__name {
  flex: none;
  color: var(--im-accent);
  font-weight: var(--im-weight-medium);
}

.msg-quote__text {
  min-width: 0;
}

/* 原消息已撤回：灰字、不可点，不再提供跳转 */
.msg-quote--revoked {
  color: var(--im-text-quaternary);
}

/* 点击引用后的一次性高亮：1.2s 由浅色淡回原样，不在列表里长期染色 */
@keyframes im-highlight-flash {
  0% {
    background-color: var(--im-accent-soft);
    box-shadow: 0 0 0 2px var(--im-accent-border);
  }
}

.msg-item--highlight .msg-bubble,
.msg-item--highlight :deep(.att),
.msg-item--highlight :deep(.att-image) {
  animation: im-highlight-flash 1.2s var(--im-ease);
}

.msg-caption {
  max-width: 100%;
  margin-top: 4px;
  padding: 0 2px;
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
  line-height: var(--im-leading-12);
}

/* --- 已读回执：气泡下方一行小字，只在「我发的最后一条」出现 --- */
.msg-receipt {
  margin-top: 3px;
  padding: 0 2px;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  line-height: 14px;
  user-select: none;
}

/* 已读用强调色，和「未读」的灰字一眼能分开；群聊的「N 人已读」同理 */
.msg-receipt.is-read {
  color: var(--im-accent);
}

/* --- 消息表情回应聚合 --- */
.msg-reactions {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 4px;
}

.msg-reactions--mine {
  justify-content: flex-end;
}

.msg-reaction {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--im-border);
  border-radius: 999px;
  background: var(--im-bg-surface);
  color: var(--im-text-secondary);
  font-size: 12px;
  line-height: 20px;
  cursor: pointer;
  transition:
    background-color var(--im-duration) var(--im-ease),
    border-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.msg-reaction:hover {
  background: var(--im-bg-subtle);
}

.msg-reaction.is-mine {
  border-color: var(--im-accent-border);
  background: var(--im-accent-soft);
  color: var(--im-accent);
}

.msg-reaction:focus-visible {
  outline: 2px solid var(--im-accent);
  outline-offset: 1px;
}

.msg-reaction__emoji {
  font-size: 13px;
  line-height: 1;
}

.msg-reaction__count {
  font-size: 11px;
  line-height: 1;
}

/* --- 发送状态：贴在气泡外侧的一枚小点，绝对定位，不占行高 --- */
.msg-state {
  position: absolute;
  bottom: 6px;
  /* 对方的消息在右，自己的消息在左：状态点永远在气泡外侧 */
  left: calc(100% + 8px);
  display: flex;
  align-items: center;
  gap: 4px;
  color: var(--im-text-quaternary);
  font-size: 11px;
  line-height: 14px;
  white-space: nowrap;
}

.msg-group.is-mine .msg-state {
  right: calc(100% + 8px);
  left: auto;
}

.msg-state__dot {
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: var(--im-radius-full);
  background: var(--im-gray-300);
}

.msg-state--pending .msg-state__dot {
  animation: im-pulse 1.1s ease-in-out infinite;
}

.msg-state--failed {
  color: var(--im-danger);
}

.msg-state--failed .msg-state__dot {
  background: var(--im-danger);
}

.msg-state--failed:hover .msg-state__text {
  text-decoration: underline;
}

@keyframes im-pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.25;
  }
}

/* --- 悬停操作 --- */
.msg-actions {
  position: absolute;
  top: 50%;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--im-border-weak);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  box-shadow: var(--im-shadow-xs);
  opacity: 0;
  pointer-events: none;
  transform: translateY(-50%);
  transition:
    opacity var(--im-duration) var(--im-ease),
    border-color var(--im-duration) var(--im-ease);
}

.msg-actions--in {
  left: calc(100% + 8px);
}

.msg-actions--out {
  right: calc(100% + 8px);
}

.msg-item:hover .msg-actions,
.msg-actions:focus-within {
  opacity: 1;
  pointer-events: auto;
}

.msg-action {
  display: grid;
  width: 22px;
  height: 22px;
  place-items: center;
  border-radius: 4px;
  color: var(--im-text-tertiary);
  transition:
    background-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.msg-action:hover {
  background: var(--im-bg-hover);
  color: var(--im-text);
}

/* 已收藏：星标常亮，不靠 hover 才看得见 */
.msg-action.msg-action--active {
  color: var(--im-warning);
}

.msg-action:focus-visible {
  outline: 2px solid var(--im-accent);
  outline-offset: 1px;
}

.msg-actions__toast {
  padding: 0 4px;
  color: var(--im-text-tertiary);
  font-size: 11px;
  line-height: 14px;
  white-space: nowrap;
}

/* 不支持转发的消息（附件）：入口留在原位但置灰，鼠标悬停的 title 说明原因 */
.msg-action--disabled,
.msg-action--disabled:hover {
  background: transparent;
  color: var(--im-text-quaternary);
  cursor: not-allowed;
}

/* --- 多选模式 --- */
.msg-item--select {
  cursor: pointer;
  border-radius: var(--im-radius-sm);
}

.msg-item--select:hover {
  background: var(--im-bg-hover);
}

.msg-item.is-selected .msg-bubble,
.msg-item.is-selected :deep(.msg-bubble),
.msg-item.is-selected :deep(.msg-card) {
  outline: 2px solid var(--im-accent-border);
  outline-offset: 1px;
}

.msg-pick {
  display: grid;
  width: 18px;
  height: 18px;
  flex: none;
  margin-top: 4px;
  place-items: center;
  border: 1px solid var(--im-border);
  border-radius: 4px;
  background: var(--im-bg-surface);
  color: var(--im-accent);
}

/* 多选模式盖一层透明层：点整行都只切换勾选，不会顺带触发图片预览/卡片展开 */
.msg-item--select::after {
  content: '';
  position: absolute;
  inset: -2px;
  z-index: 2;
  cursor: pointer;
}

.msg-item--head .msg-pick {
  margin-top: 23px;
}

.msg-item.is-selected .msg-pick {
  border-color: var(--im-accent);
}

/* --- 转发来源：气泡顶部一行浅灰小字，不带头像，避免误认成原发送者 --- */
.msg-forward {
  display: block;
  margin-bottom: 5px;
  color: var(--im-text-tertiary);
  font-size: 11.5px;
  font-weight: var(--im-weight-regular);
  line-height: 16px;
}

.msg-group.is-mine .msg-forward {
  color: rgba(255, 255, 255, 0.78);
}

/* --- 卡片消息的样式在 components/CardMessage.vue 内（scoped） --- */

/* --- 回到最新 --- */
.chat__jump {
  position: absolute;
  right: 24px;
  bottom: 16px;
  z-index: var(--im-z-header);
  display: flex;
  height: 30px;
  align-items: center;
  gap: 4px;
  padding: 0 12px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-full);
  background: var(--im-bg-surface);
  box-shadow: var(--im-shadow-sm);
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-medium);
  transition:
    border-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.chat__jump:hover {
  border-color: var(--im-accent-border);
  color: var(--im-accent);
}

.chat__jump:active {
  transform: translateY(1px);
}

/* --- 引用跳转失败等轻提示 --- */
.chat__hint {
  position: absolute;
  bottom: 118px;
  left: 50%;
  z-index: var(--im-z-header);
  padding: 6px 12px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-full);
  background: var(--im-bg-surface);
  box-shadow: 0 6px 18px rgb(0 0 0 / 10%);
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
  line-height: 16px;
  pointer-events: none;
  transform: translateX(-50%);
  white-space: nowrap;
}

/* --- 拖拽上传 --- */
.chat__drop {
  position: absolute;
  inset: 0;
  z-index: var(--im-z-header);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--im-space-8);
  background: var(--im-accent-soft);
  pointer-events: none;
}

.chat__drop-inner {
  display: flex;
  width: 100%;
  height: 100%;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--im-space-2);
  border: 2px dashed var(--im-accent-border);
  border-radius: var(--im-radius-md);
  color: var(--im-accent);
}

.chat__drop-title {
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-medium);
}

.chat__drop-text {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
}

/* --- 空状态 --- */
.empty {
  display: flex;
  height: 100%;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--im-space-2);
  padding: var(--im-space-9);
  text-align: center;
}

.empty__art {
  margin-bottom: var(--im-space-3);
}

.empty__title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-medium);
}

.empty__text {
  max-width: 360px;
  text-wrap: balance;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  line-height: 20px;
}

/* --- 输入区 --- */
.composer {
  flex: none;
  padding: 10px 16px 8px;
  border-top: 1px solid var(--im-border);
  background: var(--im-bg-surface);
}

.composer__panel {
  position: relative;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
  transition: border-color var(--im-duration) var(--im-ease);
}

.composer__emoji-picker {
  position: absolute;
  bottom: calc(100% + 8px);
  left: 0;
  z-index: var(--im-z-popover, 60);
}

.reaction-popover {
  position: fixed;
  z-index: var(--im-z-popover, 60);
}

@media (max-width: 767px) {
  .composer__emoji-picker {
    position: fixed;
    right: 12px;
    bottom: calc(72px + env(safe-area-inset-bottom));
    left: 12px;
    width: auto;
    max-width: none;
  }
}

.composer__panel:focus-within {
  border-color: var(--im-accent);
  box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.12);
}

/* --- 多选工具条：贴在输入面板顶部，说明已选条数与上限 --- */
.select-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-4);
  padding: 8px 12px;
  border-bottom: 1px solid var(--im-border-weak);
  background: var(--im-accent-soft);
  border-radius: var(--im-radius-md) var(--im-radius-md) 0 0;
}

.select-bar__text {
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
}

.select-bar__actions {
  display: flex;
  flex: none;
  gap: var(--im-space-2);
}

.composer__input :deep(.el-textarea__inner) {
  padding: 9px 12px 4px;
  border: none;
  background: transparent;
  box-shadow: none;
  font-size: var(--im-font-14);
  line-height: 1.6;
  /* 自增高：1 行起，到 5 行封顶后内部滚动（Element Plus 的 autosize 控制高度） */
  max-height: 132px;
  overflow-y: auto;
  scrollbar-width: thin;
}

.composer__input :deep(.el-textarea__inner):focus {
  background: transparent;
  box-shadow: none;
}

.composer__pastes {
  display: flex;
  align-items: center;
  gap: var(--im-space-2);
  padding: 8px 10px 4px;
  border-bottom: 1px solid var(--im-border-weak);
  overflow-x: auto;
  scrollbar-width: thin;
}

/* --- 引用条：输入框上方一条，名字用强调色，预览单行省略 --- */
.reply-bar {
  display: flex;
  align-items: center;
  gap: var(--im-space-2);
  padding: 5px 6px 5px 10px;
  border-bottom: 1px solid var(--im-border-weak);
  border-radius: var(--im-radius-md) var(--im-radius-md) 0 0;
  background: var(--im-bg-subtle);
}

.reply-bar__body {
  display: flex;
  min-width: 0;
  flex: 1;
  align-items: baseline;
  gap: 2px;
  font-size: var(--im-font-12);
  line-height: var(--im-leading-12);
}

.reply-bar__name {
  flex: none;
  color: var(--im-accent);
  font-weight: var(--im-weight-medium);
}

.reply-bar__text {
  min-width: 0;
  color: var(--im-text-tertiary);
}

.reply-bar__close {
  display: grid;
  width: 20px;
  height: 20px;
  flex: none;
  place-items: center;
  border-radius: 4px;
  color: var(--im-text-tertiary);
  transition:
    background-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.reply-bar__close:hover {
  background: var(--im-bg-hover);
  color: var(--im-text);
}

.reply-bar__close:focus-visible {
  outline: 2px solid var(--im-accent);
  outline-offset: 1px;
}

/* --- 编辑条：复用引用条的底色与圆角，右侧放保存/取消两个文字按钮 --- */
.edit-bar {
  gap: var(--im-space-3);
}

.edit-bar__actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--im-space-2);
}

.edit-bar__btn {
  flex: none;
  min-height: 26px;
  padding: 0 10px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-medium);
  transition:
    background-color var(--im-duration) var(--im-ease),
    border-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.edit-bar__btn:hover {
  border-color: var(--im-accent-border);
  color: var(--im-accent);
}

.edit-bar__btn--primary {
  border-color: var(--im-accent);
  background: var(--im-accent);
  color: #ffffff;
}

.edit-bar__btn--primary:hover {
  border-color: var(--im-accent-hover);
  background: var(--im-accent-hover);
  color: #ffffff;
}

.edit-bar__btn:active {
  transform: translateY(1px);
}

.edit-bar__btn:focus-visible {
  outline: 2px solid var(--im-accent);
  outline-offset: 1px;
}

.paste {
  position: relative;
  display: grid;
  width: 52px;
  height: 52px;
  flex: none;
  place-items: center;
  overflow: hidden;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-subtle);
}

.paste__img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.paste__file {
  display: flex;
  width: 100%;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 4px;
  color: var(--im-text-tertiary);
}

.paste__name {
  max-width: 100%;
  font-size: 10px;
  line-height: 12px;
}

.paste__remove {
  position: absolute;
  top: 1px;
  right: 1px;
  display: grid;
  width: 16px;
  height: 16px;
  place-items: center;
  border-radius: var(--im-radius-full);
  background: var(--im-overlay-chip);
  color: var(--im-text-inverse);
  /* 常驻一点透明度：不悬停也看得出这张图能删掉 */
  opacity: 0.72;
  transition: opacity var(--im-duration) var(--im-ease);
}

.paste:hover .paste__remove,
.paste__remove:focus-visible {
  opacity: 1;
}
.composer__paste-hint {
  flex: none;
  margin-left: auto;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.composer__bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-4);
  padding: 2px 8px 6px;
}

.composer__tools {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 2px;
}

.composer__file {
  display: none;
}

/* 编辑态工具栏只剩一句说明，高度与按钮行对齐 */
.composer__editing-tip {
  display: flex;
  min-height: 34px;
  align-items: center;
  padding: 0 4px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
}

.composer__actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--im-space-4);
}

.composer__count {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.composer__send {
  min-width: 72px;
  height: 32px;
  padding: 0 14px;
  font-size: var(--im-font-13);
}

/* 输入提示：一句话以内，细节收在下方极小字里 */
.composer__hint {
  margin-top: 5px;
  color: var(--im-text-quaternary);
  font-size: 11px;
  line-height: 15px;
  text-align: right;
}

/* --- @ 选择器：贴在输入框上方，不挤压输入区高度 --- */
.mention-picker {
  position: absolute;
  bottom: calc(100% + 6px);
  left: 0;
  z-index: 5;
  width: min(300px, 100%);
  overflow: hidden;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
  box-shadow: 0 8px 24px rgb(0 0 0 / 12%);
}

.mention-picker__head {
  padding: 8px 12px 6px;
  border-bottom: 1px solid var(--im-border-weak);
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
}

.mention-picker__list {
  max-height: 240px;
  overflow-y: auto;
  scrollbar-width: thin;
}

.mention-picker__item {
  display: flex;
  width: 100%;
  align-items: baseline;
  gap: var(--im-space-2);
  padding: 7px 12px;
  text-align: left;
  transition: background-color var(--im-duration) var(--im-ease);
}

.mention-picker__item:hover,
.mention-picker__item.is-active {
  background: var(--im-accent-soft);
}

.mention-picker__name {
  min-width: 0;
  color: var(--im-text);
  font-size: var(--im-font-13);
}

.mention-picker__meta {
  min-width: 0;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

/* --- 图片预览 --- */
.lightbox {
  position: fixed;
  inset: 0;
  z-index: var(--im-z-overlay);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--im-space-9);
  background: var(--im-overlay-strong);
}

.lightbox__img {
  max-width: 100%;
  max-height: 100%;
  border-radius: var(--im-radius-md);
  object-fit: contain;
}

.lightbox__close {
  position: absolute;
  top: 16px;
  right: 16px;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 5px 10px;
  border: 1px solid var(--im-on-dark-line);
  border-radius: var(--im-radius-sm);
  background: var(--im-overlay-chip);
  color: var(--im-text-inverse);
  font-size: var(--im-font-13);
  transition: background-color var(--im-duration) var(--im-ease);
}

.lightbox__close:hover {
  background: var(--im-overlay-chip);
}

/* --- 聊天记录展开：本地快照，长列表在弹窗内部滚动 --- */
.record {
  position: fixed;
  inset: 0;
  z-index: var(--im-z-dialog);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--im-space-8);
  background: var(--im-overlay);
}

.record__panel {
  display: flex;
  width: 100%;
  max-width: 480px;
  max-height: min(620px, calc(100dvh - 48px));
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
}

.record__head {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-3);
  padding: 12px 10px 12px 20px;
  border-bottom: 1px solid var(--im-border-weak);
}

.record__head-text {
  min-width: 0;
}

.record__title {
  font-size: var(--im-font-16);
  font-weight: var(--im-weight-semibold);
}

.record__meta {
  margin-top: 2px;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.record__body {
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  padding: 12px 20px 16px;
}

.record__text {
  margin-bottom: 10px;
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
}

.record__list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.record__item {
  display: flex;
  align-items: baseline;
  gap: var(--im-space-3);
  padding-bottom: 8px;
  border-bottom: 1px solid var(--im-border-weak);
}

.record__item:last-child {
  border-bottom: none;
}

.record__label {
  max-width: 40%;
  flex: none;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
}

.record__value {
  min-width: 0;
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
}

.record__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 12px;
}

.record__action {
  padding: 3px 10px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 18px;
  cursor: not-allowed;
}

/* --- 右键菜单 --- */
.menu-mask {
  position: fixed;
  inset: 0;
  z-index: var(--im-z-menu);
}

.menu {
  position: absolute;
  z-index: var(--im-z-menu);
  min-width: 96px;
  padding: 4px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
}

.menu__reactions {
  display: flex;
  gap: 2px;
  padding: 2px 4px 6px;
  border-bottom: 1px solid var(--im-border-weak);
  margin-bottom: 2px;
}

.menu__reaction-btn {
  display: grid;
  width: 36px;
  height: 36px;
  place-items: center;
  border-radius: 50%;
  font-size: 20px;
  line-height: 1;
}

.menu__reaction-btn:hover {
  background: var(--im-bg-subtle);
}

.menu__item {
  display: block;
  width: 100%;
  padding: 5px 10px;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  text-align: left;
  transition: background-color var(--im-duration) var(--im-ease);
}

.menu__item:hover {
  background: var(--im-bg-hover);
  color: var(--im-text);
}

.menu__item:active {
  transform: translateY(1px);
}

/* ==========================================================================
   手机 / 平板适配
   ========================================================================== */

/* 平板两栏：收起列表后聊天区占满（桌面三栏不受影响） */
.chat--tablet-collapsed .chat__side {
  display: none;
}

.chat__back,
.chat__list-toggle {
  display: grid;
  width: 44px;
  height: 44px;
  flex: none;
  place-items: center;
  margin-left: -8px;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-secondary);
}

.chat__back:active,
.chat__list-toggle:active {
  background: var(--im-bg-hover);
}

.chat__more-wrap {
  position: relative;
}

.chat__more-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: var(--im-z-menu);
  width: 132px;
  padding: 4px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
  box-shadow: 0 8px 24px rgb(0 0 0 / 12%);
}

.chat__more-item {
  display: flex;
  width: 100%;
  min-height: 44px;
  align-items: center;
  padding: 0 12px;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-secondary);
  font-size: var(--im-font-14);
  text-align: left;
}

.chat__more-item:active {
  background: var(--im-bg-hover);
}

/* 手机单栏：默认列表，点会话后整屏聊天 */
.chat--mobile {
  position: relative;
}

.chat--mobile .chat__side {
  width: 100%;
  min-width: 0;
  flex: 1;
}

.chat--mobile .chat__main {
  display: none;
}

.chat--mobile-chat .chat__side {
  display: none;
}

.chat--mobile-chat .chat__main {
  display: flex;
  width: 100%;
}

.chat--mobile .chat__scroll {
  padding: 12px 14px 16px;
  /* 横向不滚动、也不触发浏览器回退手势 */
  overscroll-behavior-x: none;
  touch-action: pan-y;
}

/* 手机上气泡更宽、字号更接近聊天软件：15px / 1.6 */
.chat--mobile .msg-content {
  max-width: 78%;
}

.chat--mobile .msg-bubble {
  font-size: 15px;
  line-height: 1.6;
}

.chat--mobile .msg-caption {
  font-size: var(--im-font-13);
  line-height: 1.5;
}

.chat--mobile .msg-system-note {
  padding: 0 16px;
}

.chat--mobile .chat__head {
  padding: 0 8px 0 6px;
  gap: var(--im-space-2);
}

.chat--mobile .chat__head-text {
  flex: 1;
  min-width: 0;
}

.chat--mobile .composer {
  padding: 8px 10px calc(8px + env(safe-area-inset-bottom));
}

.chat--mobile .composer__hint,
.chat--mobile .composer__count {
  display: none;
}

.chat--mobile .composer__send {
  min-width: 64px;
  height: 44px;
}

.chat--mobile .select-bar {
  flex-wrap: wrap;
}

/* 触屏没有 hover：悬停操作条整体隐藏，长按菜单接替 */
@media (hover: none) {
  .msg-actions {
    display: none;
  }
}

/* 触屏上未读条与编辑条按钮放大到 44px 触控目标 */
@media (pointer: coarse) {
  .unread-bar__btn,
  .edit-bar__btn {
    min-height: 44px;
    padding: 0 12px;
  }

  .composer__editing-tip {
    min-height: 44px;
  }
}

.chat--mobile .unread-bar {
  padding: 6px 12px;
}

.chat--mobile .edit-bar {
  gap: var(--im-space-2);
}

/* 长按操作菜单：手机底部动作面板 */
.menu-mask.is-sheet {
  display: flex;
  align-items: flex-end;
  background: var(--im-overlay);
}

.menu--sheet {
  position: static;
  width: 100%;
  max-width: none;
  padding: 8px 8px calc(8px + env(safe-area-inset-bottom));
  border: 0;
  border-radius: var(--im-radius-md) var(--im-radius-md) 0 0;
  background: var(--im-bg-surface);
}

.menu--sheet .menu__item {
  display: flex;
  min-height: 48px;
  align-items: center;
  justify-content: center;
  padding: 0 16px;
  font-size: 15px;
}

.menu__item--danger {
  color: var(--im-danger);
}

/* 平板上操作面板保持弹层靠下，不遮住整屏 */
@media (min-width: 768px) and (max-width: 1023px) {
  .menu--sheet {
    max-width: 420px;
    margin: 0 auto;
    border-radius: var(--im-radius-md) var(--im-radius-md) 0 0;
  }
}

/* 手机：聊天记录展开也走整屏，而不是居中小弹窗 */
@media (max-width: 767px) {
  .record {
    align-items: stretch;
    padding: 0;
  }

  .record__panel {
    width: 100%;
    max-width: none;
    height: 100%;
    max-height: none;
    border: 0;
    border-radius: 0;
    animation: im-record-in 220ms var(--im-ease);
  }

  .record__head {
    height: 56px;
    padding: 0 8px 0 16px;
  }

  .chat__hint {
    bottom: 96px;
    max-width: calc(100vw - 32px);
    white-space: normal;
    text-align: center;
  }
}

@keyframes im-record-in {
  from {
    transform: translateX(100%);
  }

  to {
    transform: translateX(0);
  }
}

@media (prefers-reduced-motion: reduce) {
  .record__panel {
    animation: none;
  }
}
</style>
