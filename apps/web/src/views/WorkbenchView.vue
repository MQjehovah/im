<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElButton, ElMessage } from 'element-plus'
import { ApiError } from '../api.ts'
import AppIcon from '../components/AppIcon.vue'
import GroupDialog from '../components/GroupDialog.vue'
import MeetingDialog from '../components/MeetingDialog.vue'
import NoteEditor from '../components/workbench/NoteEditor.vue'
import NotesPage, { type OpenNoteRequest } from '../components/workbench/NotesPage.vue'
import SchedulePage from '../components/workbench/SchedulePage.vue'
import DrivePage from '../components/workbench/DrivePage.vue'
import EventEditorDialog from '../components/workbench/EventEditorDialog.vue'
import AiAssistantCard from '../components/workbench/AiAssistantCard.vue'
import { formatMessageTime } from '../lib/messageTime.ts'
import {
  formatDailyMeetingTime,
  type DailyBrief,
  type DailyImportantEvent,
  type DailyMeeting,
  type DailyTodo
} from '../lib/daily.ts'
import type { CalendarEvent, RagNotebook } from '../lib/workbench.ts'
import { dailyApi } from '../lib/dailyApi.ts'
import { useCallHistoryStore } from '../stores/callHistory.ts'
import { useChatStore, type Conversation } from '../stores/chat.ts'
import { useSessionStore } from '../stores/session.ts'

type QuickIcon =
  | 'note'
  | 'calendar'
  | 'cloud'
  | 'sparkles'
  | 'video'
  | 'phone'
  | 'settings'
  | 'group'
  | 'check'
  | 'folder'
  | 'contacts'

type PlatformIcon = 'store' | 'sparkles' | 'note' | 'hub'

interface QuickTool {
  id: string
  title: string
  icon: QuickIcon
  color: string
  tint: string
  badge?: number
  run: () => void
}

interface PlatformLink {
  id: string
  title: string
  subtitle: string
  path: string
  icon: PlatformIcon
  color: string
  tint: string
}

type GroupFeatureTab = 'announcements' | 'todos' | 'files'
type Subpage = 'notes' | 'note-editor' | 'schedule' | 'drive' | null

const emit = defineEmits<{
  openTab: [tab: 'chat' | 'contacts']
  openCalls: []
  openSettings: []
  openChat: [conversationId: string]
  subpageChange: [open: boolean]
}>()

const session = useSessionStore()
const chat = useChatStore()
const callHistory = useCallHistoryStore()

function messageOf(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback
}

/* ----------------------------- AI 助手 + 每日内容 ----------------------------- */

const brief = ref<DailyBrief | null>(null)
const dailyLoading = ref(false)
const dailyError = ref('')
let dailySeq = 0

async function loadDaily(force: boolean): Promise<void> {
  if (dailyLoading.value) return
  const seq = ++dailySeq
  dailyLoading.value = true
  dailyError.value = ''
  try {
    const next = force ? await dailyApi.refresh() : await dailyApi.getToday()
    if (seq !== dailySeq) return
    brief.value = next
  } catch (err) {
    if (seq !== dailySeq) return
    dailyError.value = messageOf(err, '今日工作内容加载失败，请稍后重试')
  } finally {
    if (seq === dailySeq) dailyLoading.value = false
  }
}

function refreshDaily(): void {
  if (dailyLoading.value) return
  void loadDaily(true)
}

const showInitialLoading = computed(() => dailyLoading.value && brief.value === null)

function eventTime(iso: string): string {
  return formatMessageTime(iso)
}

function eventIconName(type: DailyImportantEvent['type']): 'chat' | 'group' | 'phone' {
  if (type === 'mention') return 'chat'
  if (type === 'announcement') return 'group'
  return 'phone'
}

function eventTypeLabel(type: DailyImportantEvent['type']): string {
  if (type === 'mention') return '@ 我的消息'
  if (type === 'announcement') return '群公告'
  return '未接来电'
}

function meetingStatusLabel(status: DailyMeeting['status']): string {
  if (status === 'ongoing') return '进行中'
  if (status === 'ended') return '已结束'
  return '即将开始'
}

const completingTodoId = ref<string | null>(null)

async function completeTodo(todo: DailyTodo): Promise<void> {
  if (completingTodoId.value !== null) return
  completingTodoId.value = todo.id
  try {
    await chat.setGroupTodoDone(todo.conversationId, todo.id, true)
    if (brief.value !== null) {
      const current = brief.value
      brief.value = {
        ...current,
        todos: current.todos.filter((item) => item.id !== todo.id),
        focus: current.focus.filter((item) => !(item.type === 'todo' && item.id === todo.id)),
        stats: {
          ...current.stats,
          todosPending: Math.max(0, current.stats.todosPending - 1),
          todosDoneToday: current.stats.todosDoneToday + 1
        }
      }
    }
    ElMessage.success('已完成待办')
  } catch (err) {
    ElMessage.error(messageOf(err, '更新待办失败，请稍后重试'))
  } finally {
    completingTodoId.value = null
  }
}

function openTodoSource(todo: DailyTodo): void {
  if (todo.conversationId === '') return
  emit('openChat', todo.conversationId)
}

