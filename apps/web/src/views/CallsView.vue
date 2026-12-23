<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { ElButton } from 'element-plus'
import AppEmptyArt from '../components/AppEmptyArt.vue'
import AppIcon from '../components/AppIcon.vue'
import SkeletonList from '../components/SkeletonList.vue'
import { avatarTone } from '../lib/avatar.ts'
import {
  QUICK_REPLIES,
  canQuickReply,
  defaultQuickReplyText
} from '../lib/callQuickReply.ts'
import {
  callHistoryModeLabel,
  callHistoryStatusText,
  callHistoryTitle,
  type CallHistoryFilter,
  type CallHistoryItem
} from '../lib/callHistory.ts'
import { formatMessageTime } from '../lib/messageTime.ts'
import { useCallHistoryStore } from '../stores/callHistory.ts'
import { useCallStore } from '../stores/call.ts'
import { useSessionStore } from '../stores/session.ts'

/**
 * 通话记录页：展示当前用户相关的 1 对 1 通话与会议，支持全部/未接筛选与一键回拨。
 * 打开页面加载成功后清零未接角标（服务端持久化已查看时间）。
 */
const emit = defineEmits<{
  openChat: [conversationId: string, draftText?: string]
  /** 返回到进入前的页面（消息或「我的」） */
  back: []
}>()

const history = useCallHistoryStore()
const call = useCallStore()
const session = useSessionStore()
const callbackingId = ref<string | null>(null)
/** 当前展开快捷语菜单的行 id；null 表示没有菜单展开 */
const quickMenuId = ref<string | null>(null)
/** 快捷语菜单是否向上展开：靠近滚动容器/视口底部时翻转，避免被 overflow 裁剪 */
const quickMenuUp = ref(false)
/** 菜单估算总高（3 条 44px 预设 + 内边距/边框 + 4px 间距），渲染后以实测高度校准 */
const QUICK_MENU_ESTIMATED_HEIGHT = 146

const selfId = computed(() => session.user?.id ?? '')
const filtering = computed(() => history.loading || history.loadingMore)

async function reload(): Promise<void> {
  quickMenuId.value = null
  await history.load({ reset: true })
  if (history.error === '') await history.markSeen()
}

async function chooseFilter(next: CallHistoryFilter): Promise<void> {
  if (history.filter === next) return
  await history.setFilter(next)
  if (history.error === '') await history.markSeen()
}

async function markSeen(): Promise<void> {
  await history.markSeen()
}

async function callback(item: CallHistoryItem): Promise<void> {
  if (item.kind !== 'direct' || item.conversationId === null) return
  quickMenuId.value = null
  if (callbackingId.value !== null) return
  callbackingId.value = item.id
  try {
    await call.startDirectCall(item.conversationId, item.mode)
  } finally {
    callbackingId.value = null
  }
}

function openRow(item: CallHistoryItem): void {
  if (item.kind !== 'direct' || item.conversationId === null) return
  emit('openChat', item.conversationId)
}

/**
 * 根据触发按钮在滚动容器与视口中的可视位置，判断菜单应向下还是向上展开：
 * 下方剩余空间不足以放下整个菜单且上方空间更大时向上翻转。
 */
function shouldOpenQuickMenuUp(trigger: HTMLElement | null, menuHeight: number): boolean {
  if (trigger === null) return false
  const rect = trigger.getBoundingClientRect()
  const container = trigger.closest('.calls__list')
  const containerRect = container?.getBoundingClientRect() ?? null
  const visibleTop = Math.max(0, containerRect?.top ?? 0)
  const visibleBottom = Math.min(window.innerHeight, containerRect?.bottom ?? window.innerHeight)
  const spaceBelow = visibleBottom - rect.bottom
  const spaceAbove = rect.top - visibleTop
  return spaceBelow < menuHeight && spaceAbove > spaceBelow
}

