<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { ElButton } from 'element-plus'
import { api, ApiError } from '../api.ts'
import type { AdminOverview } from '../lib/admin.ts'
import { formatMessageTime } from '../lib/messageTime.ts'
import { useSessionStore } from '../stores/session.ts'
import AppIcon from '../components/AppIcon.vue'
import AdminAppsPanel from '../components/admin/AdminAppsPanel.vue'
import AdminAuditPanel from '../components/admin/AdminAuditPanel.vue'
import AdminBotsPanel from '../components/admin/AdminBotsPanel.vue'
import AdminSyncPanel from '../components/admin/AdminSyncPanel.vue'

/**
 * 管理后台页面：概览卡片 + 四个功能 Tab（应用 / 机器人 / 目录同步 / 审计日志）。
 * - 仅 session.user.isAdmin === true 时渲染主体并请求 /api/admin/*；非管理员直接显示无权限空态；
 * - 各面板自行加载并维护数据，写操作通过 @changed 通知本页刷新概览。
 */
const emit = defineEmits<{ back: [] }>()

type TabKey = 'apps' | 'bots' | 'sync' | 'audit'

const TABS: ReadonlyArray<{ key: TabKey; label: string }> = [
  { key: 'apps', label: '应用' },
  { key: 'bots', label: '机器人' },
  { key: 'sync', label: '目录同步' },
  { key: 'audit', label: '审计日志' }
]

const session = useSessionStore()
const isAdmin = computed(() => session.user?.isAdmin === true)

const activeTab = ref<TabKey>('apps')

const overview = ref<AdminOverview | null>(null)
const overviewLoading = ref(false)
const overviewError = ref('')

/** 概览请求序号：只接受最后一次请求的结果，切换账号/重复刷新时不回写旧数据 */
let overviewSeq = 0

const lastSyncedText = computed(() => {
  const iso = overview.value?.lastSyncedAt ?? null
  if (iso === null) return '从未同步'
  const text = formatMessageTime(iso)
  return text === '' ? '—' : text
})

async function loadOverview(): Promise<void> {
  if (!isAdmin.value) return
  const seq = ++overviewSeq
  overviewLoading.value = true
  overviewError.value = ''
  try {
    const data = await api.get<AdminOverview>('/api/admin/overview')
    if (seq !== overviewSeq) return
    overview.value = data
  } catch (err) {
    if (seq !== overviewSeq) return
    if (err instanceof ApiError && err.status === 401) {
      session.user = null
      return
    }
    overviewError.value =
      err instanceof ApiError && err.message !== '' ? err.message : '加载概览失败，请稍后重试'
  } finally {
    if (seq === overviewSeq) overviewLoading.value = false
  }
}

function refreshOverview(): void {
  void loadOverview()
}

watch(isAdmin, (admin, wasAdmin) => {
  if (admin) {
    if (overview.value === null) void loadOverview()
    return
  }
  if (wasAdmin) {
    overviewSeq += 1
    overview.value = null
    overviewError.value = ''
    overviewLoading.value = false
  }
})

onMounted(() => {
  if (isAdmin.value) void loadOverview()
})
</script>

