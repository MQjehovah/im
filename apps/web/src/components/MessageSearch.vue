<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api, ApiError } from '../api.ts'
import type { UserSummary } from '../lib/filter.ts'
import { formatMessageTime } from '../lib/messageTime.ts'
import {
  SEARCH_DEBOUNCE_MS,
  SEARCH_HISTORY_KEY,
  SEARCH_MIN_QUERY_LENGTH,
  SEARCH_RESULT_LIMIT,
  buildSearchQuery,
  highlight,
  isSearchQueryReady,
  parseSearchHistory,
  pushSearchHistory,
  searchSnippet,
  type MessageSearchHit,
  type SearchScope,
  type SearchTimeRange
} from '../lib/search.ts'
import { useChatStore } from '../stores/chat.ts'
import AppEmptyArt from './AppEmptyArt.vue'
import AppIcon from './AppIcon.vue'

/**
 * 消息搜索浮层：盖在左侧会话列表上，不改变三栏布局。
 *
 * 交互：输入 300ms 防抖 → `buildSearchQuery` 拼筛选参数 → 请求 `/api/search/messages` →
 * 列表展示「会话名 / 发送者：摘要 / 时间」，命中词用 `<mark>` 高亮（分段渲染，不走 v-html）。
 * 支持范围（全部/当前会话）、发送者、时间范围筛选、游标加载更多、本地搜索历史与键盘上下选择。
 * 点击结果只 `emit('select', hit)`：跳会话、补历史、滚动高亮都由 ChatView 复用
 * 引用回复那套 `ensureMessageLoaded` + 闪烁逻辑完成。
 */
const props = defineProps<{ conversationId?: string | null }>()
const emit = defineEmits<{ close: []; select: [hit: MessageSearchHit] }>()

const chat = useChatStore()

/** 当前会话 id：优先用 ChatView 传入的 prop，缺省时回落到 store 的 activeId */
const effectiveConversationId = computed<string | null>(() =>
  props.conversationId !== undefined ? props.conversationId : chat.activeId
)

const currentConversation = computed(() => {
  const id = effectiveConversationId.value
  if (id === null) return null
  return chat.conversations.find((item) => item.id === id) ?? null
})

const currentConversationName = computed(() => {
  const conversation = currentConversation.value
  if (conversation === null) return '当前会话'
  const peerName = conversation.peer?.name.trim() ?? ''
  if (peerName !== '') return peerName
  const name = conversation.name.trim()
  return name === '' ? '当前会话' : name
})

interface SenderOption {
  id: string
  name: string
  meta: string
}

const RANGE_OPTIONS: ReadonlyArray<{ value: SearchTimeRange; label: string }> = [
  { value: 'all', label: '不限' },
  { value: 'today', label: '今天' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' }
]

const query = ref('')
const scope = ref<SearchScope>('all')
const senderId = ref('')
const senderQuery = ref('')
const range = ref<SearchTimeRange>('all')

const hits = ref<MessageSearchHit[]>([])
const nextCursor = ref<string | null>(null)
const loading = ref(false)
const loadingMore = ref(false)
const errorMessage = ref('')
const loadMoreError = ref('')
/** 至少成功跑过一次当前搜索：用来区分「还没搜」和「搜了没结果」 */
const searched = ref(false)
/** 键盘高亮的结果下标；-1 表示没有高亮 */
const activeIndex = ref(-1)
/** 首次页／翻页的请求世代号：迟到的响应不能盖掉更新的结果 */
let requestSeq = 0

const history = ref<string[]>([])
const inputFocused = ref(false)
const inputRef = ref<HTMLInputElement | null>(null)
const listRef = ref<HTMLUListElement | null>(null)

/* --- 发送者筛选 --- */

const senderDropdownOpen = ref(false)
const senderLoading = ref(false)
const senderError = ref('')
const senderOptions = ref<SenderOption[]>([])
const selectedSender = ref<SenderOption | null>(null)
const senderWrapRef = ref<HTMLElement | null>(null)
let senderSearchTimer: ReturnType<typeof setTimeout> | null = null
let senderSearchSeq = 0

/** 单聊的当前会话范围不需要发送者筛选（只有对方一个人） */
const showSenderFilter = computed<boolean>(
  () => scope.value === 'all' || currentConversation.value?.type === 'group'
)

/** 当前范围下可选的发送者：全局范围用联系人搜索结果，群范围用本地群成员过滤 */
const visibleSenderOptions = computed<SenderOption[]>(() => {
  if (scope.value === 'all') return senderOptions.value
  const conversation = currentConversation.value
  if (conversation === null || conversation.type !== 'group') return []
  const members = chat.groupMembers[conversation.id] ?? []
  const needle = senderQuery.value.trim().toLowerCase()
  return members
    .filter(
      (member) =>
        needle === '' ||
        member.name.toLowerCase().includes(needle) ||
        member.ssoSub.toLowerCase().includes(needle)
    )
    .map((member) => ({
      id: member.id,
      name: member.name,
      meta: [member.ssoSub, member.dept].filter((part) => part.trim() !== '').join(' · ')
    }))
})

const rangeLabel = computed<string>(
  () => RANGE_OPTIONS.find((item) => item.value === range.value)?.label ?? ''
)

const hasActiveFilters = computed<boolean>(
  () => scope.value === 'current' || senderId.value !== '' || range.value !== 'all'
)

function clearTimer(): void {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
}

function clearSenderSearchTimer(): void {
  if (senderSearchTimer !== null) {
    clearTimeout(senderSearchTimer)
    senderSearchTimer = null
  }
}

let debounceTimer: ReturnType<typeof setTimeout> | null = null
/** 从历史记录点击时直接搜，不再等 300ms 防抖 */
let searchImmediately = false
/** 组件已卸载：丢弃 nextTick 里迟到的搜索触发 */
let disposed = false

function clearResultsState(): void {
  requestSeq += 1
  loading.value = false
  loadingMore.value = false
  hits.value = []
  nextCursor.value = null
  searched.value = false
  errorMessage.value = ''
  loadMoreError.value = ''
  activeIndex.value = -1
}

/** 关键字不合法时把界面恢复成「等待输入」，并让在途请求作废 */
function resetToIdle(): void {
  clearTimer()
  clearResultsState()
}

function recordHistory(q: string): void {
  history.value = pushSearchHistory(history.value, q)
  try {
    localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(history.value))
  } catch {
    // 隐私模式或配额满：历史只在内存里生效，不打断搜索
  }
}

