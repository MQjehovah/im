<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElButton, ElMessage } from 'element-plus'
import { api, ApiError } from '../api.ts'
import AppIcon from '../components/AppIcon.vue'
import GroupDialog from '../components/GroupDialog.vue'
import MeetingDialog from '../components/MeetingDialog.vue'
import NoteEditor from '../components/workbench/NoteEditor.vue'
import NotesPage, { type OpenNoteRequest } from '../components/workbench/NotesPage.vue'
import SchedulePage from '../components/workbench/SchedulePage.vue'
import DrivePage from '../components/workbench/DrivePage.vue'
import EventEditorDialog from '../components/workbench/EventEditorDialog.vue'
import { formatFileSize } from '../lib/compressImage.ts'
import { formatMessageTime } from '../lib/messageTime.ts'
import type { UserSummary } from '../lib/filter.ts'
import {
  addDays,
  agentStatusSubtitle,
  formatEventBrief,
  startOfLocalDay,
  type AgentSession,
  type AgentStatus,
  type CalendarEvent,
  type DriveListing,
  type RagNoteSummary,
  type RagNotebook
} from '../lib/workbench.ts'
import {
  agentApi,
  calendarApi,
  driveApi,
  notesApi,
  systemApi,
  type EnabledPlugin
} from '../lib/workbenchApi.ts'
import { useCallHistoryStore } from '../stores/callHistory.ts'
import { useChatStore, type Conversation } from '../stores/chat.ts'
import { useSessionStore } from '../stores/session.ts'

export interface WorkbenchOpenChatPayload {
  conversationId: string
}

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

/* ----------------------------- 工作台首页数据 ----------------------------- */

const loadingPlugins = ref(false)
const enabledPlugins = ref<EnabledPlugin[]>([])

const agentLoading = ref(false)
const agentStatus = ref<AgentStatus | null>(null)
const agentSessions = ref<AgentSession[]>([])
const agentUnavailable = ref(false)

const notesLoading = ref(false)
const notesError = ref('')
const recentNotes = ref<RagNoteSummary[]>([])

const scheduleLoading = ref(false)
const scheduleError = ref('')
const upcomingEvents = ref<CalendarEvent[]>([])

const driveLoading = ref(false)
const driveError = ref('')
const driveListing = ref<DriveListing | null>(null)

const botsLoading = ref(false)
const botsError = ref('')
const bots = ref<UserSummary[]>([])

const refreshing = computed(
  () =>
    loadingPlugins.value ||
    agentLoading.value ||
    notesLoading.value ||
    scheduleLoading.value ||
    driveLoading.value ||
    botsLoading.value
)

async function loadPlugins(): Promise<void> {
  loadingPlugins.value = true
  try {
    enabledPlugins.value = await systemApi.listPlugins()
  } catch {
    enabledPlugins.value = []
  } finally {
    loadingPlugins.value = false
  }
}

async function loadAgent(): Promise<void> {
  agentLoading.value = true
  try {
    const status = await agentApi.getStatus()
    let sessions: AgentSession[] = []
    try {
      sessions = await agentApi.listSessions(2)
    } catch {
      sessions = []
    }
    agentStatus.value = status
    agentSessions.value = sessions
    agentUnavailable.value = false
  } catch {
    agentStatus.value = null
    agentSessions.value = []
    agentUnavailable.value = true
  } finally {
    agentLoading.value = false
  }
}

async function loadNotes(): Promise<void> {
  notesLoading.value = true
  notesError.value = ''
  try {
    let list = await notesApi.listRecentNotes(3)
    if (list.length === 0) list = await notesApi.listNotes({ pageSize: 3 })
    recentNotes.value = list.slice(0, 3)
  } catch (err) {
    notesError.value = messageOf(err, '请稍后重试')
    recentNotes.value = []
  } finally {
    notesLoading.value = false
  }
}

async function loadSchedule(): Promise<void> {
  scheduleLoading.value = true
  scheduleError.value = ''
  try {
    const now = new Date()
    const from = startOfLocalDay(now)
    const to = addDays(from, 30)
    const list = await calendarApi.listEvents(from, to)
    const upcoming = list
      .filter((event) => new Date(event.endAt).getTime() >= now.getTime())
      .sort((a, b) => {
        const byStart = new Date(a.startAt).getTime() - new Date(b.startAt).getTime()
        if (byStart !== 0) return byStart
        if (a.allDay !== b.allDay) return a.allDay ? -1 : 1
        return 0
      })
      .slice(0, 3)
    upcomingEvents.value = upcoming
  } catch (err) {
    scheduleError.value = messageOf(err, '请稍后重试')
    upcomingEvents.value = []
  } finally {
    scheduleLoading.value = false
  }
}