function openImportantEvent(event: DailyImportantEvent): void {
  if (event.type === 'missed_call') {
    emit('openCalls')
    return
  }
  if (event.conversationId !== null) {
    emit('openChat', event.conversationId)
    return
  }
  if (event.callId !== null) emit('openCalls')
}

function meetingToCalendarEvent(meeting: DailyMeeting): CalendarEvent | null {
  if (meeting.source !== 'schedule') return null
  const start = new Date(meeting.startAt)
  if (Number.isNaN(start.getTime())) return null
  const end = meeting.endAt === null ? new Date(start.getTime() + 60 * 60 * 1000) : new Date(meeting.endAt)
  return {
    id: meeting.id.replace(/^schedule:/, ''),
    title: meeting.title,
    description: meeting.description,
    location: meeting.location,
    startAt: meeting.startAt,
    endAt: Number.isNaN(end.getTime()) ? start.toISOString() : end.toISOString(),
    allDay: meeting.allDay,
    remindMinutes: null,
    createdAt: null,
    updatedAt: null
  }
}

function openMeeting(meeting: DailyMeeting): void {
  if (meeting.source === 'call') {
    emit('openCalls')
    return
  }
  const event = meetingToCalendarEvent(meeting)
  if (event === null) {
    openSchedulePage()
    return
  }
  scheduleEditing.value = event
  scheduleEditorStart.value = null
  scheduleEditorOpen.value = true
}

/* -------------------------------- 常用工具 --------------------------------- */

const meetingDialogOpen = ref(false)

const quickTools = computed<QuickTool[]>(() => [
  {
    id: 'tools.notes',
    title: '笔记',
    icon: 'note',
    color: '#0D9488',
    tint: '#0D948814',
    run: () => openNotesPage()
  },
  {
    id: 'tools.schedule',
    title: '日程',
    icon: 'calendar',
    color: '#7C3AED',
    tint: '#7C3AED14',
    run: () => openSchedulePage()
  },
  {
    id: 'tools.drive',
    title: '云盘',
    icon: 'cloud',
    color: '#0284C7',
    tint: '#0284C714',
    run: () => openDrivePage()
  },
  {
    id: 'tools.agent',
    title: 'Agent',
    icon: 'sparkles',
    color: '#2563EB',
    tint: '#2563EB14',
    run: () => openPlatform('/market/')
  },
  {
    id: 'tools.create_meeting',
    title: '发起会议',
    icon: 'video',
    color: '#2563EB',
    tint: '#2563EB14',
    run: () => {
      meetingDialogOpen.value = true
    }
  },
  {
    id: 'tools.call_history',
    title: '通话记录',
    icon: 'phone',
    color: '#059669',
    tint: '#05966914',
    badge: callHistory.unseenMissedCount,
    run: () => emit('openCalls')
  },
  {
    id: 'tools.notification_settings',
    title: '通知设置',
    icon: 'settings',
    color: '#D97706',
    tint: '#D9770614',
    run: () => emit('openSettings')
  },
  {
    id: 'tools.group_announcements',
    title: '群公告',
    icon: 'group',
    color: '#DC2626',
    tint: '#DC262614',
    run: () => void pickGroupFeature('announcements')
  },
  {
    id: 'tools.group_todos',
    title: '群待办',
    icon: 'check',
    color: '#7C3AED',
    tint: '#7C3AED14',
    run: () => void pickGroupFeature('todos')
  },
  {
    id: 'tools.group_files',
    title: '群文件',
    icon: 'folder',
    color: '#0284C7',
    tint: '#0284C714',
    run: () => void pickGroupFeature('files')
  },
  {
    id: 'tools.contacts',
    title: '通讯录',
    icon: 'contacts',
    color: '#4F46E5',
    tint: '#4F46E514',
    run: () => emit('openTab', 'contacts')
  }
])

const platformLinks: readonly PlatformLink[] = [
  {
    id: 'platform.market',
    title: 'AI 专家市场',
    subtitle: '发现并使用企业 AI 专家与能力',
    path: '/market/',
    icon: 'store',
    color: '#2563EB',
    tint: '#2563EB14'
  },
  {
    id: 'platform.agent',
    title: 'Agent',
    subtitle: '7×24 在线 AI 同事 · 对话与工作流',
    path: '/market/',
    icon: 'sparkles',
    color: '#7C3AED',
    tint: '#7C3AED14'
  },
  {
    id: 'platform.rag',
    title: '知识库',
    subtitle: '企业文档与知识检索问答',
    path: '/rag/',
    icon: 'note',
    color: '#0D9488',
    tint: '#0D948814'
  },
  {
    id: 'platform.gateway',
    title: '模型网关',
    subtitle: '统一模型接入与调用管理',
    path: '/gateway/',
    icon: 'hub',
    color: '#D97706',
    tint: '#D9770614'
  }
]

function openPlatform(path: string): void {
  window.open(path, '_blank', 'noopener,noreferrer')
}

/* ----------------------------- 工作台子页面 ----------------------------- */

const subpage = ref<Subpage>(null)
const noteEditorId = ref<string | null>(null)
const noteEditorNotebooks = ref<RagNotebook[]>([])
const noteEditorInitialNotebookId = ref<string | null>(null)

