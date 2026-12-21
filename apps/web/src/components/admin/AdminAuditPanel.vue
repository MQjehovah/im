<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElButton, ElInput, ElMessage } from 'element-plus'
import { api, ApiError } from '../../api.ts'
import {
  AUDIT_EXPORT_MAX,
  AUDIT_PAGE_LIMIT,
  auditCsvFileName,
  auditLogsToCsv,
  buildAuditQuery,
  collectAuditPages
} from '../../lib/admin.ts'
import type { AuditFilters, AuditLog } from '../../lib/admin.ts'
import { formatMessageTime } from '../../lib/messageTime.ts'
import { useSessionStore } from '../../stores/session.ts'
import AppIcon from '../AppIcon.vue'

/**
 * 管理后台 · 审计日志面板：
 * - 按动作（精确匹配）、操作者 ID、开始/结束时间筛选；查询重置分页，重置清空并重新加载；
 * - 游标分页（加载更多），只接收最后一次查询的响应（seq 守卫）；
 * - 导出 CSV 使用当前表单筛选条件，连续翻页收集最多 1000 条；空结果提示且不下载，失败不下载半截文件。
 */
interface AuditListResponse {
  logs: AuditLog[]
  nextCursor: string | null
}

/** 详情摘要展示的最大字符数（title 保留全量） */
const DETAIL_SUMMARY_MAX = 80

const session = useSessionStore()

const formAction = ref('')
const formActorId = ref('')
const formFrom = ref('')
const formTo = ref('')

/** 当前已应用的筛选条件（上一次「查询」/「重置」生效的值），加载更多沿用它 */
const appliedFilters = ref<AuditFilters>({ action: '', actorId: '', from: '', to: '' })

const logs = ref<AuditLog[]>([])
const nextCursor = ref<string | null>(null)
const loading = ref(false)
const loadingMore = ref(false)
const loadError = ref('')
const moreError = ref('')
const filterError = ref('')
const exportError = ref('')
const exporting = ref(false)

/** 列表请求序号：新查询/重置后丢弃仍在途的旧响应与旧「加载更多」 */
let listSeq = 0

const hasMore = computed(() => nextCursor.value !== null && nextCursor.value !== '')

function describeError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.status === 401) {
      session.user = null
    }
    return err.message !== '' ? err.message : fallback
  }
  return fallback
}

function fullTime(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN', { hour12: false })
}

/** 表单时间值（datetime-local，本地时间）转 ISO；空串原样返回空串，非法时 valid=false */
function toIso(value: string): { iso: string; valid: boolean } {
  const raw = value.trim()
  if (raw === '') return { iso: '', valid: true }
  const parsed = Date.parse(raw)
  if (Number.isNaN(parsed)) return { iso: '', valid: false }
  try {
    return { iso: new Date(raw).toISOString(), valid: true }
  } catch {
    return { iso: '', valid: false }
  }
}

/** 校验并转换当前表单为筛选条件；时间非法或 from > to 时返回中文错误 */
function parseForm(): { filters: AuditFilters; error: string } {
  const action = formAction.value.trim()
  const actorId = formActorId.value.trim()
  const from = toIso(formFrom.value)
  const to = toIso(formTo.value)
  if (!from.valid || !to.valid) {
    return { filters: { action, actorId, from: '', to: '' }, error: '时间格式不正确' }
  }
  if (from.iso !== '' && to.iso !== '' && Date.parse(from.iso) > Date.parse(to.iso)) {
    return {
      filters: { action, actorId, from: from.iso, to: to.iso },
      error: '开始时间不能晚于结束时间'
    }
  }
  return { filters: { action, actorId, from: from.iso, to: to.iso }, error: '' }
}

function auditUrl(filters: AuditFilters, cursor: string | null, limit: number): string {
  return `/api/admin/audit?${buildAuditQuery(filters, { cursor, limit })}`
}