async function loadDrive(): Promise<void> {
  driveLoading.value = true
  driveError.value = ''
  try {
    driveListing.value = await driveApi.listItems()
  } catch (err) {
    driveError.value = messageOf(err, '请稍后重试')
    driveListing.value = null
  } finally {
    driveLoading.value = false
  }
}

async function loadBots(): Promise<void> {
  botsLoading.value = true
  botsError.value = ''
  try {
    const result = await api.get<{ users: UserSummary[] }>('/api/users?limit=500')
    bots.value = (result.users ?? []).filter((user) => user.type === 'bot')
  } catch (err) {
    botsError.value = messageOf(err, '请稍后重试')
    bots.value = []
  } finally {
    botsLoading.value = false
  }
}

function loadAll(): void {
  void Promise.allSettled([
    loadPlugins(),
    loadAgent(),
    loadNotes(),
    loadSchedule(),
    loadDrive(),
    loadBots()
  ])
}

/* -------------------------------- 概览 ---------------------------------- */

const greeting = computed(() => {
  const hour = new Date().getHours()
  if (hour < 6) return '夜深了'
  if (hour < 12) return '早上好'
  if (hour < 14) return '中午好'
  if (hour < 18) return '下午好'
  return '晚上好'
})

const displayName = computed(() => (session.user?.name ?? '').trim() || '同事')
const displayDept = computed(() => (session.user?.dept ?? '').trim() || '零号员工')
const avatarText = computed(() => displayName.value.charAt(0) || '?')

const agentSubtitle = computed(() =>
  agentStatusSubtitle(agentStatus.value, agentUnavailable.value)
)

function sessionTime(sessionItem: AgentSession): string {
  return sessionItem.lastAccessed === null ? '' : formatMessageTime(sessionItem.lastAccessed)
}

function openPlatform(path: string): void {
  window.open(path, '_blank', 'noopener,noreferrer')
}

/* ------------------------------ 常用工具 --------------------------------- */

const meetingDialogOpen = ref(false)

function pickAllDayStart(): Date {
  const next = new Date()
  next.setHours(next.getHours() + 1, 0, 0, 0)
  return next
}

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
    run: () => openPlatform('/agent/')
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
    path: '/agent/',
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

/* ----------------------------- 工作台子页面 ----------------------------- */

const subpage = ref<Subpage>(null)
const noteEditorId = ref<string | null>(null)
const noteEditorNotebooks = ref<RagNotebook[]>([])
const noteEditorParent = ref<'home' | 'notes'>('notes')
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
  noteEditorParent.value = 'notes'
  subpage.value = 'note-editor'
}

async function loadNotebooksForEditor(): Promise<RagNotebook[]> {
  try {
    return await notesApi.listNotebooks()
  } catch {
    return []
  }
}

async function openExistingNoteFromHome(id: string): Promise<void> {
  const books = await loadNotebooksForEditor()
  noteEditorId.value = id
  noteEditorInitialNotebookId.value = null
  noteEditorNotebooks.value = books
  noteEditorParent.value = 'home'
  subpage.value = 'note-editor'
}

async function openCreateNoteFromHome(): Promise<void> {
  const books = await loadNotebooksForEditor()
  noteEditorId.value = null
  noteEditorInitialNotebookId.value = null
  noteEditorNotebooks.value = books
  noteEditorParent.value = 'home'
  subpage.value = 'note-editor'
}

function closeNoteEditor(): void {
  if (noteEditorParent.value === 'home') {
    subpage.value = null
  } else {
    subpage.value = 'notes'
  }
}

function onNoteSaved(): void {
  closeNoteEditor()
  void loadAll()
}

function onScheduleBack(): void {
  subpage.value = null
  void loadSchedule()
}

function onDriveBack(): void {
  subpage.value = null
  void loadDrive()
}

/* -------------------------------- 日程编辑 ------------------------------- */

const scheduleEditorOpen = ref(false)
const scheduleEditing = ref<CalendarEvent | null>(null)
const scheduleEditorStart = ref<Date | null>(null)