/** 展开/收起某一行的快捷语菜单（同一时刻只展开一行），并按实际菜单高度校准展开方向 */
async function toggleQuickMenu(id: string, event?: MouseEvent): Promise<void> {
  if (quickMenuId.value === id) {
    closeQuickMenu()
    return
  }
  const target = event?.currentTarget
  const trigger = target instanceof HTMLElement ? target : null
  quickMenuId.value = id
  quickMenuUp.value = shouldOpenQuickMenuUp(trigger, QUICK_MENU_ESTIMATED_HEIGHT)
  await nextTick()
  if (quickMenuId.value !== id || trigger === null) return
  const menu = document.querySelector<HTMLElement>('.call-row__quick-menu')
  const actualHeight = menu?.getBoundingClientRect().height ?? QUICK_MENU_ESTIMATED_HEIGHT - 4
  quickMenuUp.value = shouldOpenQuickMenuUp(trigger, actualHeight + 4)
}

/** 关闭快捷语菜单（点击页面其它区域、列表滚动或窗口尺寸变化时触发） */
function closeQuickMenu(): void {
  quickMenuId.value = null
  quickMenuUp.value = false
}

/** 快捷回复：关闭菜单并带着预设文案打开对应单聊，由 App 预填草稿并聚焦输入框 */
function reply(item: CallHistoryItem, text: string): void {
  if (!canQuickReply(item) || item.conversationId === null) return
  quickMenuId.value = null
  emit('openChat', item.conversationId, text)
}

function peerInitial(item: CallHistoryItem): string {
  const name = item.peer?.name.trim() ?? ''
  return name.charAt(0) || '?'
}

function rowTone(item: CallHistoryItem): { bg: string; fg: string } {
  return avatarTone(item.peer?.id ?? item.id)
}

function subtitle(item: CallHistoryItem): string {
  return callHistoryStatusText(item, selfId.value)
}

function modeLabel(item: CallHistoryItem): string {
  return item.kind === 'meeting'
    ? `${callHistoryModeLabel(item.mode)}会议`
    : `${callHistoryModeLabel(item.mode)}通话`
}

function timeText(iso: string): string {
  return formatMessageTime(iso)
}

function callbackLabel(item: CallHistoryItem): string {
  return `回拨${item.mode === 'voice' ? '语音' : '视频'}通话`
}

onMounted(() => {
  document.addEventListener('click', closeQuickMenu)
  // 滚动（含 .calls__list 内部滚动）或窗口尺寸变化会改变可视空间，关闭菜单避免错位/被裁剪
  document.addEventListener('scroll', closeQuickMenu, true)
  window.addEventListener('resize', closeQuickMenu)
  void reload()
})

onBeforeUnmount(() => {
  document.removeEventListener('click', closeQuickMenu)
  document.removeEventListener('scroll', closeQuickMenu, true)
  window.removeEventListener('resize', closeQuickMenu)
})
</script>