function loadHistory(): void {
  try {
    history.value = parseSearchHistory(localStorage.getItem(SEARCH_HISTORY_KEY))
  } catch {
    history.value = []
  }
}

function clearHistory(): void {
  history.value = []
  try {
    localStorage.removeItem(SEARCH_HISTORY_KEY)
  } catch {
    // 存储不可用：内存里已经清空
  }
}

const historyVisible = computed<boolean>(
  () => inputFocused.value && query.value.trim() === '' && history.value.length > 0
)

/** 从历史记录回填关键字并立即触发搜索 */
function applyHistory(item: string): void {
  if (query.value === item) {
    void run(item)
    return
  }
  searchImmediately = true
  query.value = item
}

interface RunOptions {
  append?: boolean
}

/**
 * 执行一次搜索。
 * - 新搜索（默认）：重置 hits/游标/高亮并递增世代号，让在途请求作废；
 * - 翻页（append）：沿用当前世代号，只在响应回来时仍属同一世代才追加，避免旧翻页污染新查询。
 */
async function run(raw: string, options: RunOptions = {}): Promise<void> {
  if (disposed) return
  const append = options.append === true
  const q = raw.trim()
  if (!append && !isSearchQueryReady(q)) {
    resetToIdle()
    return
  }
  if (scope.value === 'current' && effectiveConversationId.value === null) {
    scope.value = 'all'
  }

  let seq: number
  if (append) {
    const cursor = nextCursor.value
    if (cursor === null || loadingMore.value || loading.value) return
    seq = requestSeq
    loadingMore.value = true
    loadMoreError.value = ''
  } else {
    clearTimer()
    seq = ++requestSeq
    loading.value = true
    loadingMore.value = false
    errorMessage.value = ''
    loadMoreError.value = ''
    hits.value = []
    nextCursor.value = null
    activeIndex.value = -1
  }

  const cursor = append ? nextCursor.value : null
  const path = `/api/search/messages${buildSearchQuery({
    q,
    limit: SEARCH_RESULT_LIMIT,
    scope: scope.value,
    conversationId: scope.value === 'current' ? effectiveConversationId.value : null,
    senderId: senderId.value === '' ? null : senderId.value,
    range: range.value,
    cursor,
    now: Date.now()
  })}`

  try {
    const result = await api.get<{ results: MessageSearchHit[]; nextCursor?: string | null }>(path)
    if (seq !== requestSeq) return
    const results = Array.isArray(result.results) ? result.results : []
    const next = typeof result.nextCursor === 'string' && result.nextCursor !== '' ? result.nextCursor : null
    if (append) {
      // 追加按 messageId 去重：游标边界重复返回同一条时列表里只留一份
      const seen = new Set(hits.value.map((hit) => hit.messageId))
      hits.value = [...hits.value, ...results.filter((hit) => !seen.has(hit.messageId))]
    } else {
      hits.value = results
      activeIndex.value = -1
      recordHistory(q)
    }
    nextCursor.value = next
    searched.value = true
  } catch (error) {
    if (seq !== requestSeq) return
    if (append) {
      loadMoreError.value = error instanceof ApiError ? error.message : '加载更多失败，请检查网络后重试'
    } else {
      hits.value = []
      nextCursor.value = null
      searched.value = true
      errorMessage.value =
        error instanceof ApiError ? error.message : '搜索失败，请检查网络后重试'
    }
  } finally {
    if (seq === requestSeq) {
      if (append) loadingMore.value = false
      else loading.value = false
    }
  }
}

