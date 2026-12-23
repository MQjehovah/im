<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElButton, ElRadioButton, ElRadioGroup, ElSwitch } from 'element-plus'
import AppIcon from '../components/AppIcon.vue'
import PresenceDot from '../components/PresenceDot.vue'
import {
  desktopNotificationPermission,
  notifyDesktop,
  requestDesktopNotificationPermission,
  type DesktopPermission
} from '../lib/desktop.ts'
import type { NotificationSettingsPatch } from '../lib/notificationPrefs.ts'
import {
  PRESENCE_OPTIONS,
  expiryToTtlSeconds,
  presenceSummary,
  presenceSummaryTitle,
  type PresenceExpiry,
  type PresenceStatus
} from '../lib/presence.ts'
import { playMessageSound } from '../lib/sound.ts'
import { useChatStore } from '../stores/chat.ts'
import { usePresenceStore } from '../stores/presence.ts'
import { useSessionStore } from '../stores/session.ts'

/**
 * 设置页：桌面 rail 与手机「我的」共用。
 * 通知与免打扰开关直接绑定 store 的 `notificationSettings`（`:model-value` + `@change`），
 * 不另建本地副本，保存失败时由 store 回滚，界面随之恢复服务端值。
 * 个人状态使用本地表单草稿：仅在用户未改动（dirty=false）或保存成功后随 store 回填。
 */
const emit = defineEmits<{ back: [] }>()

type BooleanSettingKey =
  | 'desktopEnabled'
  | 'soundEnabled'
  | 'previewEnabled'
  | 'dndEnabled'
  | 'dndAllowMentions'

/** 与服务端一致的 HH:mm（00:00–23:59）校验，input type="time" 清空时为空串 */
const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/

const chat = useChatStore()
const settings = computed(() => chat.notificationSettings)

/** 进行中的保存数：挡住重复提交；整页控件短暂禁用，避免并发 PATCH 互相覆盖 */
const pending = ref(0)
const saving = computed(() => pending.value > 0)

/** 最近一次保存失败的提示；就近显示，不依赖聊天页的全局错误横幅 */
const saveError = ref('')
const lastPatch = ref<NotificationSettingsPatch | null>(null)

const permission = ref<DesktopPermission>(desktopNotificationPermission())
const permissionBusy = ref(false)

const permissionText = computed(() => {
  switch (permission.value) {
    case 'granted':
      return '已授权'
    case 'default':
      return '未授权'
    case 'denied':
      return '已拒绝'
    case 'desktop':
      return '桌面端原生通知'
    default:
      return '当前环境不支持'
  }
})

/** 只有已授权或 Electron 原生通知才能实际弹出通知 */
const permissionUsable = computed(
  () => permission.value === 'granted' || permission.value === 'desktop'
)

const testHint = ref('')
const testHintOk = ref(false)

function refreshPermission(): void {
  permission.value = desktopNotificationPermission()
}

async function requestPermission(): Promise<void> {
  if (permissionBusy.value) return
  permissionBusy.value = true
  testHint.value = ''
  try {
    permission.value = await requestDesktopNotificationPermission()
  } finally {
    permissionBusy.value = false
  }
}

/**
 * 保存一项或多项设置：store 负责乐观更新、失败回滚与全局错误记录。
 * 返回是否成功；失败时页面显示就近错误条，可重试或关闭。
 */
async function save(patch: NotificationSettingsPatch): Promise<boolean> {
  if (saving.value) return false
  pending.value += 1
  saveError.value = ''
  testHint.value = ''
  lastPatch.value = patch
  const before = chat.error
  try {
    const ok = await chat.updateNotificationSettings(patch)
    if (!ok) {
      saveError.value =
        chat.error !== '' && chat.error !== before
          ? chat.error
          : '保存通知设置失败，请稍后重试'
    }
    return ok
  } finally {
    pending.value -= 1
  }
}

async function retrySave(): Promise<void> {
  if (lastPatch.value === null) return
  await save(lastPatch.value)
}

function dismissError(): void {
  saveError.value = ''
}

/** 拨动开关：只提交变化的那一项 */
function onBooleanChange(key: BooleanSettingKey, value: boolean | string | number): void {
  const next = value === true
  if (key === 'desktopEnabled') {
    void save({ desktopEnabled: next })
    return
  }
  const patch: NotificationSettingsPatch = {}
  patch[key] = next
  void save(patch)
}

/** 提醒范围：'all' → mentionOnly=false，'mention' → mentionOnly=true */
function onScopeChange(value: string | number | boolean | undefined): void {
  void save({ mentionOnly: value === 'mention' })
}