async function loadFirstPage(filters: AuditFilters): Promise<void> {
  const seq = ++listSeq
  loading.value = true
  loadingMore.value = false
  loadError.value = ''
  moreError.value = ''
  logs.value = []
  nextCursor.value = null
  try {
    const res = await api.get<AuditListResponse>(
      auditUrl(filters, null, AUDIT_PAGE_LIMIT)
    )
    if (seq !== listSeq) return
    logs.value = res.logs
    nextCursor.value = res.nextCursor
  } catch (err) {
    if (seq !== listSeq) return
    loadError.value = describeError(err, '加载审计日志失败，请稍后重试')
  } finally {
    if (seq === listSeq) loading.value = false
  }
}

/** 「查询」：校验当前表单 → 应用筛选 → 重置分页并加载第一页 */
function runQuery(): void {
  if (loading.value) return
  const parsed = parseForm()
  if (parsed.error !== '') {
    filterError.value = parsed.error
    return
  }
  filterError.value = ''
  exportError.value = ''
  appliedFilters.value = parsed.filters
  void loadFirstPage(parsed.filters)
}

/** 首屏失败后重试当前已应用的查询（不重新读表单，避免筛选与列表不一致） */
function retryQuery(): void {
  if (loading.value) return
  void loadFirstPage(appliedFilters.value)
}

/** 「重置」：清空表单与校验提示，按空条件重新加载 */
function resetFilters(): void {
  if (loading.value || exporting.value) return
  formAction.value = ''
  formActorId.value = ''
  formFrom.value = ''
  formTo.value = ''
  filterError.value = ''
  exportError.value = ''
  appliedFilters.value = { action: '', actorId: '', from: '', to: '' }
  void loadFirstPage(appliedFilters.value)
}

async function loadMore(): Promise<void> {
  if (loading.value || loadingMore.value || exporting.value) return
  const cursor = nextCursor.value
  if (cursor === null || cursor === '') return
  const seq = listSeq
  loadingMore.value = true
  moreError.value = ''
  try {
    const res = await api.get<AuditListResponse>(
      auditUrl(appliedFilters.value, cursor, AUDIT_PAGE_LIMIT)
    )
    if (seq !== listSeq) return
    // 追加新页；按 id 去重，防止边界行重复展示
    const seen = new Set(logs.value.map((log) => log.id))
    const appended = res.logs.filter((log) => !seen.has(log.id))
    logs.value = [...logs.value, ...appended]
    nextCursor.value = res.nextCursor
  } catch (err) {
    if (seq !== listSeq) return
    moreError.value = describeError(err, '加载更多失败，请稍后重试')
  } finally {
    if (seq === listSeq) loadingMore.value = false
  }
}