watch(subpage, (value) => {
  emit('subpageChange', value !== null)
})

onBeforeUnmount(() => {
  emit('subpageChange', false)
})

function openNotesPage(): void {
  subpage.value = 'notes'
}

function openSchedulePage(): void {
  subpage.value = 'schedule'
}

function openDrivePage(): void {
  subpage.value = 'drive'
}

function openNoteFromNotes(request: OpenNoteRequest): void {
  noteEditorId.value = request.noteId
  noteEditorInitialNotebookId.value = request.initialNotebookId
  noteEditorNotebooks.value = request.notebooks
  subpage.value = 'note-editor'
}

function closeNoteEditor(): void {
  subpage.value = 'notes'
}

function onNoteSaved(): void {
  subpage.value = 'notes'
}

function onScheduleBack(): void {
  subpage.value = null
  void loadDaily(false)
}

function onDriveBack(): void {
  subpage.value = null
}

/* -------------------------------- 日程编辑 ------------------------------- */

const scheduleEditorOpen = ref(false)
const scheduleEditing = ref<CalendarEvent | null>(null)
const scheduleEditorStart = ref<Date | null>(null)

function nextHourStart(): Date {
  const next = new Date()
  next.setHours(next.getHours() + 1, 0, 0, 0)
  return next
}

function openScheduleCreate(): void {
  scheduleEditing.value = null
  scheduleEditorStart.value = nextHourStart()
  scheduleEditorOpen.value = true
}

function closeScheduleEditor(): void {
  scheduleEditorOpen.value = false
  scheduleEditing.value = null
  scheduleEditorStart.value = null
}

function onScheduleSaved(): void {
  closeScheduleEditor()
  refreshDaily()
}

/* ------------------------------ 群功能入口 ------------------------------- */

const groupPickerOpen = ref(false)
const groupPickerTab = ref<GroupFeatureTab>('announcements')
const activeGroupId = ref<string | null>(null)
const groupDialogTab = ref<GroupFeatureTab>('announcements')

const groups = computed(() => chat.conversations.filter((item) => item.type === 'group'))

const groupPickerTitle = computed(() => {
  switch (groupPickerTab.value) {
    case 'announcements':
      return '选择群聊查看公告'
    case 'todos':
      return '选择群聊查看待办'
    default:
      return '选择群聊查看文件'
  }
})

async function pickGroupFeature(tab: GroupFeatureTab): Promise<void> {
  if (groups.value.length === 0) {
    try {
      await chat.loadConversations()
    } catch {
      // 加载失败下面仍提示暂无群聊
    }
  }
  if (groups.value.length === 0) {
    ElMessage.info('还没有群聊')
    return
  }
  groupPickerTab.value = tab
  groupPickerOpen.value = true
}

function chooseGroup(id: string): void {
  groupDialogTab.value = groupPickerTab.value
  activeGroupId.value = id
  groupPickerOpen.value = false
}

function closeGroupDialog(): void {
  activeGroupId.value = null
}

function groupTitle(conversation: Conversation): string {
  const name = conversation.name.trim()
  return name === '' ? '群聊' : name
}

function groupSubtitle(conversation: Conversation): string {
  const count = conversation.memberCount
  return count === undefined ? '群聊' : `${count} 人`
}

/* -------------------------------- 生命周期 ------------------------------- */

onMounted(() => {
  void loadDaily(false)
})
</script>

