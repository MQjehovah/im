<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessageBox } from 'element-plus'
import type { Conversation } from '../stores/chat.ts'
import { usePresenceStore } from '../stores/presence.ts'
import { avatarInitial, avatarTone, groupAvatarInitials, type AvatarTone } from '../lib/avatar.ts'
import {
  isUnreadConversation,
  muteLabel,
  type ConversationPrefsPatch,
  type MuteOption
} from '../lib/conversationPrefs.ts'
import AppEmptyArt from './AppEmptyArt.vue'
import AppIcon from './AppIcon.vue'
import PresenceDot from './PresenceDot.vue'
import SkeletonList from './SkeletonList.vue'

/**
 * 左侧会话列表。
 * 只负责展示与选中：排序、未读与摘要都由 store 维护，组件里不再算一遍。
 * 置顶 / 免打扰 / 标记未读通过右键菜单或悬停「…」触发，只发事件、不直接改 store。
 */
const props = defineProps<{
  conversations: readonly Conversation[]
  activeId: string | null
  loading: boolean
  /** 按会话的未发送草稿（只读，用于摘要行显示 [草稿] xxx） */
  drafts: Readonly<Record<string, string>>
  /** 群成员缓存：群头像四宫格取前 4 位成员的首字 */
  groupMembers: Readonly<Record<string, readonly { id: string; name: string }[]>>
  /** 未查看的未接来电数：显示在右上角电话按钮上的角标 */
  missedCount: number
}>()

const emit = defineEmits<{
  select: [id: string]
  createGroup: []
  /** 发起会议（创建独立会议，或选择群聊通知） */
  meeting: []
  /** 打开完整通话记录页（通话已并入消息体系，不再占独立导航） */
  calls: []
  search: []
  /** 偏好变更（部分更新）：由 ChatView 交给 store 落库并重排 */
  prefs: [id: string, patch: ConversationPrefsPatch]
  /** 删除会话（仅从自己的列表隐藏）：由 ChatView 交给 store 调接口 */
  hide: [id: string]
}>()

const presence = usePresenceStore()

/** 当前列表里的单聊对方 id：群聊没有「在线」概念，不订阅 */
const directPeerIds = computed(() => {
  const ids: string[] = []
  for (const conversation of props.conversations) {
    if (conversation.type === 'direct' && conversation.peer !== undefined) {
      ids.push(conversation.peer.id)
    }
  }
  return ids
})

// 列表刷新时把新增的单聊对方登记进全局订阅；store 内部按已订阅集合去重
watch(
  directPeerIds,
  (ids) => {
    presence.watchUsers(ids)
  },
  { immediate: true }
)

/** 单聊显示对方姓名；群聊显示群名（空名给一个兜底文案） */
function title(conversation: Conversation): string {
  const peerName = conversation.peer?.name.trim()
  if (peerName !== undefined && peerName !== '') return peerName
  const name = conversation.name.trim()
  return name === '' ? '会话' : name
}

/** 群会话在名字旁边显示人数；还没补齐时先不显示，别闪一个 0 */
function memberCountText(conversation: Conversation): string {
  if (conversation.type !== 'group') return ''
  if (conversation.memberCount === undefined) return ''
  return `${conversation.memberCount}`
}

/** 头像首字：姓名可能带空格（"张强 (François)"），先 trim */
function initial(conversation: Conversation): string {
  return avatarInitial(title(conversation))
}

/** 稳定配色：单聊按对方 id、群聊按会话 id，同一行永远同一个底色 */
function tone(conversation: Conversation): AvatarTone {
  const seed = conversation.peer?.id ?? conversation.id
  return avatarTone(seed)
}

/**
 * 群头像四宫格：优先取缓存的成员姓名，取不到时给 4 个空位。
 * 不接新接口——成员是列表刷新时顺带补的人数，这里只消费缓存。
 */
interface GroupCell {
  initial: string
  tone: AvatarTone
}

function groupCells(conversation: Conversation): GroupCell[] {
  const members = props.groupMembers[conversation.id] ?? []
  const initials = groupAvatarInitials(members.map((member) => member.name))
  return initials.map((text, index) => ({
    initial: text,
    tone: avatarTone(members[index]?.id ?? '')
  }))
}

