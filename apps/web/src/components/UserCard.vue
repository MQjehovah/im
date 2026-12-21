<script setup lang="ts">
import { computed, watch } from 'vue'
import { ElButton, ElTag } from 'element-plus'
import AppIcon from './AppIcon.vue'
import PresenceDot from './PresenceDot.vue'
import { displaySsoSub, UNASSIGNED_DEPT_LABEL, type UserSummary } from '../lib/filter.ts'
import { presenceSummary, presenceSummaryTitle, type PresenceEntry } from '../lib/presence.ts'
import { usePresenceStore } from '../stores/presence.ts'

/**
 * 成员名片（右栏）。
 * `user` 为 null 时是未选中的引导态。
 */
const props = defineProps<{
  user: UserSummary | null
  /** 「发消息」请求进行中：按钮进 loading 并挡住连点 */
  starting?: boolean
  /** 建会话失败的提示，就近显示在按钮下方 */
  errorText?: string
}>()

const emit = defineEmits<{ message: [user: UserSummary] }>()

const presence = usePresenceStore()

// 机器人不展示在线状态；切换名片时订阅当前真人用户，store 内部去重
watch(
  () => props.user?.id,
  () => {
    const user = props.user
    if (user === null || user.type === 'bot') return
    presence.watchUsers([user.id])
  },
  { immediate: true }
)

/** 当前名片用户的在线状态；未选中或机器人时为 null（模板据此隐藏状态点） */
const presenceEntry = computed<PresenceEntry | null>(() => {
  const user = props.user
  if (user === null || user.type === 'bot') return null
  return presence.entryOf(user.id)
})

/** 部门为空是常态（315/316），展示时不能留白 */
function deptLabel(dept: string): string {
  const trimmed = dept.trim()
  return trimmed === '' ? UNASSIGNED_DEPT_LABEL : trimmed
}

function requestMessage(): void {
  if (props.user !== null) {
    emit('message', props.user)
  }
}
</script>

<template>
  <div class="card">
    <!-- 未选中：引导，而不是一片空白 -->
    <div v-if="user === null" class="card__empty">
      <span class="card__empty-icon"><AppIcon name="user" :size="22" /></span>
      <p class="card__empty-title">选择左侧同事查看名片</p>
      <p class="card__empty-text">
        按姓名或工号搜索更快；名片上的「发消息」会直接打开与对方的会话。
      </p>
    </div>

    <div v-else class="card__body im-scroll">
      <div class="card__identity">
        <span class="card__avatar-wrap">
          <span class="card__avatar" aria-hidden="true">
            {{ user.name.trim().charAt(0) || '?' }}
          </span>
          <PresenceDot
            v-if="presenceEntry !== null"
            :status="presenceEntry.status"
            :size="12"
            class="card__presence"
          />
        </span>

        <div class="card__identity-text">
          <div class="card__name-row">
            <h2 class="card__name im-break">{{ user.name }}</h2>
            <ElTag v-if="user.type === 'bot'" class="card__tag card__tag--ai" size="small">AI</ElTag>
            <ElTag v-if="user.isAdmin" class="card__tag" size="small">管理员</ElTag>
          </div>
          <p class="card__sso im-num">{{ displaySsoSub(user.ssoSub) }}</p>
        </div>
      </div>

      <div class="card__actions">
        <ElButton
          type="primary"
          :loading="starting === true"
          :disabled="starting === true"
          @click="requestMessage"
        >
          发消息
        </ElButton>
        <p class="card__action-hint">将打开与 {{ user.name }} 的单聊窗口</p>
      </div>

      <p v-if="errorText !== undefined && errorText !== ''" class="card__error" role="alert">
        {{ errorText }}
      </p>

      <dl class="card__meta">
        <div class="card__meta-row">
          <dt>部门</dt>
          <dd class="im-break">{{ deptLabel(user.dept) }}</dd>
        </div>
        <div class="card__meta-row">
          <dt>状态</dt>
          <dd>
            <span class="card__status-line">
              <span
                class="card__status-dot"
                :class="{ 'is-off': user.status !== 'active' }"
                aria-hidden="true"
              />
              {{ user.status === 'active' ? '在职' : '已停用' }}
            </span>
            <!-- 真人：在职状态后补充在线状态；机器人不展示在线状态 -->
            <template v-if="presenceEntry !== null">
              <span class="card__meta-sep" aria-hidden="true">·</span>
              <span
                class="card__presence-summary"
                :title="presenceSummaryTitle(presenceEntry)"
              >
                <PresenceDot
                  :status="presenceEntry.status"
                  :size="8"
                  class="card__presence-inline"
                />
                <span class="card__presence-text im-truncate">
                  {{ presenceSummary(presenceEntry) }}
                </span>
              </span>
            </template>
            <span v-else class="card__bot-note">AI 机器人</span>
          </dd>
        </div>
      </dl>
    </div>
  </div>