<template>
  <NotesPage
    v-if="subpage === 'notes'"
    @back="subpage = null"
    @open-note="openNoteFromNotes"
  />
  <NoteEditor
    v-else-if="subpage === 'note-editor'"
    :note-id="noteEditorId"
    :initial-notebook-id="noteEditorInitialNotebookId"
    :notebooks="noteEditorNotebooks"
    @back="closeNoteEditor"
    @saved="onNoteSaved"
  />
  <SchedulePage v-else-if="subpage === 'schedule'" @back="onScheduleBack" />
  <DrivePage v-else-if="subpage === 'drive'" @back="onDriveBack" />

  <main v-else class="workbench">
    <header class="workbench__head">
      <div class="workbench__head-inner">
        <h1 class="workbench__title">工作台</h1>
        <ElButton text title="刷新工作台" :disabled="dailyLoading" @click="refreshDaily">
          <AppIcon name="refresh" :size="17" />
          <span class="workbench__refresh-text">{{ dailyLoading ? '分析中…' : '刷新' }}</span>
        </ElButton>
      </div>
    </header>

    <div class="workbench__body im-scroll">
      <div class="workbench__inner">
        <!-- 置顶：AI 助手 -->
        <AiAssistantCard
          :brief="brief"
          :loading="dailyLoading"
          :error="dailyError"
          :user-name="session.user?.name ?? ''"
          :user-dept="session.user?.dept ?? ''"
          @refresh="refreshDaily"
        />

        <!-- 今日待办 -->
        <section class="daily-section" aria-label="今日待办">
          <div class="daily-section__head">
            <h2 class="daily-section__title">
              <span class="daily-section__icon daily-section__icon--todo" aria-hidden="true">
                <AppIcon name="check" :size="14" />
              </span>
              今日待办
              <span v-if="brief !== null" class="daily-section__count im-num">{{ brief.todos.length }}</span>
            </h2>
            <button type="button" class="wb-link" @click="pickGroupFeature('todos')">群待办</button>
          </div>
          <div class="wb-card">
            <div v-if="showInitialLoading" class="wb-card-state">
              <span class="wb-mini-spinner" aria-hidden="true" />
              <span>正在整理今日待办…</span>
            </div>
            <div v-else-if="dailyError !== '' && brief === null" class="wb-card-state">
              <AppIcon name="warning" :size="17" />
              <span class="wb-card-state__text im-truncate">今日内容加载失败</span>
              <button type="button" class="wb-link" @click="refreshDaily">重试</button>
            </div>
            <div v-else-if="brief !== null && brief.todos.length === 0" class="wb-card-state">
              <AppIcon name="check" :size="17" />
              <span class="wb-card-state__text">今天没有待处理的待办，保持专注</span>
            </div>
            <template v-else-if="brief !== null">
              <div v-for="todo in brief.todos" :key="todo.id" class="todo-row">
                <button
                  type="button"
                  class="todo-check"
                  :disabled="completingTodoId !== null"
                  :aria-label="`完成待办：${todo.text}`"
                  :title="`完成待办：${todo.text}`"
                  @click="completeTodo(todo)"
                >
                  <span v-if="completingTodoId === todo.id" class="todo-check__spinner" aria-hidden="true" />
                </button>
                <button type="button" class="todo-main" @click="openTodoSource(todo)">
                  <span class="todo-title-row">
                    <span class="todo-text">{{ todo.text }}</span>
                    <span v-if="todo.priority === 'high'" class="todo-tag todo-tag--high">优先</span>
                    <span class="todo-tag">{{ todo.role === 'assignee' ? '指派给我' : '我创建' }}</span>
                  </span>
                  <span class="todo-sub im-truncate">
                    <template v-if="todo.reason !== ''">{{ todo.reason }} · </template>
                    {{ todo.conversationName }}
                  </span>
                </button>
                <AppIcon name="chevron-right" :size="16" class="daily-row__arrow" />
              </div>
            </template>
          </div>
        </section>

        <!-- 重要事件 -->
        <section class="daily-section" aria-label="重要事件">
          <div class="daily-section__head">
            <h2 class="daily-section__title">
              <span class="daily-section__icon daily-section__icon--event" aria-hidden="true">
                <AppIcon name="sparkles" :size="14" />
              </span>
              重要事件
              <span v-if="brief !== null" class="daily-section__count im-num">
                {{ brief.importantEvents.length }}
              </span>
            </h2>
          </div>
          <div class="wb-card">
            <div v-if="showInitialLoading" class="wb-card-state">
              <span class="wb-mini-spinner" aria-hidden="true" />
              <span>正在筛选重要事件…</span>
            </div>
            <div v-else-if="brief !== null && brief.importantEvents.length === 0" class="wb-card-state">
              <AppIcon name="inbox" :size="17" />
              <span class="wb-card-state__text">暂无需要特别关注的事件</span>
            </div>
            <template v-else-if="brief !== null">
              <button
                v-for="event in brief.importantEvents"
                :key="event.id"
                type="button"
                class="daily-row"
                @click="openImportantEvent(event)"
              >
                <span class="daily-row__icon" :class="`is-${event.type}`" aria-hidden="true">
                  <AppIcon :name="eventIconName(event.type)" :size="17" />
                </span>
                <span class="daily-row__main">
                  <span class="daily-row__title im-truncate">{{ event.title }}</span>
                  <span v-if="event.detail !== ''" class="daily-row__sub im-truncate">{{ event.detail }}</span>
                  <span class="daily-row__meta">
                    <span class="daily-row__type">{{ eventTypeLabel(event.type) }}</span>
                    <span v-if="event.reason !== ''" class="daily-row__reason im-truncate">{{ event.reason }}</span>
                    <span class="daily-row__time im-num">{{ eventTime(event.createdAt) }}</span>
                  </span>
                </span>
                <AppIcon name="chevron-right" :size="16" class="daily-row__arrow" />
              </button>
            </template>
          </div>
        </section>

        <!-- 会议与日程 -->
        <section class="daily-section" aria-label="会议与日程">
          <div class="daily-section__head">
            <h2 class="daily-section__title">
              <span class="daily-section__icon daily-section__icon--meeting" aria-hidden="true">
                <AppIcon name="calendar" :size="14" />
              </span>
              会议与日程
              <span v-if="brief !== null" class="daily-section__count im-num">{{ brief.meetings.length }}</span>
            </h2>
            <div class="daily-section__actions">
              <button type="button" class="wb-icon-action" title="新建日程" aria-label="新建日程" @click="openScheduleCreate">
                <AppIcon name="plus" :size="16" />
              </button>
              <button type="button" class="wb-link" @click="openSchedulePage">全部日程</button>
            </div>
          </div>
          <div class="wb-card">
            <div v-if="showInitialLoading" class="wb-card-state">
              <span class="wb-mini-spinner" aria-hidden="true" />
              <span>正在整理会议与日程…</span>
            </div>
            <div v-else-if="brief !== null && brief.meetings.length === 0" class="wb-card-state">
              <AppIcon name="calendar" :size="17" />
              <span class="wb-card-state__text">今天没有会议或日程</span>
              <button type="button" class="wb-link" @click="openScheduleCreate">新建日程</button>
            </div>
            <template v-else-if="brief !== null">
              <button
                v-for="meeting in brief.meetings"
                :key="meeting.id"
                type="button"
                class="meeting-row"
                :class="`is-${meeting.status}`"
                @click="openMeeting(meeting)"
              >
                <span class="meeting-row__time">
                  <strong class="im-num">{{ formatDailyMeetingTime(meeting) }}</strong>
                  <span class="meeting-row__status" :class="`is-${meeting.status}`">
                    {{ meetingStatusLabel(meeting.status) }}
                  </span>
                </span>
                <span class="meeting-row__bar" aria-hidden="true" />
                <span class="daily-row__main">
                  <span class="daily-row__title im-truncate">
                    {{ meeting.title }}
                    <span class="meeting-row__source">{{ meeting.source === 'schedule' ? '日程' : '会议' }}</span>
                  </span>
                  <span v-if="meeting.location !== '' || meeting.tip !== ''" class="daily-row__sub im-truncate">
                    {{ [meeting.location, meeting.tip].filter((part) => part !== '').join(' · ') }}
                  </span>
                  <span v-if="meeting.description !== ''" class="daily-row__sub im-truncate">
                    {{ meeting.description }}
                  </span>
                </span>
                <AppIcon name="chevron-right" :size="16" class="daily-row__arrow" />
              </button>
            </template>
          </div>
        </section>

        <!-- 今日总结 -->
        <section class="daily-section" aria-label="今日总结">
          <div class="daily-section__head">
            <h2 class="daily-section__title">
              <span class="daily-section__icon daily-section__icon--summary" aria-hidden="true">
                <AppIcon name="note" :size="14" />
              </span>
              今日总结
            </h2>
          </div>
          <div class="summary-card">
            <div v-if="showInitialLoading" class="wb-card-state">
              <span class="wb-mini-spinner" aria-hidden="true" />
              <span>AI 正在生成今日总结…</span>
            </div>
            <div v-else-if="brief === null" class="wb-card-state">
              <AppIcon name="note" :size="17" />
              <span class="wb-card-state__text">今日总结将在内容加载后生成</span>
            </div>
            <template v-else>
              <p class="summary-card__text">
                {{ brief.summary.text || '今天暂无待办、会议和重要事件，可以整理一下近期笔记或规划明天的工作。' }}
              </p>
              <div v-if="brief.summary.suggestions.length > 0" class="summary-card__suggestions">
                <p class="summary-card__label">建议</p>
                <ul class="summary-card__list">
                  <li v-for="(suggestion, index) in brief.summary.suggestions" :key="index">
                    <span class="summary-card__dot" aria-hidden="true" />
                    <span>{{ suggestion }}</span>
                  </li>
                </ul>
              </div>
              <p class="summary-card__foot">
                <template v-if="brief.stats.todosDoneToday > 0">
                  已完成 {{ brief.stats.todosDoneToday }} 项待办 ·
                </template>
                基于今日工作内容由 AI 生成，可点击顶部「重新分析」更新
              </p>
            </template>
          </div>
        </section>

        <!-- 工具与服务 -->
        <section class="daily-section" aria-label="工具与服务">
          <h2 class="wb-section__title">工具与服务</h2>
          <div class="wb-tools">
            <button
              v-for="tool in quickTools"
              :key="tool.id"
              type="button"
              class="wb-tool"
              @click="tool.run()"
            >
              <span
                class="wb-tool__icon"
                :style="{ color: tool.color, background: tool.tint }"
                aria-hidden="true"
              >
                <AppIcon :name="tool.icon" :size="21" />
              </span>
              <span class="wb-tool__label im-truncate">{{ tool.title }}</span>
              <span
                v-if="tool.badge !== undefined && tool.badge > 0"
                class="wb-tool__badge im-num"
                :aria-label="`${tool.badge} 条未接来电`"
              >
                {{ tool.badge > 99 ? '99+' : tool.badge }}
              </span>
            </button>
          </div>
        </section>

        <!-- 平台入口 -->
        <section class="daily-section" aria-label="零号员工平台">
          <h2 class="wb-section__title">零号员工平台</h2>
          <div class="wb-card">
            <button
              v-for="link in platformLinks"
              :key="link.id"
              type="button"
              class="wb-row"
              @click="openPlatform(link.path)"
            >
              <span
                class="wb-row__icon"
                :style="{ color: link.color, background: link.tint }"
                aria-hidden="true"
              >
                <AppIcon :name="link.icon" :size="18" />
              </span>
              <span class="wb-row__main">
                <span class="wb-row__title im-truncate">{{ link.title }}</span>
                <span class="wb-row__sub im-truncate">{{ link.subtitle }}</span>
              </span>
              <AppIcon name="external" :size="15" class="wb-row__arrow" />
            </button>
          </div>
        </section>

        <p class="workbench__footnote">工作台插件可扩展：新增插件后在此自动展示。</p>
      </div>
    </div>

    <!-- 弹窗：发起会议 / 日程编辑 / 群信息 -->
    <MeetingDialog v-if="meetingDialogOpen" @close="meetingDialogOpen = false" />
    <EventEditorDialog
      v-if="scheduleEditorOpen"
      :event="scheduleEditing"
      :initial-start="scheduleEditorStart"
      @close="closeScheduleEditor"
      @saved="onScheduleSaved"
    />
    <GroupDialog
      v-if="activeGroupId !== null"
      mode="info"
      :conversation-id="activeGroupId"
      :initial-tab="groupDialogTab"
      @close="closeGroupDialog"
      @left="closeGroupDialog"
    />

    <!-- 群功能选择器 -->
    <Teleport to="body">
      <div
        v-if="groupPickerOpen"
        class="wb-picker"
        role="dialog"
        aria-modal="true"
        :aria-label="groupPickerTitle"
        @click.self="groupPickerOpen = false"
      >
        <div class="wb-picker__panel">
          <header class="wb-picker__head">
            <h2 class="wb-picker__title">{{ groupPickerTitle }}</h2>
            <button
              type="button"
              class="im-icon-btn"
              title="关闭"
              aria-label="关闭"
              @click="groupPickerOpen = false"
            >
              <AppIcon name="close" :size="18" />
            </button>
          </header>
          <div class="wb-picker__body im-scroll">
            <button
              v-for="group in groups"
              :key="group.id"
              type="button"
              class="wb-picker__row"
              @click="chooseGroup(group.id)"
            >
              <span class="wb-picker__icon" aria-hidden="true">
                <AppIcon name="group" :size="18" />
              </span>
              <span class="wb-picker__main">
                <span class="wb-picker__name im-truncate">{{ groupTitle(group) }}</span>
                <span class="wb-picker__sub im-truncate">{{ groupSubtitle(group) }}</span>
              </span>
              <AppIcon name="chevron-right" :size="16" class="wb-row__arrow" />
            </button>
          </div>
        </div>
      </div>
    </Teleport>
  </main>