function triggerDownload(csv: string): void {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = auditCsvFileName()
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  // 点击后再释放，避免部分浏览器在下载启动前失效
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

/** 「导出 CSV」：按当前表单筛选连续翻页收集（最多 1000 条），成功才触发下载 */
async function exportCsv(): Promise<void> {
  if (exporting.value) return
  const parsed = parseForm()
  if (parsed.error !== '') {
    filterError.value = parsed.error
    return
  }
  filterError.value = ''
  exportError.value = ''
  exporting.value = true
  try {
    const filters = parsed.filters
    const collected = await collectAuditPages(
      ({ cursor, limit }) => api.get<AuditListResponse>(auditUrl(filters, cursor, limit)),
      filters,
      AUDIT_EXPORT_MAX
    )
    if (collected.length === 0) {
      ElMessage.info('没有可导出的日志')
      return
    }
    triggerDownload(auditLogsToCsv(collected))
    if (collected.length >= AUDIT_EXPORT_MAX) {
      ElMessage.warning(`已导出前 ${AUDIT_EXPORT_MAX} 条，可缩小时间范围后分段导出`)
    } else {
      ElMessage.success(`已导出 ${collected.length} 条审计日志`)
    }
  } catch (err) {
    exportError.value = describeError(err, '导出失败，请稍后重试')
  } finally {
    exporting.value = false
  }
}

function targetText(log: AuditLog): string {
  const text = `${log.targetType}${log.targetId ?? ''}`
  return text === '' ? '—' : text
}

function detailText(detail: unknown): string {
  if (detail === null || detail === undefined) return ''
  try {
    return JSON.stringify(detail) ?? ''
  } catch {
    return String(detail)
  }
}

function detailSummary(detail: unknown): string {
  const text = detailText(detail)
  if (text.length <= DETAIL_SUMMARY_MAX) return text
  return `${text.slice(0, DETAIL_SUMMARY_MAX)}…`
}

onMounted(() => {
  runQuery()
})
</script>

<template>
  <section class="panel" aria-label="审计日志">
    <header class="panel__head">
      <div class="panel__head-text">
        <h2 class="panel__title">审计日志</h2>
        <p class="panel__desc">
          查看管理员与应用的操作记录；可按动作、操作者和时间范围筛选，并导出 CSV（最多 1000 条）。
        </p>
      </div>
      <div class="panel__head-actions">
        <ElButton :loading="exporting" :disabled="exporting" @click="exportCsv">
          <AppIcon v-if="!exporting" name="download" :size="15" />
          <span class="panel__btn-label">{{ exporting ? '导出中…' : '导出 CSV' }}</span>
        </ElButton>
      </div>
    </header>

    <!-- 筛选表单 -->
    <form class="filters" @submit.prevent="runQuery">
      <div class="filter-field">
        <label class="field__label" for="admin-audit-action">动作</label>
        <ElInput
          id="admin-audit-action"
          v-model="formAction"
          placeholder="精确匹配，如 admin.sync"
          :disabled="exporting"
        />
      </div>
      <div class="filter-field">
        <label class="field__label" for="admin-audit-actor">操作者 ID</label>
        <ElInput
          id="admin-audit-actor"
          v-model="formActorId"
          placeholder="用户 ID"
          :disabled="exporting"
        />
      </div>
      <div class="filter-field">
        <label class="field__label" for="admin-audit-from">开始时间</label>
        <input
          id="admin-audit-from"
          v-model="formFrom"
          class="field__input"
          type="datetime-local"
          :disabled="exporting"
        />
      </div>
      <div class="filter-field">
        <label class="field__label" for="admin-audit-to">结束时间</label>
        <input
          id="admin-audit-to"
          v-model="formTo"
          class="field__input"
          type="datetime-local"
          :disabled="exporting"
        />
      </div>
      <div class="filters__actions">
        <ElButton type="primary" native-type="submit" :loading="loading" :disabled="exporting">
          <AppIcon v-if="!loading" name="search" :size="15" />
          <span class="panel__btn-label">查询</span>
        </ElButton>
        <ElButton native-type="button" :disabled="loading || exporting" @click="resetFilters">
          重置
        </ElButton>
      </div>
    </form>

    <!-- 筛选校验错误（时间格式 / 起止顺序） -->
    <div v-if="filterError !== ''" class="panel__banner panel__banner--warning" role="alert">
      <AppIcon name="warning" :size="16" />
      <p class="panel__banner-text">{{ filterError }}</p>
      <button
        type="button"
        class="panel__banner-close"
        aria-label="关闭提示"
        title="关闭"
        @click="filterError = ''"
      >
        <AppIcon name="close" :size="14" />
      </button>
    </div>

    <!-- 导出失败错误 -->
    <div v-if="exportError !== ''" class="panel__banner" role="alert">
      <AppIcon name="warning" :size="16" />
      <p class="panel__banner-text">{{ exportError }}</p>
      <button
        type="button"
        class="panel__banner-close"
        aria-label="关闭导出错误提示"
        title="关闭"
        @click="exportError = ''"
      >
        <AppIcon name="close" :size="14" />
      </button>
    </div>

    <!-- 首次/新查询加载骨架 -->
    <div v-if="loading && logs.length === 0" class="panel__skeleton" aria-hidden="true">
      <div v-for="index in 5" :key="index" class="panel__skeleton-row">
        <span class="im-skel panel__skeleton-cell panel__skeleton-cell--time" />
        <span class="im-skel panel__skeleton-cell panel__skeleton-cell--actor" />
        <span class="im-skel panel__skeleton-cell panel__skeleton-cell--action" />
        <span class="im-skel panel__skeleton-cell panel__skeleton-cell--target" />
        <span class="im-skel panel__skeleton-cell panel__skeleton-cell--detail" />
      </div>
    </div>

    <!-- 加载失败且无数据 -->
    <div v-else-if="loadError !== '' && logs.length === 0" class="panel__state" role="alert">
      <span class="panel__state-icon panel__state-icon--danger">
        <AppIcon name="warning" :size="24" />
      </span>
      <p class="panel__state-title">加载失败</p>
      <p class="panel__state-text">{{ loadError }}</p>
      <ElButton :loading="loading" @click="retryQuery">重试</ElButton>
    </div>

    <!-- 空态 -->
    <div v-else-if="logs.length === 0" class="panel__state">
      <span class="panel__state-icon">
        <AppIcon name="inbox" :size="24" />
      </span>
      <p class="panel__state-title">没有符合条件的审计日志</p>
      <p class="panel__state-text">调整筛选条件，或点击「重置」查看全部记录。</p>
    </div>

    <!-- 列表：移动端横向滚动，不撑破页面 -->
    <div v-else class="panel__table-wrap">
      <table class="panel__table">
        <thead>
          <tr>
            <th scope="col">时间</th>
            <th scope="col">操作者</th>
            <th scope="col">动作</th>
            <th scope="col">目标</th>
            <th scope="col">详情摘要</th>
            <th scope="col">IP</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="log in logs" :key="log.id">
            <td class="cell-time" :title="fullTime(log.createdAt) || undefined">
              {{ formatMessageTime(log.createdAt) || '—' }}
            </td>
            <td>
              <span class="cell-actor im-break" :title="log.actorId">{{ log.actorId }}</span>
            </td>
            <td>
              <code class="cell-action">{{ log.action }}</code>
            </td>
            <td>
              <span class="cell-target im-break">{{ targetText(log) }}</span>
            </td>
            <td>
              <span
                v-if="detailText(log.detail) !== ''"
                class="cell-detail"
                :title="detailText(log.detail)"
              >{{ detailSummary(log.detail) }}</span>
              <span v-else class="cell-muted">—</span>
            </td>
            <td class="cell-ip">{{ log.ip }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- 分页/加载更多 -->
    <div v-if="logs.length > 0" class="audit__footer">
      <div v-if="moreError !== ''" class="panel__banner audit__more-error" role="alert">
        <AppIcon name="warning" :size="16" />
        <p class="panel__banner-text">{{ moreError }}</p>
        <ElButton
          v-if="hasMore && !exporting"
          size="small"
          :loading="loadingMore"
          :disabled="loadingMore"
          @click="loadMore"
        >
          重试
        </ElButton>
      </div>
      <ElButton
        v-if="hasMore && !exporting && moreError === ''"
        class="audit__more-btn"
        :loading="loadingMore"
        :disabled="loading || loadingMore"
        @click="loadMore"
      >
        加载更多
      </ElButton>
      <p v-if="!hasMore && moreError === ''" class="audit__end">
        已加载全部 {{ logs.length }} 条
      </p>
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

.panel__banner--warning {
  border-color: var(--im-warning-border);
  background: var(--im-warning-soft);
  color: var(--im-warning);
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

.filters {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--im-space-4);
  padding: 14px 16px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
}

.filter-field {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 6px;
}

.field__label {
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-medium);
  line-height: 18px;
}

.field__input {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  min-height: 36px;
  padding: 0 10px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-subtle);
  color: var(--im-text);
  font-family: inherit;
  font-size: var(--im-font-14);
  transition:
    border-color var(--im-duration) var(--im-ease),
    background-color var(--im-duration) var(--im-ease);
}