<template>
  <main class="calls">
    <section class="calls__pane">
      <header class="calls__head">
        <button
          type="button"
          class="calls__back"
          title="返回"
          aria-label="返回"
          @click="emit('back')"
        >
          <AppIcon name="chevron-left" :size="20" />
        </button>
        <div class="calls__head-text">
          <h1 class="calls__title">通话记录</h1>
          <p class="calls__subtitle">语音、视频与会议记录</p>
        </div>
        <ElButton text title="刷新通话记录" :disabled="filtering" @click="reload">
          <AppIcon name="refresh" :size="16" />
          <span class="calls__reload">刷新</span>
        </ElButton>
      </header>

      <nav class="calls__tabs" aria-label="通话记录筛选">
        <button
          type="button"
          class="calls__tab"
          :class="{ 'is-active': history.filter === 'all' }"
          :aria-pressed="history.filter === 'all'"
          @click="chooseFilter('all')"
        >
          全部
        </button>
        <button
          type="button"
          class="calls__tab"
          :class="{ 'is-active': history.filter === 'missed' }"
          :aria-pressed="history.filter === 'missed'"
          @click="chooseFilter('missed')"
        >
          未接
          <span v-if="history.unseenMissedCount > 0" class="calls__tab-count im-num">
            {{ history.unseenMissedCount > 99 ? '99+' : history.unseenMissedCount }}
          </span>
        </button>
      </nav>

      <div v-if="history.loading && history.items.length === 0" class="calls__body">
        <SkeletonList variant="conversation" :rows="6" />
      </div>

      <div v-else-if="history.error !== '' && history.items.length === 0" class="calls__error" role="alert">
        <AppIcon name="warning" :size="18" />
        <p class="calls__error-text">{{ history.error }}</p>
        <ElButton size="small" @click="reload">重试</ElButton>
      </div>

      <div v-else-if="history.loaded && history.items.length === 0" class="calls__empty">
        <AppEmptyArt variant="messages" :size="104" class="calls__empty-art" />
        <p class="calls__empty-title">
          {{ history.filter === 'missed' ? '没有未接来电' : '还没有通话记录' }}
        </p>
        <p class="calls__empty-text">
          {{ history.filter === 'missed' ? '错过或未接听的来电会显示在这里。' : '在单聊中发起语音或视频通话后，记录会出现在这里。' }}
        </p>
      </div>

      <ul v-else class="calls__list im-scroll">
        <li
          v-for="item in history.items"
          :key="item.id"
          class="call-row"
          :class="{ 'is-missed': item.missed, 'is-clickable': item.kind === 'direct' && item.conversationId !== null }"
          @click="openRow(item)"
        >
          <span
            class="call-row__avatar"
            :class="{ 'call-row__avatar--meeting': item.kind === 'meeting' }"
            :style="item.kind === 'meeting' ? undefined : { background: rowTone(item).bg, color: rowTone(item).fg }"
            aria-hidden="true"
          >
            <template v-if="item.kind === 'meeting'">
              <AppIcon name="video" :size="18" />
            </template>
            <template v-else>{{ peerInitial(item) }}</template>
          </span>

          <div class="call-row__main">
            <div class="call-row__top">
              <span class="call-row__name im-truncate">{{ callHistoryTitle(item) }}</span>
              <span class="call-row__time im-num">{{ timeText(item.createdAt) }}</span>
            </div>
            <div class="call-row__meta">
              <span class="call-row__mode">{{ modeLabel(item) }}</span>
              <span class="call-row__dot" aria-hidden="true">·</span>
              <span class="call-row__status" :class="{ 'is-danger': item.missed }">
                {{ subtitle(item) }}
              </span>
              <span v-if="item.unseenMissed" class="call-row__unseen" aria-label="未查看的未接来电" />
            </div>
          </div>

          <div class="call-row__actions">
            <template v-if="canQuickReply(item)">
              <button
                type="button"
                class="call-row__reply"
                title="回复"
                aria-label="回复"
                @click.stop="reply(item, defaultQuickReplyText())"
              >
                <AppIcon name="reply" :size="17" />
              </button>
              <button
                type="button"
                class="call-row__quick-toggle"
                title="选择快捷回复"
                aria-label="选择快捷回复"
                aria-haspopup="menu"
                :aria-expanded="quickMenuId === item.id"
                @click.stop="toggleQuickMenu(item.id, $event)"
              >
                <AppIcon name="chevron-down" :size="16" />
              </button>
              <div
                v-if="quickMenuId === item.id"
                class="call-row__quick-menu"
                :class="{ 'call-row__quick-menu--up': quickMenuUp }"
                role="menu"
                aria-label="快捷回复"
                @click.stop
              >
                <button
                  v-for="preset in QUICK_REPLIES"
                  :key="preset.id"
                  type="button"
                  class="call-row__quick-item"
                  role="menuitem"
                  :title="preset.text"
                  @click.stop="reply(item, preset.text)"
                >
                  {{ preset.label }}
                </button>
              </div>
            </template>

            <button
              v-if="item.kind === 'direct' && item.conversationId !== null"
              type="button"
              class="call-row__callback"
              :title="callbackLabel(item)"
              :aria-label="callbackLabel(item)"
              :disabled="callbackingId === item.id"
              @click.stop="callback(item)"
            >
              <AppIcon :name="item.mode === 'video' ? 'video' : 'phone'" :size="17" />
            </button>
          </div>
        </li>
      </ul>

      <footer v-if="history.nextCursor !== null" class="calls__more">
        <ElButton size="small" text :disabled="history.loadingMore" @click="history.loadMore()">
          {{ history.loadingMore ? '加载中…' : '加载更多' }}
        </ElButton>
      </footer>
      <button
        v-if="history.unseenMissedCount > 0 && history.loaded"
        type="button"
        class="calls__mark-seen"
        @click="markSeen"
      >
        清零未接提醒
      </button>
    </section>
  </main>