</template>

<style scoped>
.workbench {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  background: var(--im-bg-app);
}

.workbench__head {
  flex: none;
  border-bottom: 1px solid var(--im-border-weak);
  background: var(--im-bg-surface);
}

.workbench__head-inner {
  display: flex;
  max-width: 960px;
  height: var(--im-header-height);
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 0 auto;
  padding: 0 20px;
}

.workbench__title {
  color: var(--im-text);
  font-size: var(--im-font-16);
  font-weight: var(--im-weight-semibold);
  line-height: var(--im-leading-16);
}

.workbench__refresh-text {
  margin-left: 4px;
  font-size: var(--im-font-13);
}

.workbench__body {
  min-height: 0;
  flex: 1;
  padding: 16px 20px 32px;
  overflow-y: auto;
}

.workbench__inner {
  display: flex;
  max-width: 960px;
  margin: 0 auto;
  flex-direction: column;
  gap: 16px;
}

.workbench__footnote {
  padding-top: 2px;
  color: var(--im-text-quaternary);
  font-size: 11.5px;
  text-align: center;
}

/* --- 每日内容分区 --- */
.daily-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.daily-section__head {
  display: flex;
  min-height: 26px;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 4px;
}

.daily-section__title {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-semibold);
}

.daily-section > .wb-section__title {
  padding: 0 4px;
}