/** 时间输入变化：非法/清空不回写服务端，恢复为 store 当前值 */
function onTimeChange(key: 'dndStart' | 'dndEnd', event: Event): void {
  const input = event.target as HTMLInputElement
  const value = input.value
  if (!TIME_PATTERN.test(value)) {
    input.value = settings.value[key]
    return
  }
  if (value === settings.value[key]) return
  const patch: NotificationSettingsPatch =
    key === 'dndStart' ? { dndStart: value } : { dndEnd: value }
  void save(patch)
}

/** 发送测试通知：桌面通知关闭或权限不可用时只提示、不调用 */
function sendTest(): void {
  testHint.value = ''
  testHintOk.value = false
  refreshPermission()
  if (!settings.value.desktopEnabled) {
    testHint.value = '桌面通知已关闭，请先开启「桌面通知」后再发送测试通知。'
    return
  }
  if (!permissionUsable.value) {
    if (permission.value === 'default') {
      testHint.value = '尚未开启通知权限，请先点击「开启通知权限」完成授权。'
    } else if (permission.value === 'denied') {
      testHint.value = '通知权限已被拒绝，请在浏览器或系统设置中允许通知后再试。'
    } else {
      testHint.value = '当前环境不支持桌面通知，无法发送测试通知。'
    }
    return
  }
  notifyDesktop({ title: 'Rosiwit Talk', body: '这是一条测试通知' })
  playMessageSound()
  testHint.value = '已发送测试通知，并播放了提示音。'
  testHintOk.value = true
}

/** 用户可能在浏览器/系统设置里改了权限，切回页面时刷新状态 */
function onWindowFocus(): void {
  refreshPermission()
}

/* ==========================================================================
   个人状态：手工状态 + 自定义表情/文字 + 有效期
   ========================================================================== */

/** 表单可选的手工状态（不含 offline） */
type ManualPresenceStatus = Exclude<PresenceStatus, 'offline'>

const EXPIRY_OPTIONS: ReadonlyArray<{ value: PresenceExpiry; label: string }> = [
  { value: 'never', label: '不过期' },
  { value: '1h', label: '1 小时' },
  { value: '4h', label: '4 小时' },
  { value: '8h', label: '8 小时' },
  { value: 'today', label: '今天' },
  { value: '7d', label: '7 天' },
  { value: 'clear', label: '清除自定义状态' }
]

const PRESENCE_SAVE_FALLBACK_ERROR = '保存个人状态失败，请稍后重试'

const session = useSessionStore()
const presence = usePresenceStore()

const selfId = computed(() => session.user?.id ?? '')
/** 本人当前状态：未缓存/无 WS 连接时由 store 兜底为 offline，不伪造在线 */
const selfEntry = computed(() => presence.entryOf(selfId.value))

const formStatus = ref<ManualPresenceStatus>('online')
const formCustomEmoji = ref('')
const formCustomStatus = ref('')
const formExpiry = ref<PresenceExpiry>('never')
/** 用户是否改过表单：未改动时随 store 更新回填，避免轮询/WS 覆盖正在编辑的内容 */
const formDirty = ref(false)
const presenceSaving = ref(false)
/** 最近一次保存成功的提示（失败走独立的 presenceError） */
const presenceHint = ref('')
const presenceError = ref('')

/** 选择「清除自定义状态」时禁用自定义输入，并提示清除范围 */
const clearingCustom = computed(() => formExpiry.value === 'clear')

/**
 * 用当前本人状态回填表单：
 * status 为 offline 只说明当前没有 WS 连接，表单状态回退到「在线」但不把 offline 写回服务端；
 * 离线时仍可能有上次保存的自定义文字/表情，有则一并回填。
 */
function syncFormFromEntry(): void {
  const entry = selfEntry.value
  formStatus.value = entry.status === 'offline' ? 'online' : entry.status
  formCustomEmoji.value = entry.customEmoji ?? ''
  formCustomStatus.value = entry.customStatus ?? ''
  formExpiry.value = 'never'
}

/** 任意表单改动后标记为脏，避免后续状态更新覆盖；同时收起上一次「状态已更新」提示 */
function markFormDirty(): void {
  formDirty.value = true
  if (presenceHint.value !== '') presenceHint.value = ''
}

/** 状态单选：只接受 PRESENCE_OPTIONS 中的手工状态 */
function onPresenceStatusChange(value: string | number | boolean | undefined): void {
  const option = PRESENCE_OPTIONS.find((item) => item.value === value)
  if (option === undefined) return
  formStatus.value = option.value
  markFormDirty()
}