function loadMore(): void {
  if (nextCursor.value === null || loadingMore.value || loading.value) return
  if (!isSearchQueryReady(query.value)) return
  void run(query.value, { append: true })
}

watch(query, (value) => {
  clearTimer()
  activeIndex.value = -1
  const immediate = searchImmediately
  searchImmediately = false
  if (!isSearchQueryReady(value)) {
    resetToIdle()
    return
  }
  // 查询词变了：在途请求、旧结果与旧游标立即作废，等防抖结束再发新请求
  clearResultsState()
  if (immediate) {
    void run(value)
    return
  }
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    void run(value)
  }, SEARCH_DEBOUNCE_MS)
})

/* --- 筛选交互 --- */

async function searchContacts(keyword: string): Promise<void> {
  const seq = ++senderSearchSeq
  senderLoading.value = true
  senderError.value = ''
  try {
    const result = await api.get<{ users: UserSummary[] }>(
      `/api/users?q=${encodeURIComponent(keyword.trim())}&limit=10`
    )
    if (seq !== senderSearchSeq) return
    senderOptions.value = result.users.map((user) => ({
      id: user.id,
      name: user.name,
      meta: [user.ssoSub, user.dept].filter((part) => part.trim() !== '').join(' · ')
    }))
  } catch (error) {
    if (seq !== senderSearchSeq) return
    senderOptions.value = []
    senderError.value = error instanceof ApiError ? error.message : '搜索联系人失败，请稍后重试'
  } finally {
    if (seq === senderSearchSeq) senderLoading.value = false
  }
}

function scheduleContactSearch(keyword: string): void {
  clearSenderSearchTimer()
  senderSearchTimer = setTimeout(() => {
    senderSearchTimer = null
    void searchContacts(keyword)
  }, SEARCH_DEBOUNCE_MS)
}

async function ensureGroupMembers(conversationId: string): Promise<void> {
  if (chat.groupMembers[conversationId] !== undefined) return
  const seq = ++senderSearchSeq
  senderLoading.value = true
  senderError.value = ''
  try {
    await chat.loadGroupMembers(conversationId)
  } catch (error) {
    if (seq !== senderSearchSeq) return
    senderError.value = error instanceof ApiError ? error.message : '加载群成员失败，请稍后重试'
  } finally {
    if (seq === senderSearchSeq) senderLoading.value = false
  }
}

function resetSenderFilter(): void {
  senderId.value = ''
  selectedSender.value = null
  senderQuery.value = ''
  senderDropdownOpen.value = false
  senderError.value = ''
  senderOptions.value = []
  clearSenderSearchTimer()
  senderSearchSeq += 1
}

function openSenderDropdown(): void {
  senderDropdownOpen.value = true
  senderError.value = ''
  if (scope.value === 'all') {
    // 聚焦就给一批候选，不用等输入；输入后再按 300ms 防抖搜索
    clearSenderSearchTimer()
    void searchContacts(senderQuery.value)
    return
  }
  const conversation = currentConversation.value
  if (scope.value === 'current' && conversation?.type === 'group') {
    void ensureGroupMembers(conversation.id)
  }
}

function onSenderFocus(): void {
  openSenderDropdown()
}

watch(senderQuery, (value) => {
  if (!senderDropdownOpen.value) return
  if (scope.value === 'all') scheduleContactSearch(value)
})

function chooseSender(option: SenderOption): void {
  senderId.value = option.id
  selectedSender.value = option
  senderQuery.value = ''
  senderDropdownOpen.value = false
  senderError.value = ''
}

function clearSender(): void {
  resetSenderFilter()
}

function clearAllFilters(): void {
  resetSenderFilter()
  scope.value = 'all'
  range.value = 'all'
}

function onWindowClick(event: MouseEvent): void {
  if (!senderDropdownOpen.value) return
  const wrap = senderWrapRef.value
  if (wrap !== null && event.target instanceof Node && wrap.contains(event.target)) return
  senderDropdownOpen.value = false
}

/** 多个筛选条件同一 tick 内一起变（如「清除全部」）时合并成一次搜索 */
let filterRefreshPending = false