.field__input:hover {
  border-color: var(--im-gray-300);
}

.field__input:focus {
  border-color: var(--im-accent);
  background: var(--im-bg-surface);
  outline: none;
}

.field__input:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.filter-field :deep(.el-input__wrapper) {
  min-height: 36px;
}

.filters__actions {
  display: flex;
  grid-column: 1 / -1;
  align-items: center;
  justify-content: flex-end;
  gap: var(--im-space-3);
  flex-wrap: wrap;
}

.filters__actions :deep(.el-button + .el-button) {
  margin-left: 0;
}

.panel__skeleton {
  padding: 4px 14px;
  overflow: hidden;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
}

.panel__skeleton-row {
  display: flex;
  height: 52px;
  align-items: center;
  gap: 20px;
}

.panel__skeleton-row + .panel__skeleton-row {
  border-top: 1px solid var(--im-border-weak);
}

.panel__skeleton-cell {
  height: 12px;
  flex: none;
}

.panel__skeleton-cell--time {
  width: 12%;
}

.panel__skeleton-cell--actor {
  width: 14%;
}

.panel__skeleton-cell--action {
  width: 16%;
}

.panel__skeleton-cell--target {
  width: 16%;
}

.panel__skeleton-cell--detail {
  flex: 1;
  min-width: 0;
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

.panel__table-wrap {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  overflow-x: auto;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
  -webkit-overflow-scrolling: touch;
}

.panel__table {
  width: 100%;
  min-width: 1020px;
  border-collapse: collapse;
  font-size: var(--im-font-13);
  line-height: 19px;
}

.panel__table th {
  padding: 10px 14px;
  border-bottom: 1px solid var(--im-border-weak);
  background: var(--im-bg-subtle);
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-medium);
  text-align: left;
  white-space: nowrap;
}

