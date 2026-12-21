<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElButton, ElInput, ElMessage, ElMessageBox, ElTag } from 'element-plus'
import { api, ApiError } from '../../api.ts'
import type { AdminApp } from '../../lib/admin.ts'
import { formatMessageTime } from '../../lib/messageTime.ts'
import { useSessionStore } from '../../stores/session.ts'
import AppIcon from '../AppIcon.vue'
import AdminDialog from './AdminDialog.vue'
import AdminSecretDialog from './AdminSecretDialog.vue'

/**
 * 管理后台 · 应用管理面板：
 * - 列表、新建、改名、启用/停用、轮换密钥、软删除；
 * - 新建与轮换返回的明文 key 只存入一次性密钥弹窗状态，不进入列表；
 * - 停用 / 轮换 / 删除需二次确认，取消确认不发起任何请求；
 * - 写入请求进行中禁用所有操作按钮，防止重复提交。
 */
const emit = defineEmits<{ changed: [] }>()

/** 与服务端 APP_NAME_MAX_LENGTH 保持一致 */
const APP_NAME_MAX = 40

interface AppListResponse {
  apps: AdminApp[]
}

interface AppMutationResponse {
  app: AdminApp
}

interface AppCreateResponse {
  app: AdminApp
  key: string
}

interface AppRotateResponse {
  app: AdminApp
  key?: string
}

interface AppDeleteResponse {
  ok: boolean
  app?: AdminApp
}

interface SecretState {
  title: string
  secret: string
  description: string
}

const session = useSessionStore()

const apps = ref<AdminApp[]>([])
const loading = ref(true)
const loadError = ref('')
const actionError = ref('')

/** 当前进行中的行内操作（toggle / rotate / delete），null 表示空闲 */
const busyAction = ref<string | null>(null)
const confirming = ref(false)

const createOpen = ref(false)
const createName = ref('')
const createError = ref('')
const creating = ref(false)

const renameOpen = ref(false)
const renameTargetId = ref<string | null>(null)
const renameOriginal = ref('')
const renameName = ref('')
const renameError = ref('')
const renaming = ref(false)

const secret = ref<SecretState | null>(null)

const busy = computed(
  () =>
    busyAction.value !== null ||
    confirming.value ||
    creating.value ||
    renaming.value ||
    secret.value !== null
)

const canCreate = computed(() => {
  const name = createName.value.trim()
  return name.length >= 1 && name.length <= APP_NAME_MAX
})

const canRename = computed(() => {
  const name = renameName.value.trim()
  return name.length >= 1 && name.length <= APP_NAME_MAX && name !== renameOriginal.value
})

const secretTitle = computed(() => secret.value?.title ?? '')
const secretValue = computed(() => secret.value?.secret ?? '')
const secretDescription = computed(() => secret.value?.description ?? '')

function describeError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.status === 401) {
      session.user = null
    }
    return err.message !== '' ? err.message : fallback
  }
  return fallback
}

function upsertApp(app: AdminApp): void {
  const exists = apps.value.some((item) => item.id === app.id)
  if (exists) {
    apps.value = apps.value.map((item) => (item.id === app.id ? app : item))
    return
  }
  apps.value = [app, ...apps.value]
}

async function fetchApps(silent = false): Promise<void> {
  if (!silent) loading.value = true
  loadError.value = ''
  try {
    const res = await api.get<AppListResponse>('/api/admin/apps')
    apps.value = res.apps
  } catch (err) {
    loadError.value = describeError(err, '加载应用列表失败，请稍后重试')
  } finally {
    if (!silent) loading.value = false
  }
}

function refreshList(): void {
  if (loading.value || busy.value) return
  void fetchApps()
}

function openSecret(title: string, value: string, description: string): void {
  secret.value = { title, secret: value, description }
}

function closeSecret(): void {
  // 先清空一次性密钥状态，再刷新列表与概览
  secret.value = null
  emit('changed')
  void fetchApps(true)
}

