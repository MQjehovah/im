<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElButton, ElInput, ElMessage, ElMessageBox, ElSwitch, ElTag } from 'element-plus'
import { api, ApiError } from '../../api.ts'
import type { AdminApp, AdminBot } from '../../lib/admin.ts'
import { useSessionStore } from '../../stores/session.ts'
import AppIcon from '../AppIcon.vue'
import AdminDialog from './AdminDialog.vue'
import AdminSecretDialog from './AdminSecretDialog.vue'

/**
 * 管理后台 · 机器人管理面板：
 * - 并行加载机器人列表与启用应用列表（供绑定下拉）；
 * - 新建仅支持 external 模式；不绑定应用时由服务端自动创建同名应用并返回一次性 appKey；
 * - 编辑只提交变更过的字段（webhookSecret / appId 支持显式置 null），无变更时禁用保存；
 * - 停用 / 删除需二次确认；提交中禁用按钮防止连点。
 */
const emit = defineEmits<{ changed: [] }>()

/** 与服务端校验上限保持一致 */
const BOT_NAME_MAX = 20
const WEBHOOK_URL_MAX = 500
const WEBHOOK_SECRET_MAX = 200

interface BotListResponse {
  bots: AdminBot[]
}

interface AppListResponse {
  apps: AdminApp[]
}

interface BotCreateResponse {
  bot: AdminBot
  app: { id: string; name: string; keyPrefix: string; enabled: boolean }
  appKey?: string
}

interface BotMutationResponse {
  bot: AdminBot
}

interface BotDeleteResponse {
  ok: boolean
}

interface BotPatch {
  name?: string
  webhookUrl?: string
  webhookSecret?: string | null
  appId?: string | null
  enabled?: boolean
}

interface SecretState {
  title: string
  secret: string
  description: string
}

interface AppOption {
  id: string
  label: string
}

const session = useSessionStore()

const bots = ref<AdminBot[]>([])
const apps = ref<AdminApp[]>([])
const loading = ref(true)
const loadError = ref('')
const actionError = ref('')

const busyAction = ref<string | null>(null)
const confirming = ref(false)

const createOpen = ref(false)
const createName = ref('')
const createWebhookUrl = ref('')
const createWebhookSecret = ref('')
const createAppId = ref('')
const createError = ref('')
const creating = ref(false)

const editOpen = ref(false)
const editTarget = ref<AdminBot | null>(null)
const editName = ref('')
const editWebhookUrl = ref('')
const editWebhookSecret = ref('')
const editClearSecret = ref(false)
const editAppId = ref('')
const editEnabled = ref(true)
const editError = ref('')
const editSaving = ref(false)

const secret = ref<SecretState | null>(null)

const busy = computed(
  () =>
    busyAction.value !== null ||
    confirming.value ||
    creating.value ||
    editSaving.value ||
    secret.value !== null
)

const secretTitle = computed(() => secret.value?.title ?? '')
const secretValue = computed(() => secret.value?.secret ?? '')
const secretDescription = computed(() => secret.value?.description ?? '')

/** 新建机器人时只展示启用应用；编辑时额外保留当前绑定（即便已停用/未知），便于原样展示 */
function buildAppOptions(currentAppId: string | null): AppOption[] {
  const options: AppOption[] = apps.value
    .filter((app) => app.enabled)
    .map((app) => ({ id: app.id, label: app.name }))
  if (currentAppId !== null && !options.some((option) => option.id === currentAppId)) {
    const bound = apps.value.find((app) => app.id === currentAppId)
    options.push({
      id: currentAppId,
      label:
        bound === undefined
          ? `${currentAppId.slice(0, 8)}…（未知应用）`
          : `${bound.name}（已停用）`
    })
  }
  return options
}

const createAppOptions = computed(() => buildAppOptions(null))
const editAppOptions = computed(() => buildAppOptions(editTarget.value?.appId ?? null))

const editIsExternal = computed(() => editTarget.value?.mode === 'external')
const editHasStoredSecret = computed(() => {
  const stored = editTarget.value?.webhookSecret
  return typeof stored === 'string' && stored !== ''
})

