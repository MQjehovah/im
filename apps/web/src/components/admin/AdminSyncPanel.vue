<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElButton, ElMessage, ElMessageBox } from 'element-plus'
import { api, ApiError } from '../../api.ts'
import type { AdminOverview, SyncResult } from '../../lib/admin.ts'
import { formatMessageTime } from '../../lib/messageTime.ts'
import { useSessionStore } from '../../stores/session.ts'
import AppIcon from '../AppIcon.vue'

/**
 * 管理后台 · 目录同步面板：
 * - 面板自行加载 `/api/admin/overview` 展示在职人数与最近同步时间，并提供刷新；
 * - 「忽略安全闸门强制同步」默认关闭；立即同步前需二次确认（force=true 时用更强的风险文案）；
 * - 提交中禁用操作防止连点；成功展示统计卡并通知父级刷新概览；
 * - 409（安全闸门拒绝）原样展示后端中文原因，不当作网络错误；其他失败展示 ApiError.message 或兜底文案。
 */
const emit = defineEmits<{ changed: [] }>()

const session = useSessionStore()

const overview = ref<AdminOverview | null>(null)
const overviewLoading = ref(false)
const overviewError = ref('')

const force = ref(false)
const confirming = ref(false)
const syncing = ref(false)
const syncError = ref('')
const gateMessage = ref('')
const result = ref<SyncResult | null>(null)
const resultForce = ref(false)

/** 概览请求序号：只接受最后一次请求的结果 */
let overviewSeq = 0

const busy = computed(() => confirming.value || syncing.value)

const lastSyncedText = computed(() => {
  const iso = overview.value?.lastSyncedAt ?? null
  if (iso === null) return '从未同步'
  const text = formatMessageTime(iso)
  return text === '' ? '—' : text
})

const lastSyncedFull = computed(() => fullTime(overview.value?.lastSyncedAt ?? null))

const resultStats = computed(() => {
  const data = result.value
  if (data === null) return []
  return [
    { label: '总数', value: data.total },
    { label: '新增', value: data.created },
    { label: '更新', value: data.updated },
    { label: '停用', value: data.deactivated }
  ]
})

function describeError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.status === 401) {
      session.user = null
    }
    return err.message !== '' ? err.message : fallback
  }
  return fallback
}

function fullTime(iso: string | null): string {
  if (iso === null) return ''
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN', { hour12: false })
}

async function loadOverview(): Promise<void> {
  const seq = ++overviewSeq
  overviewLoading.value = true
  overviewError.value = ''
  try {
    const data = await api.get<AdminOverview>('/api/admin/overview')
    if (seq !== overviewSeq) return
    overview.value = data
  } catch (err) {
    if (seq !== overviewSeq) return
    overviewError.value = describeError(err, '加载同步概览失败，请稍后重试')
  } finally {
    if (seq === overviewSeq) overviewLoading.value = false
  }
}

function refreshOverview(): void {
  if (busy.value) return
  void loadOverview()
}

async function confirmSync(useForce: boolean): Promise<boolean> {
  if (confirming.value) return false
  const message = useForce
    ? '已勾选「忽略安全闸门强制同步」：本次同步将跳过安全闸门校验（人员数量骤降等异常不再拦截），上游目录异常时可能误停用大量在职人员。仅在确认上游目录无误时使用。确定强制同步吗？'
    : '将立即从上游目录拉取全量人员数据并更新本地目录；若人员数量骤降等异常触发安全闸门，本次同步会被拒绝。确定立即同步吗？'
  confirming.value = true
  try {
    await ElMessageBox.confirm(message, useForce ? '强制同步（高风险）' : '立即同步', {
      confirmButtonText: useForce ? '确定强制同步' : '确定同步',
      cancelButtonText: '取消',
      type: 'warning'
    })
    return true
  } catch {
    // 取消或关闭确认框：不发起请求
    return false
  } finally {
    confirming.value = false
  }
}