</template>

<style scoped>
.card {
  height: 100%;
}

.card__body {
  height: auto;
  max-height: calc(100% - 40px);
  max-width: 520px;
  margin: 20px;
  padding: 28px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
  box-shadow: var(--im-shadow-sm);
}

.card__identity {
  display: flex;
  align-items: center;
  gap: 16px;
}

.card__avatar-wrap {
  position: relative;
  width: 64px;
  height: 64px;
  flex: none;
}

.card__avatar {
  display: grid;
  width: 64px;
  height: 64px;
  flex: none;
  place-items: center;
  border: 1px solid var(--im-accent-border);
  border-radius: 12px;
  background: var(--im-accent-soft);
  color: var(--im-accent);
  font-size: 22px;
  font-weight: var(--im-weight-semibold);
  user-select: none;
}

/* 在线状态点：名片头像右下角 */
.card__presence {
  position: absolute;
  right: -4px;
  bottom: -4px;
  --presence-ring: var(--im-bg-surface);
}

.card__identity-text {
  min-width: 0;
}

.card__name-row {
  display: flex;
  align-items: center;
  gap: var(--im-space-3);
}

.card__name {
  font-size: var(--im-font-20);
  font-weight: var(--im-weight-semibold);
  line-height: var(--im-leading-20);
}

.card__tag {
  --el-tag-bg-color: var(--im-warning-soft);
  --el-tag-border-color: var(--im-warning-border);
  --el-tag-text-color: var(--im-warning);
  border-radius: var(--im-radius-sm);
  font-weight: var(--im-weight-regular);
}

.card__tag--ai {
  --el-tag-bg-color: var(--im-accent-soft);
  --el-tag-border-color: var(--im-accent-border);
  --el-tag-text-color: var(--im-accent);
  font-weight: var(--im-weight-semibold);
}

.card__sso {
  margin-top: 4px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  letter-spacing: 0.02em;
}

.card__actions {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: var(--im-space-8);
}

.card__actions :deep(.el-button--primary) {
  min-height: 36px;
  padding: 0 18px;
}

.card__action-hint {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
}

.card__error {
  margin-top: var(--im-space-3);
  padding: 6px 8px;
  border: 1px solid var(--im-danger-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-danger-soft);
  color: var(--im-danger);
  font-size: var(--im-font-12);
  line-height: 18px;
  overflow-wrap: anywhere;
}

.card__meta {
  margin-top: var(--im-space-8);
  padding: 0 12px;
  border: 1px solid var(--im-border-weak);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-subtle);
}

.card__meta-row {
  display: flex;
  gap: var(--im-space-6);
  padding: 11px 0;
  border-bottom: 1px solid var(--im-border-weak);
  font-size: var(--im-font-13);
  line-height: 20px;
}

.card__meta-row:last-child {
  border-bottom: 0;
}

.card__meta-row dt {
  width: 48px;
  flex: none;
  color: var(--im-text-tertiary);
}

.card__meta-row dd {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: var(--im-space-2);
  color: var(--im-text);
}

.card__status-dot {
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: var(--im-radius-full);
  background: var(--im-success);
}

.card__status-dot.is-off {
  background: var(--im-text-quaternary);
}

.card__status-line {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: var(--im-space-2);
  white-space: nowrap;
}

.card__meta-sep {
  flex: none;
  color: var(--im-text-quaternary);
}

.card__presence-summary {
  display: inline-flex;
  min-width: 0;
  flex: 0 1 auto;
  align-items: center;
  gap: 6px;
}

.card__presence-inline {
  --presence-ring: var(--im-bg-subtle);
}

.card__presence-text {
  min-width: 0;
  flex: 0 1 auto;
}

.card__bot-note {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
}

/* --- 空状态 --- */
.card__empty {
  display: flex;
  height: 100%;
  max-width: 360px;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: var(--im-space-2);
  padding: 0 32px;
}

.card__empty-icon {
  display: grid;
  width: 44px;
  height: 44px;
  margin-bottom: var(--im-space-2);
  place-items: center;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  color: var(--im-text-quaternary);
}

.card__empty-title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-medium);
}

.card__empty-text {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  line-height: 20px;
}
</style>