/** 只包含相对原值发生变化的字段；webhookSecret / appId 清空时显式发 null */
const editPatch = computed<BotPatch>(() => {
  const target = editTarget.value
  if (target === null) return {}
  const patch: BotPatch = {}

  const name = editName.value.trim()
  if (name !== target.name) patch.name = name

  if (target.mode === 'external') {
    const url = editWebhookUrl.value.trim()
    if (url !== (target.webhookUrl ?? '')) patch.webhookUrl = url

    if (editClearSecret.value) {
      // 仅当原值确有配置时才提交 null，避免制造无意义的变更
      if (typeof target.webhookSecret === 'string' && target.webhookSecret !== '') {
        patch.webhookSecret = null
      }
    } else {
      const nextSecret = editWebhookSecret.value
      if (nextSecret.trim() !== '') patch.webhookSecret = nextSecret
    }
  }

  const nextAppId = editAppId.value === '' ? null : editAppId.value
  if (nextAppId !== target.appId) patch.appId = nextAppId

  if (editEnabled.value !== target.enabled) patch.enabled = editEnabled.value

  return patch
})

const editHasChanges = computed(() => Object.keys(editPatch.value).length > 0)

function describeError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.status === 401) {
      session.user = null
    }
    return err.message !== '' ? err.message : fallback
  }
  return fallback
}

function hasWebhookSecret(bot: AdminBot): boolean {
  // 只判断是否已配置，列表与界面永不展示 secret 明文
  return typeof bot.webhookSecret === 'string' && bot.webhookSecret !== ''
}

function modeText(mode: AdminBot['mode']): string {
  return mode === 'external' ? '外部智能体' : '内置（已下线）'
}

function boundAppText(appId: string | null): string {
  if (appId === null) return '未绑定'
  const app = apps.value.find((item) => item.id === appId)
  if (app === undefined) return `${appId.slice(0, 8)}…`
  return app.enabled ? app.name : `${app.name}（已停用）`
}

function validateWebhookUrl(value: string): string {
  if (value === '') return '请输入 webhookUrl'
  if (value.length > WEBHOOK_URL_MAX) return `webhookUrl 不能超过 ${WEBHOOK_URL_MAX} 字`
  if (!/^https?:\/\//i.test(value)) return 'webhookUrl 必须以 http:// 或 https:// 开头'
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'webhookUrl 必须以 http:// 或 https:// 开头'
    }
  } catch {
    return 'webhookUrl 不是合法地址'
  }
  return ''
}

async function fetchAll(silent = false): Promise<void> {
  if (!silent) loading.value = true
  loadError.value = ''
  try {
    const [botsRes, appsRes] = await Promise.all([
      api.get<BotListResponse>('/api/admin/bots'),
      api.get<AppListResponse>('/api/admin/apps')
    ])
    bots.value = botsRes.bots
    apps.value = appsRes.apps
  } catch (err) {
    loadError.value = describeError(err, '加载机器人列表失败，请稍后重试')
  } finally {
    if (!silent) loading.value = false
  }
}

function refreshList(): void {
  if (loading.value || busy.value) return
  void fetchAll()
}

/** 写操作成功后刷新列表并通知父级刷新概览；刷新失败不掩盖写操作已成功的事实 */
async function reloadAfterMutation(): Promise<void> {
  emit('changed')
  try {
    const [botsRes, appsRes] = await Promise.all([
      api.get<BotListResponse>('/api/admin/bots'),
      api.get<AppListResponse>('/api/admin/apps')
    ])
    bots.value = botsRes.bots
    apps.value = appsRes.apps
  } catch (err) {
    actionError.value = describeError(err, '操作已成功，但刷新列表失败，请点击「刷新」重试')
  }
}

function openSecret(title: string, value: string, description: string): void {
  secret.value = { title, secret: value, description }
}