function triggerFilterSearch(): void {
  if (filterRefreshPending) return
  filterRefreshPending = true
  void nextTick(() => {
    filterRefreshPending = false
    if (disposed || !isSearchQueryReady(query.value)) return
    clearTimer()
    activeIndex.value = -1
    void run(query.value)
  })
}

// 切换范围：关闭发送者下拉；仅当新范围会隐藏发送者筛选（当前单聊/无会话）时清掉已选发送者，
// 全部会话与当前群聊都展示发送者筛选，userId 两侧都有效，保留已选发送者
watch(scope, (next, previous) => {
  if (next === previous) return
  const conversation = currentConversation.value
  const nextShowsSender = next === 'all' || conversation?.type === 'group'
  senderDropdownOpen.value = false
  senderQuery.value = ''
  clearSenderSearchTimer()
  if (!nextShowsSender) resetSenderFilter()
  if (next === 'current' && conversation?.type === 'group') {
    void ensureGroupMembers(conversation.id)
  }
  triggerFilterSearch()
})

watch(senderId, () => {
  triggerFilterSearch()
})

watch(range, () => {
  triggerFilterSearch()
})

watch(effectiveConversationId, (id, previous) => {
  if (id === previous) return
  if (scope.value === 'current') {
    resetSenderFilter()
    if (id === null) {
      scope.value = 'all'
      return
    }
    if (currentConversation.value?.type === 'group') void ensureGroupMembers(id)
    triggerFilterSearch()
  }
})

/**
 * 搜索浮层打开的窗口级 Esc：先关发送者下拉等局部弹层，再关闭搜索浮层；
 * preventDefault + stopPropagation 防止冒泡误触 ChatView 背后的编辑态/引用条。
 */
function onWindowKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  event.preventDefault()
  event.stopPropagation()
  if (senderDropdownOpen.value) {
    senderDropdownOpen.value = false
    return
  }
  close()
}

/* --- 结果展示与键盘导航 --- */

/** 结果行的时间文案与聊天区同一套分档（刚刚 / HH:mm / 昨天 HH:mm …） */
function timeText(iso: string): string {
  return formatMessageTime(iso)
}

function select(hit: MessageSearchHit): void {
  emit('select', hit)
}

function close(): void {
  emit('close')
}

function focus(): void {
  inputRef.value?.focus()
}

async function scrollActiveIntoView(): Promise<void> {
  await nextTick()
  const list = listRef.value
  if (list === null || activeIndex.value < 0) return
  const row = list.querySelector<HTMLElement>(`[data-search-index="${activeIndex.value}"]`)
  row?.scrollIntoView({ block: 'nearest' })
}

function moveActive(step: 1 | -1): void {
  const size = hits.value.length
  if (size === 0) return
  if (activeIndex.value < 0 || activeIndex.value >= size) {
    activeIndex.value = step === 1 ? 0 : size - 1
  } else {
    activeIndex.value = (activeIndex.value + step + size) % size
  }
  void scrollActiveIntoView()
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    // 别让 Esc 继续冒泡到 ChatView 的全局快捷键（那会顺带清掉引用条/关别的弹层）
    event.stopPropagation()
    // 发送者下拉还开着时先只关下拉，再按一次 Esc 才关闭搜索浮层
    if (senderDropdownOpen.value) {
      senderDropdownOpen.value = false
      return
    }
    close()
    return
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (hits.value.length === 0) return
    event.preventDefault()
    moveActive(event.key === 'ArrowDown' ? 1 : -1)
    return
  }
  if (event.key === 'Enter' && activeIndex.value >= 0 && activeIndex.value < hits.value.length) {
    const hit = hits.value[activeIndex.value]
    if (hit === undefined) return
    event.preventDefault()
    select(hit)
  }
}

function onInputFocus(): void {
  inputFocused.value = true
}

function onInputBlur(): void {
  inputFocused.value = false
}

function clearQuery(): void {
  query.value = ''
  inputRef.value?.focus()
}

function retry(): void {
  void run(query.value)
}

onMounted(() => {
  loadHistory()
  window.addEventListener('click', onWindowClick)
  window.addEventListener('keydown', onWindowKeydown)
  void nextTick(() => inputRef.value?.focus())
})

onBeforeUnmount(() => {
  disposed = true
  clearTimer()
  clearSenderSearchTimer()
  // 卸载后迟到的响应不再有意义
  requestSeq += 1
  senderSearchSeq += 1
  window.removeEventListener('click', onWindowClick)
  window.removeEventListener('keydown', onWindowKeydown)
})

defineExpose({ focus })
</script>