</template>

<style scoped>
.calls {
  display: flex;
  min-width: 0;
  flex: 1;
  height: 100%;
  background: var(--im-bg-app);
}

.calls__pane {
  display: flex;
  min-width: 0;
  width: 100%;
  max-width: 720px;
  flex-direction: column;
  border-right: 1px solid var(--im-border-weak);
  background: var(--im-bg-surface);
}

.calls__head {
  display: flex;
  height: var(--im-header-height);
  flex: none;
  align-items: center;
  gap: var(--im-space-2);
  padding: 0 12px 0 6px;
  border-bottom: 1px solid var(--im-border-weak);
}

.calls__back {
  display: grid;
  width: 40px;
  height: 40px;
  flex: none;
  place-items: center;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-secondary);
  transition:
    background-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.calls__back:hover {
  background: var(--im-bg-hover);
  color: var(--im-text);
}

.calls__head-text {
  min-width: 0;
  flex: 1;
}

.calls__title {
  font-size: var(--im-font-16);
  font-weight: var(--im-weight-semibold);
  line-height: 22px;
}

.calls__subtitle {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 16px;
}

.calls__reload {
  margin-left: 4px;
  font-size: var(--im-font-13);
}

.calls__tabs {
  display: flex;
  flex: none;
  gap: 6px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--im-border-weak);
}

.calls__tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 12px;
  border: 1px solid var(--im-border-weak);
  border-radius: 999px;
  background: var(--im-bg-surface);
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  cursor: pointer;
  transition:
    background-color var(--im-duration) var(--im-ease),
    border-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.calls__tab:hover {
  background: var(--im-bg-subtle);
}

.calls__tab.is-active {
  border-color: var(--im-accent-border);
  background: var(--im-accent-soft);
  color: var(--im-accent);
  font-weight: var(--im-weight-semibold);
}

.calls__tab-count {
  display: inline-grid;
  min-width: 16px;
  height: 16px;
  place-items: center;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--im-danger);
  color: #ffffff;
  font-size: 10px;
  line-height: 16px;
}

.calls__body {
  flex: 1;
  overflow-y: auto;
  padding: 8px 10px;
}

.calls__list {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px 16px;
  overflow-y: auto;
  list-style: none;
}

.calls__empty,
.calls__error {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  text-align: center;
}

.calls__error {
  color: var(--im-danger);
}

.calls__error-text {
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
}

.calls__empty-art {
  margin-bottom: 4px;
}

.calls__empty-title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
}

.calls__empty-text {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  line-height: 20px;
}

.calls__more {
  display: flex;
  flex: none;
  justify-content: center;
  padding: 8px 0 16px;
}

.calls__mark-seen {
  flex: none;
  align-self: center;
  margin-bottom: 12px;
  padding: 4px 10px;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
}

.calls__mark-seen:hover {
  background: var(--im-bg-subtle);
  color: var(--im-text-secondary);
}