.panel__table td {
  padding: 10px 14px;
  border-bottom: 1px solid var(--im-border-weak);
  color: var(--im-text-secondary);
  vertical-align: middle;
}

.panel__table tbody tr:last-child td {
  border-bottom: 0;
}

.cell-time {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  white-space: nowrap;
}

.cell-actor {
  display: inline-block;
  max-width: 160px;
  color: var(--im-text-secondary);
}

.cell-action {
  display: inline-block;
  padding: 2px 6px;
  border: 1px solid var(--im-border-weak);
  border-radius: 6px;
  background: var(--im-bg-subtle);
  color: var(--im-text-secondary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  font-size: var(--im-font-12);
  line-height: 18px;
  white-space: nowrap;
}

.cell-target {
  display: inline-block;
  max-width: 180px;
  color: var(--im-text-secondary);
}

.cell-detail {
  display: inline-block;
  max-width: 300px;
  color: var(--im-text-secondary);
  overflow-wrap: anywhere;
}

.cell-ip {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  white-space: nowrap;
}

.cell-muted {
  color: var(--im-text-quaternary);
}

.audit__footer {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--im-space-3);
}

.audit__more-error {
  width: 100%;
  box-sizing: border-box;
}

.audit__more-btn {
  min-width: 140px;
}

.audit__end {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

@media (pointer: coarse) {
  .panel__head-actions :deep(.el-button),
  .panel__banner :deep(.el-button),
  .panel__state :deep(.el-button),
  .filters__actions :deep(.el-button),
  .audit__more-btn {
    min-height: 44px;
  }

  .panel__banner-close {
    width: 44px;
    height: 44px;
  }

  .field__input,
  .filter-field :deep(.el-input__wrapper) {
    min-height: 44px;
  }
}

@media (max-width: 900px) {
  .filters {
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
  .filters__actions :deep(.el-button),
  .audit__more-btn {
    min-height: 44px;
  }

  .panel__banner-close {
    width: 44px;
    height: 44px;
  }

  .filters {
    grid-template-columns: minmax(0, 1fr);
    padding: 12px;
  }

  .field__input,
  .filter-field :deep(.el-input__wrapper) {
    min-height: 44px;
  }

  .field__input {
    font-size: 16px;
  }

  .filters__actions {
    justify-content: stretch;
  }

  .filters__actions :deep(.el-button) {
    flex: 1;
  }
}
</style>
