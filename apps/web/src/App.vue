<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElButton } from 'element-plus'
import { ApiError } from './api.ts'
import { useLayout } from './composables/useLayout.ts'
import { clearIncomingCall, notifyIncomingCall, onActivateConversation } from './lib/desktop.ts'
import { describeLoginError, withoutLoginError } from './lib/loginError.ts'
import { useCallStore } from './stores/call.ts'
import { useCallHistoryStore } from './stores/callHistory.ts'
import { useChatStore, type JumpTarget } from './stores/chat.ts'
import { usePresenceStore } from './stores/presence.ts'
import { useSessionStore } from './stores/session.ts'
import CallOverlay from './components/CallOverlay.vue'
import IncomingCallDialog from './components/IncomingCallDialog.vue'
import LoginView from './views/LoginView.vue'
import ContactsView from './views/ContactsView.vue'
import ChatView from './views/ChatView.vue'
import CallsView from './views/CallsView.vue'
import FavoritesView from './views/FavoritesView.vue'
import WorkbenchView from './views/WorkbenchView.vue'
import MeView from './views/MeView.vue'
import SettingsView from './views/SettingsView.vue'
import AdminView from './views/AdminView.vue'
import AppIcon from './components/AppIcon.vue'
import SkeletonList from './components/SkeletonList.vue'

const session = useSessionStore()
const chat = useChatStore()
const call = useCallStore()
const callHistory = useCallHistoryStore()
const presence = usePresenceStore()
const { mobile } = useLayout()
/**
 * 已登录后的页面：四个主导航（消息 / 工作台 / 通讯录 / 我的）+ 二级页面（通话记录 / 收藏 / 设置 / 管理后台）。
 * 通话并入消息体系：由消息页右上角电话按钮或「我的」进入，不再占独立主导航。
 * 管理后台仅管理员可见，由「我的」进入。桌面 rail 与手机底部 tab 共用同一套主导航。
 */
type AppView =
  | 'chat'
  | 'workbench'
  | 'contacts'
  | 'me'
  | 'calls'
  | 'favorites'
  | 'settings'
  | 'admin'

const view = ref<AppView>('chat')
/** 通话记录页返回时回到进入前的页面（消息 / 我的） */
const callsReturnView = ref<'chat' | 'me'>('chat')
/** 工作台是否正打开子页面（笔记 / 日程 / 云盘）；手机端子页面隐藏底部 tab */
const workbenchSubpage = ref(false)
/**
 * 手机上聊天页内部的「列表 / 聊天」分栏状态。
 * 由 ChatView 通过事件回传：聊天页显示聊天视图时隐藏底部 tab，让输入区贴底。
 */
const chatPane = ref<'list' | 'chat'>('list')
/** 探测登录态时的非 401 错误（比如服务端没起、502），单独提示而不是白屏 */
const error = ref('')

/**
 * 登录回调失败时服务端 302 回 `/?login_error=<短码>`：
 * 这里读一次、翻成中文、立刻把 query 从地址栏抹掉（否则刷新会被同一条提示反复拦住）。
 * 在 setup 里同步执行，避免提示卡出现前先闪一下登录门。
 */
const loginError = ref(
  describeLoginError(new URLSearchParams(window.location.search).get('login_error'))
)
if (loginError.value !== '') {
  window.history.replaceState(
    null,
    '',
    `${window.location.pathname}${withoutLoginError(window.location.search)}${window.location.hash}`
  )
}

/**
 * 会议链接 `?call=<id>`：记到 sessionStorage 后立刻从地址栏抹掉（刷新不会重复触发），
 * 等登录态恢复后再入会——未登录时会被登录跳转打断，靠 sessionStorage 把 id 带回来。
 */
const PENDING_CALL_KEY = 'im_pending_call'
function capturePendingCallFromUrl(): void {
  const callId = new URLSearchParams(window.location.search).get('call')
  if (callId === null || callId.trim() === '') return
  sessionStorage.setItem(PENDING_CALL_KEY, callId.trim())
  const url = new URL(window.location.href)
  url.searchParams.delete('call')
  window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
}
capturePendingCallFromUrl()

function joinPendingCall(): void {
  const pending = sessionStorage.getItem(PENDING_CALL_KEY)
  if (pending === null || pending === '') return
  sessionStorage.removeItem(PENDING_CALL_KEY)
  void call.joinMeeting(pending)
}