function openScheduleCreate(): void {
  scheduleEditing.value = null
  scheduleEditorStart.value = pickAllDayStart()
  scheduleEditorOpen.value = true
}

function openScheduleEdit(event: CalendarEvent): void {
  scheduleEditing.value = event
  scheduleEditorStart.value = null
  scheduleEditorOpen.value = true
}

function closeScheduleEditor(): void {
  scheduleEditorOpen.value = false
  scheduleEditing.value = null
  scheduleEditorStart.value = null
}

function onScheduleSaved(): void {
  closeScheduleEditor()
  void loadSchedule()
}

/* ------------------------------ 智能助手 -------------------------------- */

const openingBotId = ref<string | null>(null)

function botInitial(bot: UserSummary): string {
  return (bot.name.trim().charAt(0) || '?').toUpperCase()
}

function botSubtitle(bot: UserSummary): string {
  const dept = bot.dept.trim()
  return dept === '' ? 'AI 助手' : `${dept} · AI 助手`
}

async function openBot(bot: UserSummary): Promise<void> {
  if (openingBotId.value !== null) return
  openingBotId.value = bot.id
  try {
    const result = await api.post<{ conversation: { id: string } }>(
      '/api/conversations/direct',
      { userId: bot.id }
    )
    emit('openChat', result.conversation.id)
  } catch (err) {
    ElMessage.error(messageOf(err, '打开对话失败，请稍后重试'))
  } finally {
    openingBotId.value = null
  }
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
  loadAll()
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
        <ElButton text title="刷新工作台" :disabled="refreshing" @click="loadAll">
          <AppIcon name="refresh" :size="17" />
          <span class="workbench__refresh-text">刷新</span>
        </ElButton>
      </div>
    </header>

    <div class="workbench__body im-scroll">
      <div class="workbench__inner">
        <!-- 概览 -->
        <section class="wb-overview" aria-label="工作台概览">
          <div class="wb-overview__head">
            <span class="wb-overview__avatar" aria-hidden="true">{{ avatarText }}</span>
            <div class="wb-overview__text">
              <h2 class="wb-overview__greeting im-truncate">
                {{ greeting }}，{{ displayName }}
                <span v-if="session.user?.isAdmin === true" class="wb-overview__admin">管理员</span>
              </h2>
              <p class="wb-overview__sub im-truncate">{{ displayDept }} · 今天也要高效协作</p>
            </div>
          </div>
          <div class="wb-overview__stats">
            <button type="button" class="wb-stat" @click="emit('openTab', 'chat')">
              <strong class="wb-stat__value im-num" style="color: var(--im-accent)">
                {{ chat.totalUnread }}
              </strong>
              <span class="wb-stat__label">未读消息</span>
            </button>
            <button type="button" class="wb-stat" @click="emit('openCalls')">
              <strong
                class="wb-stat__value im-num"
                :style="{ color: callHistory.unseenMissedCount > 0 ? 'var(--im-danger)' : 'var(--im-text-tertiary)' }"
              >
                {{ callHistory.unseenMissedCount }}
              </strong>
              <span class="wb-stat__label">未接来电</span>
            </button>
            <div class="wb-stat">
              <strong class="wb-stat__value im-num" style="color: #7c3aed">
                {{ loadingPlugins ? '…' : enabledPlugins.length }}
              </strong>
              <span class="wb-stat__label">已启用插件</span>
            </div>
          </div>
        </section>

        <!-- Agent（零号员工） -->
        <section class="wb-agent" aria-label="Agent 零号员工">
          <div class="wb-agent__top">
            <span class="wb-agent__logo" aria-hidden="true">
              <AppIcon name="sparkles" :size="24" />
            </span>
            <div class="wb-agent__text">
              <h2 class="wb-agent__title">Agent</h2>
              <p class="wb-agent__sub">
                <span
                  class="wb-agent__dot"
                  :class="{
                    'is-ok': agentStatus !== null && !agentLoading,
                    'is-loading': agentLoading,
                    'is-error': agentStatus === null && !agentLoading
                  }"
                  aria-hidden="true"
                />
                <span class="im-truncate">{{ agentSubtitle }}</span>
              </p>
            </div>
            <button type="button" class="wb-agent__enter" @click="openPlatform('/agent/')">
              进入
            </button>
          </div>

          <div class="wb-agent__links">
            <button type="button" class="wb-agent__link" @click="openPlatform('/agent/')">
              <AppIcon name="chat" :size="14" />
              <span>智能对话</span>
            </button>
            <button type="button" class="wb-agent__link" @click="openPlatform('/rag/')">
              <AppIcon name="note" :size="14" />
              <span>知识库</span>
            </button>
            <button type="button" class="wb-agent__link" @click="openPlatform('/market/')">
              <AppIcon name="store" :size="14" />
              <span>能力市场</span>
            </button>
          </div>

          <div v-if="agentSessions.length > 0" class="wb-agent__sessions">
            <p class="wb-agent__sessions-label">最近对话</p>
            <button
              v-for="item in agentSessions"
              :key="item.id"
              type="button"
              class="wb-agent__session"
              @click="openPlatform('/agent/')"
            >
              <AppIcon name="chat" :size="13" />
              <span class="wb-agent__session-title im-truncate">{{ item.title }}</span>
              <span class="wb-agent__session-time im-num">{{ sessionTime(item) }}</span>
            </button>
          </div>
        </section>

        <!-- 常用工具 -->
        <section class="wb-section" aria-label="常用工具">
          <h2 class="wb-section__title">常用工具</h2>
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

        <!-- 笔记 -->
        <section class="wb-section" aria-label="笔记">
          <div class="wb-section__head">
            <h2 class="wb-section__title">笔记</h2>
            <div class="wb-section__actions">
              <button
                type="button"
                class="wb-icon-action"
                title="新建笔记"
                aria-label="新建笔记"
                @click="openCreateNoteFromHome"
              >
                <AppIcon name="plus" :size="17" />
              </button>
              <button type="button" class="wb-link" @click="openNotesPage">全部</button>
            </div>
          </div>
          <div class="wb-card">
            <div v-if="notesLoading && recentNotes.length === 0" class="wb-card-state">
              <span class="wb-mini-spinner" aria-hidden="true" />
              <span>正在加载笔记…</span>
            </div>
            <div v-else-if="notesError !== ''" class="wb-card-state">
              <AppIcon name="warning" :size="17" />
              <span class="wb-card-state__text im-truncate">笔记加载失败：{{ notesError }}</span>
              <button type="button" class="wb-link" @click="loadNotes">重试</button>
            </div>
            <div v-else-if="recentNotes.length === 0" class="wb-card-state">
              <AppIcon name="note" :size="18" />
              <span class="wb-card-state__text">还没有笔记，记录第一条想法吧</span>
              <button type="button" class="wb-link" @click="openCreateNoteFromHome">新建</button>
            </div>
            <template v-else>
              <button
                v-for="note in recentNotes"
                :key="note.id"
                type="button"
                class="wb-row"
                @click="openExistingNoteFromHome(note.id)"
              >
                <span class="wb-row__icon wb-row__icon--note" aria-hidden="true">
                  {{ note.icon === '' ? '📄' : note.icon }}
                </span>
                <span class="wb-row__main">
                  <span class="wb-row__title im-truncate">{{ note.title }}</span>
                </span>
                <AppIcon name="chevron-right" :size="16" class="wb-row__arrow" />
              </button>
            </template>
          </div>
        </section>

        <!-- 日程 -->
        <section class="wb-section" aria-label="日程">
          <div class="wb-section__head">
            <h2 class="wb-section__title">日程</h2>
            <div class="wb-section__actions">
              <button
                type="button"
                class="wb-icon-action"
                title="新建日程"
                aria-label="新建日程"
                @click="openScheduleCreate"
              >
                <AppIcon name="plus" :size="17" />
              </button>
              <button type="button" class="wb-link" @click="openSchedulePage">全部</button>
            </div>
          </div>
          <div class="wb-card">
            <div v-if="scheduleLoading && upcomingEvents.length === 0" class="wb-card-state">
              <span class="wb-mini-spinner" aria-hidden="true" />
              <span>正在加载日程…</span>
            </div>
            <div v-else-if="scheduleError !== ''" class="wb-card-state">
              <AppIcon name="warning" :size="17" />
              <span class="wb-card-state__text im-truncate">日程加载失败：{{ scheduleError }}</span>
              <button type="button" class="wb-link" @click="loadSchedule">重试</button>
            </div>
            <div v-else-if="upcomingEvents.length === 0" class="wb-card-state">
              <AppIcon name="calendar" :size="18" />
              <span class="wb-card-state__text">接下来 30 天没有日程</span>
              <button type="button" class="wb-link" @click="openScheduleCreate">新建</button>
            </div>
            <template v-else>
              <button
                v-for="event in upcomingEvents"
                :key="event.id"
                type="button"
                class="wb-row"
                @click="openScheduleEdit(event)"
              >
                <span class="wb-row__icon wb-row__icon--schedule" aria-hidden="true">
                  <AppIcon name="calendar" :size="17" />
                </span>
                <span class="wb-row__main">
                  <span class="wb-row__title im-truncate">{{ event.title }}</span>
                  <span class="wb-row__sub im-truncate">
                    {{ formatEventBrief(event) }}
                    <template v-if="event.location.trim() !== ''"> · {{ event.location }}</template>
                  </span>
                </span>
                <AppIcon name="chevron-right" :size="16" class="wb-row__arrow" />
              </button>
            </template>
          </div>
        </section>

        <!-- 云盘 -->
        <section class="wb-section" aria-label="云盘">
          <div class="wb-section__head">
            <h2 class="wb-section__title">云盘</h2>
            <div class="wb-section__actions">
              <button type="button" class="wb-link" @click="openDrivePage">打开云盘</button>
            </div>
          </div>
          <div class="wb-card">
            <div v-if="driveLoading && driveListing === null" class="wb-card-state">
              <span class="wb-mini-spinner" aria-hidden="true" />
              <span>正在加载云盘…</span>
            </div>
            <div v-else-if="driveError !== ''" class="wb-card-state">
              <AppIcon name="warning" :size="17" />
              <span class="wb-card-state__text im-truncate">云盘加载失败：{{ driveError }}</span>
              <button type="button" class="wb-link" @click="loadDrive">重试</button>
            </div>
            <template v-else-if="driveListing !== null">
              <button type="button" class="wb-row" @click="openDrivePage">
                <span class="wb-row__icon wb-row__icon--drive" aria-hidden="true">
                  <AppIcon name="cloud" :size="18" />
                </span>
                <span class="wb-row__main">
                  <span class="wb-row__title">个人云盘</span>
                  <span class="wb-row__sub im-truncate">
                    已用 {{ formatFileSize(driveListing.usedBytes) }} · {{ driveListing.totalItems }} 个项目
                    <template v-if="driveListing.trashCount > 0">
                      · 回收站 {{ driveListing.trashCount }}
                    </template>
                  </span>
                </span>
                <AppIcon name="chevron-right" :size="16" class="wb-row__arrow" />
              </button>
              <template v-if="driveListing.items.length > 0">
                <button
                  v-for="item in driveListing.items.slice(0, 3)"
                  :key="item.id"
                  type="button"
                  class="wb-row wb-row--compact"
                  @click="openDrivePage"
                >
                  <span
                    class="wb-row__item-icon"
                    :class="item.kind === 'folder' ? 'is-folder' : 'is-file'"
                    aria-hidden="true"
                  >
                    <AppIcon :name="item.kind === 'folder' ? 'folder' : 'file'" :size="18" />
                  </span>
                  <span class="wb-row__main">
                    <span class="wb-row__title im-truncate">{{ item.name }}</span>
                  </span>
                  <span class="wb-row__meta im-num">
                    {{ item.kind === 'folder' ? '文件夹' : formatFileSize(item.size) }}
                  </span>
                </button>
              </template>
              <div v-else class="wb-card-state">
                <AppIcon name="folder" :size="18" />
                <span class="wb-card-state__text">云盘还是空的，去上传第一个文件吧</span>
                <button type="button" class="wb-link" @click="openDrivePage">去上传</button>
              </div>
            </template>
          </div>
        </section>

        <!-- 智能助手 -->
        <section class="wb-section" aria-label="智能助手">
          <div class="wb-section__head">
            <h2 class="wb-section__title">智能助手</h2>
          </div>
          <div class="wb-card">
            <div v-if="botsLoading && bots.length === 0" class="wb-card-state">
              <span class="wb-mini-spinner" aria-hidden="true" />
              <span>正在加载智能助手…</span>
            </div>
            <div v-else-if="botsError !== ''" class="wb-card-state">
              <AppIcon name="warning" :size="17" />
              <span class="wb-card-state__text im-truncate">智能助手加载失败：{{ botsError }}</span>
              <button type="button" class="wb-link" @click="loadBots">重试</button>
            </div>
            <div v-else-if="bots.length === 0" class="wb-card-state">
              <AppIcon name="sparkles" :size="18" />
              <span class="wb-card-state__text">暂无可用 AI 机器人，管理员可在管理后台创建并绑定到 IM</span>
            </div>
            <template v-else>
              <button
                v-for="bot in bots"
                :key="bot.id"
                type="button"
                class="wb-row"
                :disabled="openingBotId !== null"
                @click="openBot(bot)"
              >
                <span class="wb-row__avatar" aria-hidden="true">{{ botInitial(bot) }}</span>
                <span class="wb-row__main">
                  <span class="wb-row__title im-truncate">
                    {{ bot.name }}
                    <span class="wb-row__ai-tag">AI</span>
                  </span>
                  <span class="wb-row__sub im-truncate">{{ botSubtitle(bot) }}</span>
                </span>
                <AppIcon name="chevron-right" :size="16" class="wb-row__arrow" />
              </button>
            </template>
          </div>
        </section>

        <!-- 平台入口 -->
        <section class="wb-section" aria-label="零号员工平台">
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
  gap: 18px;
}