function closeSecret(): void {
  // 一次性密钥只在弹窗期间存在，关闭立即清除
  secret.value = null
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
  createWebhookUrl.value = ''
  createWebhookSecret.value = ''
  createAppId.value = ''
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
    createError.value = '请输入机器人名称'
    return
  }
  if (name.length > BOT_NAME_MAX) {
    createError.value = `机器人名称不能超过 ${BOT_NAME_MAX} 字`
    return
  }
  const webhookUrl = createWebhookUrl.value.trim()
  const urlError = validateWebhookUrl(webhookUrl)
  if (urlError !== '') {
    createError.value = urlError
    return
  }
  const rawSecret = createWebhookSecret.value
  if (rawSecret.trim() !== '' && rawSecret.length > WEBHOOK_SECRET_MAX) {
    createError.value = `webhookSecret 不能超过 ${WEBHOOK_SECRET_MAX} 字`
    return
  }

  const body: {
    name: string
    mode: 'external'
    webhookUrl: string
    webhookSecret?: string
    appId?: string
  } = { name, mode: 'external', webhookUrl }
  if (rawSecret.trim() !== '') body.webhookSecret = rawSecret
  if (createAppId.value !== '') body.appId = createAppId.value

  creating.value = true
  createError.value = ''
  try {
    const res = await api.post<BotCreateResponse>('/api/admin/bots', body)
    bots.value = [res.bot, ...bots.value.filter((item) => item.id !== res.bot.id)]
    createOpen.value = false
    if (typeof res.appKey === 'string' && res.appKey !== '') {
      openSecret(
        '机器人已创建',
        res.appKey,
        `已为机器人「${res.bot.name}」自动创建同名应用「${res.app.name}」，App Key 仅显示这一次，请复制后妥善保存。`
      )
    } else {
      ElMessage.success('机器人已创建')
    }
    await reloadAfterMutation()
  } catch (err) {
    createError.value = describeError(err, '创建机器人失败，请稍后重试')
  } finally {
    creating.value = false
  }
}

function openEdit(bot: AdminBot): void {
  if (busy.value) return
  actionError.value = ''
  editTarget.value = bot
  editName.value = bot.name
  editWebhookUrl.value = bot.webhookUrl ?? ''
  editWebhookSecret.value = ''
  editClearSecret.value = false
  editAppId.value = bot.appId ?? ''
  editEnabled.value = bot.enabled
  editError.value = ''
  editOpen.value = true
}

function closeEdit(): void {
  if (editSaving.value) return
  editOpen.value = false
  editError.value = ''
  editTarget.value = null
}

async function submitEdit(): Promise<void> {
  if (editSaving.value) return
  const target = editTarget.value
  if (target === null) return
  const patch = editPatch.value
  if (Object.keys(patch).length === 0) return

  // 只校验本次真正提交的字段，未变更的字段交给服务端保持原值
  if (patch.name !== undefined) {
    if (patch.name === '') {
      editError.value = '请输入机器人名称'
      return
    }
    if (patch.name.length > BOT_NAME_MAX) {
      editError.value = `机器人名称不能超过 ${BOT_NAME_MAX} 字`
      return
    }
  }
  if (patch.webhookUrl !== undefined) {
    const urlError = validateWebhookUrl(patch.webhookUrl)
    if (urlError !== '') {
      editError.value = urlError
      return
    }
  }
  if (
    typeof patch.webhookSecret === 'string' &&
    patch.webhookSecret.length > WEBHOOK_SECRET_MAX
  ) {
    editError.value = `webhookSecret 不能超过 ${WEBHOOK_SECRET_MAX} 字`
    return
  }

  editSaving.value = true
  editError.value = ''
  try {
    const res = await api.patch<BotMutationResponse>(
      `/api/admin/bots/${encodeURIComponent(target.id)}`,
      patch
    )
    bots.value = bots.value.map((item) => (item.id === res.bot.id ? res.bot : item))
    editOpen.value = false
    editTarget.value = null
    emit('changed')
    ElMessage.success('机器人已更新')
  } catch (err) {
    editError.value = describeError(err, '更新机器人失败，请稍后重试')
  } finally {
    editSaving.value = false
  }
}