/** 导航条顶部的本人头像：取姓名首字，取不到用 "?" */
const selfInitial = computed(() => {
  const name = session.user?.name.trim() ?? ''
  return name.charAt(0) || '?'
})

/**
 * 非 ApiError（断网、代理挂掉）的 message 是浏览器原文（"Failed to fetch"），
 * 不能直接丢给用户；ApiError 的 message 已经是后端给的中文提示。
 */
function describe(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback
}

/**
 * 桌面端点击系统通知：主进程已经把窗口叫起来，这里切回消息页并打开对应会话。
 * 浏览器里是 no-op；登录态还没恢复时先忽略，避免用空用户去拉接口。
 */
onActivateConversation((conversationId) => {
  if (session.user === null) return
  view.value = 'chat'
  void chat.openConversation(conversationId)
})

/** 换页时手机聊天页回到列表；离开工作台时清掉子页面标记 */
watch(view, () => {
  chatPane.value = 'list'
  if (view.value !== 'workbench') workbenchSubpage.value = false
})

/** 消息 / 通话合并后的未读角标：有未读消息优先显示未读，否则提示未接来电（与 Flutter 端一致） */
const messageBadge = computed(() =>
  chat.totalUnread > 0 ? chat.totalUnread : callHistory.unseenMissedCount
)

/** 当前高亮的主导航：通话归入消息，收藏 / 设置 / 管理后台归入「我的」 */
const activeNav = computed<'chat' | 'workbench' | 'contacts' | 'me'>(() => {
  switch (view.value) {
    case 'chat':
    case 'calls':
      return 'chat'
    case 'workbench':
      return 'workbench'
    case 'contacts':
      return 'contacts'
    default:
      return 'me'
  }
})

/** 手机底部 tab 仅在四个主页面显示；二级页面与工作台子页面隐藏，把高度还给内容区 */
const showTabbar = computed(() => {
  if (!mobile.value) return false
  if (view.value === 'chat' && chatPane.value === 'chat') return false
  if (view.value === 'workbench' && workbenchSubpage.value) return false
  return view.value === 'chat' || view.value === 'workbench' || view.value === 'contacts' || view.value === 'me'
})

function badgeText(count: number): string {
  return count > 99 ? '99+' : String(count)
}

/**
 * 在线状态轮询：登录后每 30 秒兜底刷新已订阅用户（WS `presence_updated` 为主，轮询兜底）。
 * 登出或组件卸载时必须停表，避免把上一个账号的状态继续拉到下一个账号。
 */
const PRESENCE_POLL_INTERVAL_MS = 30_000
let presenceTimer: number | null = null

function stopPresencePolling(): void {
  if (presenceTimer !== null) {
    window.clearInterval(presenceTimer)
    presenceTimer = null
  }
}

function startPresencePolling(): void {
  stopPresencePolling()
  void presence.refreshWatched()
  presenceTimer = window.setInterval(() => {
    void presence.refreshWatched()
  }, PRESENCE_POLL_INTERVAL_MS)
}

/** 窗口重新获得焦点：立即补拉一次在线状态（已登录且已订阅才实际发请求） */
function refreshPresenceOnFocus(): void {
  if (session.user !== null) void presence.refreshWatched()
}

/** 标签页从后台切回前台：立即补拉一次在线状态 */
function refreshPresenceOnVisibility(): void {
  if (document.visibilityState === 'visible' && session.user !== null) {
    void presence.refreshWatched()
  }
}

onMounted(async () => {
  window.addEventListener('focus', refreshPresenceOnFocus)
  document.addEventListener('visibilitychange', refreshPresenceOnVisibility)
  try {
    await session.load()
  } catch (err) {
    error.value = describe(err, '无法连接服务端，请检查网络后重试')
  }
})

onBeforeUnmount(() => {
  stopPresencePolling()
  window.removeEventListener('focus', refreshPresenceOnFocus)
  document.removeEventListener('visibilitychange', refreshPresenceOnVisibility)
  clearIncomingCall()
})

/** 模板里拿不到 window，重试走这里 */
function reload(): void {
  window.location.reload()
}