async function startSync(): Promise<void> {
  if (busy.value) return
  const useForce = force.value
  const ok = await confirmSync(useForce)
  if (!ok || syncing.value) return

  syncing.value = true
  syncError.value = ''
  gateMessage.value = ''
  result.value = null
  try {
    const res = await api.post<SyncResult>('/api/admin/sync', { force: useForce })
    result.value = res
    resultForce.value = useForce
    ElMessage.success('目录同步完成')
    emit('changed')
    void loadOverview()
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 401) {
        session.user = null
        return
      }
      if (err.status === 409) {
        // 安全闸门拒绝是业务结果而非网络错误：原样展示后端中文原因
        gateMessage.value = err.message !== '' ? err.message : '同步被安全闸门拒绝'
        return
      }
      syncError.value = err.message !== '' ? err.message : '同步失败，请稍后重试'
      return
    }
    syncError.value = '同步失败，请稍后重试'
  } finally {
    syncing.value = false
  }
}

onMounted(() => {
  void loadOverview()
})
</script>

<template>
  <section class="panel" aria-label="目录同步">
    <header class="panel__head">
      <div class="panel__head-text">
        <h2 class="panel__title">目录同步</h2>
        <p class="panel__desc">
          从上游目录拉取全量人员数据并更新本地目录；同步会更新在职状态并停用已离职人员。
        </p>
      </div>
      <div class="panel__head-actions">
        <ElButton :loading="overviewLoading" :disabled="busy" @click="refreshOverview">
          <AppIcon name="refresh" :size="15" />
          <span class="panel__btn-label">刷新</span>
        </ElButton>
      </div>
    </header>

    <div v-if="overviewError !== '' && overview !== null" class="panel__banner" role="alert">
      <AppIcon name="warning" :size="16" />
      <p class="panel__banner-text">{{ overviewError }}</p>
      <ElButton size="small" :loading="overviewLoading" @click="refreshOverview">重试</ElButton>
    </div>

    <!-- 概览：在职人数与最近同步时间 -->
    <div v-if="overview === null && overviewError !== ''" class="panel__state" role="alert">
      <span class="panel__state-icon panel__state-icon--danger">
        <AppIcon name="warning" :size="24" />
      </span>
      <p class="panel__state-title">加载失败</p>
      <p class="panel__state-text">{{ overviewError }}</p>
      <ElButton :loading="overviewLoading" @click="refreshOverview">重试</ElButton>
    </div>
    <div v-else-if="overview === null" class="overview" aria-hidden="true">
      <article v-for="index in 2" :key="index" class="overview-card">
        <span class="im-skel overview-card__skel-label" />
        <span class="im-skel overview-card__skel-value" />
      </article>
    </div>
    <div v-else class="overview">
      <article class="overview-card">
        <p class="overview-card__label">在职人数</p>
        <p class="overview-card__value im-num">{{ overview.activeUsers }}</p>
      </article>
      <article class="overview-card">
        <p class="overview-card__label">最近同步</p>
        <p
          class="overview-card__value overview-card__value--time"
          :title="lastSyncedFull || undefined"
        >
          {{ lastSyncedText }}
        </p>
      </article>
    </div>

    <!-- 手动同步 -->
    <div class="sync-card">
      <div class="sync-card__head">
        <div class="sync-card__head-text">
          <h3 class="sync-card__title">手动同步</h3>
          <p class="sync-card__desc">
            立即触发一次全量目录同步；默认启用安全闸门，人员数量骤降等异常时会被拒绝。
          </p>
        </div>
        <ElButton type="primary" :loading="syncing" :disabled="busy" @click="startSync">
          立即同步
        </ElButton>
      </div>

      <div class="sync-force" :class="{ 'is-danger': force }">
        <label class="sync-force__check" :class="{ 'is-disabled': busy }">
          <input v-model="force" type="checkbox" :disabled="busy" />
          <span class="sync-force__label">忽略安全闸门强制同步</span>
        </label>
        <p class="sync-force__hint" :class="{ 'is-danger': force }">
          <template v-if="force">
            高风险：本次同步将跳过安全闸门校验，上游目录异常时可能误停用大量在职人员。仅在确认上游目录无误时使用。
          </template>
          <template v-else>仅在确认上游目录无误时使用</template>
        </p>
      </div>
    </div>

    <!-- 闸门拒绝（409）：原样展示后端中文原因，不当作网络错误 -->
    <div v-if="gateMessage !== ''" class="gate-banner" role="alert">
      <AppIcon name="warning" :size="18" />
      <div class="gate-banner__text">
        <p class="gate-banner__title">同步被安全闸门拒绝</p>
        <p class="gate-banner__msg">{{ gateMessage }}</p>
      </div>
      <button
        type="button"
        class="panel__banner-close"
        aria-label="关闭闸门提示"
        title="关闭"
        @click="gateMessage = ''"
      >
        <AppIcon name="close" :size="14" />
      </button>
    </div>

    <div v-if="syncError !== ''" class="panel__banner" role="alert">
      <AppIcon name="warning" :size="16" />
      <p class="panel__banner-text">{{ syncError }}</p>
      <button
        type="button"
        class="panel__banner-close"
        aria-label="关闭错误提示"
        title="关闭"
        @click="syncError = ''"
      >
        <AppIcon name="close" :size="14" />
      </button>
    </div>

    <!-- 同步结果统计 -->
    <div v-if="result !== null" class="result" aria-live="polite">
      <div class="result__head">
        <h3 class="result__title">最近一次同步结果</h3>
        <span class="result__meta" :class="{ 'result__meta--force': resultForce }">
          {{ resultForce ? '强制同步' : '常规同步' }}
        </span>
      </div>
      <div class="result__grid">
        <article v-for="stat in resultStats" :key="stat.label" class="result-card">
          <p class="result-card__label">{{ stat.label }}</p>
          <p class="result-card__value im-num">{{ stat.value }}</p>
        </article>
      </div>
    </div>
  </section>