/** 有效期下拉：只接受预定义选项，避免脏值传给 expiryToTtlSeconds */
function onExpiryChange(event: Event): void {
  const value = (event.target as HTMLSelectElement).value
  const option = EXPIRY_OPTIONS.find((item) => item.value === value)
  if (option === undefined) return
  formExpiry.value = option.value
  markFormDirty()
}

/** 保存本人状态：清除自定义只清文字/表情，保留当前手工状态选择 */
async function savePresence(): Promise<void> {
  if (presenceSaving.value) return
  presenceSaving.value = true
  presenceHint.value = ''
  presenceError.value = ''
  const expiry = formExpiry.value
  const payload =
    expiry === 'clear'
      ? {
          status: formStatus.value,
          customStatus: null,
          customEmoji: null,
          ttlSeconds: null
        }
      : {
          status: formStatus.value,
          customStatus: formCustomStatus.value.trim() === '' ? null : formCustomStatus.value.trim(),
          customEmoji: formCustomEmoji.value.trim() === '' ? null : formCustomEmoji.value.trim(),
          ttlSeconds: expiryToTtlSeconds(expiry, new Date())
        }
  try {
    const ok = await presence.updatePresence(payload)
    if (!ok) {
      // 失败时保留表单内容，方便用户修改或重试
      presenceError.value = presence.lastError || PRESENCE_SAVE_FALLBACK_ERROR
      return
    }
    // 保存成功后清除脏标记并同步为当前 entry（有效期回到默认「不过期」）
    formDirty.value = false
    syncFormFromEntry()
    presenceHint.value = '状态已更新'
  } finally {
    presenceSaving.value = false
  }
}

// 订阅并拉取本人状态：loadPresence 会登记 watchedIds（后续轮询/重连可覆盖）并只请求本人一次，
// 不触发其他已订阅用户（会话成员、通讯录全员）的批量刷新。账号切换时重置表单草稿与提示。
watch(
  selfId,
  (id) => {
    formDirty.value = false
    presenceHint.value = ''
    presenceError.value = ''
    syncFormFromEntry()
    if (id === '') return
    void presence.loadPresence([id])
  },
  { immediate: true }
)

// 当前状态变化（首次拉取、WS、轮询、保存后）：仅当用户未改动表单时回填
watch(selfEntry, () => {
  if (!formDirty.value) syncFormFromEntry()
})

onMounted(() => {
  void chat.loadNotificationSettings()
  refreshPermission()
  window.addEventListener('focus', onWindowFocus)
})

onBeforeUnmount(() => {
  window.removeEventListener('focus', onWindowFocus)
})
</script>

