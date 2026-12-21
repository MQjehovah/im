<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import CallAudio from './CallAudio.vue'
import CallTile from './CallTile.vue'
import CallVideo from './CallVideo.vue'
import { useLayout } from '../composables/useLayout.ts'
import {
  MEETING_PAGE_SIZE_DESKTOP,
  MEETING_PAGE_SIZE_MOBILE,
  nameInitial,
  paginate
} from '../lib/call.ts'
import { qualityHint, qualityText, shouldShowQuality } from '../lib/callQuality.ts'
import { useCallStore } from '../stores/call.ts'

/**
 * 全屏通话/会议界面：
 * - 1 对 1：远端大窗 + 本地小窗，等待接听时显示对方姓名占位；
 * - 会议：宫格分页（桌面 4×4、手机 2×3）+ 主持人操作抽屉 + 成员搜索；
 * - 屏幕共享：共享画面作为主舞台，其余成员缩成底部胶片条。
 * 所有音视频数据都来自 call store（引擎快照），本组件不直接依赖任何 RTC SDK。
 */
const call = useCallStore()
const { mobile } = useLayout()

const drawerOpen = ref(false)
const filter = ref('')
const page = ref(0)

const pageSize = computed(() =>
  mobile.value ? MEETING_PAGE_SIZE_MOBILE : MEETING_PAGE_SIZE_DESKTOP
)
const paged = computed(() => paginate(call.participants, page.value, pageSize.value))
const isDirect = computed(() => call.call?.kind === 'direct')
const remoteParticipant = computed(
  () => call.participants.find((item) => !item.isLocal) ?? null
)
const localParticipant = computed(() => call.localParticipant)
const shareParticipant = computed(() => call.shareParticipant)
const peerLabel = computed(() => {
  const current = call.call
  if (current === null) return '对方'
  const name =
    current.creatorId === call.selfId ? current.calleeName : current.creatorName
  const trimmed = (name ?? '').trim()
  return trimmed === '' ? '对方' : trimmed
})
const waitingText = computed(() => {
  if (call.phase === 'outgoing') return '等待对方接听…'
  if (call.phase === 'connecting') return '正在连接…'
  return ''
})
const filteredParticipants = computed(() => {
  const query = filter.value.trim().toLowerCase()
  if (query === '') return call.participants
  return call.participants.filter(
    (item) =>
      item.name.toLowerCase().includes(query) || item.identity.toLowerCase().includes(query)
  )
})

// 切换通话/会议时重置分页、抽屉与搜索
watch(
  () => call.call?.id,
  () => {
    page.value = 0
    drawerOpen.value = false
    filter.value = ''
  }
)
// 成员变少导致当前页越界时回落到最后一页
watch(
  () => paged.value.page,
  (next) => {
    if (next !== page.value) page.value = next
  }
)
</script>