/** 该会话有没有未发送草稿（纯空白不算） */
function draftText(conversation: Conversation): string {
  const text = (props.drafts[conversation.id] ?? '').trim()
  if (text === '') return ''
  // 摘要行只有一行：多行草稿压成一行，避免把行高撑开
  return text.replace(/\s+/g, ' ')
}

function hasDraft(conversation: Conversation): boolean {
  return draftText(conversation) !== ''
}

/** 摘要：草稿优先；服务端随列表返回的 lastMessage；还没有消息时给引导文案 */
function previewText(conversation: Conversation): string {
  const draft = draftText(conversation)
  if (draft !== '') return draft
  if (conversation.lastMessage !== null) return conversation.lastMessage.text
  return conversation.lastSeq === 0 ? '还没有消息' : '…'
}

/** 未读数超过 99 用 99+，避免徽标把整行挤变形 */
function unreadText(count: number): string {
  return count > 99 ? '99+' : String(count)
}

function isSelected(conversation: Conversation): boolean {
  return conversation.id === props.activeId
}

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

/** 只取本地日期的零点，用来算「隔了几天」；跨时区/DST 下的偏差由 round 抹平 */
function dayStart(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/**
 * 列表时间：今天给 HH:mm，昨天给「昨天」，今年更早给 M/D，跨年给 YY/M/D。
 * 右列固定 56px + 右对齐 + tabular-nums：长短不一时右边也齐，名字列不会被挤得跳来跳去。
 * 跨年用两位年份是为了让最长的日期也塞得进固定列宽（完整时间在聊天区里能看到）。
 */
function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const days = Math.round((dayStart(now) - dayStart(date)) / 86_400_000)
  if (days === 0) return `${pad(date.getHours())}:${pad(date.getMinutes())}`
  if (days === 1) return '昨天'
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}/${date.getDate()}`
  }
  return `${pad(date.getFullYear() % 100)}/${date.getMonth() + 1}/${date.getDate()}`
}

const isEmpty = computed(() => !props.loading && props.conversations.length === 0)

/** 打开中的偏好菜单：位置用视口坐标（position: fixed），不受列表滚动影响 */
interface MenuState {
  id: string
  x: number
  y: number
}
const menu = ref<MenuState | null>(null)

const MENU_WIDTH = 176
const MENU_HEIGHT = 248

/** 触屏长按：480ms 内没有移动就当作「会话设置」，与右键共用同一份菜单 */
const LONG_PRESS_MS = 480
let longPressTimer: ReturnType<typeof setTimeout> | null = null
let longPressOrigin: { x: number; y: number; pointerId: number } | null = null
let suppressRowClick = false

function clearLongPress(): void {
  if (longPressTimer !== null) {
    clearTimeout(longPressTimer)
    longPressTimer = null
  }
  longPressOrigin = null
}

function openMenuAt(x: number, y: number, conversation: Conversation): void {
  const left = Math.max(8, Math.min(x, window.innerWidth - MENU_WIDTH - 8))
  const top = Math.max(8, Math.min(y, window.innerHeight - MENU_HEIGHT - 8))
  menu.value = { id: conversation.id, x: left, y: top }
}

function onRowPointerDown(event: PointerEvent, conversation: Conversation): void {
  // 鼠标仍然走右键 / 悬停「…」，不要给桌面加长按
  if (event.pointerType === 'mouse') return
  clearLongPress()
  longPressOrigin = { x: event.clientX, y: event.clientY, pointerId: event.pointerId }
  longPressTimer = setTimeout(() => {
    longPressTimer = null
    suppressRowClick = true
    openMenuAt(event.clientX, event.clientY, conversation)
  }, LONG_PRESS_MS)
}

function onRowPointerMove(event: PointerEvent): void {
  const origin = longPressOrigin
  if (origin === null || longPressTimer === null) return
  if (event.pointerId !== origin.pointerId) return
  if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 10) {
    clearLongPress()
  }
}

function onRowPointerEnd(): void {
  clearLongPress()
}

function onRowClick(conversation: Conversation): void {
  if (suppressRowClick) {
    suppressRowClick = false
    return
  }
  emit('select', conversation.id)
}

onBeforeUnmount(clearLongPress)

/**
 * 打开偏好菜单。右键与悬停「…」共用：
 * - 右键用鼠标位置；
 * - 「…」点击也会带 clientX/clientY，直接复用。
 * 贴边时向内收，避免菜单被视口裁掉。
 */
function openMenu(event: MouseEvent, conversation: Conversation): void {
  event.preventDefault()
  openMenuAt(event.clientX, event.clientY, conversation)
}

function closeMenu(): void {
  menu.value = null
}

function applyPrefs(conversation: Conversation, patch: ConversationPrefsPatch): void {
  menu.value = null
  emit('prefs', conversation.id, patch)
}

/** 删除会话：先确认「仅自己列表隐藏、不影响他人、历史保留」，确认后交给上层 */
async function requestHide(conversation: Conversation): Promise<void> {
  menu.value = null
  try {
    await ElMessageBox.confirm(
      '仅从你的会话列表移除，不影响对方和群成员；聊天记录会保留，收到新消息时会话会重新出现。',
      '删除会话',
      {
        confirmButtonText: '删除',
        cancelButtonText: '取消',
        type: 'warning'
      }
    )
  } catch {
    // 取消/关闭确认框：什么都不做
    return
  }
  emit('hide', conversation.id)
}

/** 当前静音大致对应哪一档：用于菜单里打勾（截止时间只剩一个时间点，按剩余量归类） */
function muteOptionOf(conversation: Conversation): MuteOption | null {
  if (!conversation.muted || conversation.mutedUntil === null) return null
  const until = Date.parse(conversation.mutedUntil)
  if (!Number.isFinite(until)) return null
  const remaining = until - Date.now()
  if (remaining <= 0) return null
  if (remaining >= 50 * 365.25 * 24 * 60 * 60 * 1000) return 'forever'
  return remaining <= 1.5 * 60 * 60 * 1000 ? '1h' : '8h'
}

/** 未读徽标的无障碍文案：静音/标记未读时数字可能为 0，不能读成「0 条未读」 */
function unreadAria(conversation: Conversation): string {
  if (conversation.unread > 0) return `${conversation.unread} 条未读`
  return '已标记未读'
}

/** 静音图标的悬停文案；过期后回到「免打扰」而不是空串 */
function mutedTitle(conversation: Conversation): string {
  return muteLabel(conversation.mutedUntil) ?? '免打扰'
}

/** 点击空白处 / Esc 关闭菜单；菜单内部的 pointerdown 不关，否则 click 还没触发菜单就被移除了 */
function onDocumentPointerDown(event: PointerEvent): void {
  if (menu.value === null) return
  const target = event.target
  if (target instanceof Element && target.closest('.conv__menu') !== null) return
  closeMenu()
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') closeMenu()
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerDown)
  document.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown)
  document.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <aside class="conv">
    <header class="conv__head">
      <div class="conv__heading">
        <h2 class="conv__title">消息</h2>
        <span v-if="conversations.length > 0" class="conv__count im-num">
          {{ conversations.length }}
        </span>
      </div>
      <div class="conv__actions">
        <!-- 通话记录：通话已并入消息体系，右上角电话按钮打开完整记录页（带未接角标） -->
        <button
          type="button"
          class="im-icon-btn conv__calls"
          title="通话记录"
          aria-label="通话记录"
          @click="emit('calls')"
        >
          <AppIcon name="phone" :size="18" />
          <span
            v-if="missedCount > 0"
            class="conv__calls-badge im-num"
            :aria-label="`${missedCount} 条未接来电`"
          >
            {{ missedCount > 99 ? '99+' : missedCount }}
          </span>
        </button>
        <!-- 搜索消息：把浮层盖在列表上（不挤动三栏），由 ChatView 打开 MessageSearch -->
        <button type="button" class="im-icon-btn" title="搜索消息" aria-label="搜索消息" @click="emit('search')">
          <AppIcon name="search" :size="18" />
        </button>
        <button type="button" class="im-icon-btn" title="发起会议" aria-label="发起会议" @click="emit('meeting')">
          <AppIcon name="video" :size="18" />
        </button>
        <button type="button" class="im-icon-btn" title="新建群聊" aria-label="新建群聊" @click="emit('createGroup')">
          <AppIcon name="plus" :size="18" />
        </button>
      </div>
    </header>

    <div v-if="loading && conversations.length === 0" class="conv__body">
      <SkeletonList variant="conversation" :rows="8" />
    </div>

    <div v-else-if="isEmpty" class="conv__empty">
      <AppEmptyArt variant="conversations" :size="104" class="conv__empty-art" />
      <p class="conv__empty-title">还没有会话</p>
      <p class="conv__empty-text">去通讯录里找同事开始聊，<br />或者先建一个群。</p>
      <button type="button" class="conv__empty-action" @click="emit('createGroup')">
        新建群聊
      </button>
    </div>

    <ul v-else class="conv__list im-scroll">
      <li v-for="conversation in conversations" :key="conversation.id" class="conv__item">
        <button
          type="button"
          class="conv__row"
          :class="{ 'is-selected': isSelected(conversation) }"
          @click="onRowClick(conversation)"
          @pointerdown="onRowPointerDown($event, conversation)"
          @pointerup="onRowPointerEnd"
          @pointermove="onRowPointerMove"
          @pointercancel="onRowPointerEnd"
          @contextmenu="openMenu($event, conversation)"
        >
          <span class="conv__avatar-wrap">
            <!-- 群聊：四宫格成员首字，和单聊的单个首字一眼能分开 -->
            <span
              v-if="conversation.type === 'group'"
              class="conv__avatar conv__avatar--group"
              aria-hidden="true"
            >
              <span
                v-for="(cell, index) in groupCells(conversation)"
                :key="index"
                class="conv__cell"
                :class="{ 'is-empty': cell.initial === '' }"
                :style="{ background: cell.tone.bg, color: cell.tone.fg }"
              >
                {{ cell.initial }}
              </span>
            </span>
            <span
              v-else
              class="conv__avatar"
              :style="{ background: tone(conversation).bg, color: tone(conversation).fg }"
              aria-hidden="true"
            >
              {{ initial(conversation) }}
            </span>

            <!-- 在线状态：只在单聊头像右下角显示；群聊不显示 -->
            <PresenceDot
              v-if="conversation.type === 'direct' && conversation.peer"
              :status="presence.entryOf(conversation.peer.id).status"
              class="conv__presence"
            />
          </span>

          <span class="conv__content">
            <span class="conv__top">
              <span class="conv__name im-truncate">
                {{ title(conversation) }}
                <span
                  v-if="memberCountText(conversation) !== ''"
                  class="conv__members im-num"
                >
                  {{ memberCountText(conversation) }}人
                </span>
                <!-- 置顶 / 免打扰只做小图标提示，不抢名字与时间的视觉 -->
                <span v-if="conversation.pinned" class="conv__mark" title="已置顶">
                  <AppIcon name="pin" :size="12" />
                </span>
                <span
                  v-if="conversation.muted"
                  class="conv__mark"
                  :title="mutedTitle(conversation)"
                >
                  <AppIcon name="bell-off" :size="12" />
                </span>
              </span>
              <span class="conv__time im-num">{{ formatTime(conversation.lastActivity) }}</span>
            </span>

            <span class="conv__bottom">
              <span
                class="conv__preview im-truncate"
                :class="{
                  'is-unread':
                    isUnreadConversation(conversation) &&
                    (!conversation.muted || conversation.hasMention),
                  'is-draft': hasDraft(conversation)
                }"
              >
                <span v-if="conversation.hasMention" class="conv__mention-tag">[有人@我]</span>
                <span v-if="hasDraft(conversation)" class="conv__draft-tag">[草稿]</span>
                {{ previewText(conversation) }}
              </span>
              <!-- 未读徽标：静音会话变灰点；被 @ 时仍用强调色，并保留数字 -->
              <span
                v-if="isUnreadConversation(conversation)"
                class="conv__badge im-num"
                :class="{
                  'is-muted': conversation.muted && !conversation.hasMention,
                  'is-dot':
                    conversation.unread === 0 ||
                    (conversation.muted && !conversation.hasMention)
                }"
                :aria-label="unreadAria(conversation)"
              >
                <template
                  v-if="
                    conversation.unread > 0 &&
                    !(conversation.muted && !conversation.hasMention)
                  "
                >
                  {{ unreadText(conversation.unread) }}
                </template>
              </span>
            </span>
          </span>
        </button>

        <!-- 悬停才出现的「…」：与右键菜单是同一份菜单 -->
        <button
          type="button"
          class="conv__more"
          title="会话设置"
          aria-label="会话设置"
          @click.stop="openMenu($event, conversation)"
        >
          <span class="conv__more-dots" aria-hidden="true">⋯</span>
        </button>

        <div
          v-if="menu !== null && menu.id === conversation.id"
          class="conv__menu"
          :style="{ left: `${menu.x}px`, top: `${menu.y}px` }"
          @click.stop
          @contextmenu.prevent
        >
          <button
            type="button"
            class="conv__menu-item"
            @click="applyPrefs(conversation, { pinned: !conversation.pinned })"
          >
            {{ conversation.pinned ? '取消置顶' : '置顶' }}
          </button>

          <p class="conv__menu-label">免打扰</p>
          <button
            type="button"
            class="conv__menu-item conv__menu-item--sub"
            :class="{ 'is-current': !conversation.muted }"
            @click="applyPrefs(conversation, { muted: 'off' })"
          >
            <span>关闭</span>
            <AppIcon v-if="!conversation.muted" name="check" :size="14" />
          </button>
          <button
            type="button"
            class="conv__menu-item conv__menu-item--sub"
            :class="{ 'is-current': muteOptionOf(conversation) === '1h' }"
            @click="applyPrefs(conversation, { muted: '1h' })"
          >
            <span>1 小时</span>
            <AppIcon v-if="muteOptionOf(conversation) === '1h'" name="check" :size="14" />
          </button>
          <button
            type="button"
            class="conv__menu-item conv__menu-item--sub"
            :class="{ 'is-current': muteOptionOf(conversation) === '8h' }"
            @click="applyPrefs(conversation, { muted: '8h' })"
          >
            <span>8 小时</span>
            <AppIcon v-if="muteOptionOf(conversation) === '8h'" name="check" :size="14" />
          </button>
          <button
            type="button"
            class="conv__menu-item conv__menu-item--sub"
            :class="{ 'is-current': muteOptionOf(conversation) === 'forever' }"
            @click="applyPrefs(conversation, { muted: 'forever' })"
          >
            <span>直到我关闭</span>
            <AppIcon
              v-if="muteOptionOf(conversation) === 'forever'"
              name="check"
              :size="14"
            />
          </button>

          <div class="conv__menu-sep" />
          <button
            type="button"
            class="conv__menu-item"
            @click="applyPrefs(conversation, { markUnread: true })"
          >
            标记未读
          </button>
          <div class="conv__menu-sep" />
          <button
            type="button"
            class="conv__menu-item conv__menu-item--danger"
            @click="requestHide(conversation)"
          >
            删除会话
          </button>
        </div>
      </li>
    </ul>
  </aside>
</template>

<style scoped>
.conv {
  display: flex;
  width: var(--im-list-width);
  flex: none;
  flex-direction: column;
  border-right: 1px solid var(--im-border);
  background: var(--im-bg-surface);
}

/* 平板：两栏布局下把列表收窄一点，给聊天区留空间 */
@media (max-width: 1023px) {
  .conv {
    width: 280px;
  }
}

/* 手机：列表占满整屏，行高抬到 72px，方便手指点击 */
@media (max-width: 767px) {
  .conv {
    width: 100%;
    border-right: 0;
  }

  .conv .conv__row {
    height: 72px;
  }

  .conv .conv__menu-item {
    height: 44px;
  }
}

.conv__head {
  display: flex;
  height: var(--im-header-height);
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-3);
  padding: 0 10px 0 16px;
  border-bottom: 1px solid var(--im-border-weak);
}

.conv__heading {
  display: flex;
  min-width: 0;
  align-items: baseline;
  gap: 6px;
}

/* 头部右侧的图标组：电话 + 搜索 + 会议 + 新建群聊，按钮同宽同高，视觉上一组 */
.conv__actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 2px;
}

.conv__calls {
  position: relative;
}

.conv__calls-badge {
  position: absolute;
  top: 2px;
  right: 2px;
  display: inline-grid;
  min-width: 15px;
  height: 15px;
  place-items: center;
  padding: 0 3px;
  border: 1.5px solid var(--im-bg-surface);
  border-radius: 999px;
  background: var(--im-danger);
  color: #ffffff;
  font-size: 9px;
  font-weight: var(--im-weight-semibold);
  line-height: 12px;
  pointer-events: none;
}

.conv__title {
  font-size: var(--im-font-16);
  font-weight: var(--im-weight-semibold);
  line-height: var(--im-leading-16);
}

.conv__count {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.conv__body {
  min-height: 0;
  flex: 1;
  overflow: hidden;
}

.conv__list {
  min-height: 0;
  flex: 1;
  padding: 6px 6px 16px;
}

/* 每一行是 relative 容器：悬停「…」绝对定位在右侧，不挤动文字 */
.conv__item {
  position: relative;
}

/* 悬停 / 键盘聚焦才出现的会话设置入口；触屏直接长按走右键菜单 */
.conv__more {
  position: absolute;
  top: 50%;
  right: 8px;
  display: grid;
  width: 26px;
  height: 26px;
  place-items: center;
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  color: var(--im-text-tertiary);
  opacity: 0;
  transform: translateY(-50%);
  transition:
    opacity var(--im-duration) var(--im-ease),
    background-color var(--im-duration) var(--im-ease);
}

.conv__item:hover .conv__more,
.conv__more:focus-visible {
  opacity: 1;
}

/* 触屏没有 hover：隐藏「…」，改成长按会话行打开同一份菜单 */
@media (hover: none) {
  .conv__more {
    display: none;
  }
}

.conv__more:hover {
  background: var(--im-bg-subtle);
  color: var(--im-text-secondary);
}

.conv__more-dots {
  font-size: 16px;
  font-weight: var(--im-weight-medium);
  line-height: 1;
  letter-spacing: 1px;
}

/* 偏好菜单：fixed 定位到鼠标/按钮位置，z-index 高于列表滚动内容 */
.conv__menu {
  position: fixed;
  z-index: 40;
  width: 176px;
  padding: 6px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
  box-shadow: var(--im-shadow-sm);
}

.conv__menu-item {
  display: flex;
  width: 100%;
  height: 32px;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-2);
  padding: 0 10px;
  border-radius: var(--im-radius-sm);
  color: var(--im-text);
  font-size: var(--im-font-13);
  text-align: left;
  transition: background-color var(--im-duration) var(--im-ease);
}

.conv__menu-item:hover {
  background: var(--im-bg-subtle);
}

.conv__menu-item--danger {
  color: var(--im-danger);
}

.conv__menu-item--danger:hover {
  background: var(--im-danger-soft);
}

.conv__menu-item--sub {
  height: 30px;
  padding-left: 20px;
  color: var(--im-text-secondary);
}

.conv__menu-item.is-current {
  color: var(--im-accent);
  font-weight: var(--im-weight-medium);
}

.conv__menu-label {
  padding: 6px 10px 2px;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.conv__menu-sep {
  height: 1px;
  margin: 6px 4px;
  background: var(--im-border-weak);
}

.conv__row {
  position: relative;
  display: flex;
  width: 100%;
  height: var(--im-row-height);
  align-items: center;
  gap: 10px;
  padding: 0 10px;
  border-radius: 10px;
  text-align: left;
  transition: background-color var(--im-duration) var(--im-ease);
}

.conv__row:hover {
  background: var(--im-bg-subtle);
}

.conv__row:active {
  background: var(--im-gray-75);
}

.conv__row.is-selected,
.conv__row.is-selected:hover {
  background: var(--im-accent-soft);
  box-shadow: inset 0 0 0 1px var(--im-accent-border);
}

/* --- 头像 --- */
.conv__avatar-wrap {
  position: relative;
  width: 42px;
  height: 42px;
  flex: none;
}

.conv__avatar {
  display: grid;
  width: 42px;
  height: 42px;
  place-items: center;
  border-radius: 10px;
  background: var(--im-bg-avatar);
  color: var(--im-text-secondary);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
  user-select: none;
}

/* 选中的行保留个人哈希色，只加一圈细描边 */
.conv__row.is-selected .conv__avatar {
  box-shadow: inset 0 0 0 2px var(--im-accent-border);
}

/* 群头像：2×2 四宫格，每格一位成员的首字 */
.conv__avatar--group {
  display: grid;
  grid-template-columns: 1fr 1fr;
  grid-template-rows: 1fr 1fr;
  gap: 2px;
  padding: 2px;
  background: var(--im-gray-75);
}

.conv__cell {
  display: grid;
  min-width: 0;
  place-items: center;
  border-radius: 3px;
  font-size: 11px;
  font-weight: var(--im-weight-medium);
  line-height: 1;
  user-select: none;
}

.conv__cell.is-empty {
  background: var(--im-gray-100);
}

/* 在线状态点：单聊头像右下角；描边跟随行背景，避免被头像/底色糊在一起 */
.conv__presence {
  position: absolute;
  right: -2px;
  bottom: -2px;
  --presence-ring: var(--im-bg-surface);
}

.conv__row:hover .conv__presence {
  --presence-ring: var(--im-bg-subtle);
}

.conv__row:active .conv__presence {
  --presence-ring: var(--im-gray-75);
}

.conv__row.is-selected .conv__presence,
.conv__row.is-selected:hover .conv__presence {
  --presence-ring: var(--im-accent-soft);
}

/* --- 文本 --- */
.conv__content {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 5px;
}

.conv__top,
.conv__bottom {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: var(--im-space-3);
}

.conv__name {
  min-width: 0;
  flex: 1;
  color: var(--im-text);
  font-size: var(--im-font-14);
  line-height: 19px;
}

.conv__row.is-selected .conv__name {
  font-weight: var(--im-weight-semibold);
}

.conv__members {
  margin-left: 2px;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-regular);
}

/* 置顶 / 免打扰的小图标：跟着名字走，超长名字先截断，不挤掉右侧时间 */
.conv__mark {
  display: inline-flex;
  margin-left: 3px;
  vertical-align: -2px;
  color: var(--im-text-quaternary);
}

/* 固定宽度 + 右对齐：时间长短不一时右边缘也齐，名字列不会跳 */
.conv__time {
  width: 56px;
  flex: none;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  line-height: 16px;
  text-align: right;
  white-space: nowrap;
}

.conv__preview {
  min-width: 0;
  flex: 1;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-13);
  line-height: 18px;
}

.conv__preview.is-unread {
  color: var(--im-text-secondary);
}

.conv__preview.is-draft {
  color: var(--im-accent);
}

.conv__draft-tag {
  margin-right: 2px;
  color: var(--im-accent);
  font-weight: var(--im-weight-medium);
}

/* 「有人@我」：强调色小字，不用红——别和右侧未读徽标抢视觉 */
.conv__mention-tag {
  margin-right: 2px;
  color: var(--im-accent);
  font-weight: var(--im-weight-medium);
}

.conv__badge {
  display: grid;
  height: 18px;
  min-width: 18px;
  flex: none;
  place-items: center;
  padding: 0 5px;
  border-radius: var(--im-radius-full);
  background: var(--im-accent);
  color: var(--im-text-inverse);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-medium);
  line-height: 18px;
}

/* 免打扰且没有被 @：不抢视觉，只留一个灰点（不显示数字） */
.conv__badge.is-muted {
  background: var(--im-gray-300);
  color: transparent;
}

/* 标记未读（unread 为 0）或静音时用点状徽标，不显示数字 */
.conv__badge.is-dot {
  width: 8px;
  height: 8px;
  min-width: 8px;
  padding: 0;
  font-size: 0;
  line-height: 0;
}

/* 标记未读但未静音：保留强调色小圆点 */
.conv__badge.is-dot:not(.is-muted) {
  background: var(--im-accent);
}

/* --- 空状态 --- */
.conv__empty {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--im-space-2);
  padding: var(--im-space-8) var(--im-space-7);
  text-align: center;
}

.conv__empty-art {
  margin-bottom: var(--im-space-2);
}

.conv__empty-title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-medium);
}

.conv__empty-text {
  max-width: 240px;
  text-wrap: balance;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  line-height: 20px;
}

.conv__empty-action {
  margin-top: var(--im-space-3);
  padding: 6px 14px;
  border: 1px solid var(--im-accent);
  border-radius: var(--im-radius-sm);
  background: var(--im-accent);
  color: #ffffff;
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-medium);
  transition: background-color var(--im-duration) var(--im-ease);
}

.conv__empty-action:hover {
  background: var(--im-accent-hover);
}

.conv__empty-action:active {
  transform: translateY(1px);
}
</style>