async function toggleBot(bot: AdminBot): Promise<void> {
  if (busy.value) return
  actionError.value = ''
  if (bot.enabled) {
    const ok = await confirmAction(
      `停用后机器人「${bot.name}」将不再响应消息。确定停用吗？`,
      '停用机器人',
      '确定停用'
    )
    if (!ok || busyAction.value !== null) return
  }

  busyAction.value = `toggle:${bot.id}`
  try {
    const res = await api.patch<BotMutationResponse>(
      `/api/admin/bots/${encodeURIComponent(bot.id)}`,
      { enabled: !bot.enabled }
    )
    bots.value = bots.value.map((item) => (item.id === res.bot.id ? res.bot : item))
    emit('changed')
    ElMessage.success(bot.enabled ? '机器人已停用' : '机器人已启用')
  } catch (err) {
    actionError.value = describeError(
      err,
      bot.enabled ? '停用机器人失败，请稍后重试' : '启用机器人失败，请稍后重试'
    )
  } finally {
    busyAction.value = null
  }
}

async function deleteBot(bot: AdminBot): Promise<void> {
  if (busy.value) return
  actionError.value = ''
  const ok = await confirmAction(
    `删除后机器人「${bot.name}」将被停用且不再响应消息；其历史消息仍会保留。确定删除吗？`,
    '删除机器人',
    '确定删除'
  )
  if (!ok || busyAction.value !== null) return

  busyAction.value = `delete:${bot.id}`
  try {
    await api.remove<BotDeleteResponse>(`/api/admin/bots/${encodeURIComponent(bot.id)}`)
    bots.value = bots.value.map((item) =>
      item.id === bot.id ? { ...item, enabled: false } : item
    )
    emit('changed')
    ElMessage.success('机器人已删除，历史消息仍保留')
  } catch (err) {
    actionError.value = describeError(err, '删除机器人失败，请稍后重试')
  } finally {
    busyAction.value = null
  }
}

onMounted(() => {
  void fetchAll()
})
</script>