<template>
  <Teleport to="body">
    <div
      v-if="call.isActive && call.call !== null"
      class="call"
      role="dialog"
      aria-modal="true"
      :aria-label="call.title"
    >
      <header class="call__top">
        <div class="call__heading">
          <div class="call__title-row">
            <h2 class="call__title im-truncate">{{ call.title }}</h2>
            <span
              v-if="shouldShowQuality(call.quality)"
              class="call__quality"
              :class="'is-' + call.quality"
              :title="qualityHint(call.quality)"
              role="status"
            >
              <AppIcon name="signal" :size="14" />
              <span>{{ qualityText(call.quality) }}</span>
            </span>
          </div>
          <p class="call__subtitle im-num">{{ call.subtitle }}</p>
        </div>
        <div class="call__top-actions">
          <button
            v-if="call.isMeeting"
            type="button"
            class="call__ghost-btn"
            title="复制会议链接"
            @click="call.copyMeetingLink()"
          >
            <AppIcon name="copy" :size="15" />
            <span class="call__ghost-label">复制链接</span>
          </button>
          <button
            type="button"
            class="call__top-members"
            :title="drawerOpen ? '收起成员列表' : '展开成员列表'"
            :aria-expanded="drawerOpen"
            @click="drawerOpen = !drawerOpen"
          >
            <AppIcon name="users" :size="18" />
            <span class="im-num">{{ call.participantCount }}</span>
          </button>
        </div>
      </header>

      <div v-if="call.reconnecting" class="call__reconnect" role="status">
        <AppIcon name="refresh" :size="15" />
        <span>网络波动，正在重连…</span>
      </div>

      <div v-if="call.error !== ''" class="call__alert" role="alert">
        <AppIcon name="warning" :size="15" />
        {{ call.error }}
      </div>

      <main class="call__stage">
        <!-- 屏幕共享：共享画面为主舞台，成员收成底部胶片条 -->
        <template v-if="shareParticipant !== null">
          <div class="call__screen">
            <CallVideo :track="shareParticipant.screenTrack" fit="contain" />
            <span class="call__screen-label">
              <AppIcon name="screen" :size="14" />
              {{ shareParticipant.name }} 正在共享屏幕
            </span>
          </div>
          <div class="call__strip im-scroll">
            <CallTile
              v-for="item in call.participants"
              :key="item.identity"
              :participant="item"
              size="strip"
            />
          </div>
        </template>

        <!-- 1 对 1 通话 -->
        <template v-else-if="isDirect">
          <div class="call__direct">
            <div class="call__direct-main">
              <CallTile
                v-if="remoteParticipant !== null"
                :participant="remoteParticipant"
                size="large"
              />
              <div v-else class="call__waiting">
                <span class="call__avatar call__avatar--xl">{{ nameInitial(peerLabel) }}</span>
                <p class="call__waiting-name im-break">{{ peerLabel }}</p>
                <p class="call__waiting-text im-num">
                  {{ waitingText !== '' ? waitingText : '对方已加入' }}
                </p>
              </div>
            </div>
            <div v-if="localParticipant !== null" class="call__pip">
              <CallTile :participant="localParticipant" size="pip" :show-name="false" />
            </div>
          </div>
        </template>

        <!-- 会议宫格 -->
        <template v-else>
          <div v-if="waitingText !== ''" class="call__waiting">
            <span class="call__spinner" aria-hidden="true"></span>
            <p class="call__waiting-text">{{ waitingText }}</p>
          </div>
          <template v-else>
            <div class="call__grid" :class="{ 'call__grid--mobile': mobile }">
              <CallTile
                v-for="item in paged.items"
                :key="item.identity"
                :participant="item"
              />
            </div>
            <div v-if="paged.pageCount > 1" class="call__pager">
              <button
                type="button"
                class="call__pager-btn"
                :disabled="paged.page <= 0"
                @click="page = Math.max(0, paged.page - 1)"
              >
                上一页
              </button>
              <span class="call__pager-text im-num">
                {{ paged.page + 1 }} / {{ paged.pageCount }} 页 · 共 {{ call.participantCount }} 人
              </span>
              <button
                type="button"
                class="call__pager-btn"
                :disabled="paged.page >= paged.pageCount - 1"
                @click="page = Math.min(paged.pageCount - 1, paged.page + 1)"
              >
                下一页
              </button>
            </div>
          </template>
        </template>
      </main>

      <footer class="call__controls">
        <div class="call__control-group">
          <button
            type="button"
            class="call__round"
            :class="{ 'is-off': !call.micOn }"
            :title="call.micOn ? '关闭麦克风' : '开启麦克风'"
            @click="call.toggleMic()"
          >
            <AppIcon :name="call.micOn ? 'mic' : 'mic-off'" :size="20" />
            <span class="call__control-label">{{ call.micOn ? '麦克风' : '已静音' }}</span>
          </button>
          <button
            type="button"
            class="call__round"
            :class="{ 'is-off': !call.cameraOn }"
            :title="call.cameraOn ? '关闭摄像头' : '开启摄像头'"
            @click="call.toggleCamera()"
          >
            <AppIcon :name="call.cameraOn ? 'video' : 'video-off'" :size="20" />
            <span class="call__control-label">{{ call.cameraOn ? '摄像头' : '已关闭' }}</span>
          </button>
          <button
            v-if="!mobile"
            type="button"
            class="call__round"
            :class="{ 'is-on': call.screenOn }"
            :title="call.screenOn ? '停止共享屏幕' : '共享屏幕'"
            @click="call.toggleScreenShare()"
          >
            <AppIcon :name="call.screenOn ? 'screen-off' : 'screen'" :size="20" />
            <span class="call__control-label">{{ call.screenOn ? '停止共享' : '共享屏幕' }}</span>
          </button>
          <button
            type="button"
            class="call__round"
            :class="{ 'is-on': drawerOpen }"
            title="参会成员"
            @click="drawerOpen = !drawerOpen"
          >
            <AppIcon name="users" :size="20" />
            <span class="call__control-label">成员 {{ call.participantCount }}</span>
          </button>
        </div>
        <div class="call__control-group">
          <button
            v-if="call.phase === 'outgoing'"
            type="button"
            class="call__hangup"
            @click="call.cancelCall()"
          >
            <AppIcon name="hangup" :size="20" />
            <span>取消</span>
          </button>
          <button v-else type="button" class="call__hangup" @click="call.hangUp()">
            <AppIcon name="hangup" :size="20" />
            <span>{{
              call.isMeeting ? (call.isHost ? '结束会议' : '离开会议') : '挂断'
            }}</span>
          </button>
        </div>
      </footer>

      <!-- 成员抽屉 -->
      <aside v-if="drawerOpen" class="call__drawer">
        <header class="call__drawer-head">
          <h3 class="call__drawer-title">参会成员（{{ call.participantCount }}）</h3>
          <button
            type="button"
            class="call__drawer-close"
            title="关闭"
            aria-label="关闭"
            @click="drawerOpen = false"
          >
            <AppIcon name="close" :size="18" />
          </button>
        </header>
        <input
          v-model="filter"
          class="call__search"
          type="search"
          placeholder="搜索成员姓名"
          aria-label="搜索成员"
        />
        <div v-if="call.isMeeting && call.isHost" class="call__host-actions">
          <button type="button" class="call__drawer-btn" @click="call.muteAll()">全员静音</button>
          <button type="button" class="call__drawer-btn" @click="call.copyMeetingLink()">复制会议链接</button>
        </div>
        <ul class="call__members im-scroll">
          <li v-for="item in filteredParticipants" :key="item.identity" class="call__member">
            <span class="call__avatar call__avatar--sm">{{ nameInitial(item.name) }}</span>
            <div class="call__member-text">
              <span class="call__member-name im-truncate">
                {{ item.name }}<em v-if="item.isLocal">（我）</em>
              </span>
              <span class="call__member-meta">
                {{ item.role === 'host' ? '主持人' : '成员' }} · {{ item.micOn ? '已开麦' : '静音' }}
              </span>
            </div>
            <div v-if="call.isMeeting && call.isHost && !item.isLocal" class="call__member-actions">
              <button
                type="button"
                class="call__member-btn"
                @click="call.muteParticipant(item.identity)"
              >
                静音
              </button>
              <button
                type="button"
                class="call__member-btn call__member-btn--danger"
                @click="call.removeParticipant(item.identity)"
              >
                移出
              </button>
            </div>
          </li>
          <li v-if="filteredParticipants.length === 0" class="call__member-empty">没有匹配的成员</li>
        </ul>
      </aside>

      <!-- 远端音频统一在这里播放，不随瓦片分页/unmount 中断 -->
      <template v-for="item in call.participants" :key="`audio-${item.identity}`">
        <CallAudio v-if="!item.isLocal && item.audioTracks.length > 0" :tracks="item.audioTracks" />
      </template>
    </div>
  </Teleport>