/**
 * 从通讯录点「发消息」或通话页点「回复」进来：先切页再打开会话，
 * 列表里如果还没有这个会话，store 会先补一次列表（拿到对方姓名）。
 * 带草稿文案时：仅在会话打开成功且原本没有非空草稿时预填，并请求聚焦输入框（不自动发送）。
 */
async function openChat(conversationId: string, draftText?: string): Promise<void> {
  view.value = 'chat'
  await chat.openConversation(conversationId)
  if (typeof draftText === 'string' && draftText.trim() !== '') {
    const applied = await chat.prefillDraft(conversationId, draftText)
    if (applied) chat.requestComposerFocus()
  }
}

/**
 * 收藏页点「跳到原消息」：先切回消息页，再把一次性跳转请求交给 store，
 * 由 ChatView 负责切会话、补历史、滚动并高亮。
 */
async function openFavoriteMessage(target: JumpTarget): Promise<void> {
  view.value = 'chat'
  chat.requestJump(target)
}

/** 消息页右上角电话按钮：打开完整通话记录，返回时回消息页 */
function openCallsFromChat(): void {
  callsReturnView.value = 'chat'
  view.value = 'calls'
}

/** 工作台 / 我的入口：打开完整通话记录，返回时回「我的」 */
function openCallsFromMe(): void {
  callsReturnView.value = 'me'
  view.value = 'calls'
}

function onCallsBack(): void {
  view.value = callsReturnView.value
}

/** 设置页 / 管理后台 / 收藏页返回「我的」 */
function onSecondaryBack(): void {
  view.value = 'me'
}

/** 工作台里点「未读消息 / 通讯录」等主 tab 快捷入口 */
function onWorkbenchOpenTab(tab: 'chat' | 'contacts'): void {
  view.value = tab
}

// 登录后挂实时通道；登出/会话失效时断开并清空聊天与通话状态，免得换账号后还看到上一个人的消息
watch(
  () => session.user,
  (user) => {
    if (user === null) {
      // 登出后回到消息页，避免重新登录落到管理后台或设置页
      view.value = 'chat'
      chat.reset()
      call.reset()
      callHistory.reset()
      stopPresencePolling()
      presence.reset()
      clearIncomingCall()
      return
    }
    chat.connectRealtime()
    void chat.loadNotificationSettings()
    joinPendingCall()
    void call.syncIncoming()
    void callHistory.refreshUnseen()
    startPresencePolling()
  }
)

/**
 * 桌面端来电提醒：来电出现（含连续来电 id 变化）时唤起/置顶/闪烁窗口，
 * 来电变为 null（接听/拒接/超时/取消/登出）时立刻清除，不留永久置顶或闪烁窗口。
 */
watch(
  () => call.incoming,
  (incoming) => {
    if (incoming !== null) {
      notifyIncomingCall({
        callerName: incoming.creatorName?.trim() || '对方',
        mode: incoming.mode === 'voice' ? 'voice' : 'video'
      })
      return
    }
    clearIncomingCall()
  },
  { immediate: true }
)

// 实时通道重连成功（offline → connected）：补拉 60 秒内的未接来电与在线状态（WS 漏事件兜底）
watch(
  () => chat.realtimeState,
  (state) => {
    if (state === 'connected' && session.user !== null) {
      void call.syncIncoming()
      void presence.refreshWatched()
    }
  }
)
</script>

