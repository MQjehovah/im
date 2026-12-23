<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { ElButton, ElInput, ElMessageBox } from 'element-plus'
import { api, ApiError } from '../api.ts'
import AppIcon from './AppIcon.vue'
import SkeletonList from './SkeletonList.vue'
import UserList from './UserList.vue'
import { withBase } from '../lib/base.ts'
import { formatFileSize } from '../lib/compressImage.ts'
import { todoStats } from '../lib/groupGovernance.ts'
import { formatMessageTime } from '../lib/messageTime.ts'
import {
  ANNOUNCEMENT_TEMPLATES,
  announcementAuthorLabel,
  announcementStatusLabel,
  canManageAnnouncements,
  isoToLocalInput,
  localInputToIso,
  type AnnouncementReadStats,
  type AnnouncementStatus,
  type GroupAnnouncement
} from '../lib/announcements.ts'
import {
  GROUP_MEMBER_LIMIT,
  GROUP_NAME_MAX_LENGTH,
  normalizeMemberIds,
  validateGroupName
} from '../lib/groupMembers.ts'
import { filterUsers, type UserSummary } from '../lib/filter.ts'
import {
  useChatStore,
  type GroupFileItem,
  type GroupMember,
  type GroupRole,
  type GroupTodo
} from '../stores/chat.ts'
import { useSessionStore } from '../stores/session.ts'

/** 群信息面板的标签页：成员 / 群文件 / 群待办 / 公告 */
type InfoTab = 'members' | 'files' | 'todos' | 'announcements'

/**
 * 群聊弹窗：
 * - `create`：输入群名 + 从通讯录勾选成员建群；
 * - `info`：成员列表（角色标记）、改名、拉人、踢人、退群、群文件、待办与公告。
 *
 * 成员选择复用通讯录的 `UserList`（多选模式），不另写一套列表。
 * 接口错误在弹窗内用红色横幅提示；401 直接回登录门（与页面其它地方一致）。
 */
const props = defineProps<{
  mode: 'create' | 'info'
  /** info 模式必填：要管理的群 */
  conversationId: string | null
  /** info 模式可选：打开时定位到的标签页（例如公告条「全部公告」直达公告 Tab） */
  initialTab?: InfoTab
}>()

const emit = defineEmits<{
  close: []
  created: [conversationId: string]
  left: []
}>()

const chat = useChatStore()
const session = useSessionStore()

const selfId = computed(() => session.user?.id ?? '')

/** 通讯录一次拉取上限，与通讯录页/服务端保持一致 */
const DIRECTORY_LIMIT = 500

const directory = ref<UserSummary[]>([])
const directoryLoading = ref(true)
const directoryError = ref('')
const q = ref('')

/** 接口错误与操作结果提示 */
const actionError = ref('')
const notice = ref('')
const busy = ref(false)

/** 建群/拉人共用的勾选结果 */
const picked = ref<string[]>([])

/** 建群时的群名 */
const groupName = ref('')

/** info 模式：成员与改名 */
const members = ref<GroupMember[]>([])
const membersLoading = ref(false)
const membersError = ref('')
const renaming = ref(false)
const renameDraft = ref('')
const adding = ref(false)

/** 群公告上限：与服务端 `ANNOUNCEMENT_MAX_LENGTH` 一致 */
const ANNOUNCEMENT_MAX_LENGTH = 2000
/** 待办文本上限：与服务端 `GROUP_TODO_TEXT_MAX_LENGTH` 一致 */
const TODO_TEXT_MAX_LENGTH = 500

/** 群信息面板默认停在成员页；支持从公告条或工作台快捷工具直达指定标签页 */
const tab = ref<InfoTab>(
  props.mode === 'info' && props.initialTab !== undefined ? props.initialTab : 'members'
)

/** 公告发布/编辑表单：只有 owner/admin 能打开；editingAnnouncementId 为 null 表示新建 */
const announcementFormOpen = ref(false)
const editingAnnouncementId = ref<string | null>(null)
const editingAnnouncementStatus = ref<AnnouncementStatus | null>(null)
const announcementDraft = ref('')
const announcementTemplate = ref('')
const announcementPublishAt = ref('')
/** 编辑定时公告时记录原始 ISO 与本地输入值：未改动时原样提交，避免 datetime-local 截断秒导致提前发布 */
const editingPublishAtIso = ref<string | null>(null)
const editingPublishAtLocal = ref('')
const announcementPinned = ref(true)
const announcementError = ref('')
const announcementNotice = ref('')
const announcementBusy = ref(false)
/** 正在确认已读的公告 id：防止连点重复提交 */
const readingAnnouncementId = ref<string | null>(null)

/** 已读统计：按公告 id 记录展开状态、最近一次结果（null 表示加载失败）与加载中 */
const readStatsOpen = ref<Record<string, boolean>>({})
const readStats = ref<Record<string, AnnouncementReadStats | null>>({})
const readStatsLoading = ref<Record<string, boolean>>({})

/** 群文件 / 群待办：数据本身放在 store 缓存里，WS 事件能就地更新 */
const filesLoading = ref(false)
const filesError = ref('')
const todosLoading = ref(false)
const todosError = ref('')
const todoDraft = ref('')
/** '' 表示不指派；否则是成员 userId */
const todoAssignee = ref('')

const files = computed<GroupFileItem[]>(() => {
  const id = props.conversationId
  return id === null ? [] : (chat.groupFiles[id] ?? [])
})

const todos = computed<GroupTodo[]>(() => {
  const id = props.conversationId
  return id === null ? [] : (chat.groupTodos[id] ?? [])
})

const stats = computed(() => todoStats(todos.value))

/** 群公告列表与分页状态放在 store 缓存里，WS 推送与增改后由 store 刷新 */
const announcementList = computed<GroupAnnouncement[]>(() => {
  const id = props.conversationId
  return id === null ? [] : (chat.announcements[id] ?? [])
})

const announcementsLoading = computed(() => {
  const id = props.conversationId
  return id === null ? false : (chat.announcementsLoading[id] ?? false)
})

const announcementsNextCursor = computed<string | null>(() => {
  const id = props.conversationId
  return id === null ? null : (chat.announcementsNextCursor[id] ?? null)
})

/** 公告列表加载失败提示（store 按会话维护）：与「暂无公告」空态区分，失败时显示错误条 + 重试 */
const announcementsError = computed(() => {
  const id = props.conversationId
  return id === null ? '' : (chat.announcementsError[id] ?? '')
})

/** 上一次失败的是否为「加载更多」：决定重试按钮是重拉当前页还是首页 */
const announcementsLoadFailedMore = ref(false)
/** 是否已成功加载过公告列表：未成功过且列表为空时不显示「暂无公告」 */
const announcementsLoaded = ref(false)

/** 公告 Tab 未读角标：已发布且当前用户尚未确认已读的公告数 */
const unreadAnnouncementCount = computed(
  () => announcementList.value.filter((item) => item.status === 'published' && !item.read).length
)

/** 公告作者与未读名单解析用：优先 store 缓存，其次本地成员列表 */
const announcementMembers = computed<ReadonlyArray<{ id: string; name: string }>>(() => {
  const id = props.conversationId
  const cached = id === null ? undefined : chat.groupMembers[id]
  return cached !== undefined && cached.length > 0 ? cached : members.value
})

const announcementFormTitle = computed(() => {
  if (editingAnnouncementId.value === null) return '发布公告'
  if (editingAnnouncementStatus.value === 'canceled') return '重新定时 / 立即发布'
  if (editingAnnouncementStatus.value === 'scheduled') return '编辑定时公告'
  return '编辑公告'
})

/** 提交按钮文案：编辑定时/已取消公告且未填时间时明确提示会立即发布 */
const announcementSubmitLabel = computed(() => {
  if (editingAnnouncementId.value === null) return '发布'
  if (editingAnnouncementStatus.value !== 'published' && announcementPublishAt.value.trim() === '') {
    return '立即发布'
  }
  return '保存'
})

function describe(err: unknown, fallback: string): string {
  if (err instanceof ApiError && err.status === 401) {
    session.user = null
    return ''
  }
  return err instanceof ApiError ? err.message : fallback
}

const conversation = computed(() => {
  const id = props.conversationId
  if (id === null) return null
  return chat.conversations.find((item) => item.id === id) ?? null
})