<template>
  <aside class="search" aria-label="搜索消息">
    <header class="search__head">
      <h2 class="search__title">搜索消息</h2>
      <button type="button" class="im-icon-btn" title="关闭搜索" aria-label="关闭搜索" @click="close">
        <AppIcon name="close" :size="18" />
      </button>
    </header>

    <div class="search__field">
      <AppIcon name="search" :size="15" class="search__field-icon" />
      <input
        ref="inputRef"
        v-model="query"
        type="search"
        class="search__input"
        :placeholder="`搜索消息内容或附件名（至少 ${SEARCH_MIN_QUERY_LENGTH} 个字）`"
        aria-label="搜索消息内容或附件名"
        @focus="onInputFocus"
        @blur="onInputBlur"
        @keydown="onKeydown"
      />
      <button
        v-if="query !== ''"
        type="button"
        class="search__clear"
        title="清空"
        aria-label="清空搜索"
        @click="clearQuery"
      >
        <AppIcon name="close" :size="14" />
      </button>
    </div>

    <p class="search__hint">范围：我参与的会话；不含已撤回的消息。</p>

    <!-- 筛选区：范围 / 时间 / 发送者 / 当前生效条件 -->
    <div class="search__filters">
      <div class="search__filter-row">
        <div class="search__seg" role="group" aria-label="搜索范围">
          <button
            type="button"
            class="search__seg-btn"
            :class="{ 'is-active': scope === 'all' }"
            :aria-pressed="scope === 'all'"
            @click="scope = 'all'"
          >
            全部会话
          </button>
          <button
            type="button"
            class="search__seg-btn"
            :class="{ 'is-active': scope === 'current' }"
            :aria-pressed="scope === 'current'"
            :disabled="effectiveConversationId === null"
            :title="effectiveConversationId === null ? '当前没有打开的会话' : '只搜当前会话'"
            @click="scope = 'current'"
          >
            当前会话
          </button>
        </div>
      </div>

      <div class="search__filter-row" role="group" aria-label="时间范围">
        <button
          v-for="option in RANGE_OPTIONS"
          :key="option.value"
          type="button"
          class="search__chip"
          :class="{ 'is-active': range === option.value }"
          :aria-pressed="range === option.value"
          @click="range = option.value"
        >
          {{ option.label }}
        </button>
      </div>

      <!-- 发送者筛选：全局搜联系人；当前群从成员缓存选；当前单聊没有筛选意义 -->
      <div v-if="showSenderFilter" ref="senderWrapRef" class="search__sender">
        <span v-if="selectedSender !== null" class="search__sender-chip">
          <span class="search__sender-chip-name im-truncate">{{ selectedSender.name }}</span>
          <button
            type="button"
            class="search__sender-chip-clear"
            title="清除发送者筛选"
            aria-label="清除发送者筛选"
            @click="clearSender"
          >
            <AppIcon name="close" :size="12" />
          </button>
        </span>
        <template v-else>
          <div class="search__sender-field">
            <AppIcon name="user" :size="14" class="search__field-icon" />
            <input
              v-model="senderQuery"
              type="text"
              class="search__sender-input"
              :placeholder="scope === 'all' ? '按姓名或工号筛选发送者' : '筛选群成员（姓名或工号）'"
              aria-label="筛选发送者"
              @focus="onSenderFocus"
            />
          </div>
          <div v-if="senderDropdownOpen" class="search__sender-menu">
            <button
              v-for="option in visibleSenderOptions"
              :key="option.id"
              type="button"
              class="search__sender-option"
              @mousedown.prevent
              @click="chooseSender(option)"
            >
              <span class="search__sender-option-name im-truncate">{{ option.name }}</span>
              <span v-if="option.meta !== ''" class="search__sender-option-meta im-truncate">
                {{ option.meta }}
              </span>
            </button>
            <p v-if="senderLoading" class="search__sender-empty">加载中…</p>
            <p v-else-if="senderError !== ''" class="search__sender-empty">{{ senderError }}</p>
            <p v-else-if="visibleSenderOptions.length === 0" class="search__sender-empty">
              没有匹配的成员
            </p>
          </div>
        </template>
      </div>

      <div v-if="hasActiveFilters" class="search__filter-row">
        <button
          v-if="scope === 'current'"
          type="button"
          class="search__chip search__chip--filter"
          title="清除范围筛选"
          @click="scope = 'all'"
        >
          <span class="search__chip-text im-truncate">当前会话：{{ currentConversationName }}</span>
          <AppIcon name="close" :size="11" />
        </button>
        <button
          v-if="senderId !== ''"
          type="button"
          class="search__chip search__chip--filter"
          title="清除发送者筛选"
          @click="clearSender"
        >
          <span class="search__chip-text im-truncate">发送者：{{ selectedSender?.name ?? '已选' }}</span>
          <AppIcon name="close" :size="11" />
        </button>
        <button
          v-if="range !== 'all'"
          type="button"
          class="search__chip search__chip--filter"
          title="清除时间筛选"
          @click="range = 'all'"
        >
          <span class="search__chip-text im-truncate">时间：{{ rangeLabel }}</span>
          <AppIcon name="close" :size="11" />
        </button>
        <button type="button" class="search__clear-all" @click="clearAllFilters">清除全部</button>
      </div>
    </div>

    <div class="search__body im-scroll">
      <!-- 历史：输入框聚焦且还没输入时展示，点击回填并立即搜索 -->
      <div v-if="historyVisible" class="search__history">
        <div class="search__history-head">
          <span class="search__history-title">最近搜索</span>
          <button
            type="button"
            class="search__history-clear"
            @mousedown.prevent
            @click="clearHistory"
          >
            清空
          </button>
        </div>
        <ul class="search__history-list">
          <li v-for="item in history" :key="item">
            <button
              type="button"
              class="search__history-item"
              @mousedown.prevent
              @click="applyHistory(item)"
            >
              <AppIcon name="clock" :size="14" class="search__history-icon" />
              <span class="im-truncate">{{ item }}</span>
            </button>
          </li>
        </ul>
      </div>

      <p v-else-if="!isSearchQueryReady(query)" class="search__placeholder">
        输入至少 {{ SEARCH_MIN_QUERY_LENGTH }} 个字开始搜索。
      </p>

      <div v-else-if="errorMessage !== ''" class="search__error" role="alert">
        <AppIcon name="warning" :size="15" />
        <span class="search__error-text im-break">{{ errorMessage }}</span>
        <button type="button" class="search__retry" @click="retry">重试</button>
      </div>

      <!-- 首次请求发出前（防抖窗口内）也算「搜索中」，避免闪一下「共 0 条结果」 -->
      <p v-else-if="loading || !searched" class="search__placeholder">正在搜索…</p>

      <div v-else-if="searched && hits.length === 0" class="search__empty">
        <AppEmptyArt variant="messages" :size="84" class="search__empty-art" />
        <p class="search__empty-title">没有找到相关消息</p>
        <p class="search__empty-text">换个关键词或筛选条件试试，支持搜正文和附件文件名。</p>
      </div>

      <template v-else>
        <p class="search__count im-num">
          <template v-if="nextCursor !== null">已显示 {{ hits.length }} 条，可继续加载更多</template>
          <template v-else>共 {{ hits.length }} 条结果</template>
        </p>
        <ul ref="listRef" class="search__list">
          <li v-for="(hit, index) in hits" :key="hit.messageId">
            <button
              type="button"
              class="search__row"
              :class="{ 'is-active': index === activeIndex }"
              :data-search-index="index"
              @click="select(hit)"
            >
              <span class="search__meta">
                <span class="search__conv im-truncate">{{ hit.conversationName }}</span>
                <span class="search__time im-num">{{ timeText(hit.createdAt) }}</span>
              </span>
              <span class="search__text im-break">
                <span class="search__sender">{{ hit.senderName }}：</span>
                <!-- 分段渲染：命中片段包 <mark>，其余走 {{ }} 转义，绝不用 v-html -->
                <template v-for="(segment, index) in highlight(searchSnippet(hit), query)" :key="index">
                  <mark v-if="segment.match" class="search__mark">{{ segment.text }}</mark>
                  <template v-else>{{ segment.text }}</template>
                </template>
              </span>
              <span v-if="hit.attachmentName !== undefined && hit.text !== ''" class="search__file im-truncate">
                附件：{{ hit.attachmentName }}
              </span>
            </button>
          </li>
        </ul>

        <div v-if="nextCursor !== null || loadMoreError !== ''" class="search__more-wrap">
          <p v-if="loadMoreError !== ''" class="search__more-error" role="alert">
            {{ loadMoreError }}
          </p>
          <button
            v-if="nextCursor !== null"
            type="button"
            class="search__more"
            :disabled="loadingMore"
            @click="loadMore"
          >
            {{ loadingMore ? '加载中…' : '加载更多' }}
          </button>
        </div>
      </template>
    </div>
  </aside>