</template>

<style scoped>
.panel {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: var(--im-space-5);
}

.panel__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--im-space-5);
  flex-wrap: wrap;
}

.panel__head-text {
  min-width: 0;
  flex: 1 1 280px;
}

.panel__title {
  color: var(--im-text);
  font-size: var(--im-font-16);
  font-weight: var(--im-weight-semibold);
  line-height: 24px;
}

.panel__desc {
  margin-top: 2px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  line-height: 19px;
}

.panel__head-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--im-space-3);
}

.panel__head-actions :deep(.el-button + .el-button) {
  margin-left: 0;
}

.panel__btn-label {
  margin-left: 5px;
}

.panel__banner {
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

.panel__banner-text {
  min-width: 0;
  flex: 1;
  overflow-wrap: anywhere;
}

.panel__banner-close {
  display: grid;
  width: 28px;
  height: 28px;
  flex: none;
  place-items: center;
  border-radius: var(--im-radius-sm);
  color: inherit;
}

.panel__banner-close:hover {
  background: var(--im-wash-strong);
}

.panel__state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--im-space-3);
  padding: 40px 20px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
  text-align: center;
}

.panel__state-icon {
  display: grid;
  width: 48px;
  height: 48px;
  place-items: center;
  border-radius: 50%;
  background: var(--im-bg-subtle);
  color: var(--im-text-tertiary);
}

.panel__state-icon--danger {
  background: var(--im-danger-soft);
  color: var(--im-danger);
}

.panel__state-title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
  line-height: 20px;
}

.panel__state-text {
  max-width: 360px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  line-height: 20px;
  overflow-wrap: anywhere;
}

.overview {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--im-space-4);
}

.overview-card {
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

.overview-card__label {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.overview-card__value {
  color: var(--im-text);
  font-size: var(--im-font-20);
  font-weight: var(--im-weight-semibold);
  line-height: 28px;
  overflow-wrap: anywhere;
}

.overview-card__value--time {
  padding: 2px 0;
  font-size: var(--im-font-16);
  line-height: 24px;
}

.overview-card__skel-label {
  width: 40%;
  height: 10px;
}

.overview-card__skel-value {
  width: 56%;
  height: 18px;
  margin-top: 6px;
}

.sync-card {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: var(--im-space-4);
  padding: 16px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
}

.sync-card__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--im-space-5);
  flex-wrap: wrap;
}