const displayName = computed(() => {
  const name = conversation.value?.name.trim() ?? ''
  return name === '' ? '群聊' : name
})

const myRole = computed<GroupRole | null>(
  () => members.value.find((member) => member.id === selfId.value)?.role ?? null
)

/** 只有群主/管理员能改名、拉人、踢人、管理公告；普通成员只能退群 */
const canManage = computed(() => canManageAnnouncements(myRole.value))

/** 勾选上限：群成员总数含群主自己 */
const maxSelectable = GROUP_MEMBER_LIMIT - 1

const normalized = computed(() =>
  normalizeMemberIds({ selfId: selfId.value, ids: picked.value, max: maxSelectable })
)

const existingIds = computed(() => new Set(members.value.map((member) => member.id)))

/**
 * 候选成员：建群/拉人都不显示自己（自己自动在群里）；
 * 拉人时已经进群的人也不显示，勾选他们只会得到 skipped。
 */
const candidates = computed<UserSummary[]>(() => {
  const keyword = q.value.trim()
  const matched = keyword === '' ? directory.value : filterUsers(directory.value, keyword)
  return matched.filter(
    (user) => user.id !== selfId.value && !existingIds.value.has(user.id)
  )
})

const candidatesEmptyText = computed(() => {
  if (directoryError.value !== '') return ''
  if (q.value.trim() !== '') return '没有匹配的同事'
  return props.mode === 'create' ? '通讯录里还没有同事' : '没有可添加的同事'
})

function isPicked(user: UserSummary): boolean {
  return picked.value.includes(user.id)
}

/** 多选勾选：超限后只能取消，不能再加；已在群里的人不响应点击 */
function togglePicked(user: UserSummary): void {
  if (isPicked(user)) {
    picked.value = picked.value.filter((id) => id !== user.id)
    return
  }
  if (normalized.value.error !== '') return
  picked.value = [...picked.value, user.id]
}

async function loadDirectory(): Promise<void> {
  directoryLoading.value = true
  directoryError.value = ''
  try {
    const result = await api.get<{ users: UserSummary[] }>(
      `/api/users?limit=${DIRECTORY_LIMIT}`
    )
    directory.value = result.users
  } catch (err) {
    directoryError.value = describe(err, '加载通讯录失败，请检查网络后重试')
  } finally {
    directoryLoading.value = false
  }
}

async function loadMembers(force = false): Promise<void> {
  const id = props.conversationId
  if (id === null) return
  membersLoading.value = true
  membersError.value = ''
  try {
    members.value = await chat.loadGroupMembers(id, { force })
  } catch (err) {
    membersError.value = describe(err, '加载群成员失败，请稍后重试')
  } finally {
    membersLoading.value = false
  }
}

async function submitCreate(): Promise<void> {
  if (busy.value) return
  if (validateGroupName(groupName.value) !== '') return
  if (normalized.value.ids.length === 0) {
    actionError.value = '请至少选择一位成员'
    return
  }
  if (normalized.value.error !== '') {
    actionError.value = normalized.value.error
    return
  }

  busy.value = true
  actionError.value = ''
  try {
    const id = await chat.createGroup(groupName.value.trim(), normalized.value.ids)
    emit('created', id)
  } catch (err) {
    actionError.value = describe(err, '创建群聊失败，请稍后重试')
  } finally {
    busy.value = false
  }
}

function startRename(): void {
  renameDraft.value = displayName.value
  renaming.value = true
  actionError.value = ''
}

async function submitRename(): Promise<void> {
  const id = props.conversationId
  if (id === null || busy.value) return

  const nameError = validateGroupName(renameDraft.value)
  if (nameError !== '') {
    actionError.value = nameError
    return
  }

  busy.value = true
  actionError.value = ''
  try {
    await chat.renameGroup(id, renameDraft.value.trim())
    renaming.value = false
    notice.value = '群名已修改'
  } catch (err) {
    actionError.value = describe(err, '修改群名失败，请稍后重试')
  } finally {
    busy.value = false
  }
}

function startAdd(): void {
  adding.value = true
  picked.value = []
  q.value = ''
  actionError.value = ''
  notice.value = ''
}

async function submitAdd(): Promise<void> {
  const id = props.conversationId
  if (id === null || busy.value) return
  if (normalized.value.ids.length === 0) {
    actionError.value = '请至少选择一位成员'
    return
  }
  if (normalized.value.error !== '') {
    actionError.value = normalized.value.error
    return
  }

  busy.value = true
  actionError.value = ''
  try {
    const result = await chat.addGroupMembers(id, normalized.value.ids)
    members.value = chat.groupMembers[id] ?? members.value
    notice.value =
      result.added === 0
        ? '这些成员已经在群里了'
        : `已添加 ${result.added} 位成员` +
          (result.skipped > 0 ? `，${result.skipped} 人已在群里` : '')
    picked.value = []
    adding.value = false
    q.value = ''
  } catch (err) {
    actionError.value = describe(err, '添加成员失败，请稍后重试')
  } finally {
    busy.value = false
  }
}

/** 成员姓名：待办里的创建者/被指派人只存 id，面板里要显示名字 */
function memberName(userId: string | null): string {
  if (userId === null) return ''
  return members.value.find((member) => member.id === userId)?.name ?? '未知成员'
}

/** 公告里只存 userId：优先显示群成员姓名，取不到时退回 userId 短前缀 */
function announcementMemberLabel(userId: string): string {
  const member = announcementMembers.value.find((item) => item.id === userId)
  const name = member?.name.trim() ?? ''
  return name !== '' ? name : userId.slice(0, 8)
}

function clearAnnouncementFeedback(): void {
  announcementError.value = ''
  announcementNotice.value = ''
}

function resetAnnouncementForm(): void {
  announcementFormOpen.value = false
  editingAnnouncementId.value = null
  editingAnnouncementStatus.value = null
  announcementDraft.value = ''
  announcementTemplate.value = ''
  announcementPublishAt.value = ''
  editingPublishAtIso.value = null
  editingPublishAtLocal.value = ''
  announcementPinned.value = true
}

function startCreateAnnouncement(): void {
  if (!canManage.value) return
  resetAnnouncementForm()
  clearAnnouncementFeedback()
  announcementPinned.value = true
  announcementFormOpen.value = true
}

function startEditAnnouncement(item: GroupAnnouncement): void {
  if (!canManage.value) return
  clearAnnouncementFeedback()
  editingAnnouncementId.value = item.id
  editingAnnouncementStatus.value = item.status
  announcementDraft.value = item.content
  announcementTemplate.value = ''
  // 已发布公告不能改定时时间（提交时不带 publishAt）；
  // 已取消的默认留空 = 立即发布，需要重新定时由管理员在表单里选择未来时间
  if (item.status === 'scheduled') {
    const local = isoToLocalInput(item.publishAt)
    announcementPublishAt.value = local
    editingPublishAtLocal.value = local
    editingPublishAtIso.value = local === '' ? null : item.publishAt
  } else {
    announcementPublishAt.value = ''
    editingPublishAtLocal.value = ''
    editingPublishAtIso.value = null
  }
  announcementPinned.value = item.pinned
  announcementFormOpen.value = true
}

function cancelAnnouncementForm(): void {
  resetAnnouncementForm()
  clearAnnouncementFeedback()
}

/** 选择模板后填入/覆盖正文，仍可继续手动编辑；清空选择（打开编辑表单时复位）不触发覆盖 */
watch(announcementTemplate, (selected) => {
  const template = ANNOUNCEMENT_TEMPLATES.find((item) => item.id === selected)
  if (template === undefined) return
  announcementDraft.value = template.content
})