<template>
  <main class="admin">
    <header class="admin__head">
      <button
        type="button"
        class="admin__back"
        aria-label="返回"
        title="返回"
        @click="emit('back')"
      >
        <AppIcon name="chevron-left" :size="20" />
      </button>
      <div class="admin__head-text">
        <h1 class="admin__title">管理后台</h1>
        <p class="admin__subtitle im-truncate">应用密钥、外部机器人与目录数据管理</p>
      </div>
    </header>

    <!-- 非管理员兜底：不渲染面板、不请求任何 /api/admin/* -->
    <div v-if="!isAdmin" class="admin__denied" role="alert">
      <span class="admin__denied-icon">
        <AppIcon name="shield" :size="28" />
      </span>
      <p class="admin__denied-title">需要管理员权限</p>
      <p class="admin__denied-text">
        当前账号无权访问管理后台。如需管理应用、机器人或审计日志，请联系管理员。
      </p>
      <ElButton type="primary" class="admin__denied-btn" @click="emit('back')">返回</ElButton>
    </div>

    <div v-else class="admin__body im-scroll">
      <div class="admin__inner">
        <section class="admin__overview" aria-label="概览">
          <div class="admin__overview-head">
            <h2 class="admin__section-title">概览</h2>
            <span
              v-if="overviewLoading && overview !== null"
              class="admin__refreshing"
              role="status"
            >
              刷新中…
            </span>
          </div>

          <div
            v-if="overviewError !== '' && overview !== null"
            class="admin__banner"
            role="alert"
          >
            <AppIcon name="warning" :size="16" />
            <p class="admin__banner-text">{{ overviewError }}</p>
            <ElButton size="small" :loading="overviewLoading" @click="loadOverview">
              重试
            </ElButton>
          </div>

          <div
            v-if="overview === null && overviewError !== ''"
            class="admin__overview-error"
            role="alert"
          >
            <AppIcon name="warning" :size="18" />
            <p class="admin__overview-error-text">{{ overviewError }}</p>
            <ElButton size="small" :loading="overviewLoading" @click="loadOverview">
              重试
            </ElButton>
          </div>

          <div v-else-if="overview === null" class="admin__metrics" aria-hidden="true">
            <article v-for="index in 4" :key="index" class="admin-metric">
              <span class="im-skel admin-metric__skel-label" />
              <span class="im-skel admin-metric__skel-value" />
            </article>
          </div>

          <div v-else-if="overview !== null" class="admin__metrics">
            <article class="admin-metric">
              <p class="admin-metric__label">在职用户</p>
              <p class="admin-metric__value im-num">{{ overview.activeUsers }}</p>
            </article>
            <article class="admin-metric">
              <p class="admin-metric__label">机器人</p>
              <p class="admin-metric__value im-num">{{ overview.bots }}</p>
            </article>
            <article class="admin-metric">
              <p class="admin-metric__label">应用</p>
              <p class="admin-metric__value im-num">{{ overview.apps }}</p>
            </article>
            <article class="admin-metric">
              <p class="admin-metric__label">最近同步</p>
              <p class="admin-metric__value admin-metric__value--time">{{ lastSyncedText }}</p>
            </article>
          </div>
        </section>

        <nav class="admin__tabs" role="tablist" aria-label="管理功能">
          <button
            v-for="tab in TABS"
            :key="tab.key"
            type="button"
            role="tab"
            :aria-selected="activeTab === tab.key"
            class="admin__tab"
            :class="{ 'is-active': activeTab === tab.key }"
            @click="activeTab = tab.key"
          >
            {{ tab.label }}
          </button>
        </nav>

        <div class="admin__panel" role="tabpanel">
          <AdminAppsPanel v-if="activeTab === 'apps'" @changed="refreshOverview" />
          <AdminBotsPanel v-else-if="activeTab === 'bots'" @changed="refreshOverview" />
          <AdminSyncPanel v-else-if="activeTab === 'sync'" @changed="refreshOverview" />
          <AdminAuditPanel v-else />
        </div>
      </div>
    </div>
  </main>
</template>

<style scoped>
.admin {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  background: var(--im-bg-app);
}

.admin__head {
  display: flex;
  min-height: var(--im-header-height);
  flex: none;
  align-items: center;
  gap: 4px;
  padding: 0 16px 0 6px;
  border-bottom: 1px solid var(--im-border-weak);
  background: var(--im-bg-surface);
}

.admin__back {
  display: grid;
  width: 44px;
  height: 44px;
  flex: none;
  place-items: center;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-secondary);
  transition:
    background-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.admin__back:hover {
  background: var(--im-bg-hover);
  color: var(--im-text);
}

.admin__back:active {
  background: var(--im-gray-100);
}

.admin__head-text {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  justify-content: center;
  gap: 1px;
  padding: 6px 0;
}

.admin__title {
  color: var(--im-text);
  font-size: var(--im-font-16);
  font-weight: var(--im-weight-semibold);
  line-height: 22px;
}

.admin__subtitle {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 16px;
}

.admin__denied {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--im-space-4);
  padding: 32px 20px;
  text-align: center;
}

.admin__denied-icon {
  display: grid;
  width: 64px;
  height: 64px;
  place-items: center;
  border: 1px solid var(--im-accent-border);
  border-radius: 50%;
  background: var(--im-accent-soft);
  color: var(--im-accent);
}

.admin__denied-title {
  color: var(--im-text);
  font-size: var(--im-font-16);
  font-weight: var(--im-weight-semibold);
  line-height: 24px;
}

.admin__denied-text {
  max-width: 340px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  line-height: 20px;
}

.admin__denied-btn {
  min-width: 120px;
  min-height: 40px;
}

.admin__body {
  min-width: 0;
  min-height: 0;
  flex: 1;
  padding: 16px;
}

.admin__inner {
  display: flex;
  width: 100%;
  max-width: 1120px;
  min-width: 0;
  flex-direction: column;
  gap: 14px;
  margin: 0 auto;
  padding-bottom: 24px;
}

.admin__overview {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: var(--im-space-4);
}

.admin__overview-head {
  display: flex;
  align-items: center;
  gap: var(--im-space-3);
}

.admin__section-title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
  line-height: 20px;
}

.admin__refreshing {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.admin__banner {
  display: flex;
  align-items: center;
  gap: var(--im-space-3);
  padding: 8px 12px;
  border: 1px solid var(--im-danger-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-danger-soft);
  color: var(--im-danger);
  font-size: var(--im-font-13);
  line-height: 19px;
}

.admin__banner-text {
  min-width: 0;
  flex: 1;
  overflow-wrap: anywhere;
}

.admin__overview-error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--im-space-3);
  padding: 14px 16px;
  border: 1px solid var(--im-danger-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
  color: var(--im-danger);
  font-size: var(--im-font-13);
  line-height: 19px;
}

.admin__overview-error-text {
  min-width: 160px;
  flex: 1;
  overflow-wrap: anywhere;
}

.admin__metrics {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--im-space-5);
}

.admin-metric {
  display: flex;
  min-width: 0;
  min-height: 84px;
  flex-direction: column;
  justify-content: center;
  gap: 2px;
  padding: 14px 16px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
}

.admin-metric__label {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.admin-metric__value {
  color: var(--im-text);
  font-size: var(--im-font-20);
  font-weight: var(--im-weight-semibold);
  line-height: 28px;
  overflow-wrap: anywhere;
}

.admin-metric__value--time {
  font-size: var(--im-font-16);
  line-height: 24px;
  padding: 2px 0;
}

.admin-metric__skel-label {
  width: 44%;
  height: 10px;
}

.admin-metric__skel-value {
  width: 56%;
  height: 18px;
  margin-top: 6px;
}

.admin__tabs {
  display: flex;
  max-width: 100%;
  min-width: 0;
  flex: none;
  gap: 2px;
  overflow-x: auto;
  border-bottom: 1px solid var(--im-border-weak);
  scrollbar-width: none;
  -webkit-overflow-scrolling: touch;
}

.admin__tabs::-webkit-scrollbar {
  display: none;
}

.admin__tab {
  display: inline-flex;
  height: 44px;
  flex: none;
  align-items: center;
  padding: 0 14px;
  border-bottom: 2px solid transparent;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-14);
  line-height: 20px;
  white-space: nowrap;
  cursor: pointer;
  transition:
    color var(--im-duration) var(--im-ease),
    border-color var(--im-duration) var(--im-ease);
}

.admin__tab:hover {
  color: var(--im-text);
}

.admin__tab.is-active {
  border-bottom-color: var(--im-accent);
  color: var(--im-accent);
  font-weight: var(--im-weight-semibold);
}

.admin__panel {
  min-width: 0;
}

@media (pointer: coarse) {
  .admin__banner :deep(.el-button),
  .admin__overview-error :deep(.el-button) {
    min-height: 44px;
  }

  .admin__denied-btn {
    min-height: 44px;
  }
}

@media (max-width: 900px) {
  .admin__metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--im-space-4);
  }
}

@media (max-width: 767px) {
  .admin__body {
    padding: 12px;
  }

  .admin__inner {
    gap: 12px;
    padding-bottom: 16px;
  }

  .admin-metric {
    min-height: 78px;
    padding: 12px 14px;
  }

  .admin__banner :deep(.el-button),
  .admin__overview-error :deep(.el-button) {
    min-height: 44px;
  }

  .admin__denied-btn {
    min-height: 44px;
  }
}
</style>