<template>
  <!-- 探测登录态：直接铺出三栏骨架，避免整页转圈 -->
  <div v-if="session.loading" class="boot">
    <div class="boot__rail">
      <span class="im-skel boot__avatar" />
      <span class="im-skel boot__nav" />
      <span class="im-skel boot__nav" />
      <span class="im-skel boot__nav" />
      <span class="im-skel boot__nav" />
    </div>
    <div class="boot__list">
      <div class="boot__list-head">
        <span class="im-skel boot__title" />
        <span class="im-skel boot__action" />
      </div>
      <SkeletonList variant="conversation" :rows="8" />
    </div>
    <div class="boot__main">
      <SkeletonList variant="message" :rows="6" />
    </div>
  </div>

  <div v-else-if="error !== ''" class="centered">
    <div class="status-panel" role="alert">
      <span class="status-panel__icon status-panel__icon--danger">
        <AppIcon name="warning" :size="20" />
      </span>
      <h1 class="status-panel__title">连不上服务端</h1>
      <p class="status-panel__text">{{ error }}</p>
      <ElButton type="primary" @click="reload">重新连接</ElButton>
    </div>
  </div>

  <LoginView v-else-if="session.user === null" :error-message="loginError" />

  <div v-else class="app" :class="{ 'app--mobile': mobile }">
    <nav class="rail" aria-label="主导航">
      <span class="rail__avatar" :title="session.user.name" aria-hidden="true">
        {{ selfInitial }}
      </span>

      <div class="rail__nav">
        <button
          type="button"
          class="rail__item"
          :class="{ 'is-active': activeNav === 'chat' }"
          :aria-current="activeNav === 'chat' ? 'page' : undefined"
          title="消息"
          @click="view = 'chat'"
        >
          <AppIcon name="chat" :size="20" />
          <span
            v-if="messageBadge > 0"
            class="rail__badge im-num"
            :aria-label="`${messageBadge} 条未读或未接提醒`"
          >
            {{ badgeText(messageBadge) }}
          </span>
          <span class="rail__label">消息</span>
        </button>

        <button
          type="button"
          class="rail__item"
          :class="{ 'is-active': activeNav === 'workbench' }"
          :aria-current="activeNav === 'workbench' ? 'page' : undefined"
          title="工作台"
          @click="view = 'workbench'"
        >
          <AppIcon name="grid" :size="20" />
          <span class="rail__label">工作台</span>
        </button>

        <button
          type="button"
          class="rail__item"
          :class="{ 'is-active': activeNav === 'contacts' }"
          :aria-current="activeNav === 'contacts' ? 'page' : undefined"
          title="通讯录"
          @click="view = 'contacts'"
        >
          <AppIcon name="contacts" :size="20" />
          <span class="rail__label">通讯录</span>
        </button>

        <button
          type="button"
          class="rail__item"
          :class="{ 'is-active': activeNav === 'me' }"
          :aria-current="activeNav === 'me' ? 'page' : undefined"
          title="我的"
          @click="view = 'me'"
        >
          <AppIcon name="user" :size="20" />
          <span class="rail__label">我的</span>
        </button>
      </div>

      <div class="rail__foot">
        <span class="rail__name" :title="session.user.name">{{ session.user.name }}</span>
        <!-- 桌面 rail 底部保留设置与登出快捷入口；手机端从「我的」进入 -->
        <button
          type="button"
          class="rail__settings"
          :class="{ 'is-active': view === 'settings' }"
          :aria-current="view === 'settings' ? 'page' : undefined"
          aria-label="设置"
          title="设置"
          @click="view = 'settings'"
        >
          <AppIcon name="settings" :size="18" />
        </button>
        <!-- 登出期间按钮进入 disabled：既给反馈，也挡住连点重复 POST -->
        <button
          type="button"
          class="rail__logout"
          :disabled="session.loggingOut"
          :aria-busy="session.loggingOut"
          title="退出登录"
          @click="session.logout()"
        >
          <AppIcon name="logout" :size="18" />
        </button>
      </div>
    </nav>

    <div class="app__body">
      <ChatView
        v-if="view === 'chat'"
        @pane-change="chatPane = $event"
        @open-calls="openCallsFromChat"
      />
      <WorkbenchView
        v-else-if="view === 'workbench'"
        @open-tab="onWorkbenchOpenTab"
        @open-calls="openCallsFromMe"
        @open-settings="view = 'settings'"
        @open-chat="openChat"
        @subpage-change="workbenchSubpage = $event"
      />
      <FavoritesView
        v-else-if="view === 'favorites'"
        @open-message="openFavoriteMessage"
        @back="onSecondaryBack"
      />
      <CallsView v-else-if="view === 'calls'" @open-chat="openChat" @back="onCallsBack" />
      <SettingsView v-else-if="view === 'settings'" @back="onSecondaryBack" />
      <AdminView v-else-if="view === 'admin'" @back="onSecondaryBack" />
      <MeView
        v-else-if="view === 'me'"
        @open-settings="view = 'settings'"
        @open-admin="view = 'admin'"
        @open-calls="openCallsFromMe"
        @open-favorites="view = 'favorites'"
      />
      <ContactsView v-else @open-chat="openChat" />
    </div>

    <!-- 音视频通话/会议：全屏通话界面与来电弹窗（内部 Teleport 到 body） -->
    <CallOverlay />
    <IncomingCallDialog />

    <!-- 手机底部 tab：固定 4 个主导航；进聊天视图、二级页面或工作台子页面后隐藏，把高度还给内容区 -->
    <nav v-if="showTabbar" class="tabbar" aria-label="底部导航">
      <button
        type="button"
        class="tabbar__item"
        :class="{ 'is-active': activeNav === 'chat' }"
        :aria-current="activeNav === 'chat' ? 'page' : undefined"
        @click="view = 'chat'"
      >
        <AppIcon name="chat" :size="22" />
        <span
          v-if="messageBadge > 0"
          class="tabbar__badge im-num"
          :aria-label="`${messageBadge} 条未读或未接提醒`"
        >
          {{ badgeText(messageBadge) }}
        </span>
        <span class="tabbar__label">消息</span>
      </button>
      <button
        type="button"
        class="tabbar__item"
        :class="{ 'is-active': activeNav === 'workbench' }"
        :aria-current="activeNav === 'workbench' ? 'page' : undefined"
        @click="view = 'workbench'"
      >
        <AppIcon name="grid" :size="22" />
        <span class="tabbar__label">工作台</span>
      </button>
      <button
        type="button"
        class="tabbar__item"
        :class="{ 'is-active': activeNav === 'contacts' }"
        :aria-current="activeNav === 'contacts' ? 'page' : undefined"
        @click="view = 'contacts'"
      >
        <AppIcon name="contacts" :size="22" />
        <span class="tabbar__label">通讯录</span>
      </button>
      <button
        type="button"
        class="tabbar__item"
        :class="{ 'is-active': activeNav === 'me' }"
        :aria-current="activeNav === 'me' ? 'page' : undefined"
        @click="view = 'me'"
      >
        <AppIcon name="user" :size="22" />
        <span class="tabbar__label">我的</span>
      </button>
    </nav>
  </div>