<template>
  <section class="panel" aria-label="机器人管理">
    <header class="panel__head">
      <div class="panel__head-text">
        <h2 class="panel__title">机器人</h2>
        <p class="panel__desc">
          管理外部智能体机器人；每个机器人绑定一个应用 App Key，通过 webhook 收发消息。
        </p>
      </div>
      <div class="panel__head-actions">
        <ElButton :loading="loading" :disabled="busy" @click="refreshList">刷新</ElButton>
        <ElButton type="primary" :disabled="busy || loading" @click="openCreate">
          <AppIcon name="plus" :size="15" />
          <span class="panel__btn-label">新建机器人</span>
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

    <div v-if="loadError !== '' && bots.length > 0" class="panel__banner" role="alert">
      <AppIcon name="warning" :size="16" />
      <p class="panel__banner-text">{{ loadError }}</p>
      <ElButton size="small" :loading="loading" @click="refreshList">重试</ElButton>
    </div>

    <!-- 首次加载骨架 -->
    <div v-if="loading && bots.length === 0" class="panel__skeleton" aria-hidden="true">
      <div v-for="index in 4" :key="index" class="panel__skeleton-row">
        <span class="im-skel panel__skeleton-cell panel__skeleton-cell--name" />
        <span class="im-skel panel__skeleton-cell panel__skeleton-cell--mode" />
        <span class="im-skel panel__skeleton-cell panel__skeleton-cell--url" />
        <span class="im-skel panel__skeleton-cell panel__skeleton-cell--time" />
        <span class="im-skel panel__skeleton-cell panel__skeleton-cell--action" />
      </div>
    </div>

    <!-- 加载失败且无数据 -->
    <div v-else-if="loadError !== '' && bots.length === 0" class="panel__state" role="alert">
      <span class="panel__state-icon panel__state-icon--danger">
        <AppIcon name="warning" :size="24" />
      </span>
      <p class="panel__state-title">加载失败</p>
      <p class="panel__state-text">{{ loadError }}</p>
      <ElButton :loading="loading" @click="refreshList">重试</ElButton>
    </div>

    <!-- 空态 -->
    <div v-else-if="bots.length === 0" class="panel__state">
      <span class="panel__state-icon">
        <AppIcon name="users" :size="24" />
      </span>
      <p class="panel__state-title">还没有机器人</p>
      <p class="panel__state-text">
        创建外部智能体机器人，通过 webhook 接入外部 AI 能力。
      </p>
      <ElButton type="primary" :disabled="busy" @click="openCreate">新建机器人</ElButton>
    </div>

    <!-- 列表：移动端横向滚动，不撑破页面 -->
    <div v-else class="panel__table-wrap">
      <table class="panel__table">
        <thead>
          <tr>
            <th scope="col">名称</th>
            <th scope="col">模式</th>
            <th scope="col">Webhook URL</th>
            <th scope="col">绑定应用</th>
            <th scope="col">状态</th>
            <th scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="bot in bots" :key="bot.id">
            <td>
              <span class="cell-name im-break">{{ bot.name }}</span>
            </td>
            <td class="cell-nowrap">
              <span :class="{ 'cell-muted': bot.mode === 'builtin' }">{{ modeText(bot.mode) }}</span>
            </td>
            <td>
              <span
                v-if="bot.webhookUrl"
                class="cell-url im-truncate"
                :title="bot.webhookUrl"
              >
                {{ bot.webhookUrl }}
              </span>
              <span v-else class="cell-muted">—</span>
              <span v-if="bot.mode === 'external'" class="cell-sub">
                {{ hasWebhookSecret(bot) ? 'Secret 已设置' : 'Secret 未设置' }}
              </span>
            </td>
            <td>
              <span
                class="cell-app im-truncate"
                :class="{ 'cell-muted': bot.appId === null }"
                :title="bot.appId ?? '未绑定应用'"
              >
                {{ boundAppText(bot.appId) }}
              </span>
            </td>
            <td>
              <ElTag :type="bot.enabled ? 'success' : 'info'" size="small" effect="light">
                {{ bot.enabled ? '启用' : '停用' }}
              </ElTag>
            </td>
            <td>
              <div class="cell-actions">
                <ElButton size="small" :disabled="busy" @click="openEdit(bot)">编辑</ElButton>
                <ElButton
                  size="small"
                  :loading="busyAction === `toggle:${bot.id}`"
                  :disabled="busy"
                  @click="toggleBot(bot)"
                >
                  {{ bot.enabled ? '停用' : '启用' }}
                </ElButton>
                <ElButton
                  size="small"
                  type="danger"
                  plain
                  :loading="busyAction === `delete:${bot.id}`"
                  :disabled="busy"
                  @click="deleteBot(bot)"
                >
                  删除
                </ElButton>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- 新建机器人 -->
    <AdminDialog
      v-if="createOpen"
      title="新建机器人"
      :closable="!creating"
      max-width="520px"
      @close="closeCreate"
    >
      <div class="field">
        <label class="field__label" for="admin-bot-create-name">名称</label>
        <ElInput
          id="admin-bot-create-name"
          v-model="createName"
          :maxlength="BOT_NAME_MAX"
          show-word-limit
          placeholder="例如：工单助手"
          :disabled="creating"
        />
        <p class="field__hint">名称 1–{{ BOT_NAME_MAX }} 字。</p>
      </div>

      <div class="field">
        <span class="field__label">模式</span>
        <p class="field__static">外部智能体</p>
        <p class="field__hint">内置机器人已下线，新建仅支持外部智能体（mode=external）。</p>
      </div>

      <div class="field">
        <label class="field__label" for="admin-bot-create-url">Webhook URL</label>
        <ElInput
          id="admin-bot-create-url"
          v-model="createWebhookUrl"
          :maxlength="WEBHOOK_URL_MAX"
          placeholder="https://example.com/webhook"
          :disabled="creating"
        />
        <p class="field__hint">
          必填，仅支持 http:// 或 https:// 地址；域名需在服务端白名单内，否则会被拒绝。
        </p>
      </div>

      <div class="field">
        <label class="field__label" for="admin-bot-create-secret">Webhook Secret（可选）</label>
        <ElInput
          id="admin-bot-create-secret"
          v-model="createWebhookSecret"
          type="password"
          show-password
          :maxlength="WEBHOOK_SECRET_MAX"
          placeholder="留空表示不设置"
          :disabled="creating"
        />
        <p class="field__hint">用于校验 webhook 回调签名，最多 {{ WEBHOOK_SECRET_MAX }} 字。</p>
      </div>

      <div class="field">
        <label class="field__label" for="admin-bot-create-app">绑定应用</label>
        <select
          id="admin-bot-create-app"
          v-model="createAppId"
          class="field__select"
          :disabled="creating"
        >
          <option value="">不绑定（自动创建新应用）</option>
          <option v-for="option in createAppOptions" :key="option.id" :value="option.id">
            {{ option.label }}
          </option>
        </select>
        <p class="field__hint">
          不绑定时会自动创建同名应用，并在创建成功后展示一次性 App Key。
        </p>
      </div>

      <div v-if="createError !== ''" class="dialog-banner" role="alert">
        <AppIcon name="warning" :size="15" />
        <span class="dialog-banner__text">{{ createError }}</span>
      </div>

      <template #footer>
        <ElButton :disabled="creating" @click="closeCreate">取消</ElButton>
        <ElButton type="primary" :loading="creating" :disabled="creating" @click="submitCreate">
          创建机器人
        </ElButton>
      </template>
    </AdminDialog>

    <!-- 编辑机器人 -->
    <AdminDialog
      v-if="editOpen"
      title="编辑机器人"
      :closable="!editSaving"
      max-width="520px"
      @close="closeEdit"
    >
      <div class="field">
        <label class="field__label" for="admin-bot-edit-name">名称</label>
        <ElInput
          id="admin-bot-edit-name"
          v-model="editName"
          :maxlength="BOT_NAME_MAX"
          show-word-limit
          :disabled="editSaving"
        />
        <p class="field__hint">名称 1–{{ BOT_NAME_MAX }} 字。</p>
      </div>

      <div class="field">
        <span class="field__label">模式</span>
        <p class="field__static">{{ editIsExternal ? '外部智能体' : '内置（已下线）' }}</p>
        <p v-if="!editIsExternal" class="field__hint">
          内置机器人已下线，仅可修改名称、绑定应用与启用状态。
        </p>
      </div>

      <div class="field">
        <label class="field__label" for="admin-bot-edit-url">Webhook URL</label>
        <ElInput
          id="admin-bot-edit-url"
          v-model="editWebhookUrl"
          :maxlength="WEBHOOK_URL_MAX"
          placeholder="https://example.com/webhook"
          :disabled="editSaving || !editIsExternal"
        />
        <p class="field__hint">仅支持 http:// 或 https:// 地址，且需在服务端白名单内。</p>
      </div>

      <div class="field">
        <label class="field__label" for="admin-bot-edit-secret">
          Webhook Secret
          <span class="field__status">{{ editHasStoredSecret ? '当前：已设置' : '当前：未设置' }}</span>
        </label>
        <ElInput
          id="admin-bot-edit-secret"
          v-model="editWebhookSecret"
          type="password"
          show-password
          :maxlength="WEBHOOK_SECRET_MAX"
          :placeholder="editClearSecret ? '保存后将清除 Secret' : '留空表示不修改'"
          :disabled="editSaving || !editIsExternal || editClearSecret"
        />
        <label
          class="field__check"
          :class="{ 'is-disabled': !editHasStoredSecret || !editIsExternal || editSaving }"
        >
          <input
            v-model="editClearSecret"
            type="checkbox"
            :disabled="!editHasStoredSecret || !editIsExternal || editSaving"
          />
          <span>清除已设置的 webhookSecret（提交 null）</span>
        </label>
        <p class="field__hint">
          {{
            editClearSecret
              ? '保存后将清除 webhookSecret。'
              : '留空表示不修改；输入新值将覆盖原 Secret，最多 ' + WEBHOOK_SECRET_MAX + ' 字。'
          }}
        </p>
      </div>

      <div class="field">
        <label class="field__label" for="admin-bot-edit-app">绑定应用</label>
        <select
          id="admin-bot-edit-app"
          v-model="editAppId"
          class="field__select"
          :disabled="editSaving"
        >
          <option value="">不绑定应用（清除绑定）</option>
          <option v-for="option in editAppOptions" :key="option.id" :value="option.id">
            {{ option.label }}
          </option>
        </select>
        <p class="field__hint">下拉仅列出启用应用；可清除绑定（提交 null）。</p>
      </div>

      <div class="field__row">
        <div class="field__row-text">
          <span class="field__label">启用</span>
          <p class="field__hint">停用后机器人不再响应消息。</p>
        </div>
        <ElSwitch v-model="editEnabled" :disabled="editSaving" aria-label="启用机器人" />
      </div>

      <div v-if="editError !== ''" class="dialog-banner" role="alert">
        <AppIcon name="warning" :size="15" />
        <span class="dialog-banner__text">{{ editError }}</span>
      </div>

      <template #footer>
        <ElButton :disabled="editSaving" @click="closeEdit">取消</ElButton>
        <ElButton
          type="primary"
          :loading="editSaving"
          :disabled="editSaving || !editHasChanges"
          @click="submitEdit"
        >
          保存
        </ElButton>
      </template>
    </AdminDialog>

    <!-- 一次性 App Key 展示：关闭即清空状态 -->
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
  width: 18%;
}