.sync-card__head-text {
  min-width: 0;
  flex: 1 1 260px;
}

.sync-card__title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
  line-height: 20px;
}

.sync-card__desc {
  margin-top: 2px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  line-height: 19px;
}

.sync-force {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border: 1px solid var(--im-border-weak);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-subtle);
  transition:
    border-color var(--im-duration) var(--im-ease),
    background-color var(--im-duration) var(--im-ease);
}

.sync-force.is-danger {
  border-color: var(--im-warning-border);
  background: var(--im-warning-soft);
}

.sync-force__check {
  display: inline-flex;
  min-height: 32px;
  align-items: center;
  gap: 6px;
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-medium);
  line-height: 19px;
  cursor: pointer;
}

.sync-force__check input {
  width: 15px;
  height: 15px;
  flex: none;
  margin: 0;
  accent-color: var(--im-accent);
}

.sync-force__check.is-disabled {
  color: var(--im-text-quaternary);
  cursor: not-allowed;
}

.sync-force.is-danger .sync-force__check {
  color: var(--im-warning);
}

.sync-force__hint {
  padding-left: 21px;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  line-height: 18px;
  overflow-wrap: anywhere;
}

.sync-force__hint.is-danger {
  color: var(--im-warning);
}

.gate-banner {
  display: flex;
  align-items: flex-start;
  gap: var(--im-space-3);
  padding: 10px 12px;
  border: 1px solid var(--im-warning-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-warning-soft);
  color: var(--im-warning);
  font-size: var(--im-font-13);
  line-height: 19px;
}

.gate-banner__text {
  min-width: 0;
  flex: 1;
}

.gate-banner__title {
  font-weight: var(--im-weight-semibold);
}

.gate-banner__msg {
  margin-top: 2px;
  overflow-wrap: anywhere;
}

.result {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: var(--im-space-4);
  padding: 16px;
  border: 1px solid var(--im-success-border);
  border-radius: var(--im-radius-md);
  background: var(--im-success-soft);
}

.result__head {
  display: flex;
  align-items: center;
  gap: var(--im-space-3);
  flex-wrap: wrap;
}

.result__title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
  line-height: 20px;
}

.result__meta {
  padding: 0 8px;
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
  line-height: 20px;
}

.result__meta--force {
  background: var(--im-warning-soft);
  color: var(--im-warning);
}

.result__grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--im-space-4);
}

.result-card {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
  padding: 10px 14px;
  border: 1px solid var(--im-border-weak);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
}

.result-card__label {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.result-card__value {
  color: var(--im-text);
  font-size: var(--im-font-20);
  font-weight: var(--im-weight-semibold);
  line-height: 28px;
}

@media (pointer: coarse) {
  .panel__head-actions :deep(.el-button),
  .panel__banner :deep(.el-button),
  .panel__state :deep(.el-button),
  .sync-card__head :deep(.el-button) {
    min-height: 44px;
  }

  .panel__banner-close {
    width: 44px;
    height: 44px;
  }

  .sync-force__check {
    min-height: 44px;
  }
}

@media (max-width: 900px) {
  .result__grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 767px) {
  .panel__head {
    flex-direction: column;
    align-items: stretch;
    gap: var(--im-space-4);
  }

  .panel__head-text {
    flex: none;
  }

  .panel__head-actions {
    width: 100%;
  }

  .panel__head-actions :deep(.el-button) {
    flex: 1;
    min-height: 44px;
  }

  .panel__banner :deep(.el-button),
  .panel__state :deep(.el-button),
  .sync-card__head :deep(.el-button) {
    min-height: 44px;
  }

  .panel__banner-close {
    width: 44px;
    height: 44px;
  }

  .sync-force__check {
    min-height: 44px;
  }

  .sync-card__head :deep(.el-button) {
    width: 100%;
  }

  .overview-card {
    min-height: 78px;
    padding: 12px 14px;
  }
}
</style>