async function submitAnnouncementForm(): Promise<void> {
  const id = props.conversationId
  if (id === null || announcementBusy.value || !canManage.value) return
  clearAnnouncementFeedback()

  const content = announcementDraft.value.trim()
  if (content === '') {
    announcementError.value = '公告内容不能为空'
    return
  }
  if (content.length > ANNOUNCEMENT_MAX_LENGTH) {
    announcementError.value = `公告内容不能超过 ${ANNOUNCEMENT_MAX_LENGTH} 字`
    return
  }

  const editingId = editingAnnouncementId.value
  const editingStatus = editingAnnouncementStatus.value
  // 已发布公告接口不接受 publishAt；仅新建与定时/已取消公告解析定时输入
  const withSchedule = editingId === null || editingStatus !== 'published'
  let publishAt: string | null = null
  if (withSchedule && announcementPublishAt.value.trim() !== '') {
    const unchangedScheduled =
      editingStatus === 'scheduled' &&
      editingPublishAtIso.value !== null &&
      announcementPublishAt.value === editingPublishAtLocal.value
    publishAt = unchangedScheduled
      ? editingPublishAtIso.value
      : localInputToIso(announcementPublishAt.value)
    if (publishAt === null) {
      announcementError.value = '定时发布时间格式不正确'
      return
    }
  }

  announcementBusy.value = true
  try {
    let ok = false
    if (editingId === null) {
      ok = await chat.createAnnouncement(id, {
        content,
        ...(publishAt === null ? {} : { publishAt }),
        pinned: announcementPinned.value
      })
    } else if (editingStatus === 'published') {
      // 已发布公告只提交正文与置顶；服务端不接受修改定时时间
      ok = await chat.updateAnnouncement(id, editingId, {
        content,
        pinned: announcementPinned.value
      })
    } else {
      ok = await chat.updateAnnouncement(id, editingId, {
        content,
        // null 表示立即发布，store 会转换成当前时间 ISO 再提交
        publishAt,
        pinned: announcementPinned.value
      })
    }
    if (!ok) {
      announcementError.value = chat.error !== '' ? chat.error : '操作失败，请稍后重试'
      return
    }
    const immediate =
      editingId !== null && editingStatus !== 'published' && publishAt === null
    announcementNotice.value =
      editingId === null ? '公告已发布' : immediate ? '公告已立即发布' : '公告已保存'
    resetAnnouncementForm()
    if (editingId !== null) {
      // 编辑正文后服务端会清空已读回执：作废本地统计缓存，展开时重新加载
      invalidateReadStats(editingId)
      if (readStatsOpen.value[editingId] === true) {
        const edited = announcementList.value.find((item) => item.id === editingId)
        if (edited !== undefined && edited.status === 'published') void refreshReadStats(edited)
      }
    }
  } finally {
    announcementBusy.value = false
  }
}

/** 置顶/取消置顶：仅已发布公告的当前置顶状态可切换 */
async function togglePinAnnouncement(item: GroupAnnouncement): Promise<void> {
  const id = props.conversationId
  if (id === null || announcementBusy.value || !canManage.value) return
  if (item.status !== 'published') return
  clearAnnouncementFeedback()
  announcementBusy.value = true
  try {
    const ok = await chat.updateAnnouncement(id, item.id, { pinned: !item.pinned })
    if (!ok) {
      announcementError.value = chat.error !== '' ? chat.error : '更新置顶状态失败，请稍后重试'
      return
    }
    announcementNotice.value = item.pinned ? '已取消置顶' : '已置顶为当前公告'
  } finally {
    announcementBusy.value = false
  }
}

/** 取消定时公告：二次确认后调用 store；成功后可在「已取消」中重新定时或立即发布 */
async function cancelScheduledAnnouncement(item: GroupAnnouncement): Promise<void> {
  const id = props.conversationId
  if (id === null || announcementBusy.value || !canManage.value) return
  if (item.status !== 'scheduled') return
  try {
    await ElMessageBox.confirm(
      '取消后该公告不会按时发布，之后可在「已取消」中重新定时或立即发布。确定取消吗？',
      '取消定时公告',
      { confirmButtonText: '确定取消', cancelButtonText: '再想想', type: 'warning' }
    )
  } catch {
    // 用户点了取消：什么都不做
    return
  }
  clearAnnouncementFeedback()
  announcementBusy.value = true
  try {
    const ok = await chat.updateAnnouncement(id, item.id, { cancel: true })
    if (!ok) {
      announcementError.value = chat.error !== '' ? chat.error : '取消定时公告失败，请稍后重试'
      return
    }
    announcementNotice.value = '已取消定时发布'
    if (editingAnnouncementId.value === item.id) resetAnnouncementForm()
  } finally {
    announcementBusy.value = false
  }
}

/** 确认已读：成功后 store 就地更新列表与当前公告的已读标记 */
async function confirmAnnouncementRead(item: GroupAnnouncement): Promise<void> {
  const id = props.conversationId
  if (id === null || item.status !== 'published' || item.read) return
  if (readingAnnouncementId.value !== null) return
  clearAnnouncementFeedback()
  readingAnnouncementId.value = item.id
  let ok = false
  try {
    await chat.markAnnouncementRead(id, item.id)
    ok = chat.announcements[id]?.find((entry) => entry.id === item.id)?.read === true
  } finally {
    readingAnnouncementId.value = null
  }
  if (!ok) {
    announcementError.value = chat.error !== '' ? chat.error : '确认公告已读失败，请稍后重试'
    return
  }
  // 当前用户已读会影响已读人数：作废缓存，统计展开时顺手刷新
  invalidateReadStats(item.id)
  if (readStatsOpen.value[item.id] === true) void refreshReadStats(item)
}

function invalidateReadStats(announcementId: string): void {
  if (!(announcementId in readStats.value)) return
  const next = { ...readStats.value }
  delete next[announcementId]
  readStats.value = next
}

async function refreshReadStats(item: GroupAnnouncement): Promise<void> {
  const id = props.conversationId
  if (id === null || !canManage.value) return
  if (readStatsLoading.value[item.id] === true) return
  readStatsLoading.value = { ...readStatsLoading.value, [item.id]: true }
  try {
    const result = await chat.loadAnnouncementReads(id, item.id)
    readStats.value = { ...readStats.value, [item.id]: result }
  } finally {
    readStatsLoading.value = { ...readStatsLoading.value, [item.id]: false }
  }
}

function toggleReadStats(item: GroupAnnouncement): void {
  if (!canManage.value || item.status !== 'published') return
  const isOpen = readStatsOpen.value[item.id] === true
  readStatsOpen.value = { ...readStatsOpen.value, [item.id]: !isOpen }
  if (!isOpen && readStats.value[item.id] === undefined) {
    void refreshReadStats(item)
  }
}

function hasReadStats(announcementId: string): boolean {
  const stats = readStats.value[announcementId]
  return stats !== undefined && stats !== null
}

async function loadAnnouncements(more = false): Promise<void> {
  const id = props.conversationId
  if (id === null) return
  // 加载失败由 store 写入 chat.announcementsError（同时写全局 chat.error），面板内据此显示错误条
  await chat.loadAnnouncements(id, more ? { more: true } : {})
  const failed = (chat.announcementsError[id] ?? '') !== ''
  announcementsLoaded.value = !failed
  announcementsLoadFailedMore.value = failed && more
}

/** 失败重试：续页失败重拉当前页（游标未推进），首页失败重拉首页 */
function retryAnnouncements(): void {
  if (announcementsLoading.value) return
  void loadAnnouncements(announcementsLoadFailedMore.value)
}

async function loadMoreAnnouncements(): Promise<void> {
  if (announcementsLoading.value) return
  await loadAnnouncements(true)
}

function switchTab(next: InfoTab): void {
  tab.value = next
  if (next === 'files' && files.value.length === 0) void loadFiles()
  if (next === 'todos') void loadTodos()
  if (next === 'announcements') {
    // 切到公告 Tab 即刷新列表；成员列表用于作者/未读名单，未加载时补拉
    void loadAnnouncements()
    if (members.value.length === 0 && !membersLoading.value) void loadMembers()
  }
}

async function loadFiles(force = false): Promise<void> {
  const id = props.conversationId
  if (id === null) return
  filesLoading.value = true
  filesError.value = ''
  try {
    await chat.loadGroupFiles(id, { force })
  } catch (err) {
    filesError.value = describe(err, '加载群文件失败，请稍后重试')
  } finally {
    filesLoading.value = false
  }
}

async function loadTodos(force = false): Promise<void> {
  const id = props.conversationId
  if (id === null) return
  todosLoading.value = true
  todosError.value = ''
  try {
    await chat.loadGroupTodos(id, { force })
  } catch (err) {
    todosError.value = describe(err, '加载待办失败，请稍后重试')
  } finally {
    todosLoading.value = false
  }
}