<template>
  <main class="settings">
    <header class="settings__head">
      <button
        type="button"
        class="settings__back"
        aria-label="返回"
        title="返回"
        @click="emit('back')"
      >
        <AppIcon name="chevron-left" :size="20" />
      </button>
      <h1 class="settings__title">设置</h1>
    </header>

    <div class="settings__body im-scroll">
      <div class="settings__inner">
        <div v-if="saveError !== ''" class="settings__error" role="alert">
          <AppIcon name="warning" :size="16" />
          <p class="settings__error-text">{{ saveError }}</p>
          <div class="settings__error-actions">
            <button type="button" class="settings__error-btn" :disabled="saving" @click="retrySave">
              重试
            </button>
            <button type="button" class="settings__error-btn" @click="dismissError">关闭</button>
          </div>
        </div>

        <section class="settings-card" aria-labelledby="settings-notify-title">
          <h2 id="settings-notify-title" class="settings-card__title">通知</h2>

          <div class="settings-row">
            <div class="settings-row__text">
              <p class="settings-row__label">桌面通知</p>
              <p class="settings-row__desc">权限状态：{{ permissionText }}</p>
              <ElButton
                v-if="permission === 'default'"
                class="settings-row__action"
                size="small"
                :loading="permissionBusy"
                @click="requestPermission"
              >
                开启通知权限
              </ElButton>
            </div>
            <ElSwitch
              class="settings-row__switch"
              :model-value="settings.desktopEnabled"
              :disabled="saving"
              aria-label="桌面通知"
              @change="onBooleanChange('desktopEnabled', $event)"
            />
          </div>

          <div class="settings-row">
            <div class="settings-row__text">
              <p class="settings-row__label">消息提示音</p>
              <p class="settings-row__desc">收到需要提醒的新消息时播放提示音</p>
            </div>
            <ElSwitch
              class="settings-row__switch"
              :model-value="settings.soundEnabled"
              :disabled="saving"
              aria-label="消息提示音"
              @change="onBooleanChange('soundEnabled', $event)"
            />
          </div>

          <div class="settings-row settings-row--stack">
            <div class="settings-row__text">
              <p class="settings-row__label">提醒范围</p>
              <p class="settings-row__desc">群聊中哪些消息提醒你；单聊始终提醒</p>
            </div>
            <ElRadioGroup
              class="settings-scope"
              :model-value="settings.mentionOnly ? 'mention' : 'all'"
              :disabled="saving"
              aria-label="提醒范围"
              @change="onScopeChange"
            >
              <ElRadioButton value="all">全部新消息</ElRadioButton>
              <ElRadioButton value="mention">仅 @ 我与单聊</ElRadioButton>
            </ElRadioGroup>
          </div>

          <div class="settings-row">
            <div class="settings-row__text">
              <p class="settings-row__label">通知显示消息预览</p>
              <p class="settings-row__desc">
                {{
                  settings.previewEnabled
                    ? '通知中显示发送人与消息内容'
                    : '通知中只显示『你收到一条新消息』'
                }}
              </p>
            </div>
            <ElSwitch
              class="settings-row__switch"
              :model-value="settings.previewEnabled"
              :disabled="saving"
              aria-label="通知显示消息预览"
              @change="onBooleanChange('previewEnabled', $event)"
            />
          </div>
        </section>

        <section class="settings-card" aria-labelledby="settings-dnd-title">
          <h2 id="settings-dnd-title" class="settings-card__title">免打扰</h2>

          <div class="settings-row">
            <div class="settings-row__text">
              <p class="settings-row__label">免打扰时段</p>
              <p class="settings-row__desc">开启后，设定时段内不弹通知也不响铃</p>
            </div>
            <ElSwitch
              class="settings-row__switch"
              :model-value="settings.dndEnabled"
              :disabled="saving"
              aria-label="免打扰时段"
              @change="onBooleanChange('dndEnabled', $event)"
            />
          </div>

          <div class="settings-row settings-row--stack">
            <div class="settings-times">
              <label class="settings-time">
                <span class="settings-time__label">开始时间</span>
                <input
                  class="settings-time__input im-num"
                  type="time"
                  :value="settings.dndStart"
                  :disabled="saving"
                  aria-label="免打扰开始时间"
                  @change="onTimeChange('dndStart', $event)"
                />
              </label>
              <label class="settings-time">
                <span class="settings-time__label">结束时间</span>
                <input
                  class="settings-time__input im-num"
                  type="time"
                  :value="settings.dndEnd"
                  :disabled="saving"
                  aria-label="免打扰结束时间"
                  @change="onTimeChange('dndEnd', $event)"
                />
              </label>
            </div>
            <p class="settings-card__hint">
              支持跨零点，例如 22:00 至次日 08:00；开始与结束相同表示不生效。
            </p>
          </div>

          <div class="settings-row">
            <div class="settings-row__text">
              <p class="settings-row__label">免打扰期间 @ 我仍提醒</p>
              <p class="settings-row__desc">关闭后，免打扰时段内被 @ 也不提醒</p>
            </div>
            <ElSwitch
              class="settings-row__switch"
              :model-value="settings.dndAllowMentions"
              :disabled="saving"
              aria-label="免打扰期间 @ 我仍提醒"
              @change="onBooleanChange('dndAllowMentions', $event)"
            />
          </div>
        </section>

        <section class="settings-card" aria-labelledby="settings-presence-title">
          <h2 id="settings-presence-title" class="settings-card__title">个人状态</h2>

          <div class="settings-row settings-row--stack">
            <div class="settings-presence__preview" :title="presenceSummaryTitle(selfEntry)">
              <PresenceDot :status="selfEntry.status" :size="10" class="settings-presence__dot" />
              <span class="settings-presence__summary">{{ presenceSummary(selfEntry) }}</span>
            </div>
            <p class="settings-card__hint">
              在线状态根据客户端连接自动判断；忙碌/离开/勿扰为手动设置
            </p>
          </div>

          <div class="settings-row settings-row--stack">
            <p id="settings-presence-status-label" class="settings-field__label">状态</p>
            <ElRadioGroup
              class="settings-scope settings-presence__status"
              :model-value="formStatus"
              :disabled="presenceSaving"
              aria-labelledby="settings-presence-status-label"
              @change="onPresenceStatusChange"
            >
              <ElRadioButton
                v-for="option in PRESENCE_OPTIONS"
                :key="option.value"
                :value="option.value"
              >
                {{ option.label }}
              </ElRadioButton>
            </ElRadioGroup>
          </div>

          <div class="settings-row settings-row--stack">
            <label class="settings-field">
              <span class="settings-field__label">自定义表情</span>
              <input
                v-model="formCustomEmoji"
                class="settings-input"
                type="text"
                maxlength="16"
                placeholder="可选，如 📅"
                :disabled="presenceSaving || clearingCustom"
                @input="markFormDirty"
              />
            </label>

            <label class="settings-field">
              <span class="settings-field__head">
                <span class="settings-field__label">自定义状态文字</span>
                <span class="settings-field__count im-num">{{ formCustomStatus.length }} / 60</span>
              </span>
              <input
                v-model="formCustomStatus"
                class="settings-input"
                type="text"
                maxlength="60"
                placeholder="如：在开会 / 出差中"
                :disabled="presenceSaving || clearingCustom"
                @input="markFormDirty"
              />
            </label>

            <label class="settings-field">
              <span class="settings-field__label">有效期</span>
              <select
                class="settings-input settings-presence__select"
                :value="formExpiry"
                :disabled="presenceSaving"
                @change="onExpiryChange"
              >
                <option v-for="option in EXPIRY_OPTIONS" :key="option.value" :value="option.value">
                  {{ option.label }}
                </option>
              </select>
            </label>

            <p v-if="clearingCustom" class="settings-card__hint">
              保存后将清除自定义文字与表情，保留手动状态选择
            </p>
          </div>

          <div class="settings-row settings-row--stack">
            <ElButton
              class="settings-presence__save"
              type="primary"
              :loading="presenceSaving"
              :disabled="presenceSaving"
              @click="savePresence"
            >
              保存状态
            </ElButton>
            <p
              v-if="presenceError !== ''"
              class="settings-presence__feedback is-error"
              role="alert"
            >
              {{ presenceError }}
            </p>
            <p v-else-if="presenceHint !== ''" class="settings-presence__feedback is-ok" role="status">
              {{ presenceHint }}
            </p>
          </div>
        </section>

        <section class="settings-card" aria-labelledby="settings-test-title">
          <h2 id="settings-test-title" class="settings-card__title">测试</h2>
          <p class="settings-card__hint">
            发送一条桌面测试通知并播放提示音，用来确认当前设备和权限是否正常。
          </p>
          <ElButton
            class="settings-test__btn"
            type="primary"
            :disabled="saving"
            @click="sendTest"
          >
            发送测试通知
          </ElButton>
          <p
            v-if="testHint !== ''"
            class="settings-test__hint"
            :class="{ 'is-ok': testHintOk }"
            role="status"
          >
            {{ testHint }}
          </p>
        </section>
      </div>
    </div>
  </main>