</template>

<style scoped>
.search {
  position: absolute;
  inset: 0;
  z-index: var(--im-z-header);
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--im-border);
  background: var(--im-bg-surface);
}

.search__head {
  display: flex;
  height: var(--im-header-height);
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-3);
  padding: 0 10px 0 16px;
  border-bottom: 1px solid var(--im-border-weak);
}

.search__title {
  font-size: var(--im-font-16);
  font-weight: var(--im-weight-semibold);
  line-height: var(--im-leading-16);
}

.search__field {
  position: relative;
  display: flex;
  flex: none;
  align-items: center;
  gap: 6px;
  margin: 10px 12px 6px;
  padding: 0 8px 0 10px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-subtle);
  transition:
    border-color var(--im-duration) var(--im-ease),
    background-color var(--im-duration) var(--im-ease);
}

.search__field:focus-within {
  border-color: var(--im-accent-border);
  background: var(--im-bg-surface);
}

.search__field-icon {
  flex: none;
  color: var(--im-text-quaternary);
}

.search__input {
  width: 100%;
  min-width: 0;
  height: 32px;
  border: 0;
  background: transparent;
  color: var(--im-text);
  font-size: var(--im-font-13);
  outline: none;
}

.search__input::placeholder {
  color: var(--im-text-quaternary);
}