async function submitTodo(): Promise<void> {
  const id = props.conversationId
  if (id === null || busy.value) return
  const text = todoDraft.value.trim()
  if (text === '') {
    actionError.value = '待办内容不能为空'
    return
  }
  if (text.length > TODO_TEXT_MAX_LENGTH) {
    actionError.value = `待办内容不能超过 ${TODO_TEXT_MAX_LENGTH} 字`
    return
  }

  busy.value = true
  actionError.value = ''
  try {
    await chat.createGroupTodo(
      id,
      text,
      todoAssignee.value === '' ? undefined : todoAssignee.value
    )
    todoDraft.value = ''
    todoAssignee.value = ''
    notice.value = '待办已创建'
  } catch (err) {
    actionError.value = describe(err, '创建待办失败，请稍后重试')
  } finally {
    busy.value = false
  }
}

/** 勾选权限与服务端一致：创建者或被指派人 */
function canToggleTodo(todo: GroupTodo): boolean {
  return todo.creatorId === selfId.value || todo.assigneeId === selfId.value
}

/** 删除权限与服务端一致：创建者或群主/管理员 */
function canDeleteTodo(todo: GroupTodo): boolean {
  return canManage.value || todo.creatorId === selfId.value
}

async function toggleTodo(todo: GroupTodo): Promise<void> {
  const id = props.conversationId
  if (id === null || busy.value || !canToggleTodo(todo)) return

  busy.value = true
  actionError.value = ''
  try {
    await chat.setGroupTodoDone(id, todo.id, !todo.done)
  } catch (err) {
    actionError.value = describe(err, '更新待办失败，请稍后重试')
  } finally {
    busy.value = false
  }
}

async function removeTodo(todo: GroupTodo): Promise<void> {
  const id = props.conversationId
  if (id === null || busy.value || !canDeleteTodo(todo)) return

  busy.value = true
  actionError.value = ''
  try {
    await chat.deleteGroupTodo(id, todo.id)
    notice.value = '待办已删除'
  } catch (err) {
    actionError.value = describe(err, '删除待办失败，请稍后重试')
  } finally {
    busy.value = false
  }
}

async function kick(member: GroupMember): Promise<void> {
  const id = props.conversationId
  if (id === null || busy.value) return

  busy.value = true
  actionError.value = ''
  try {
    await chat.removeGroupMember(id, member.id)
    members.value = chat.groupMembers[id] ?? members.value
    notice.value = `已将 ${member.name} 移出群聊`
  } catch (err) {
    actionError.value = describe(err, '移除成员失败，请稍后重试')
  } finally {
    busy.value = false
  }
}

async function leaveGroup(): Promise<void> {
  const id = props.conversationId
  if (id === null || busy.value) return

  try {
    await ElMessageBox.confirm(
      '退出后将不再接收该群消息，需要重新被拉入才能回来。确定退出吗？',
      '退出群聊',
      { confirmButtonText: '确定退出', cancelButtonText: '取消', type: 'warning' }
    )
  } catch {
    // 用户点了取消：什么都不做
    return
  }

  busy.value = true
  actionError.value = ''
  try {
    await chat.leaveGroup(id)
    emit('left')
  } catch (err) {
    actionError.value = describe(err, '退出群聊失败，请稍后重试')
  } finally {
    busy.value = false
  }
}

function canKick(member: GroupMember): boolean {
  return canManage.value && member.id !== selfId.value && member.role !== 'owner'
}

function roleLabel(role: GroupRole): string {
  if (role === 'owner') return '群主'
  if (role === 'admin') return '管理员'
  return ''
}

function memberInitial(name: string): string {
  return name.trim().charAt(0) || '?'
}

function close(): void {
  if (busy.value) return
  emit('close')
}

/**
 * 成员列表失效重拉。
 *
 * store 收到 `conversation_updated` 时只把成员缓存删掉（不主动请求）；
 * 面板正开着的人需要立刻看到新成员列表，所以这里监听「缓存变回 undefined」补拉一次。
 * 缓存被写回数组时不会再触发请求，不会形成回环。
 */
watch(
  () => (props.conversationId === null ? undefined : chat.groupMembers[props.conversationId]),
  (next) => {
    if (props.mode !== 'info' || props.conversationId === null) return
    if (next !== undefined) return
    if (membersLoading.value) return
    void loadMembers(true)
  }
)

onMounted(() => {
  void loadDirectory()
  if (props.mode === 'info' && props.conversationId !== null) {
    renameDraft.value = displayName.value
    void loadMembers(true)
    // 待办角标要显示未完成数：面板打开就拉一次，切到别的标签页也有数据
    void loadTodos()
    // 从公告条或工作台快捷工具进入时直达指定标签页：打开即加载对应数据
    if (tab.value === 'announcements') void loadAnnouncements()
    else if (tab.value === 'files') void loadFiles()
  }
})
</script>