.daily-section__icon {
  display: grid;
  width: 22px;
  height: 22px;
  place-items: center;
  border-radius: 7px;
}

.daily-section__icon--todo {
  background: #0d948814;
  color: #0d9488;
}

.daily-section__icon--event {
  background: #dc262614;
  color: #dc2626;
}

.daily-section__icon--meeting {
  background: #7c3aed14;
  color: #7c3aed;
}

.daily-section__icon--summary {
  background: #2563eb14;
  color: #2563eb;
}

.daily-section__count {
  padding: 0 6px;
  border-radius: var(--im-radius-full);
  background: var(--im-bg-hover);
  color: var(--im-text-tertiary);
  font-size: 11px;
  font-weight: var(--im-weight-medium);
  line-height: 17px;
}

.daily-section__actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.wb-icon-action {
  display: grid;
  width: 26px;
  height: 26px;
  place-items: center;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-tertiary);
  transition:
    background-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.wb-icon-action:hover {
  background: var(--im-bg-hover);
  color: var(--im-accent);
}

.wb-link {
  padding: 3px 7px;
  border-radius: var(--im-radius-sm);
  color: var(--im-accent);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-medium);
  white-space: nowrap;
  transition: background-color var(--im-duration) var(--im-ease);
}

.wb-link:hover {
  background: var(--im-accent-soft);
}

.wb-card {
  overflow: hidden;
  border: 1px solid var(--im-border-weak);
  border-radius: var(--im-radius-lg);
  background: var(--im-bg-surface);
}

.wb-card-state {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 13px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
}

.wb-card-state__text {
  min-width: 0;
  flex: 1;
}

.wb-mini-spinner {
  width: 14px;
  height: 14px;
  flex: none;
  border: 2px solid var(--im-accent-border);
  border-top-color: var(--im-accent);
  border-radius: 50%;
  animation: wb-spin 0.8s linear infinite;
}