/* 去掉浏览器给 type=search 自带的清除按钮：自己画的那个才和图标风格一致 */
.search__input::-webkit-search-cancel-button {
  appearance: none;
}

.search__clear {
  display: grid;
  width: 20px;
  height: 20px;
  flex: none;
  place-items: center;
  border-radius: var(--im-radius-full);
  color: var(--im-text-quaternary);
}

.search__clear:hover {
  background: var(--im-bg-hover);
  color: var(--im-text-secondary);
}

.search__hint {
  flex: none;
  padding: 0 16px 6px;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  line-height: 16px;
}

/* --- 筛选区 --- */
.search__filters {
  display: flex;
  flex: none;
  flex-direction: column;
  gap: 6px;
  padding: 0 12px 8px;
}

.search__filter-row {
  display: flex;
  min-width: 0;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.search__seg {
  display: inline-flex;
  flex: none;
  padding: 2px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-subtle);
}

.search__seg-btn {
  height: 26px;
  padding: 0 10px;
  border-radius: 6px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  transition:
    background-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.search__seg-btn:hover:not(:disabled) {
  color: var(--im-text);
}

.search__seg-btn.is-active {
  background: var(--im-bg-surface);
  box-shadow: var(--im-shadow-xs);
  color: var(--im-accent);
  font-weight: var(--im-weight-medium);
}

.search__seg-btn:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

.search__chip {
  display: inline-flex;
  min-width: 0;
  height: 26px;
  align-items: center;
  gap: 4px;
  padding: 0 9px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-full);
  background: var(--im-bg-surface);
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 1;
  white-space: nowrap;
  transition:
    border-color var(--im-duration) var(--im-ease),
    background-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.search__chip:hover {
  border-color: var(--im-accent-border);
  color: var(--im-text);
}

.search__chip.is-active {
  border-color: var(--im-accent-border);
  background: var(--im-accent-soft);
  color: var(--im-accent);
  font-weight: var(--im-weight-medium);
}

.search__chip--filter {
  max-width: 100%;
  border-color: var(--im-accent-border);
  background: var(--im-accent-soft);
  color: var(--im-accent);
}

.search__chip--filter :deep(svg) {
  flex: none;
}

.search__chip-text {
  min-width: 0;
}

.search__clear-all {
  flex: none;
  height: 26px;
  padding: 0 6px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.search__clear-all:hover {
  color: var(--im-accent);
}

/* --- 发送者筛选 --- */
.search__sender {
  position: relative;
  min-width: 0;
}

.search__sender-field {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 8px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-subtle);
  transition:
    border-color var(--im-duration) var(--im-ease),
    background-color var(--im-duration) var(--im-ease);
}

.search__sender-field:focus-within {
  border-color: var(--im-accent-border);
  background: var(--im-bg-surface);
}

.search__sender-input {
  width: 100%;
  min-width: 0;
  height: 28px;
  border: 0;
  background: transparent;
  color: var(--im-text);
  font-size: var(--im-font-12);
  outline: none;
}

.search__sender-input::placeholder {
  color: var(--im-text-quaternary);
}

.search__sender-menu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  left: 0;
  z-index: 6;
  max-height: 208px;
  overflow-y: auto;
  padding: 4px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  box-shadow: var(--im-shadow-md);
}

.search__sender-option {
  display: flex;
  width: 100%;
  align-items: baseline;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 6px;
  text-align: left;
}

.search__sender-option:hover {
  background: var(--im-bg-subtle);
}

.search__sender-option-name {
  min-width: 0;
  color: var(--im-text);
  font-size: var(--im-font-13);
}

.search__sender-option-meta {
  min-width: 0;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.search__sender-empty {
  padding: 8px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  text-align: center;
}

.search__sender-chip {
  display: inline-flex;
  max-width: 100%;
  min-height: 28px;
  align-items: center;
  gap: 4px;
  padding: 0 4px 0 10px;
  border: 1px solid var(--im-accent-border);
  border-radius: var(--im-radius-full);
  background: var(--im-accent-soft);
  color: var(--im-accent);
  font-size: var(--im-font-12);
}

.search__sender-chip-name {
  min-width: 0;
  font-weight: var(--im-weight-medium);
}

.search__sender-chip-clear {
  display: grid;
  width: 22px;
  height: 22px;
  flex: none;
  place-items: center;
  border-radius: var(--im-radius-full);
  color: var(--im-accent);
}

.search__sender-chip-clear:hover {
  background: var(--im-accent-soft-hover);
}

.search__body {
  min-height: 0;
  flex: 1;
  padding: 0 8px 12px;
}

.search__placeholder {
  padding: 16px 8px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  text-align: center;
}

/* --- 搜索历史 --- */
.search__history {
  padding: 4px 0;
}

.search__history-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 8px 6px;
}