.workbench__footnote {
  padding-top: 2px;
  color: var(--im-text-quaternary);
  font-size: 11.5px;
  text-align: center;
}

/* --- 概览 --- */
.wb-overview {
  padding: 16px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-lg);
  background: var(--im-bg-surface);
  box-shadow: var(--im-shadow-xs);
}

.wb-overview__head {
  display: flex;
  align-items: center;
  gap: 12px;
}

.wb-overview__avatar {
  display: grid;
  width: 46px;
  height: 46px;
  flex: none;
  place-items: center;
  border: 1px solid var(--im-accent-border);
  border-radius: var(--im-radius-md);
  background: var(--im-accent-soft);
  color: var(--im-accent);
  font-size: var(--im-font-18);
  font-weight: var(--im-weight-semibold);
  user-select: none;
}

.wb-overview__text {
  min-width: 0;
  flex: 1;
}

.wb-overview__greeting {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--im-text);
  font-size: 17px;
  font-weight: var(--im-weight-bold);
  line-height: 24px;
}

.wb-overview__admin {
  flex: none;
  padding: 1px 7px;
  border-radius: 7px;
  background: var(--im-warning-soft);
  color: var(--im-warning);
  font-size: 10px;
  font-weight: var(--im-weight-semibold);
}

.wb-overview__sub {
  margin-top: 2px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
}