</template>

<style scoped>
.call {
  position: fixed;
  inset: 0;
  z-index: 1800;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: radial-gradient(120% 90% at 50% 0%, #15223a 0%, #0b1220 58%, #070b14 100%);
  color: #e8eef8;
}

.call__top {
  display: flex;
  height: 58px;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 16px;
}

.call__heading {
  min-width: 0;
  flex: 1 1 auto;
}

.call__title-row {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 8px;
}

.call__title {
  min-width: 0;
  margin: 0;
  color: #f3f7fd;
  font-size: 16px;
  font-weight: 600;
  line-height: 22px;
}

.call__quality {
  display: inline-flex;
  height: 22px;
  flex: none;
  align-items: center;
  gap: 4px;
  padding: 0 8px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.06);
  color: #cbd8ea;
  font-size: 11px;
  line-height: 1;
  white-space: nowrap;
}

.call__quality.is-good {
  border-color: rgba(52, 211, 153, 0.32);
  background: rgba(52, 211, 153, 0.12);
  color: #a7f3d0;
}

.call__quality.is-poor {
  border-color: rgba(251, 191, 36, 0.38);
  background: rgba(251, 191, 36, 0.14);
  color: #fde68a;
}

.call__subtitle {
  margin: 0;
  color: #93a4be;
  font-size: 12px;
  line-height: 18px;
}