</template>

<style scoped>
.settings {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  background: var(--im-bg-app);
}

.settings__head {
  display: flex;
  height: var(--im-header-height);
  flex: none;
  align-items: center;
  gap: 4px;
  padding: 0 16px 0 6px;
  border-bottom: 1px solid var(--im-border-weak);
  background: var(--im-bg-surface);
}

.settings__back {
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

.settings__back:hover {
  background: var(--im-bg-hover);
  color: var(--im-text);
}

.settings__back:active {
  background: var(--im-gray-100);
}

.settings__title {
  color: var(--im-text);
  font-size: var(--im-font-16);
  font-weight: var(--im-weight-semibold);
  line-height: var(--im-leading-16);
}

.settings__body {
  min-height: 0;
  flex: 1;
  padding: 16px;
}

.settings__inner {
  display: flex;
  width: 100%;
  max-width: 680px;
  flex-direction: column;
  gap: 12px;
  margin: 0 auto;
  padding-bottom: 24px;
}

.settings__error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--im-danger-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-danger-soft);
  color: var(--im-danger);
  font-size: var(--im-font-13);
  line-height: var(--im-leading-13);
}

.settings__error-text {
  min-width: 140px;
  flex: 1;
  overflow-wrap: anywhere;
}

.settings__error-actions {
  display: flex;
  flex: none;
  gap: 6px;
}