<template>
  <Teleport to="body">
    <div
      class="dialog"
      role="dialog"
      aria-modal="true"
      :aria-label="mode === 'create' ? '建群' : '群信息'"
      @click.self="close"
    >
      <div class="dialog__panel">
        <header class="dialog__head">
          <h2 class="dialog__title">{{ mode === 'create' ? '新建群聊' : '群信息' }}</h2>
          <button type="button" class="im-icon-btn" title="关闭" @click="close">
            <AppIcon name="close" :size="18" />
          </button>
        </header>

        <!-- 错误/结果提示：失败红色、成功绿色 -->
        <div v-if="actionError !== ''" class="dialog__notice dialog__notice--danger" role="alert">
          <AppIcon name="warning" :size="15" />
          <span class="dialog__notice-text">{{ actionError }}</span>
        </div>
        <div v-if="notice !== ''" class="dialog__notice dialog__notice--success">
          <AppIcon name="check" :size="15" />
          <span class="dialog__notice-text">{{ notice }}</span>
        </div>

        <!-- 建群：群名 + 勾选成员 -->
        <div v-if="mode === 'create'" class="dialog__body">
          <div class="dialog__field">
            <label class="dialog__label" for="group-name">群名称</label>
            <ElInput
              id="group-name"
              v-model="groupName"
              :maxlength="GROUP_NAME_MAX_LENGTH"
              show-word-limit
              placeholder="1–50 字，例如「支付网关排障」"
            />
          </div>

          <div class="dialog__field dialog__field--tight">
            <label class="dialog__label" for="group-search">添加成员</label>
            <ElInput id="group-search" v-model="q" placeholder="搜索姓名或工号" clearable>
              <template #prefix>
                <AppIcon name="search" :size="15" />
              </template>
            </ElInput>
            <p class="dialog__hint">
              已选 {{ normalized.ids.length }} 位（含自己共 {{ normalized.ids.length + 1 }} 人，
              上限 {{ GROUP_MEMBER_LIMIT }} 人）
              <span v-if="normalized.error !== ''" class="dialog__hint-error">
                · {{ normalized.error }}
              </span>
            </p>
          </div>

          <div v-if="directoryError !== ''" class="dialog__notice dialog__notice--danger">
            <AppIcon name="warning" :size="15" />
            <span class="dialog__notice-text">{{ directoryError }}</span>
            <button type="button" class="dialog__notice-action" @click="loadDirectory">重试</button>
          </div>

          <div class="dialog__list">
            <UserList
              :users="candidates"
              :selected-id="null"
              :selected-ids="picked"
              multiple
              :loading="directoryLoading"
              :empty-text="candidatesEmptyText"
              @select="togglePicked"
            />
          </div>

          <footer class="dialog__foot">
            <p class="dialog__foot-note">创建后可在群信息里继续拉人或改名</p>
            <div class="dialog__foot-actions">
              <ElButton :disabled="busy" @click="close">取消</ElButton>
              <ElButton
                type="primary"
                :loading="busy"
                :disabled="
                  busy || groupName.trim() === '' || normalized.ids.length === 0 || normalized.error !== ''
                "
                @click="submitCreate"
              >
                创建群聊
              </ElButton>
            </div>
          </footer>
        </div>

        <!-- 群信息：改名 / 成员管理 / 退群 -->
        <div v-else class="dialog__body">
          <div class="dialog__group-head">
            <div v-if="renaming" class="dialog__rename">
              <ElInput
                v-model="renameDraft"
                :maxlength="GROUP_NAME_MAX_LENGTH"
                placeholder="群名称（1–50 字）"
                @keydown.enter="submitRename"
              />
              <ElButton type="primary" :loading="busy" @click="submitRename">保存</ElButton>
              <ElButton :disabled="busy" @click="renaming = false">取消</ElButton>
            </div>
            <div v-else class="dialog__group-title">
              <div class="dialog__group-text">
                <p class="dialog__group-name im-truncate">{{ displayName }}</p>
                <p class="dialog__group-meta im-num">
                  {{ membersLoading ? '加载成员中…' : `${members.length} 位成员` }}
                </p>
              </div>
              <ElButton v-if="canManage" size="small" @click="startRename">改名</ElButton>
            </div>
          </div>

          <nav class="tabs" aria-label="群信息分类">
            <button
              type="button"
              class="tabs__item"
              :class="{ 'is-active': tab === 'members' }"
              @click="switchTab('members')"
            >
              成员
              <span class="tabs__count im-num">{{ members.length }}</span>
            </button>
            <button
              type="button"
              class="tabs__item"
              :class="{ 'is-active': tab === 'files' }"
              @click="switchTab('files')"
            >
              群文件
            </button>
            <button
              type="button"
              class="tabs__item"
              :class="{ 'is-active': tab === 'todos' }"
              @click="switchTab('todos')"
            >
              待办
              <span v-if="stats.pending > 0" class="tabs__badge im-num">{{ stats.pending }}</span>
            </button>
            <button
              type="button"
              class="tabs__item"
              :class="{ 'is-active': tab === 'announcements' }"
              @click="switchTab('announcements')"
            >
              公告
              <span
                v-if="unreadAnnouncementCount > 0"
                class="tabs__badge im-num"
                :title="`${unreadAnnouncementCount} 条未读公告`"
              >
                {{ unreadAnnouncementCount }}
              </span>
            </button>
          </nav>

          <template v-if="tab === 'members'">
          <div class="dialog__section-head">
            <span class="dialog__label">成员</span>
            <ElButton v-if="canManage && !adding" size="small" @click="startAdd">拉人</ElButton>
          </div>

          <!-- 拉人面板：与建群共用同一套勾选列表 -->
          <div v-if="adding" class="dialog__add">
            <ElInput v-model="q" placeholder="搜索姓名或工号" clearable>
              <template #prefix>
                <AppIcon name="search" :size="15" />
              </template>
            </ElInput>
            <p class="dialog__hint">
              已选 {{ normalized.ids.length }} 位
              <span v-if="normalized.error !== ''" class="dialog__hint-error">
                · {{ normalized.error }}
              </span>
            </p>
            <div class="dialog__add-actions">
              <ElButton size="small" :disabled="busy" @click="adding = false">取消</ElButton>
              <ElButton
                size="small"
                type="primary"
                :loading="busy"
                :disabled="busy || normalized.ids.length === 0 || normalized.error !== ''"
                @click="submitAdd"
              >
                确认添加
              </ElButton>
            </div>
          </div>

          <div v-if="membersError !== ''" class="dialog__notice dialog__notice--danger" role="alert">
            <AppIcon name="warning" :size="15" />
            <span class="dialog__notice-text">{{ membersError }}</span>
            <button type="button" class="dialog__notice-action" @click="loadMembers(true)">
              重试
            </button>
          </div>

          <div class="dialog__list">
            <div v-if="membersLoading && members.length === 0" class="dialog__loading">
              <SkeletonList variant="user" :rows="6" />
            </div>

            <p v-else-if="members.length === 0" class="dialog__empty">还没有成员</p>

            <!-- 拉人选择列表与成员列表同一时刻只显示一个，避免两个滚动区挤在一起 -->
            <UserList
              v-else-if="adding"
              :users="candidates"
              :selected-id="null"
              :selected-ids="picked"
              multiple
              :loading="directoryLoading"
              :empty-text="candidatesEmptyText"
              @select="togglePicked"
            />

            <ul v-else class="members">
              <li v-for="member in members" :key="member.id" class="members__item">
                <span class="members__avatar" aria-hidden="true">
                  {{ memberInitial(member.name) }}
                </span>
                <span class="members__text">
                  <span class="members__name-row">
                    <span class="members__name im-truncate">{{ member.name }}</span>
                    <span v-if="roleLabel(member.role) !== ''" class="members__role">
                      {{ roleLabel(member.role) }}
                    </span>
                  </span>
                  <span class="members__dept im-truncate">{{ member.dept }}</span>
                </span>
                <ElButton
                  v-if="canKick(member)"
                  size="small"
                  text
                  type="danger"
                  :disabled="busy"
                  @click="kick(member)"
                >
                  移出
                </ElButton>
              </li>
            </ul>
          </div>
          </template>

          <!-- 群文件：只读索引，点击走 /api/attachments/:id 下载（已撤回的不出现） -->
          <div v-else-if="tab === 'files'" class="dialog__list">
            <div v-if="filesError !== ''" class="dialog__notice dialog__notice--danger" role="alert">
              <AppIcon name="warning" :size="15" />
              <span class="dialog__notice-text">{{ filesError }}</span>
              <button type="button" class="dialog__notice-action" @click="loadFiles(true)">
                重试
              </button>
            </div>

            <div v-if="filesLoading && files.length === 0" class="dialog__loading">
              <SkeletonList :rows="5" />
            </div>

            <p v-else-if="files.length === 0" class="dialog__empty">群里还没有文件</p>

            <ul v-else class="files">
              <li v-for="file in files" :key="file.attachmentId" class="files__item">
                <a
                  class="files__link"
                  :href="withBase(`/api/attachments/${encodeURIComponent(file.attachmentId)}`)"
                  :download="file.name"
                  :title="`下载 ${file.name}`"
                >
                  <span class="files__icon" aria-hidden="true">
                    <AppIcon name="file" :size="16" />
                  </span>
                  <span class="files__text">
                    <span class="files__name im-truncate">{{ file.name }}</span>
                    <span class="files__meta im-num">
                      {{ formatFileSize(file.size) }} · {{ file.uploaderName }} ·
                      {{ formatMessageTime(file.createdAt) }}
                    </span>
                  </span>
                  <AppIcon name="download" :size="15" />
                </a>
              </li>
            </ul>
          </div>

          <!-- 群待办：未完成在前、已完成置底；完成的加删除线 -->
          <div v-else-if="tab === 'todos'" class="dialog__list">
            <div class="todo-form">
              <ElInput
                v-model="todoDraft"
                :maxlength="TODO_TEXT_MAX_LENGTH"
                placeholder="要做什么？例如：周三前确认灰度名单"
                @keydown.enter="submitTodo"
              />
              <div class="todo-form__row">
                <select v-model="todoAssignee" class="todo-form__select" :disabled="busy">
                  <option value="">不指派</option>
                  <option v-for="member in members" :key="member.id" :value="member.id">
                    {{ member.name }}
                  </option>
                </select>
                <ElButton
                  size="small"
                  type="primary"
                  :loading="busy"
                  :disabled="busy || todoDraft.trim() === ''"
                  @click="submitTodo"
                >
                  添加待办
                </ElButton>
              </div>
            </div>

            <div v-if="todosError !== ''" class="dialog__notice dialog__notice--danger" role="alert">
              <AppIcon name="warning" :size="15" />
              <span class="dialog__notice-text">{{ todosError }}</span>
              <button type="button" class="dialog__notice-action" @click="loadTodos(true)">
                重试
              </button>
            </div>

            <div v-if="todosLoading && todos.length === 0" class="dialog__loading">
              <SkeletonList :rows="5" />
            </div>

            <p v-else-if="todos.length === 0" class="dialog__empty">还没有待办</p>

            <ul v-else class="todos">
              <li
                v-for="todo in todos"
                :key="todo.id"
                class="todos__item"
                :class="{ 'is-done': todo.done }"
              >
                <input
                  type="checkbox"
                  class="todos__check"
                  :checked="todo.done"
                  :disabled="busy || !canToggleTodo(todo)"
                  :aria-label="todo.done ? '标记为未完成' : '标记为已完成'"
                  @change="toggleTodo(todo)"
                />
                <span class="todos__text">
                  <span class="todos__label im-break">{{ todo.text }}</span>
                  <span class="todos__meta">
                    {{
                      todo.assigneeId === null
                        ? '未指派'
                        : `指派给 ${memberName(todo.assigneeId)}`
                    }}
                    · {{ memberName(todo.creatorId) }} 创建
                    <template v-if="todo.done && todo.doneAt !== null">
                      · {{ memberName(todo.doneBy) }} 完成于 {{ formatMessageTime(todo.doneAt) }}
                    </template>
                  </span>
                </span>
                <ElButton
                  v-if="canDeleteTodo(todo)"
                  size="small"
                  text
                  type="danger"
                  :disabled="busy"
                  @click="removeTodo(todo)"
                >
                  删除
                </ElButton>
              </li>
            </ul>
          </div>

          <!-- 群公告：成员看已发布历史并确认已读；群主/管理员可发布、编辑、置顶、取消定时与查看已读统计 -->
          <div v-else-if="tab === 'announcements'" class="dialog__list ann-pane">
            <div class="dialog__section-head">
              <span class="dialog__label">群公告</span>
              <ElButton
                v-if="canManage && !announcementFormOpen"
                size="small"
                @click="startCreateAnnouncement"
              >
                发布公告
              </ElButton>
            </div>

            <div
              v-if="announcementError !== ''"
              class="dialog__notice dialog__notice--danger"
              role="alert"
            >
              <AppIcon name="warning" :size="15" />
              <span class="dialog__notice-text">{{ announcementError }}</span>
            </div>
            <div v-if="announcementNotice !== ''" class="dialog__notice dialog__notice--success">
              <AppIcon name="check" :size="15" />
              <span class="dialog__notice-text">{{ announcementNotice }}</span>
            </div>

            <!-- 列表加载失败：与「暂无公告」空态区分，提供可见重试（续页失败重拉当前页） -->
            <div
              v-if="announcementsError !== ''"
              class="dialog__notice dialog__notice--danger"
              role="alert"
            >
              <AppIcon name="warning" :size="15" />
              <span class="dialog__notice-text">{{ announcementsError }}</span>
              <button
                type="button"
                class="dialog__notice-action"
                :disabled="announcementsLoading"
                @click="retryAnnouncements"
              >
                {{ announcementsLoading ? '加载中…' : '重试' }}
              </button>
            </div>

            <!-- 发布 / 编辑表单：仅 owner/admin 可见 -->
            <form
              v-if="canManage && announcementFormOpen"
              class="ann-form"
              @submit.prevent="submitAnnouncementForm"
            >
              <div class="ann-form__head">
                <span class="ann-form__title">{{ announcementFormTitle }}</span>
                <span
                  v-if="editingAnnouncementId !== null && editingAnnouncementStatus !== null"
                  class="ann-form__badge"
                >
                  {{ announcementStatusLabel(editingAnnouncementStatus) }}
                </span>
              </div>

              <label class="dialog__label" for="announcement-template">快捷模板</label>
              <select
                id="announcement-template"
                v-model="announcementTemplate"
                class="ann-form__select"
                :disabled="announcementBusy"
              >
                <option value="">选择模板（可选）</option>
                <option
                  v-for="template in ANNOUNCEMENT_TEMPLATES"
                  :key="template.id"
                  :value="template.id"
                >
                  {{ template.label }}
                </option>
              </select>

              <label class="dialog__label ann-form__label" for="announcement-content">
                公告内容
              </label>
              <ElInput
                id="announcement-content"
                v-model="announcementDraft"
                type="textarea"
                :rows="4"
                :maxlength="ANNOUNCEMENT_MAX_LENGTH"
                show-word-limit
                :disabled="announcementBusy"
                placeholder="请输入公告内容（1–2000 字），例如：每周五 18:00 前提交周报"
              />

              <!-- 已发布公告不能修改定时时间，只在新建/定时中/已取消时显示 -->
              <template
                v-if="editingAnnouncementId === null || editingAnnouncementStatus !== 'published'"
              >
                <label class="dialog__label ann-form__label" for="announcement-publish-at">
                  定时发布（留空立即发布）
                </label>
                <input
                  id="announcement-publish-at"
                  v-model="announcementPublishAt"
                  type="datetime-local"
                  class="ann-form__input"
                  :disabled="announcementBusy"
                />
                <p class="dialog__hint">
                  {{
                    editingAnnouncementStatus === 'canceled'
                      ? '重新设置发布时间；留空表示立即发布。'
                      : '留空表示立即发布；填写未来时间将定时发布。'
                  }}
                </p>
              </template>

              <label class="ann-form__check">
                <input v-model="announcementPinned" type="checkbox" :disabled="announcementBusy" />
                <span>置顶为当前公告</span>
              </label>

              <div class="ann-form__actions">
                <ElButton
                  size="small"
                  :disabled="announcementBusy"
                  @click="cancelAnnouncementForm"
                >
                  取消
                </ElButton>
                <ElButton
                  size="small"
                  type="primary"
                  native-type="submit"
                  :loading="announcementBusy"
                  :disabled="announcementBusy"
                >
                  {{ announcementSubmitLabel }}
                </ElButton>
              </div>
            </form>

            <!-- 公告列表：普通成员只有已发布公告；owner/admin 额外看到定时中与已取消 -->
            <div v-if="announcementsLoading && announcementList.length === 0" class="ann-loading">
              <SkeletonList :rows="4" />
            </div>

            <template v-else-if="announcementList.length > 0">
              <ul class="ann-list">
                <li
                  v-for="item in announcementList"
                  :key="item.id"
                  class="ann-item"
                  :class="{ 'is-canceled': item.status === 'canceled' }"
                >
                  <div class="ann-item__meta">
                    <span
                      v-if="item.status === 'published' && item.pinned"
                      class="ann-item__pin"
                      title="当前置顶公告"
                    >
                      <AppIcon name="pin" :size="12" /> 置顶
                    </span>
                    <span
                      v-else-if="item.status === 'scheduled' && item.pinned"
                      class="ann-item__pin"
                      title="发布后置顶为当前公告"
                    >
                      <AppIcon name="pin" :size="12" /> 发布后置顶
                    </span>
                    <span class="ann-item__status" :class="`ann-item__status--${item.status}`">
                      {{ announcementStatusLabel(item.status) }}
                    </span>
                    <span class="ann-item__time im-num">
                      <template v-if="item.status === 'published'">
                        {{
                          formatMessageTime(
                            item.publishedAt !== null && item.publishedAt !== ''
                              ? item.publishedAt
                              : item.createdAt
                          )
                        }}
                      </template>
                      <template v-else-if="item.publishAt !== null && item.publishAt !== ''">
                        <template v-if="item.status === 'scheduled'">
                          {{ formatMessageTime(item.publishAt) }} 发布
                        </template>
                        <template v-else>
                          原定 {{ formatMessageTime(item.publishAt) }} 发布
                        </template>
                      </template>
                    </span>
                  </div>

                  <p class="ann-item__content im-break">{{ item.content }}</p>

                  <div class="ann-item__foot">
                    <span class="ann-item__author im-truncate">
                      {{ announcementAuthorLabel(item.authorId, announcementMembers) }}
                    </span>
                    <div class="ann-item__actions">
                      <template v-if="item.status === 'published'">
                        <span v-if="item.read" class="ann-item__read">
                          <AppIcon name="check" :size="12" /> 已读
                        </span>
                        <button
                          v-else
                          type="button"
                          class="ann-btn ann-btn--primary"
                          :disabled="readingAnnouncementId !== null"
                          @click="confirmAnnouncementRead(item)"
                        >
                          {{ readingAnnouncementId === item.id ? '确认中…' : '已读确认' }}
                        </button>
                        <template v-if="canManage">
                          <button
                            type="button"
                            class="ann-btn"
                            :disabled="announcementBusy"
                            @click="startEditAnnouncement(item)"
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            class="ann-btn"
                            :disabled="announcementBusy"
                            @click="togglePinAnnouncement(item)"
                          >
                            {{ item.pinned ? '取消置顶' : '置顶' }}
                          </button>
                          <button
                            type="button"
                            class="ann-btn"
                            :aria-expanded="readStatsOpen[item.id] === true"
                            @click="toggleReadStats(item)"
                          >
                            {{ readStatsOpen[item.id] === true ? '收起统计' : '已读统计' }}
                          </button>
                        </template>
                      </template>
                      <template v-else-if="canManage">
                        <button
                          type="button"
                          class="ann-btn"
                          :disabled="announcementBusy"
                          @click="startEditAnnouncement(item)"
                        >
                          {{ item.status === 'canceled' ? '重新定时' : '编辑' }}
                        </button>
                        <button
                          v-if="item.status === 'scheduled'"
                          type="button"
                          class="ann-btn ann-btn--danger"
                          :disabled="announcementBusy"
                          @click="cancelScheduledAnnouncement(item)"
                        >
                          取消定时
                        </button>
                      </template>
                    </div>
                  </div>

                  <!-- 已读统计：已发布公告展开后加载，展示已读人数与未读成员 -->
                  <div
                    v-if="
                      canManage && item.status === 'published' && readStatsOpen[item.id] === true
                    "
                    class="ann-stats"
                  >
                    <div class="ann-stats__head">
                      <span v-if="hasReadStats(item.id)" class="ann-stats__summary im-num">
                        已读 {{ readStats[item.id]?.readCount }} / 共
                        {{ readStats[item.id]?.totalMembers }} 人
                      </span>
                      <span v-else class="ann-stats__summary">
                        {{
                          readStatsLoading[item.id] === true
                            ? '加载已读统计…'
                            : readStats[item.id] === null
                              ? '已读统计加载失败'
                              : '加载中…'
                        }}
                      </span>
                      <button
                        type="button"
                        class="ann-btn ann-btn--small"
                        :disabled="readStatsLoading[item.id] === true"
                        @click="refreshReadStats(item)"
                      >
                        {{ readStatsLoading[item.id] === true ? '刷新中…' : '刷新' }}
                      </button>
                    </div>
                    <template v-if="hasReadStats(item.id)">
                      <p
                        v-if="(readStats[item.id]?.unreadUserIds.length ?? 0) === 0"
                        class="ann-stats__all"
                      >
                        全部成员已读
                      </p>
                      <div v-else class="ann-stats__unread">
                        <span class="ann-stats__label">未读成员：</span>
                        <span
                          v-for="userId in readStats[item.id]?.unreadUserIds ?? []"
                          :key="userId"
                          class="ann-stats__name"
                        >
                          {{ announcementMemberLabel(userId) }}
                        </span>
                      </div>
                    </template>
                  </div>
                </li>
              </ul>

              <div v-if="announcementsNextCursor !== null" class="ann-more">
                <button
                  type="button"
                  class="ann-btn"
                  :disabled="announcementsLoading"
                  @click="loadMoreAnnouncements"
                >
                  {{ announcementsLoading ? '加载中…' : '加载更多' }}
                </button>
              </div>
            </template>

            <!-- 只有加载成功且确实没有公告时才显示空态；加载失败由上方错误条提示 -->
            <p v-else-if="announcementsError === '' && announcementsLoaded" class="dialog__empty">
              暂无公告
            </p>
          </div>

          <footer class="dialog__foot">
            <ElButton type="danger" plain :loading="busy" @click="leaveGroup">退出群聊</ElButton>
            <div class="dialog__foot-actions">
              <ElButton :disabled="busy" @click="close">关闭</ElButton>
            </div>
          </footer>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.dialog {
  position: fixed;
  inset: 0;
  z-index: var(--im-z-dialog);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--im-space-8);
  background: var(--im-overlay);
}