.wb-overview__stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  margin-top: 14px;
}

.wb-stat {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
  padding: 9px 10px;
  border: 0;
  border-radius: var(--im-radius-md);
  background: var(--im-bg-subtle);
  text-align: left;
  transition: background-color var(--im-duration) var(--im-ease);
}

button.wb-stat:hover {
  background: var(--im-bg-hover);
}

.wb-stat__value {
  flex: none;
  font-size: var(--im-font-20);
  font-weight: var(--im-weight-bold);
  line-height: 22px;
}

.wb-stat__label {
  min-width: 0;
  overflow: hidden;
  color: var(--im-text-tertiary);
  font-size: 11.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* --- Agent 卡片 --- */
.wb-agent {
  padding: 16px;
  border-radius: var(--im-radius-lg);
  background: linear-gradient(135deg, #1d4ed8 0%, #2563eb 52%, #3b82f6 100%);
  box-shadow: 0 8px 20px -10px rgba(37, 99, 235, 0.5);
  color: #ffffff;
}

.wb-agent__top {
  display: flex;
  align-items: center;
  gap: 12px;
}

.wb-agent__logo {
  display: grid;
  width: 46px;
  height: 46px;
  flex: none;
  place-items: center;
  border: 1px solid rgba(255, 255, 255, 0.22);
  border-radius: 13px;
  background: rgba(255, 255, 255, 0.18);
}

.wb-agent__text {
  min-width: 0;
  flex: 1;
}

.wb-agent__title {
  font-size: 17px;
  font-weight: var(--im-weight-bold);
  line-height: 22px;
  letter-spacing: 0.2px;
}

.wb-agent__sub {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 3px;
  color: rgba(255, 255, 255, 0.86);
  font-size: var(--im-font-12);
  line-height: 17px;
}

.wb-agent__dot {
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: 50%;
  background: #fca5a5;
}

.wb-agent__dot.is-ok {
  background: #86efac;
}

.wb-agent__dot.is-loading {
  background: #fde68a;
  animation: wb-agent-pulse 1s ease-in-out infinite;
}

@keyframes wb-agent-pulse {
  50% {
    opacity: 0.35;
  }
}

.wb-agent__enter {
  height: 34px;
  flex: none;
  padding: 0 14px;
  border-radius: 10px;
  background: #ffffff;
  color: var(--im-accent);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-bold);
  transition: opacity var(--im-duration) var(--im-ease);
}

.wb-agent__enter:hover {
  opacity: 0.9;
}

.wb-agent__links {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
  margin-top: 14px;
}

.wb-agent__link {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 8px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 10px;
  background: rgba(255, 255, 255, 0.14);
  color: #ffffff;
  font-size: 12px;
  font-weight: var(--im-weight-semibold);
  transition: background-color var(--im-duration) var(--im-ease);
}

.wb-agent__link:hover {
  background: rgba(255, 255, 255, 0.22);
}

.wb-agent__link span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wb-agent__sessions {
  margin-top: 14px;
  padding: 8px 12px 6px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.12);
}