@keyframes wb-spin {
  to {
    transform: rotate(360deg);
  }
}

/* 今日待办 */
.todo-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-top: 1px solid var(--im-border-weak);
  transition: background-color var(--im-duration) var(--im-ease);
}

.todo-row:first-child {
  border-top: 0;
}

.todo-row:hover {
  background: var(--im-accent-soft);
}

.todo-check {
  display: grid;
  width: 22px;
  height: 22px;
  flex: none;
  place-items: center;
  border: 1.5px solid var(--im-gray-300);
  border-radius: 7px;
  background: var(--im-bg-surface);
  color: transparent;
  transition:
    border-color var(--im-duration) var(--im-ease),
    background-color var(--im-duration) var(--im-ease);
}

.todo-check:hover:not(:disabled) {
  border-color: var(--im-accent);
  background: var(--im-accent-soft);
  color: var(--im-accent);
}

.todo-check:disabled {
  cursor: progress;
  opacity: 0.6;
}

.todo-check__spinner {
  width: 12px;
  height: 12px;
  border: 2px solid var(--im-accent-border);
  border-top-color: var(--im-accent);
  border-radius: 50%;
  animation: wb-spin 0.8s linear infinite;
}

.todo-main {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 3px;
  text-align: left;
}

.todo-title-row {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
}

.todo-text {
  min-width: 0;
  overflow: hidden;
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-medium);
  line-height: 20px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.todo-tag {
  flex: none;
  padding: 0 5px;
  border-radius: 5px;
  background: var(--im-bg-subtle);
  color: var(--im-text-tertiary);
  font-size: 10px;
  font-weight: var(--im-weight-medium);
  line-height: 16px;
}

.todo-tag--high {
  background: var(--im-danger-soft);
  color: var(--im-danger);
}

.todo-sub {
  color: var(--im-text-tertiary);
  font-size: 11.5px;
  line-height: 16px;
}

/* 通用行 */
.daily-row {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-top: 1px solid var(--im-border-weak);
  background: transparent;
  text-align: left;
  transition: background-color var(--im-duration) var(--im-ease);
}

.daily-row:first-child {
  border-top: 0;
}

.daily-row:hover {
  background: var(--im-accent-soft);
}

.daily-row__icon {
  display: grid;
  width: 34px;
  height: 34px;
  flex: none;
  place-items: center;
  border-radius: var(--im-radius-sm);
}

.daily-row__icon.is-mention {
  background: #2563eb14;
  color: #2563eb;
}

.daily-row__icon.is-announcement {
  background: #d9770614;
  color: #d97706;
}

.daily-row__icon.is-missed_call {
  background: #dc262614;
  color: #dc2626;
}

.daily-row__main {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 2px;
}

.daily-row__title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-medium);
  line-height: 20px;
}

.daily-row__sub {
  color: var(--im-text-tertiary);
  font-size: 12px;
  line-height: 17px;
}

.daily-row__meta {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
  color: var(--im-text-quaternary);
  font-size: 11px;
  line-height: 16px;
}

.daily-row__type {
  flex: none;
  padding: 0 5px;
  border-radius: 5px;
  background: var(--im-bg-subtle);
  color: var(--im-text-tertiary);
  font-weight: var(--im-weight-medium);
}

.daily-row__reason {
  min-width: 0;
  flex: 0 1 auto;
  color: var(--im-text-tertiary);
}

.daily-row__time {
  flex: none;
  margin-left: auto;
}

.daily-row__arrow {
  flex: none;
  color: var(--im-text-quaternary);
}

/* 会议与日程 */
.meeting-row {
  display: flex;
  width: 100%;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 12px;
  border-top: 1px solid var(--im-border-weak);
  background: transparent;
  text-align: left;
  transition: background-color var(--im-duration) var(--im-ease);
}

.meeting-row:first-child {
  border-top: 0;
}

.meeting-row:hover {
  background: var(--im-accent-soft);
}

.meeting-row.is-ended {
  opacity: 0.72;
}

.meeting-row__time {
  display: flex;
  width: 88px;
  flex: none;
  flex-direction: column;
  align-items: flex-end;
  gap: 3px;
  padding-top: 1px;
}

.meeting-row__time strong {
  color: var(--im-text);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-semibold);
  white-space: nowrap;
}

.meeting-row__status {
  padding: 0 5px;
  border-radius: 5px;
  font-size: 10px;
  line-height: 15px;
}

.meeting-row__status.is-upcoming {
  background: var(--im-accent-soft);
  color: var(--im-accent);
}

.meeting-row__status.is-ongoing {
  background: var(--im-success-soft);
  color: var(--im-success);
}

.meeting-row__status.is-ended {
  background: var(--im-bg-subtle);
  color: var(--im-text-quaternary);
}

.meeting-row__bar {
  width: 3px;
  align-self: stretch;
  flex: none;
  border-radius: 2px;
  background: var(--im-accent);
}

.meeting-row.is-ongoing .meeting-row__bar {
  background: var(--im-success);
}

.meeting-row.is-ended .meeting-row__bar {
  background: var(--im-gray-300);
}