.call__top-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 8px;
}

.call__ghost-btn,
.call__top-members {
  display: inline-flex;
  height: 32px;
  align-items: center;
  gap: 6px;
  padding: 0 10px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.06);
  color: #dbe6f6;
  font-size: 12px;
  cursor: pointer;
  transition: background-color 0.14s ease;
}

.call__ghost-btn:hover,
.call__top-members:hover {
  background: rgba(255, 255, 255, 0.12);
}

.call__alert {
  display: flex;
  flex: none;
  align-items: center;
  gap: 6px;
  margin: 0 16px 6px;
  padding: 6px 10px;
  border: 1px solid rgba(248, 113, 113, 0.35);
  border-radius: 8px;
  background: rgba(248, 113, 113, 0.14);
  color: #fecaca;
  font-size: 12px;
}

.call__reconnect {
  display: flex;
  max-width: calc(100% - 32px);
  flex: none;
  align-items: center;
  align-self: center;
  gap: 8px;
  margin: 0 16px 8px;
  padding: 6px 14px;
  border: 1px solid rgba(251, 191, 36, 0.38);
  border-radius: 999px;
  background: rgba(251, 191, 36, 0.14);
  color: #fde68a;
  font-size: 12px;
  line-height: 18px;
}

.call__reconnect :deep(svg) {
  flex: none;
  animation: call-spin 1.4s linear infinite;
}

.call__stage {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  gap: 10px;
  padding: 4px 16px 12px;
}

/* ---- 1 对 1 ---- */
.call__direct {
  position: relative;
  min-height: 0;
  flex: 1;
}

.call__direct-main {
  position: absolute;
  inset: 0;
  display: flex;
}

.call__direct-main > * {
  flex: 1;
}

.call__pip {
  position: absolute;
  right: 14px;
  bottom: 14px;
  width: 188px;
  height: 126px;
  overflow: hidden;
  border-radius: 12px;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
}

.call__pip :deep(.tile) {
  border-radius: 12px;
}

.call__waiting {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: #c6d3e7;
}

.call__waiting-name {
  margin: 0;
  color: #f1f6fd;
  font-size: 20px;
  font-weight: 600;
}

.call__waiting-text {
  margin: 0;
  color: #93a4be;
  font-size: 13px;
}

.call__spinner {
  width: 28px;
  height: 28px;
  border: 3px solid rgba(255, 255, 255, 0.18);
  border-top-color: #60a5fa;
  border-radius: 999px;
  animation: call-spin 0.8s linear infinite;
}

/* ---- 会议宫格 ---- */
.call__grid {
  display: grid;
  min-height: 0;
  flex: 1;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  grid-auto-rows: minmax(0, 1fr);
  gap: 10px;
}

.call__grid--mobile {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.call__grid > :deep(.tile) {
  min-height: 72px;
}

.call__pager {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  gap: 12px;
}

.call__pager-btn {
  height: 28px;
  padding: 0 12px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.06);
  color: #dbe6f6;
  font-size: 12px;
  cursor: pointer;
}

.call__pager-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.call__pager-text {
  color: #9fb0c9;
  font-size: 12px;
}

/* ---- 屏幕共享 ---- */
.call__screen {
  position: relative;
  min-height: 0;
  flex: 1;
  overflow: hidden;
  border-radius: 12px;
  background: #05080f;
}

.call__screen :deep(.call-video) {
  position: absolute;
  inset: 0;
}

.call__screen-label {
  position: absolute;
  left: 12px;
  bottom: 12px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border-radius: 8px;
  background: rgba(8, 13, 24, 0.72);
  color: #eef3fb;
  font-size: 12px;
}

.call__strip {
  display: flex;
  height: 98px;
  flex: none;
  gap: 8px;
  overflow-x: auto;
}

.call__strip :deep(.tile) {
  width: 150px;
  height: 96px;
  flex: 0 0 150px;
}

/* ---- 底部控制栏 ---- */
.call__controls {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 20px calc(14px + env(safe-area-inset-bottom));
  border-top: 1px solid rgba(255, 255, 255, 0.07);
  background: rgba(7, 11, 20, 0.72);
}

.call__control-group {
  display: flex;
  align-items: center;
  gap: 10px;
}

.call__round {
  display: flex;
  width: 64px;
  min-height: 54px;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  border: 0;
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.08);
  color: #dbe6f6;
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease;
}