.wb-agent__sessions-label {
  margin-bottom: 2px;
  color: rgba(255, 255, 255, 0.78);
  font-size: 10.5px;
  font-weight: var(--im-weight-semibold);
}

.wb-agent__session {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 6px;
  padding: 5px 0;
  color: #ffffff;
  text-align: left;
}

.wb-agent__session:hover .wb-agent__session-title {
  text-decoration: underline;
}

.wb-agent__session-title {
  min-width: 0;
  flex: 1;
  font-size: var(--im-font-12);
}

.wb-agent__session-time {
  flex: none;
  color: rgba(255, 255, 255, 0.72);
  font-size: 10.5px;
}

/* --- 区块通用 --- */
.wb-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.wb-section__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 26px;
  padding: 0 4px;
}

.wb-section__title {
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-semibold);
}

.wb-section > .wb-section__title {
  padding: 0 4px;
}

.wb-section__actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.wb-icon-action {
  display: grid;
  width: 28px;
  height: 28px;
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

.wb-row {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 10px;
  padding: 10px 12px 10px 12px;
  border-top: 1px solid var(--im-border-weak);
  background: transparent;
  text-align: left;
  transition: background-color var(--im-duration) var(--im-ease);
}

.wb-row:first-child {
  border-top: 0;
}

.wb-row:hover:not(:disabled) {
  background: var(--im-accent-soft);
}

.wb-row:disabled {
  opacity: 0.65;
  cursor: progress;
}

.wb-row--compact {
  padding-top: 8px;
  padding-bottom: 8px;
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

.wb-row__icon--note {
  background: var(--im-accent-soft);
}

.wb-row__icon--schedule {
  background: #7c3aed14;
  color: #7c3aed;
}

.wb-row__icon--drive {
  background: #0284c714;
  color: #0284c7;
}

.wb-row__item-icon {
  display: grid;
  width: 26px;
  height: 26px;
  flex: none;
  place-items: center;
  border-radius: 7px;
}

.wb-row__item-icon.is-folder {
  background: var(--im-warning-soft);
  color: var(--im-warning);
}

.wb-row__item-icon.is-file {
  background: var(--im-accent-soft);
  color: var(--im-accent);
}

.wb-row__avatar {
  display: grid;
  width: 36px;
  height: 36px;
  flex: none;
  place-items: center;
  border-radius: 50%;
  background: var(--im-accent-soft);
  color: var(--im-accent);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
}

.wb-row__main {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 2px;
}

.wb-row__title {
  display: flex;
  align-items: center;
  gap: 5px;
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

.wb-row__meta {
  flex: none;
  color: var(--im-text-quaternary);
  font-size: 11px;
}

.wb-row__arrow {
  flex: none;
  color: var(--im-text-quaternary);
}

.wb-row__ai-tag {
  flex: none;
  padding: 0 5px;
  border-radius: 5px;
  background: var(--im-accent-soft);
  color: var(--im-accent);
  font-size: 10px;
  font-weight: var(--im-weight-semibold);
  line-height: 16px;
}

/* --- 常用工具宫格 --- */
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

/* --- 群选择器 --- */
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
    gap: 16px;
  }

  .wb-overview,
  .wb-agent {
    padding: 14px;
  }

  .wb-agent__enter {
    padding: 0 12px;
  }

  .wb-tools {
    grid-template-columns: repeat(4, minmax(0, 1fr));
    padding: 10px 4px 6px;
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