.meeting-row__source {
  margin-left: 4px;
  padding: 0 5px;
  border-radius: 5px;
  background: var(--im-bg-subtle);
  color: var(--im-text-tertiary);
  font-size: 10px;
  font-weight: var(--im-weight-regular);
  vertical-align: 1px;
}

/* 今日总结 */
.summary-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  border: 1px solid var(--im-border-weak);
  border-radius: var(--im-radius-lg);
  background: var(--im-bg-surface);
}

.summary-card__text {
  color: var(--im-text);
  font-size: var(--im-font-14);
  line-height: 23px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.summary-card__suggestions {
  padding-top: 9px;
  border-top: 1px dashed var(--im-border);
}

.summary-card__label {
  margin-bottom: 5px;
  color: var(--im-text-tertiary);
  font-size: 11.5px;
  font-weight: var(--im-weight-semibold);
}

.summary-card__list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.summary-card__list li {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  line-height: 19px;
}

.summary-card__dot {
  width: 4px;
  height: 4px;
  flex: none;
  margin-top: 8px;
  border-radius: 50%;
  background: var(--im-accent);
}

.summary-card__foot {
  color: var(--im-text-quaternary);
  font-size: 11px;
  line-height: 16px;
}

/* 平台入口行 */
.wb-row {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-top: 1px solid var(--im-border-weak);
  background: transparent;
  text-align: left;
  transition: background-color var(--im-duration) var(--im-ease);
}

.wb-row:first-child {
  border-top: 0;
}

.wb-row:hover {
  background: var(--im-accent-soft);
}

.wb-row__icon {
  display: grid;
  width: 32px;
  height: 32px;
  flex: none;
  place-items: center;
  border-radius: var(--im-radius-sm);
  font-size: 15px;
}

.wb-row__main {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 2px;
}

.wb-row__title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-medium);
  line-height: 20px;
}

.wb-row__sub {
  color: var(--im-text-tertiary);
  font-size: 11.5px;
  line-height: 16px;
}

.wb-row__arrow {
  flex: none;
  color: var(--im-text-quaternary);
}

/* 常用工具宫格 */
.wb-tools {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 4px;
  padding: 12px 6px 8px;
  border: 1px solid var(--im-border-weak);
  border-radius: var(--im-radius-lg);
  background: var(--im-bg-surface);
}

.wb-tool {
  position: relative;
  display: flex;
  min-width: 0;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 6px 2px;
  border-radius: 12px;
  transition: background-color var(--im-duration) var(--im-ease);
}

.wb-tool:hover {
  background: var(--im-bg-subtle);
}

.wb-tool__icon {
  display: grid;
  width: 44px;
  height: 44px;
  place-items: center;
  border-radius: 13px;
}

.wb-tool__label {
  max-width: 100%;
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
}

.wb-tool__badge {
  position: absolute;
  top: 4px;
  left: calc(50% + 8px);
  display: inline-grid;
  min-width: 16px;
  height: 16px;
  place-items: center;
  padding: 0 4px;
  border-radius: var(--im-radius-full);
  background: var(--im-danger);
  color: #ffffff;
  font-size: 10px;
  line-height: 16px;
}

/* 群选择器 */
.wb-picker {
  position: fixed;
  inset: 0;
  z-index: 1900;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(15, 23, 42, 0.42);
}

.wb-picker__panel {
  display: flex;
  width: 100%;
  max-width: 420px;
  max-height: min(560px, calc(100dvh - 40px));
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-lg);
  background: var(--im-bg-surface);
  box-shadow: var(--im-shadow-lg);
}

.wb-picker__head {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 12px 12px 18px;
  border-bottom: 1px solid var(--im-border-weak);
}

.wb-picker__title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
}

.wb-picker__body {
  min-height: 0;
  padding: 6px;
  overflow-y: auto;
}

.wb-picker__row {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 10px;
  padding: 9px 10px;
  border-radius: var(--im-radius-sm);
  text-align: left;
  transition: background-color var(--im-duration) var(--im-ease);
}

.wb-picker__row:hover {
  background: var(--im-accent-soft);
}

.wb-picker__icon {
  display: grid;
  width: 36px;
  height: 36px;
  flex: none;
  place-items: center;
  border-radius: var(--im-radius-sm);
  background: var(--im-accent-soft);
  color: var(--im-accent);
}

.wb-picker__main {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 2px;
}

.wb-picker__name {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-medium);
}

.wb-picker__sub {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
}

@media (max-width: 767px) {
  .workbench__head-inner {
    padding: 0 14px;
  }

  .workbench__refresh-text {
    display: none;
  }

  .workbench__body {
    padding: 12px 12px 28px;
  }

  .workbench__inner {
    gap: 14px;
  }

  .wb-tools {
    grid-template-columns: repeat(4, minmax(0, 1fr));
    padding: 10px 4px 6px;
  }

  .meeting-row__time {
    width: 78px;
  }

  .wb-picker {
    align-items: flex-end;
    padding: 0;
  }

  .wb-picker__panel {
    max-width: none;
    max-height: 72dvh;
    border-radius: var(--im-radius-lg) var(--im-radius-lg) 0 0;
  }
}

@media (min-width: 768px) and (max-width: 1023px) {
  .wb-tools {
    grid-template-columns: repeat(5, minmax(0, 1fr));
  }
}
</style>