.panel__skeleton-cell--mode {
  width: 12%;
}

.panel__skeleton-cell--url {
  width: 24%;
}

.panel__skeleton-cell--time {
  width: 10%;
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
  min-width: 940px;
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
  max-width: 180px;
  color: var(--im-text);
  font-weight: var(--im-weight-medium);
}

.cell-nowrap {
  white-space: nowrap;
}

.cell-muted {
  color: var(--im-text-quaternary);
}

.cell-url {
  display: block;
  max-width: 240px;
  color: var(--im-text-secondary);
}

.cell-sub {
  display: block;
  margin-top: 2px;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  line-height: 17px;
  white-space: nowrap;
}

.cell-app {
  display: inline-block;
  max-width: 180px;
  color: var(--im-text-secondary);
  vertical-align: middle;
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
  min-width: 0;
  flex-direction: column;
  gap: 6px;
}

.field__label {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-medium);
  line-height: 18px;
}

.field__status {
  padding: 0 6px;
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-subtle);
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-regular);
  line-height: 18px;
}

.field__static {
  color: var(--im-text);
  font-size: var(--im-font-14);
  line-height: 20px;
}

.field__hint {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  line-height: 18px;
  overflow-wrap: anywhere;
}

.field__select {
  width: 100%;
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

.field__select:hover {
  border-color: var(--im-gray-300);
}

.field__select:focus {
  border-color: var(--im-accent);
  background: var(--im-bg-surface);
}

.field__select:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.field__check {
  display: inline-flex;
  min-height: 32px;
  align-items: center;
  gap: 6px;
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  line-height: 19px;
  cursor: pointer;
}

.field__check input {
  width: 15px;
  height: 15px;
  flex: none;
  margin: 0;
  accent-color: var(--im-accent);
}

.field__check.is-disabled {
  color: var(--im-text-quaternary);
  cursor: not-allowed;
}

.field__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-5);
  padding: 10px 12px;
  border: 1px solid var(--im-border-weak);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-subtle);
}

.field__row-text {
  min-width: 0;
  flex: 1;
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

  .field__select,
  .field__check {
    min-height: 44px;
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

  .field__select,
  .field__check {
    min-height: 44px;
  }

  .field__select {
    font-size: 16px;
  }
}
</style>