.dialog__panel {
  display: flex;
  width: 100%;
  max-width: 520px;
  max-height: min(640px, calc(100dvh - 48px));
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
}

.dialog__head {
  display: flex;
  height: 52px;
  flex: none;
  align-items: center;
  justify-content: space-between;
  padding: 0 10px 0 20px;
  border-bottom: 1px solid var(--im-border-weak);
}

.dialog__title {
  font-size: var(--im-font-16);
  font-weight: var(--im-weight-semibold);
}

.dialog__body {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
}

.dialog__field {
  flex: none;
  padding: 14px 20px 0;
}

.dialog__field--tight {
  padding-top: 12px;
}

.dialog__label {
  display: block;
  margin-bottom: 6px;
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-medium);
}

.dialog__hint {
  margin-top: 6px;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.dialog__hint-error {
  color: var(--im-danger);
}

.dialog__notice {
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--im-space-3);
  padding: 6px 20px;
  border-bottom: 1px solid transparent;
  font-size: var(--im-font-12);
  line-height: 18px;
}

.dialog__notice--danger {
  border-bottom-color: var(--im-danger-border);
  background: var(--im-danger-soft);
  color: var(--im-danger);
}

.dialog__notice--success {
  border-bottom-color: var(--im-success-border);
  background: var(--im-success-soft);
  color: var(--im-success);
}