</template>

<style scoped>
.app {
  display: flex;
  height: 100dvh;
  width: 100%;
  overflow: hidden;
  background: var(--im-bg-app);
  background-image: var(--im-mesh-bg);
}

/* 手机：整页变成「内容 + 底部 tab」两段，导航条收起 */
.app--mobile {
  flex-direction: column;
  padding-top: env(safe-area-inset-top);
}

.app--mobile .rail {
  display: none;
}

.app__body {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
}

/* --- 手机底部 tab --- */
.tabbar {
  display: none;
}

.app--mobile .tabbar {
  display: flex;
  height: calc(58px + env(safe-area-inset-bottom));
  flex: none;
  align-items: stretch;
  padding-bottom: env(safe-area-inset-bottom);
  border-top: 1px solid var(--im-border);
  background: var(--im-bg-surface);
  z-index: var(--im-z-rail);
}

.tabbar__item {
  position: relative;
  display: flex;
  min-width: 44px;
  min-height: 44px;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  color: var(--im-text-tertiary);
  transition: color var(--im-duration) var(--im-ease);
}

.tabbar__badge {
  position: absolute;
  top: 4px;
  left: calc(50% + 6px);
  display: inline-grid;
  min-width: 16px;
  height: 16px;
  place-items: center;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--im-danger);
  color: #ffffff;
  font-size: 10px;
  font-weight: var(--im-weight-semibold);
  line-height: 16px;
  pointer-events: none;
}

.tabbar__item:active {
  background: var(--im-bg-hover);
}

.tabbar__item.is-active {
  color: var(--im-accent);
  font-weight: var(--im-weight-semibold);
}

.tabbar__label {
  font-size: 11px;
  line-height: 14px;
}

/* --- 左侧窄导航 --- */
.rail {
  display: flex;
  width: var(--im-rail-width);
  flex: none;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  padding: 14px 0 12px;
  border-right: 1px solid rgba(255, 255, 255, 0.06);
  background: #0f172a;
  z-index: var(--im-z-rail);
}

.rail__avatar {
  display: grid;
  width: 38px;
  height: 38px;
  place-items: center;
  border-radius: 10px;
  background: #1e293b;
  color: #ffffff;
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
  user-select: none;
}

