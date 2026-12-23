import type { Repos, ConversationWithUnread, UserRow } from '../../repos/types.ts'
import { shanghaiDayKey, shanghaiDayRange } from './time.ts'
import type {
  DailyDoneTodoFact,
  DailyEventFact,
  DailyFacts,
  DailyMeetingFact,
  DailyTodoFact
} from './types.ts'

const MAX_TODO_ITEMS = 40
const MAX_DONE_ITEMS = 20
const MAX_EVENT_ITEMS = 30
const MAX_MEETING_ITEMS = 30

function inRange(date: Date | null, start: Date, end: Date): boolean {
  if (date === null) return false
  const time = date.getTime()
  return time >= start.getTime() && time < end.getTime()
}

function clip(value: string, max: number): string {
  const trimmed = value.trim().replace(/\s+/g, ' ')
  const chars = Array.from(trimmed)
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max).join('')}…`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function conversationTitle(
  conversation: ConversationWithUnread,
  users: Map<string, UserRow>
): string {
  if (conversation.type === 'group') {
    return conversation.name.trim() === '' ? '群聊' : conversation.name.trim()
  }
  const peer = conversation.peerId === null ? undefined : users.get(conversation.peerId)
  if (peer !== undefined && peer.name.trim() !== '') return peer.name.trim()
  return conversation.name.trim() === '' ? '会话' : conversation.name.trim()
}

function messageDetail(content: unknown): string {
  if (!isRecord(content)) return ''
  const text = typeof content.text === 'string' ? content.text.trim() : ''
  if (text !== '') return clip(text, 160)
  const card = content.card
  if (isRecord(card) && typeof card.title === 'string' && card.title.trim() !== '') {
    return clip(`[卡片] ${card.title}`, 160)
  }
  return '[非文本消息]'
}

async function collectUsers(
  repos: Repos,
  ids: readonly string[]
): Promise<Map<string, UserRow>> {
  const unique = [...new Set(ids.filter((id) => id !== ''))]
  if (unique.length === 0) return new Map()
  try {
    return await repos.users.findByIds(unique)
  } catch {
    return new Map()
  }
}

/**
 * 只读聚合当前用户今天的工作事实：
 * - 待办：我参与的会话中指派给我或我创建的未完成待办，以及今天完成的待办；
 * - 日程：今天重叠的个人日程；
 * - 会议/通话：今天创建的会议记录 + 今天的未接来电；
 * - 重要事件：未读 @ 我消息、未读置顶群公告、未接来电。
 *
 * 所有来源都带独立 try/catch：某类数据读取失败不会导致整个工作台白屏。
 */
export async function collectDailyFacts(
  repos: Repos,
  userId: string,
  now: Date = new Date()
): Promise<DailyFacts> {
  const date = shanghaiDayKey(now)
  const { start, end } = shanghaiDayRange(now)

  let user: DailyFacts['user'] = { id: userId, name: '', dept: '' }
  try {
    const row = await repos.users.findById(userId)
    if (row !== null) user = { id: row.id, name: row.name, dept: row.dept }
  } catch {
    // 用户资料仅用于 prompt 展示
  }

  let conversations: ConversationWithUnread[] = []
  try {
    conversations = await repos.conversations.listForUser(userId)
  } catch {
    conversations = []
  }
  const conversationById = new Map(conversations.map((item) => [item.id, item]))
  const peerUsers = await collectUsers(
    repos,
    conversations.map((item) => item.peerId ?? '')
  )

  /* ------------------------------- 待办 ------------------------------- */
  const todos: DailyTodoFact[] = []
  const doneToday: DailyDoneTodoFact[] = []
  for (const conversation of conversations) {
    if (conversation.type !== 'group') continue
    let rows: Awaited<ReturnType<Repos['todos']['list']>> = []
    try {
      rows = await repos.todos.list({ conversationId: conversation.id })
    } catch {
      rows = []
    }
    const name = conversationTitle(conversation, peerUsers)
    for (const todo of rows) {
      if (!todo.done) {
        const isAssignee = todo.assigneeId === userId
        const isCreator = todo.creatorId === userId
        if (!isAssignee && !isCreator) continue
        if (todos.length >= MAX_TODO_ITEMS) break
        todos.push({
          id: todo.id,
          text: todo.text,
          conversationId: todo.conversationId,
          conversationName: name,
          role: isAssignee ? 'assignee' : 'creator',
          createdAt: todo.createdAt
        })
      } else if (
        inRange(todo.doneAt, start, end) &&
        (todo.assigneeId === userId || todo.doneBy === userId || todo.creatorId === userId)
      ) {
        if (doneToday.length >= MAX_DONE_ITEMS) continue
        doneToday.push({
          id: todo.id,
          text: todo.text,
          conversationName: name,
          doneAt: todo.doneAt as Date
        })
      }
    }
  }

  /* ------------------------------- 日程 ------------------------------- */
  const meetings: DailyMeetingFact[] = []
  try {
    const events = await repos.calendar.listInRange(userId, start, end)
    for (const event of events) {
      if (meetings.length >= MAX_MEETING_ITEMS) break
      meetings.push({
        id: `schedule:${event.id}`,
        source: 'schedule',
        title: event.title,
        startAt: event.startAt,
        endAt: event.endAt,
        location: event.location,
        allDay: event.allDay,
        description: clip(event.description, 200),
        durationSeconds: null
      })
    }
  } catch {
    // 日程读取失败不影响待办/事件
  }

  /* --------------------------- 会议与未接来电 --------------------------- */
  const events: DailyEventFact[] = []
  try {
    const calls = await repos.calls.listHistoryForUser({ userId, limit: 50 })
    for (const call of calls) {
      if (call.kind === 'meeting') {
        if (
          inRange(call.createdAt, start, end) &&
          (call.status === 'active' || call.status === 'ended' || call.status === 'ringing') &&
          meetings.length < MAX_MEETING_ITEMS
        ) {
          const durationSeconds =
            call.acceptedAt !== null && call.endedAt !== null
              ? Math.max(0, Math.round((call.endedAt.getTime() - call.acceptedAt.getTime()) / 1000))
              : null
          meetings.push({
            id: `call:${call.id}`,
            source: 'call',
            title: call.title.trim() === '' ? '会议' : call.title.trim(),
            startAt: call.createdAt,
            endAt: call.endedAt,
            location: '',
            allDay: false,
            description: '',
            durationSeconds
          })
        }
      }
      if (
        call.kind === 'direct' &&
        call.calleeId === userId &&
        call.status === 'missed' &&
        (inRange(call.createdAt, start, end) || call.missedSeenAt === null) &&
        events.length < MAX_EVENT_ITEMS
      ) {
        events.push({
          id: `call:${call.id}`,
          type: 'missed_call',
          title: '未接来电',
          detail: call.mode === 'video' ? '视频来电未接听' : '语音来电未接听',
          conversationId: call.conversationId,
          messageId: null,
          callId: call.id,
          createdAt: call.createdAt
        })
      }
    }
  } catch {
    // 通话历史读取失败不影响其他内容
  }

  /* ----------------------------- 未读 @ 我 ----------------------------- */
  try {
    const ranges = conversations
      .filter((item) => item.unread > 0 && item.lastSeq > item.lastReadSeq)
      .map((item) => ({
        conversationId: item.id,
        afterSeq: item.lastReadSeq,
        upToSeq: item.lastSeq
      }))
    const mentionConversationIds = await repos.messages.conversationIdsWithUnreadMention({
      userId,
      ranges
    })
    const mentionMessages: Array<{
      conversation: ConversationWithUnread
      message: Awaited<ReturnType<Repos['messages']['listAfter']>>[number]
    }> = []
    for (const conversationId of mentionConversationIds) {
      const conversation = conversationById.get(conversationId)
      if (conversation === undefined) continue
      let rows: Awaited<ReturnType<Repos['messages']['listAfter']>> = []
      try {
        rows = await repos.messages.listAfter({
          conversationId,
          afterSeq: conversation.lastReadSeq,
          limit: 50
        })
      } catch {
        rows = []
      }
      let found = 0
      for (const message of rows) {
        if (message.seq > conversation.lastSeq) continue
        if (message.revokedAt !== null) continue
        if (!isRecord(message.content)) continue
        const mentions = message.content.mentions
        if (!Array.isArray(mentions) || !mentions.includes(userId)) continue
        mentionMessages.push({ conversation, message })
        found += 1
        if (found >= 3) break
      }
    }
    const senderIds = mentionMessages.map((item) => item.message.senderId)
    const extraUsers = await collectUsers(repos, senderIds)
    for (const { conversation, message } of mentionMessages) {
      if (events.length >= MAX_EVENT_ITEMS) break
      const sender =
        extraUsers.get(message.senderId) ?? peerUsers.get(message.senderId) ?? null
      const senderName = sender?.name.trim() || '同事'
      const convName = conversationTitle(conversation, peerUsers)
      events.push({
        id: `mention:${message.id}`,
        type: 'mention',
        title: `${senderName} 在「${convName}」中 @ 了你`,
        detail: messageDetail(message.content),
        conversationId: conversation.id,
        messageId: message.id,
        callId: null,
        createdAt: message.createdAt
      })
    }
  } catch {
    // 未读 @ 查询失败不影响其他内容
  }

  /* ----------------------------- 未读群公告 ----------------------------- */
  try {
    const groups = conversations.filter((item) => item.type === 'group')
    const pinned: Array<{ conversation: ConversationWithUnread; announcement: NonNullable<Awaited<ReturnType<Repos['announcements']['findPinnedPublished']>>> }> = []
    for (const conversation of groups) {
      let announcement = null
      try {
        announcement = await repos.announcements.findPinnedPublished(conversation.id)
      } catch {
        announcement = null
      }
      if (announcement !== null) pinned.push({ conversation, announcement })
    }
    if (pinned.length > 0) {
      let readIds = new Set<string>()
      try {
        readIds = await repos.announcements.listReadAnnouncementIds(
          userId,
          pinned.map((item) => item.announcement.id)
        )
      } catch {
        readIds = new Set()
      }
      for (const { conversation, announcement } of pinned) {
        if (readIds.has(announcement.id)) continue
        if (events.length >= MAX_EVENT_ITEMS) break
        events.push({
          id: `announcement:${announcement.id}`,
          type: 'announcement',
          title: `群公告：${conversationTitle(conversation, peerUsers)}`,
          detail: clip(announcement.content, 160),
          conversationId: conversation.id,
          messageId: null,
          callId: null,
          createdAt: announcement.publishedAt ?? announcement.createdAt
        })
      }
    }
  } catch {
    // 公告读取失败不影响其他内容
  }

  return {
    date,
    now,
    user,
    todos,
    doneToday,
    events,
    meetings,
    unreadConversations: conversations.filter((item) => item.unread > 0).length
  }
}