async function confirmAction(
  message: string,
  title: string,
  confirmButtonText: string
): Promise<boolean> {
  if (confirming.value) return false
  confirming.value = true
  try {
    await ElMessageBox.confirm(message, title, {
      confirmButtonText,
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

function openCreate(): void {
  if (busy.value) return
  actionError.value = ''
  createName.value = ''
  createError.value = ''
  createOpen.value = true
}

function closeCreate(): void {
  if (creating.value) return
  createOpen.value = false
  createError.value = ''
}

async function submitCreate(): Promise<void> {
  if (creating.value) return
  const name = createName.value.trim()
  if (name === '') {
    createError.value = '请输入应用名称'
    return
  }
  if (name.length > APP_NAME_MAX) {
    createError.value = `应用名称不能超过 ${APP_NAME_MAX} 字`
    return
  }
  creating.value = true
  createError.value = ''
  try {
    const res = await api.post<AppCreateResponse>('/api/admin/apps', { name })
    upsertApp(res.app)
    createOpen.value = false
    if (typeof res.key === 'string' && res.key !== '') {
      openSecret(
        '应用已创建',
        res.key,
        `应用「${res.app.name}」的 App Key 仅显示这一次，请复制后妥善保存。`
      )
    } else {
      emit('changed')
      ElMessage.success('应用已创建')
    }
  } catch (err) {
    createError.value = describeError(err, '创建应用失败，请稍后重试')
  } finally {
    creating.value = false
  }
}

function openRename(app: AdminApp): void {
  if (busy.value) return
  actionError.value = ''
  renameTargetId.value = app.id
  renameOriginal.value = app.name
  renameName.value = app.name
  renameError.value = ''
  renameOpen.value = true
}

function closeRename(): void {
  if (renaming.value) return
  renameOpen.value = false
  renameError.value = ''
  renameTargetId.value = null
}

async function submitRename(): Promise<void> {
  if (renaming.value) return
  const id = renameTargetId.value
  if (id === null) return
  const name = renameName.value.trim()
  if (name === '') {
    renameError.value = '请输入应用名称'
    return
  }
  if (name.length > APP_NAME_MAX) {
    renameError.value = `应用名称不能超过 ${APP_NAME_MAX} 字`
    return
  }
  if (name === renameOriginal.value) return

  renaming.value = true
  renameError.value = ''
  try {
    const res = await api.patch<AppMutationResponse>(
      `/api/admin/apps/${encodeURIComponent(id)}`,
      { name }
    )
    upsertApp(res.app)
    renameOpen.value = false
    renameTargetId.value = null
    emit('changed')
    ElMessage.success('应用已重命名')
  } catch (err) {
    renameError.value = describeError(err, '重命名应用失败，请稍后重试')
  } finally {
    renaming.value = false
  }
}

async function toggleApp(app: AdminApp): Promise<void> {
  if (busy.value) return
  actionError.value = ''
  // 停用是破坏性操作需二次确认；启用直接提交
  if (app.enabled) {
    const ok = await confirmAction(
      `停用后，使用应用「${app.name}」密钥的调用将立即被拒绝。确定停用吗？`,
      '停用应用',
      '确定停用'
    )
    if (!ok || busyAction.value !== null) return
  }

  const action = `toggle:${app.id}`
  busyAction.value = action
  try {
    const res = await api.patch<AppMutationResponse>(
      `/api/admin/apps/${encodeURIComponent(app.id)}`,
      { enabled: !app.enabled }
    )
    upsertApp(res.app)
    emit('changed')
    ElMessage.success(app.enabled ? '应用已停用' : '应用已启用')
  } catch (err) {
    actionError.value = describeError(
      err,
      app.enabled ? '停用应用失败，请稍后重试' : '启用应用失败，请稍后重试'
    )
  } finally {
    busyAction.value = null
  }
}

async function rotateApp(app: AdminApp): Promise<void> {
  if (busy.value) return
  actionError.value = ''
  const ok = await confirmAction(
    `轮换后旧密钥立即失效，所有使用应用「${app.name}」旧密钥的调用都会失败。确定轮换吗？`,
    '轮换密钥',
    '确定轮换'
  )
  if (!ok || busyAction.value !== null) return

  const action = `rotate:${app.id}`
  busyAction.value = action
  try {
    const res = await api.patch<AppRotateResponse>(
      `/api/admin/apps/${encodeURIComponent(app.id)}`,
      { rotateKey: true }
    )
    upsertApp(res.app)
    if (typeof res.key === 'string' && res.key !== '') {
      openSecret(
        '密钥已轮换',
        res.key,
        `应用「${res.app.name}」的新 App Key 仅显示这一次，旧密钥已立即失效。`
      )
    } else {
      emit('changed')
      actionError.value = '密钥已轮换但未返回新密钥，请刷新页面确认'
      void fetchApps(true)
    }
  } catch (err) {
    actionError.value = describeError(err, '轮换密钥失败，请稍后重试')
  } finally {
    busyAction.value = null
  }
}

async function deleteApp(app: AdminApp): Promise<void> {
  if (busy.value) return
  actionError.value = ''
  const ok = await confirmAction(
    `删除后应用「${app.name}」将被停用，使用其密钥的调用会立即失败（记录保留用于审计追溯）。确定删除吗？`,
    '删除应用',
    '确定删除'
  )
  if (!ok || busyAction.value !== null) return

  const action = `delete:${app.id}`
  busyAction.value = action
  try {
    const res = await api.remove<AppDeleteResponse>(
      `/api/admin/apps/${encodeURIComponent(app.id)}`
    )
    upsertApp(res.app ?? { ...app, enabled: false })
    emit('changed')
    ElMessage.success('应用已删除')
  } catch (err) {
    actionError.value = describeError(err, '删除应用失败，请稍后重试')
  } finally {
    busyAction.value = null
  }
}

function fullTime(iso: string | null): string {
  if (iso === null) return ''
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN', { hour12: false })
}

function usedText(iso: string | null): string {
  if (iso === null) return '从未使用'
  return formatMessageTime(iso) || '—'
}

onMounted(() => {
  void fetchApps()
})
</script>

<template>
  <section class="panel" aria-label="应用管理">
    <header class="panel__head">
      <div class="panel__head-text">
        <h2 class="panel__title">应用</h2>
        <p class="panel__desc">
          管理流程入口应用的 App Key；新密钥仅在创建或轮换时显示一次，列表只展示前缀。
        </p>
      </div>
      <div class="panel__head-actions">
        <ElButton :loading="loading" :disabled="busy" @click="refreshList">刷新</ElButton>
        <ElButton type="primary" :disabled="busy || loading" @click="openCreate">
          <AppIcon name="plus" :size="15" />
          <span class="panel__btn-label">新建应用</span>
        </ElButton>
      </div>
    </header>

    <div v-if="actionError !== ''" class="panel__banner" role="alert">
      <AppIcon name="warning" :size="16" />
      <p class="panel__banner-text">{{ actionError }}</p>
      <button
        type="button"
        class="panel__banner-close"
        aria-label="关闭错误提示"
        title="关闭"
        @click="actionError = ''"
      >
        <AppIcon name="close" :size="14" />
      </button>
    </div>

    <div v-if="loadError !== '' && apps.length > 0" class="panel__banner" role="alert">
      <AppIcon name="warning" :size="16" />
      <p class="panel__banner-text">{{ loadError }}</p>
      <ElButton size="small" :loading="loading" @click="refreshList">重试</ElButton>
    </div>

    <!-- 首次加载骨架 -->
    <div v-if="loading && apps.length === 0" class="panel__skeleton" aria-hidden="true">
      <div v-for="index in 4" :key="index" class="panel__skeleton-row">
        <span class="im-skel panel__skeleton-cell panel__skeleton-cell--name" />
        <span class="im-skel panel__skeleton-cell panel__skeleton-cell--key" />
        <span class="im-skel panel__skeleton-cell panel__skeleton-cell--tag" />
        <span class="im-skel panel__skeleton-cell panel__skeleton-cell--time" />
        <span class="im-skel panel__skeleton-cell panel__skeleton-cell--action" />
      </div>
    </div>

    <!-- 加载失败且无数据 -->
    <div v-else-if="loadError !== '' && apps.length === 0" class="panel__state" role="alert">
      <span class="panel__state-icon panel__state-icon--danger">
        <AppIcon name="warning" :size="24" />
      </span>
      <p class="panel__state-title">加载失败</p>
      <p class="panel__state-text">{{ loadError }}</p>
      <ElButton :loading="loading" @click="refreshList">重试</ElButton>
    </div>

    <!-- 空态 -->
    <div v-else-if="apps.length === 0" class="panel__state">
      <span class="panel__state-icon">
        <AppIcon name="inbox" :size="24" />
      </span>
      <p class="panel__state-title">还没有应用</p>
      <p class="panel__state-text">创建应用后即可获得 App Key，用于流程入口调用。</p>
      <ElButton type="primary" :disabled="busy" @click="openCreate">新建应用</ElButton>
    </div>

    <!-- 列表：移动端横向滚动，不撑破页面 -->
    <div v-else class="panel__table-wrap">
      <table class="panel__table">
        <thead>
          <tr>
            <th scope="col">名称</th>
            <th scope="col">Key 前缀</th>
            <th scope="col">状态</th>
            <th scope="col">最近使用</th>
            <th scope="col">创建时间</th>
            <th scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="app in apps" :key="app.id">
            <td>
              <span class="cell-name im-break">{{ app.name }}</span>
            </td>
            <td>
              <code class="cell-key">{{ app.keyPrefix }}</code>
            </td>
            <td>
              <ElTag :type="app.enabled ? 'success' : 'info'" size="small" effect="light">
                {{ app.enabled ? '启用' : '停用' }}
              </ElTag>
            </td>
            <td class="cell-time" :title="fullTime(app.lastUsedAt)">
              {{ usedText(app.lastUsedAt) }}
            </td>
            <td class="cell-time" :title="fullTime(app.createdAt)">
              {{ formatMessageTime(app.createdAt) || '—' }}
            </td>
            <td>
              <div class="cell-actions">
                <ElButton size="small" :disabled="busy" @click="openRename(app)">改名</ElButton>
                <ElButton
                  size="small"
                  :loading="busyAction === `toggle:${app.id}`"
                  :disabled="busy"
                  @click="toggleApp(app)"
                >
                  {{ app.enabled ? '停用' : '启用' }}
                </ElButton>
                <ElButton
                  size="small"
                  :loading="busyAction === `rotate:${app.id}`"
                  :disabled="busy"
                  @click="rotateApp(app)"
                >
                  轮换密钥
                </ElButton>
                <ElButton
                  size="small"
                  type="danger"
                  plain
                  :loading="busyAction === `delete:${app.id}`"
                  :disabled="busy"
                  @click="deleteApp(app)"
                >
                  删除
                </ElButton>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- 新建应用 -->
    <AdminDialog
      v-if="createOpen"
      title="新建应用"
      :closable="!creating"
      @close="closeCreate"
    >
      <div class="field">
        <label class="field__label" for="admin-app-create-name">应用名称</label>
        <ElInput
          id="admin-app-create-name"
          v-model="createName"
          :maxlength="APP_NAME_MAX"
          show-word-limit
          placeholder="例如：OA 流程入口"
          :disabled="creating"
          @keydown.enter="submitCreate"
        />
        <p class="field__hint">名称 1–{{ APP_NAME_MAX }} 字；创建成功后将展示一次性 App Key。</p>
      </div>

      <div v-if="createError !== ''" class="dialog-banner" role="alert">
        <AppIcon name="warning" :size="15" />
        <span class="dialog-banner__text">{{ createError }}</span>
      </div>

      <template #footer>
        <ElButton :disabled="creating" @click="closeCreate">取消</ElButton>
        <ElButton
          type="primary"
          :loading="creating"
          :disabled="creating || !canCreate"
          @click="submitCreate"
        >
          创建应用
        </ElButton>
      </template>
    </AdminDialog>

    <!-- 重命名应用 -->
    <AdminDialog
      v-if="renameOpen"
      title="重命名应用"
      :closable="!renaming"
      @close="closeRename"
    >
      <div class="field">
        <label class="field__label" for="admin-app-rename-name">应用名称</label>
        <ElInput
          id="admin-app-rename-name"
          v-model="renameName"
          :maxlength="APP_NAME_MAX"
          show-word-limit
          :disabled="renaming"
          @keydown.enter="submitRename"
        />
        <p class="field__hint">名称 1–{{ APP_NAME_MAX }} 字。</p>
      </div>

      <div v-if="renameError !== ''" class="dialog-banner" role="alert">
        <AppIcon name="warning" :size="15" />
        <span class="dialog-banner__text">{{ renameError }}</span>
      </div>

      <template #footer>
        <ElButton :disabled="renaming" @click="closeRename">取消</ElButton>
        <ElButton
          type="primary"
          :loading="renaming"
          :disabled="renaming || !canRename"
          @click="submitRename"
        >
          保存
        </ElButton>
      </template>
    </AdminDialog>

    <!-- 一次性密钥展示：关闭即清空状态 -->
    <AdminSecretDialog
      v-if="secret !== null"
      :title="secretTitle"
      :secret="secretValue"
      :description="secretDescription"
      @close="closeSecret"
    />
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

.panel__skeleton-cell--name {
  width: 22%;
}

.panel__skeleton-cell--key {
  width: 14%;
}

.panel__skeleton-cell--tag {
  width: 8%;
}

.panel__skeleton-cell--time {
  width: 16%;
}

.panel__skeleton-cell--action {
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
  min-width: 860px;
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

.cell-name {
  display: inline-block;
  max-width: 240px;
  color: var(--im-text);
  font-weight: var(--im-weight-medium);
}

.cell-key {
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

.cell-time {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  white-space: nowrap;
}

.cell-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: nowrap;
}

.cell-actions :deep(.el-button + .el-button) {
  margin-left: 0;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.field__label {
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-medium);
  line-height: 18px;
}

.field__hint {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.dialog-banner {
  display: flex;
  align-items: flex-start;
  gap: var(--im-space-3);
  padding: 8px 10px;
  border: 1px solid var(--im-danger-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-danger-soft);
  color: var(--im-danger);
  font-size: var(--im-font-13);
  line-height: 19px;
}

.dialog-banner__text {
  min-width: 0;
  flex: 1;
  overflow-wrap: anywhere;
}

@media (pointer: coarse) {
  .panel__table :deep(.el-button),
  .panel__banner :deep(.el-button),
  .panel__state :deep(.el-button) {
    min-height: 44px;
  }

  .panel__banner-close {
    width: 44px;
    height: 44px;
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

  .panel__table :deep(.el-button),
  .panel__banner :deep(.el-button),
  .panel__state :deep(.el-button) {
    min-height: 44px;
  }

  .panel__banner-close {
    width: 44px;
    height: 44px;
  }

  .field :deep(.el-input__wrapper) {
    min-height: 44px;
  }
}
</style>