.rail__nav {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.rail__item {
  position: relative;
  display: flex;
  width: 52px;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  padding: 8px 0 7px;
  border-radius: 8px;
  color: rgba(255, 255, 255, 0.62);
  transition:
    background-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.rail__badge {
  position: absolute;
  top: 4px;
  right: 5px;
  display: inline-grid;
  min-width: 16px;
  height: 16px;
  place-items: center;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--im-danger);
  color: #ffffff;
  font-size: 10px;
  font-weight: var(--im-weight-semibold);
  line-height: 16px;
  pointer-events: none;
}

.rail__item:hover {
  background: rgba(255, 255, 255, 0.08);
  color: #ffffff;
}

.rail__item:active {
  background: rgba(255, 255, 255, 0.12);
}

.rail__item.is-active {
  background: var(--im-accent);
  color: #ffffff;
  font-weight: var(--im-weight-semibold);
}

.rail__item.is-active::before {
  content: "";
  position: absolute;
  left: -6px;
  top: 50%;
  width: 3px;
  height: 16px;
  transform: translateY(-50%);
  border-radius: var(--im-radius-full);
  background: #ffffff;
}

.rail__label {
  font-size: 11px;
  line-height: 14px;
  letter-spacing: 0.02em;
}

.rail__foot {
  display: flex;
  margin-top: auto;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  width: 100%;
}

.rail__name {
  max-width: 52px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: rgba(255, 255, 255, 0.5);
  font-size: 11px;
  line-height: 16px;
}

.rail__settings,
.rail__logout {
  display: grid;
  width: 32px;
  height: 32px;
  place-items: center;
  border-radius: 8px;
  color: rgba(255, 255, 255, 0.6);
  transition:
    background-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease),
    opacity var(--im-duration) var(--im-ease);
}

.rail__settings:hover,
.rail__logout:hover {
  background: rgba(255, 255, 255, 0.1);
  color: #ffffff;
}

.rail__settings:active,
.rail__logout:active {
  transform: translateY(1px);
}

.rail__settings.is-active {
  background: var(--im-accent);
  color: #ffffff;
}

.rail__logout:disabled {
  opacity: 0.45;
  cursor: progress;
}

/* --- 首屏骨架 --- */
.boot {
  display: flex;
  height: 100dvh;
  overflow: hidden;
  background: var(--im-bg-app);
}

.boot__rail {
  display: flex;
  width: var(--im-rail-width);
  flex: none;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  padding: 12px 0;
  border-right: 1px solid var(--im-border);
  background: var(--im-bg-rail);
}

.boot__avatar {
  width: 36px;
  height: 36px;
  border-radius: var(--im-radius-md);
}

.boot__nav {
  width: 40px;
  height: 40px;
  border-radius: var(--im-radius-sm);
}

.boot__list {
  width: var(--im-list-width);
  flex: none;
  border-right: 1px solid var(--im-border);
  background: var(--im-bg-surface);
}

.boot__list-head {
  display: flex;
  height: var(--im-header-height);
  align-items: center;
  justify-content: space-between;
  padding: 0 14px;
  border-bottom: 1px solid var(--im-border-weak);
}

.boot__title {
  width: 72px;
  height: 14px;
}

.boot__action {
  width: 32px;
  height: 32px;
}

.boot__main {
  min-width: 0;
  flex: 1;
  padding: 16px 24px;
}

/* 手机首屏骨架也只留一栏，别让三栏在 375px 上挤成一团 */
@media (max-width: 767px) {
  .boot__rail,
  .boot__main {
    display: none;
  }

  .boot__list {
    width: auto;
    flex: 1;
    border-right: 0;
  }
}

/* --- 错误态 --- */
.centered {
  display: flex;
  min-height: 100dvh;
  align-items: center;
  justify-content: center;
  padding: var(--im-space-8);
  background: var(--im-bg-app);
}

.status-panel {
  display: flex;
  width: 100%;
  max-width: 360px;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--im-space-3);
  padding: var(--im-space-8);
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
  box-shadow: var(--im-shadow-sm);
}

.status-panel__icon {
  display: grid;
  width: 36px;
  height: 36px;
  place-items: center;
  border-radius: var(--im-radius-md);
}

.status-panel__icon--danger {
  background: var(--im-danger-soft);
  color: var(--im-danger);
}

.status-panel__title {
  font-size: var(--im-font-16);
  font-weight: var(--im-weight-semibold);
}

.status-panel__text {
  margin-bottom: var(--im-space-2);
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  line-height: var(--im-leading-13);
  overflow-wrap: anywhere;
}
</style>