.settings__error-btn {
  display: inline-flex;
  min-width: 44px;
  min-height: 36px;
  align-items: center;
  justify-content: center;
  padding: 0 10px;
  border: 1px solid var(--im-danger-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  color: var(--im-danger);
  font-size: var(--im-font-12);
  cursor: pointer;
}

.settings__error-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.settings-card {
  padding: 16px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
  box-shadow: var(--im-shadow-xs);
}

.settings-card__title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
  line-height: 20px;
}

.settings-card__hint {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.settings-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-5);
  padding: 12px 0;
  border-top: 1px solid var(--im-border-weak);
}

.settings-card__title + .settings-row {
  margin-top: 4px;
  border-top: 0;
}

.settings-card__title + .settings-row--stack {
  padding-top: 8px;
}

.settings-row--stack {
  flex-direction: column;
  align-items: stretch;
  gap: 10px;
}

.settings-row__text {
  min-width: 0;
  flex: 1;
}

.settings-row__label {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-medium);
  line-height: 20px;
}

.settings-row__desc {
  margin-top: 2px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  line-height: 19px;
}

.settings-row__action {
  min-height: 36px;
  margin-top: 8px;
}

.settings-row__switch {
  flex: none;
}

.settings-scope {
  display: flex;
  width: 100%;
}

.settings-scope :deep(.el-radio-button) {
  flex: 1;
}

.settings-scope :deep(.el-radio-button__inner) {
  display: inline-flex;
  width: 100%;
  min-height: 44px;
  align-items: center;
  justify-content: center;
  padding: 0 10px;
  font-size: var(--im-font-13);
}

.settings-times {
  display: flex;
  gap: 12px;
}

.settings-time {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 6px;
}

.settings-time__label {
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  line-height: 18px;
}

.settings-time__input {
  width: 100%;
  height: 44px;
  padding: 0 12px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-family: inherit;
  transition: border-color var(--im-duration) var(--im-ease);
}

.settings-time__input:hover {
  border-color: var(--im-accent-border);
}

.settings-time__input:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.settings-presence__preview {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 8px;
}

.settings-presence__dot {
  --presence-ring: var(--im-bg-surface);
}

.settings-presence__summary {
  min-width: 0;
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-medium);
  line-height: 20px;
  overflow-wrap: anywhere;
}

.settings-presence__status :deep(.el-radio-button__inner) {
  padding: 0 6px;
}

.settings-field {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 6px;
}

.settings-field__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.settings-field__label {
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  line-height: 18px;
}

.settings-field__count {
  flex: none;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.settings-input {
  width: 100%;
  min-width: 0;
  height: 44px;
  padding: 0 12px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-family: inherit;
  transition: border-color var(--im-duration) var(--im-ease);
}

.settings-input::placeholder {
  color: var(--im-text-quaternary);
}

.settings-input:hover:not(:disabled) {
  border-color: var(--im-accent-border);
}

.settings-input:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.settings-presence__select {
  cursor: pointer;
}

.settings-presence__save {
  width: 100%;
  min-height: 44px;
  font-size: var(--im-font-14);
}

.settings-presence__feedback {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  line-height: 19px;
  overflow-wrap: anywhere;
}

.settings-presence__feedback.is-ok {
  color: var(--im-success);
}

.settings-presence__feedback.is-error {
  color: var(--im-danger);
}

.settings-test__btn {
  width: 100%;
  min-height: 44px;
  margin-top: 12px;
  font-size: var(--im-font-14);
}

.settings-test__hint {
  margin-top: 10px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  line-height: 19px;
  overflow-wrap: anywhere;
}

.settings-test__hint.is-ok {
  color: var(--im-success);
}

/* 手机：收紧外边距，保证开关、输入框与按钮的可点区域至少 44px */
@media (max-width: 767px) {
  .settings__body {
    padding: 12px;
  }

  .settings__inner {
    max-width: none;
    gap: 10px;
    padding-bottom: 16px;
  }

  .settings-card {
    padding: 14px;
  }

  .settings-row {
    min-height: 56px;
  }

  .settings-row__switch :deep(.el-switch) {
    height: 44px;
  }

  /* 放大开关的透明命中区，视觉尺寸不变 */
  .settings-row__switch :deep(.el-switch__core)::before {
    content: "";
    position: absolute;
    inset: -12px -6px;
  }

  .settings-row__action {
    min-height: 44px;
  }

  .settings-time__input {
    padding: 0 10px;
  }

  .settings-input {
    padding: 0 10px;
    /* 移动端输入框 16px，避免 iOS Safari 聚焦时自动放大页面 */
    font-size: 16px;
  }

  .settings__error-btn {
    min-height: 44px;
  }
}
</style>