.search__history-title {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-medium);
}

.search__history-clear {
  padding: 2px 6px;
  border-radius: 6px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
}

.search__history-clear:hover {
  background: var(--im-bg-subtle);
  color: var(--im-accent);
}

.search__history-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.search__history-item {
  display: flex;
  width: 100%;
  min-height: 34px;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  text-align: left;
  transition: background-color var(--im-duration) var(--im-ease);
}

.search__history-item:hover {
  background: var(--im-bg-subtle);
  color: var(--im-text);
}

.search__history-icon {
  flex: none;
  color: var(--im-text-quaternary);
}

.search__error {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 4px 4px 8px;
  padding: 6px 10px;
  border: 1px solid var(--im-danger-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-danger-soft);
  color: var(--im-danger);
  font-size: var(--im-font-13);
}

.search__error-text {
  min-width: 0;
  flex: 1;
}

.search__retry {
  flex: none;
  padding: 1px 8px;
  border: 1px solid currentColor;
  border-radius: var(--im-radius-sm);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.search__retry:hover {
  background: var(--im-bg-surface);
}

.search__count {
  padding: 4px 8px 6px;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.search__list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.search__row {
  display: flex;
  width: 100%;
  flex-direction: column;
  gap: 3px;
  padding: 8px 10px;
  border-radius: var(--im-radius-sm);
  text-align: left;
  transition: background-color var(--im-duration) var(--im-ease);
}

.search__row:hover {
  background: var(--im-bg-subtle);
}

/* 键盘上下选择的高亮行：左侧强调竖线 + 浅蓝底 */
.search__row.is-active {
  background: var(--im-accent-soft);
  box-shadow: inset 2px 0 0 var(--im-accent);
}

.search__row:active {
  transform: translateY(1px);
}

.search__meta {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: var(--im-space-3);
}

.search__conv {
  min-width: 0;
  flex: 1;
  color: var(--im-text);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-medium);
  line-height: 18px;
}

.search__time {
  flex: none;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  white-space: nowrap;
}

.search__text {
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  line-height: 19px;
}

.search__sender {
  color: var(--im-text-tertiary);
}

.search__mark {
  border-radius: 2px;
  background: var(--im-accent-soft);
  color: var(--im-accent);
  font-weight: var(--im-weight-medium);
}

.search__file {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

/* --- 加载更多 --- */
.search__more-wrap {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 10px 0 4px;
}

.search__more {
  min-height: 32px;
  padding: 0 16px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-full);
  background: var(--im-bg-surface);
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-medium);
  transition:
    border-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.search__more:hover:not(:disabled) {
  border-color: var(--im-accent-border);
  color: var(--im-accent);
}

.search__more:disabled {
  cursor: wait;
  opacity: 0.6;
}

.search__more-error {
  color: var(--im-danger);
  font-size: var(--im-font-12);
  text-align: center;
}

.search__empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--im-space-2);
  padding: 24px 16px;
  text-align: center;
}

.search__empty-art {
  margin-bottom: var(--im-space-1);
}

.search__empty-title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-medium);
}

.search__empty-text {
  max-width: 220px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

/* 手机：输入框 16px 避免 iOS 聚焦时自动放大 */
@media (max-width: 767px) {
  .search__input,
  .search__sender-input {
    font-size: 16px;
  }
}

/* 手机或触屏（含横屏平板等宽度 >767px 的 coarse pointer）：触控目标 ≥44px */
@media (max-width: 767px), (pointer: coarse) {
  .search__field {
    min-height: 44px;
  }

  .search__input {
    height: 44px;
  }

  .search__seg-btn,
  .search__chip,
  .search__clear-all,
  .search__history-clear,
  .search__history-item,
  .search__sender-option,
  .search__more {
    min-height: 44px;
    height: auto;
    padding: 0 12px;
  }

  .search__sender-field {
    height: 44px;
  }

  .search__sender-input {
    height: 44px;
  }

  .search__sender-chip {
    min-height: 44px;
  }

  .search__sender-chip-clear {
    width: 44px;
    height: 44px;
  }

  .search__sender-menu {
    max-height: 50vh;
  }

  .search__row {
    min-height: 56px;
  }
}
</style>