.call__round:hover {
  background: rgba(255, 255, 255, 0.14);
}

.call__round.is-off {
  background: rgba(248, 113, 113, 0.18);
  color: #fca5a5;
}

.call__round.is-on {
  background: rgba(59, 130, 246, 0.32);
  color: #93c5fd;
}

.call__control-label {
  font-size: 11px;
  line-height: 14px;
  white-space: nowrap;
}

.call__hangup {
  display: inline-flex;
  height: 46px;
  align-items: center;
  gap: 7px;
  padding: 0 22px;
  border: 0;
  border-radius: 999px;
  background: #dc2626;
  color: #fff;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  transition: filter 0.14s ease;
}

.call__hangup:hover {
  filter: brightness(1.08);
}

/* ---- 成员抽屉 ---- */
.call__drawer {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 5;
  display: flex;
  width: 330px;
  max-width: 88vw;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border-left: 1px solid rgba(255, 255, 255, 0.08);
  background: #101827;
  box-shadow: -16px 0 40px rgba(0, 0, 0, 0.35);
}

.call__drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.call__drawer-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}

.call__drawer-close {
  display: grid;
  width: 30px;
  height: 30px;
  place-items: center;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: #b7c5da;
  cursor: pointer;
}

.call__drawer-close:hover {
  background: rgba(255, 255, 255, 0.1);
}

.call__search {
  height: 32px;
  padding: 0 10px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.05);
  color: #e8eef8;
  font-size: 12px;
  outline: none;
}

.call__search::placeholder {
  color: #7f90a8;
}

.call__host-actions {
  display: flex;
  gap: 8px;
}

.call__drawer-btn {
  height: 30px;
  flex: 1;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.06);
  color: #dbe6f6;
  font-size: 12px;
  cursor: pointer;
}

.call__drawer-btn:hover {
  background: rgba(255, 255, 255, 0.12);
}

.call__members {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  margin: 0;
  padding: 0;
  overflow-y: auto;
  list-style: none;
}

.call__member {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 8px 0;
  border-bottom: 1px solid rgba(255, 255, 255, 0.06);
}

.call__avatar {
  display: grid;
  width: 34px;
  height: 34px;
  flex: none;
  place-items: center;
  border-radius: 999px;
  background: linear-gradient(135deg, #34507a, #22334f);
  color: #e5edf9;
  font-size: 14px;
  font-weight: 600;
}

.call__avatar--sm {
  width: 30px;
  height: 30px;
  font-size: 12px;
}

.call__avatar--xl {
  width: 92px;
  height: 92px;
  font-size: 36px;
}

.call__member-text {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
}

.call__member-name {
  color: #eef3fb;
  font-size: 13px;
}

.call__member-name em {
  color: #93a4be;
  font-style: normal;
  font-size: 11px;
}

.call__member-meta {
  color: #8a9bb4;
  font-size: 11px;
}

.call__member-actions {
  display: flex;
  flex: none;
  gap: 4px;
}

.call__member-btn {
  height: 24px;
  padding: 0 8px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 6px;
  background: transparent;
  color: #cbd8ea;
  font-size: 11px;
  cursor: pointer;
}

.call__member-btn:hover {
  background: rgba(255, 255, 255, 0.1);
}

.call__member-btn--danger {
  border-color: rgba(248, 113, 113, 0.35);
  color: #fca5a5;
}

.call__member-empty {
  padding: 18px 0;
  color: #8a9bb4;
  font-size: 12px;
  text-align: center;
}

@keyframes call-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 767px) {
  .call__top {
    padding: 0 12px;
  }

  .call__stage {
    padding: 4px 10px 10px;
  }

  .call__reconnect {
    max-width: calc(100% - 24px);
    margin: 0 12px 8px;
  }

  .call__alert {
    margin: 0 12px 6px;
  }

  .call__controls {
    padding: 8px 10px calc(10px + env(safe-area-inset-bottom));
  }

  .call__round {
    width: 58px;
  }

  .call__control-group {
    gap: 6px;
  }

  .call__pip {
    right: 10px;
    bottom: 10px;
    width: 118px;
    height: 86px;
  }

  .call__ghost-label {
    display: none;
  }

  .call__hangup {
    padding: 0 16px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .call__spinner {
    animation-duration: 1.6s;
  }

  .call__reconnect :deep(svg) {
    animation: none;
  }
}
</style>