.dialog__notice-text {
  min-width: 0;
  flex: 1;
}

.dialog__notice-action {
  flex: none;
  padding: 0 6px;
  border: 1px solid currentColor;
  border-radius: var(--im-radius-sm);
  font-size: var(--im-font-12);
  line-height: 17px;
}

.dialog__notice-action:hover {
  background: var(--im-wash-strong);
}

.dialog__list {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  overflow: hidden;
  border-top: 1px solid var(--im-border-weak);
}

.dialog__loading {
  min-height: 0;
  flex: 1;
  overflow: hidden;
}

.dialog__empty {
  padding: var(--im-space-9) var(--im-space-6);
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  text-align: center;
}

.dialog__group-head {
  flex: none;
  padding: 14px 20px;
  border-bottom: 1px solid var(--im-border-weak);
}

.dialog__group-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-5);
}

.dialog__group-text {
  min-width: 0;
}

.dialog__group-name {
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
}

.dialog__group-meta {
  margin-top: 2px;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.dialog__rename {
  display: flex;
  align-items: center;
  gap: var(--im-space-3);
}

.dialog__section-head {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-4);
  padding: 12px 20px 6px;
}

.dialog__section-head .dialog__label {
  margin-bottom: 0;
}

.dialog__add {
  flex: none;
  padding: 10px 20px 12px;
  border-bottom: 1px solid var(--im-border-weak);
  background: var(--im-bg-subtle);
}

.dialog__add-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--im-space-3);
  margin-top: var(--im-space-3);
}

.dialog__foot {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-5);
  padding: 10px 20px;
  border-top: 1px solid var(--im-border-weak);
}

.dialog__foot-actions {
  display: flex;
  gap: var(--im-space-3);
}

.dialog__foot-note {
  min-width: 0;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.members {
  min-height: 0;
  flex: 1;
  overflow-y: auto;
}

.members__item {
  display: flex;
  height: var(--im-contact-row-height);
  align-items: center;
  gap: var(--im-space-4);
  padding: 0 20px;
}

.members__item + .members__item {
  border-top: 1px solid var(--im-border-weak);
}

.members__avatar {
  display: grid;
  width: 32px;
  height: 32px;
  flex: none;
  place-items: center;
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-avatar);
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-medium);
}

.members__text {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 1px;
}

.members__name-row {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: var(--im-space-2);
}

.members__name {
  min-width: 0;
  font-size: var(--im-font-14);
  line-height: 20px;
}

.members__role {
  flex: none;
  padding: 0 5px;
  border-radius: var(--im-radius-sm);
  background: var(--im-warning-soft);
  color: var(--im-warning);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.members__dept {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  line-height: 16px;
}

/* 群公告 Tab：整块纵向滚动，表单 + 历史列表一起滚，避免小屏表单把列表挤没 */
.ann-pane {
  display: block;
  overflow-y: auto;
  padding-bottom: var(--im-space-3);
}

.ann-loading {
  padding: 4px 0;
}

/* 公告操作的成功/失败提示吸顶，表单或列表滚动时也始终可见 */
.ann-pane .dialog__notice {
  position: sticky;
  top: 0;
  z-index: 1;
}

.ann-pane .dialog__notice-action {
  min-height: 26px;
  cursor: pointer;
}

.ann-pane .dialog__notice-action:disabled {
  cursor: progress;
  opacity: 0.65;
}

/* 发布 / 编辑表单 */
.ann-form {
  margin: 4px 20px 12px;
  padding: 12px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-subtle);
}

.ann-form__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-3);
  margin-bottom: var(--im-space-3);
}

.ann-form__title {
  color: var(--im-text);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-semibold);
}

.ann-form__badge {
  flex: none;
  padding: 0 6px;
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 20px;
}

.ann-form__select,
.ann-form__input {
  display: block;
  width: 100%;
  min-height: 32px;
  padding: 0 8px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  color: var(--im-text);
  font-size: var(--im-font-13);
}

.ann-form__input {
  font-variant-numeric: tabular-nums;
}

.ann-form__label {
  margin-top: 10px;
}