.call-row {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 64px;
  padding: 8px 10px;
  border-radius: var(--im-radius-md);
  transition: background-color var(--im-duration) var(--im-ease);
}

.call-row.is-clickable {
  cursor: pointer;
}

.call-row:hover {
  background: var(--im-bg-subtle);
}

.call-row__avatar {
  display: grid;
  width: 40px;
  height: 40px;
  flex: none;
  place-items: center;
  border: 1px solid var(--im-border-weak);
  border-radius: 50%;
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
  user-select: none;
}

.call-row__avatar--meeting {
  border-color: var(--im-accent-border);
  background: var(--im-accent-soft);
  color: var(--im-accent);
}

.call-row__main {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 3px;
}

.call-row__top {
  display: flex;
  min-width: 0;
  align-items: baseline;
  gap: 8px;
}

.call-row__name {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-medium);
}

.call-row__time {
  margin-left: auto;
  flex: none;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.call-row__meta {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 4px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.call-row__status.is-danger {
  color: var(--im-danger);
  font-weight: var(--im-weight-medium);
}

.call-row__dot {
  color: var(--im-text-quaternary);
}

.call-row__unseen {
  width: 7px;
  height: 7px;
  flex: none;
  margin-left: 2px;
  border-radius: 50%;
  background: var(--im-danger);
}

.call-row__actions {
  position: relative;
  display: flex;
  flex: none;
  align-items: center;
  gap: 2px;
}

.call-row__reply,
.call-row__quick-toggle {
  display: grid;
  width: 44px;
  height: 44px;
  flex: none;
  place-items: center;
  border-radius: 50%;
  color: var(--im-text-secondary);
  transition:
    background-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.call-row__reply {
  color: var(--im-accent);
}

.call-row__reply:hover,
.call-row__quick-toggle:hover,
.call-row__quick-toggle[aria-expanded='true'] {
  background: var(--im-accent-soft);
  color: var(--im-accent);
}

.call-row__quick-menu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 10;
  display: flex;
  width: max-content;
  max-width: min(220px, calc(100vw - 48px));
  flex-direction: column;
  padding: 4px;
  border: 1px solid var(--im-border-weak);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
  box-shadow: var(--im-shadow-md);
}

.call-row__quick-menu--up {
  top: auto;
  bottom: calc(100% + 4px);
}

.call-row__quick-item {
  display: flex;
  min-height: 44px;
  align-items: center;
  padding: 0 12px;
  border-radius: var(--im-radius-sm);
  color: var(--im-text);
  font-size: var(--im-font-13);
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--im-duration) var(--im-ease);
}

.call-row__quick-item:hover {
  background: var(--im-bg-subtle);
  color: var(--im-accent);
}

.call-row__callback {
  display: grid;
  width: 36px;
  height: 36px;
  flex: none;
  place-items: center;
  border: 1px solid var(--im-border-weak);
  border-radius: 50%;
  color: var(--im-accent);
  transition:
    background-color var(--im-duration) var(--im-ease),
    border-color var(--im-duration) var(--im-ease);
}

.call-row__callback:hover {
  border-color: var(--im-accent-border);
  background: var(--im-accent-soft);
}

.call-row__callback:disabled {
  cursor: default;
  opacity: 0.5;
}

@media (max-width: 767px) {
  .calls {
    background: var(--im-bg-surface);
  }

  .calls__pane {
    max-width: none;
    border-right: 0;
  }

  .calls__head {
    padding: 0 16px;
  }

  .calls__tab {
    height: 36px;
  }

  .call-row {
    min-height: 68px;
    padding: 8px 12px;
  }

  .call-row__actions {
    flex-wrap: wrap;
    justify-content: flex-end;
  }

  .call-row__callback {
    width: 44px;
    height: 44px;
  }
}

@media (max-width: 359px) {
  .call-row {
    gap: 8px;
  }

  .call-row__avatar {
    width: 36px;
    height: 36px;
  }
}
</style>