.ann-form__check {
  display: flex;
  min-height: 32px;
  align-items: center;
  gap: var(--im-space-2);
  margin-top: 4px;
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  cursor: pointer;
}

.ann-form__check input {
  width: 15px;
  height: 15px;
  accent-color: var(--im-accent);
}

.ann-form__actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--im-space-3);
  margin-top: var(--im-space-3);
}

/* 公告历史列表 */
.ann-list {
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--im-border-weak);
}

.ann-item {
  padding: 10px 20px 12px;
}

.ann-item + .ann-item {
  border-top: 1px solid var(--im-border-weak);
}

.ann-item.is-canceled .ann-item__content {
  color: var(--im-text-tertiary);
}

.ann-item__meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-bottom: 4px;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.ann-item__pin {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 0 5px;
  border-radius: var(--im-radius-sm);
  background: var(--im-warning-soft);
  color: var(--im-warning);
  font-weight: var(--im-weight-medium);
  line-height: 18px;
}

.ann-item__status {
  padding: 0 5px;
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-subtle);
  color: var(--im-text-tertiary);
  line-height: 18px;
}

.ann-item__status--published {
  background: var(--im-success-soft);
  color: var(--im-success);
}

.ann-item__status--scheduled {
  background: var(--im-accent-soft);
  color: var(--im-accent);
}

.ann-item__status--canceled {
  background: var(--im-bg-hover);
  color: var(--im-text-tertiary);
}

.ann-item__time {
  margin-left: auto;
  white-space: nowrap;
}

.ann-item__content {
  color: var(--im-text);
  font-size: var(--im-font-13);
  line-height: 20px;
  white-space: pre-wrap;
}

.ann-item__foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-2) var(--im-space-3);
  margin-top: 6px;
}

.ann-item__author {
  min-width: 0;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.ann-item__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  margin-left: auto;
}

.ann-item__read {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  color: var(--im-success);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.ann-more {
  display: flex;
  justify-content: center;
  padding: 10px 20px 4px;
}

/* 公告操作按钮：白底描边，主操作填充强调色；手机端触控高度 44px */
.ann-btn {
  display: inline-flex;
  min-height: 28px;
  align-items: center;
  justify-content: center;
  padding: 0 10px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
  line-height: 1;
  white-space: nowrap;
  transition:
    border-color var(--im-duration) var(--im-ease),
    background-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.ann-btn:hover:not(:disabled) {
  border-color: var(--im-accent-border);
  background: var(--im-accent-soft);
  color: var(--im-accent);
}

.ann-btn:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.ann-btn--primary {
  border-color: var(--im-accent);
  background: var(--im-accent);
  color: var(--im-text-inverse);
}

.ann-btn--primary:hover:not(:disabled) {
  border-color: var(--im-accent-hover);
  background: var(--im-accent-hover);
  color: var(--im-text-inverse);
}

.ann-btn--danger {
  border-color: var(--im-danger-border);
  color: var(--im-danger);
}

.ann-btn--danger:hover:not(:disabled) {
  border-color: var(--im-danger-border);
  background: var(--im-danger-soft);
  color: var(--im-danger);
}

.ann-btn--small {
  min-height: 24px;
  padding: 0 8px;
}

/* 已读统计：展开后显示已读人数 + 未读成员名单 */
.ann-stats {
  margin-top: 8px;
  padding: 8px 10px;
  border: 1px solid var(--im-border-weak);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-subtle);
}

.ann-stats__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-3);
}

.ann-stats__summary {
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.ann-stats__all {
  margin-top: 6px;
  color: var(--im-success);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.ann-stats__unread {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
  margin-top: 6px;
  font-size: var(--im-font-12);
  line-height: 18px;
}

.ann-stats__label {
  color: var(--im-text-quaternary);
}

.ann-stats__name {
  padding: 0 6px;
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  color: var(--im-text-secondary);
  line-height: 20px;
}

/* 标签页：成员 / 群文件 / 待办 / 公告 */
.tabs {
  display: flex;
  flex: none;
  gap: var(--im-space-5);
  padding: 0 20px;
  border-bottom: 1px solid var(--im-border-weak);
}

.tabs__item {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 9px 0;
  border-bottom: 2px solid transparent;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  line-height: 20px;
}

.tabs__item:hover {
  color: var(--im-text-secondary);
}

.tabs__item.is-active {
  border-bottom-color: var(--im-accent);
  color: var(--im-accent);
  font-weight: var(--im-weight-medium);
}

.tabs__count {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.tabs__badge {
  min-width: 16px;
  padding: 0 4px;
  border-radius: 8px;
  background: var(--im-accent);
  color: var(--im-bg-surface);
  font-size: 11px;
  line-height: 16px;
  text-align: center;
}

/* 群文件列表 */
.files {
  min-height: 0;
  flex: 1;
  overflow-y: auto;
}

.files__item + .files__item {
  border-top: 1px solid var(--im-border-weak);
}

.files__link {
  display: flex;
  align-items: center;
  gap: var(--im-space-4);
  padding: 9px 20px;
  color: inherit;
}

.files__link:hover {
  background: var(--im-bg-subtle);
}

.files__icon {
  display: grid;
  width: 30px;
  height: 30px;
  flex: none;
  place-items: center;
  border-radius: var(--im-radius-sm);
  background: var(--im-accent-soft);
  color: var(--im-accent);
}

.files__text {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 1px;
}

.files__name {
  font-size: var(--im-font-13);
}

.files__meta {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

/* 群待办：创建表单 + 勾选列表 */
.todo-form {
  flex: none;
  padding: 10px 20px 12px;
  border-bottom: 1px solid var(--im-border-weak);
  background: var(--im-bg-subtle);
}

.todo-form__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-3);
  margin-top: var(--im-space-3);
}

.todo-form__select {
  min-width: 0;
  flex: 1;
  height: 26px;
  padding: 0 6px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
}

.todos {
  min-height: 0;
  flex: 1;
  overflow-y: auto;
}

.todos__item {
  display: flex;
  align-items: flex-start;
  gap: var(--im-space-3);
  padding: 9px 20px;
}

.todos__item + .todos__item {
  border-top: 1px solid var(--im-border-weak);
}

.todos__check {
  width: 15px;
  height: 15px;
  flex: none;
  margin-top: 3px;
  accent-color: var(--im-accent);
}

.todos__text {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 1px;
}

.todos__label {
  font-size: var(--im-font-13);
  line-height: 20px;
}

.todos__meta {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  line-height: 16px;
}

.todos__item.is-done .todos__label {
  color: var(--im-text-quaternary);
  text-decoration: line-through;
}

@media (max-width: 560px) {
  .dialog__foot-note {
    display: none;
  }
}

/* 手机：群信息 / 建群面板从右侧滑出整屏，不再用居中弹窗 */
@media (max-width: 767px) {
  .dialog {
    align-items: stretch;
    justify-content: flex-end;
    padding: 0;
  }

  .dialog__panel {
    width: 100%;
    max-width: none;
    height: 100%;
    max-height: none;
    border: 0;
    border-radius: 0;
    animation: im-sheet-in 220ms var(--im-ease);
  }

  .dialog__head {
    height: 56px;
    padding: 0 8px 0 16px;
  }

  .dialog__field {
    padding: 14px 16px 0;
  }

  /* 公告 Tab：窄屏收紧左右留白，交互控件触控高度 ≥44px 且不横向溢出 */
  .ann-pane .dialog__section-head {
    padding-right: 16px;
    padding-left: 16px;
  }

  .ann-pane .dialog__notice {
    padding-right: 16px;
    padding-left: 16px;
  }

  .ann-form {
    margin-right: 16px;
    margin-left: 16px;
  }

  .ann-item {
    padding-right: 16px;
    padding-left: 16px;
  }

  .ann-btn,
  .ann-btn--small {
    min-height: 44px;
    padding: 0 12px;
  }

  .ann-pane .dialog__notice-action {
    min-height: 44px;
    padding: 0 12px;
  }

  .ann-form__select,
  .ann-form__input,
  .ann-form__check {
    min-height: 44px;
  }

  .ann-form__actions :deep(.el-button) {
    min-height: 44px;
  }
}

@keyframes im-sheet-in {
  from {
    transform: translateX(100%);
  }

  to {
    transform: translateX(0);
  }
}

@media (prefers-reduced-motion: reduce) {
  .dialog__panel {
    animation: none;
  }
}
</style>
