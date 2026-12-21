<script setup lang="ts">
import { watch } from 'vue'
import AppIcon from './AppIcon.vue'
import PresenceDot from './PresenceDot.vue'
import SkeletonList from './SkeletonList.vue'
import { avatarInitial, avatarTone } from '../lib/avatar.ts'
import { displaySsoSub, type UserSummary } from '../lib/filter.ts'
import { usePresenceStore } from '../stores/presence.ts'

/**
 * 成员列表。
 * 只用普通列表渲染：316 条 DOM 在桌面端完全可接受，不上虚拟列表。
 *
 * 默认单选（通讯录页）；`multiple` 打开多选勾选态，建群/拉人弹窗复用它，
 * 避免再写一套长得不一样的成员列表。
 */
const props = defineProps<{
  users: readonly UserSummary[]
  selectedId?: string | null
  loading: boolean
  emptyText: string
  /** 多选模式：已勾选的用户 id */
  selectedIds?: readonly string[]
  /** 是否多选（显示勾选框，点击切换而不是单纯选中） */
  multiple?: boolean
}>()

const emit = defineEmits<{ select: [user: UserSummary] }>()

const presence = usePresenceStore()

// 机器人账号不展示在线状态，只订阅真人成员；store 内部按已订阅集合去重
watch(
  () => props.users,
  (users) => {
    presence.watchUsers(users.filter((user) => user.type !== 'bot').map((user) => user.id))
  },
  { immediate: true }
)

/** 头像用姓名首字；姓名可能带空格（"张强 (François)"），先 trim 再取 */
function initial(name: string): string {
  return avatarInitial(name)
}

/** 与会话列表同一套哈希配色：同一个人在哪儿都是同一个底色 */
function avatarStyle(user: UserSummary): { background: string; color: string } {
  const tone = avatarTone(user.id)
  return { background: tone.bg, color: tone.fg }
}

function isChecked(user: UserSummary): boolean {
  return props.multiple === true && (props.selectedIds ?? []).includes(user.id)
}

function isHighlighted(user: UserSummary): boolean {
  if (props.multiple === true) return isChecked(user)
  return user.id === props.selectedId
}
</script>

<template>
  <div class="users im-scroll">
    <SkeletonList v-if="loading" variant="user" :rows="8" />

    <div v-else-if="users.length === 0" class="users__empty">
      <span class="users__empty-icon">
        <AppIcon name="user" :size="20" />
      </span>
      <p class="users__empty-title">{{ emptyText }}</p>
      <p v-if="multiple !== true" class="users__empty-text">
        换个关键字试试，或在上方切换部门范围。
      </p>
    </div>

    <ul v-else>
      <li v-for="user in users" :key="user.id" class="users__item">
        <button
          type="button"
          class="users__row"
          :class="{ 'is-active': isHighlighted(user) }"
          @click="emit('select', user)"
        >
          <span class="users__avatar-wrap">
            <span class="users__avatar" :style="avatarStyle(user)" aria-hidden="true">
              {{ initial(user.name) }}
            </span>
            <!-- 机器人不显示在线状态，避免伪造在线 -->
            <PresenceDot
              v-if="user.type !== 'bot'"
              :status="presence.entryOf(user.id).status"
              class="users__presence"
            />
          </span>

          <span class="users__text">
            <span class="users__name-row">
              <span class="users__name im-truncate">{{ user.name }}</span>
              <!-- 机器人账号：与普通同事区分，避免误以为是真人 -->
              <span v-if="user.type === 'bot'" class="users__badge">AI</span>
            </span>
            <!-- 工号只在这里展示，且必须 trim：生产里有 " P202504000042" 这种带前导空格的 -->
            <span class="users__sub im-truncate im-num">{{ displaySsoSub(user.ssoSub) }}</span>
          </span>

          <span
            v-if="multiple === true"
            class="users__check"
            :class="{ 'is-checked': isChecked(user) }"
            aria-hidden="true"
          >
            <AppIcon v-if="isChecked(user)" name="check" :size="12" />
          </span>
          <span v-else class="users__chevron" aria-hidden="true">›</span>
        </button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.users {
  min-height: 0;
  flex: 1;
  padding: 4px 6px 16px;
}

.users__item + .users__item {
  border-top: 0;
}

.users__row {
  display: flex;
  width: 100%;
  height: var(--im-contact-row-height);
  align-items: center;
  gap: var(--im-space-4);
  padding: 0 10px;
  border-radius: var(--im-radius-sm);
  text-align: left;
  transition: background-color var(--im-duration) var(--im-ease);
}

.users__row:hover {
  background: var(--im-bg-subtle);
}

.users__row:active {
  background: var(--im-bg-hover);
}

.users__row.is-active {
  background: var(--im-accent-soft);
}

.users__avatar-wrap {
  position: relative;
  width: 36px;
  height: 36px;
  flex: none;
}

.users__avatar {
  display: grid;
  width: 36px;
  height: 36px;
  flex: none;
  place-items: center;
  border-radius: 9px;
  background: var(--im-bg-avatar);
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-semibold);
  user-select: none;
}

.users__row.is-active .users__avatar {
  box-shadow: inset 0 0 0 2px var(--im-accent-border);
}

/* 在线状态点：头像右下角；描边随行背景变化 */
.users__presence {
  position: absolute;
  right: -2px;
  bottom: -2px;
  --presence-ring: var(--im-bg-surface);
}

.users__row:hover .users__presence {
  --presence-ring: var(--im-bg-subtle);
}

.users__row:active .users__presence {
  --presence-ring: var(--im-bg-hover);
}

.users__row.is-active .users__presence {
  --presence-ring: var(--im-accent-soft);
}

.users__text {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 2px;
}

.users__name-row {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: var(--im-space-2);
}

.users__name {
  color: var(--im-text);
  font-size: var(--im-font-14);
  line-height: 20px;
}

.users__badge {
  flex: none;
  padding: 0 4px;
  border: 1px solid var(--im-accent-border);
  border-radius: var(--im-radius-sm);
  color: var(--im-accent);
  font-size: 10px;
  font-weight: var(--im-weight-semibold);
  line-height: 14px;
}

.users__sub {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  line-height: 16px;
}

.users__check {
  display: grid;
  width: 18px;
  height: 18px;
  flex: none;
  place-items: center;
  border: 1px solid var(--im-gray-300);
  border-radius: var(--im-radius-sm);
  color: var(--im-text-inverse);
  transition:
    background-color var(--im-duration) var(--im-ease),
    border-color var(--im-duration) var(--im-ease);
}

.users__check.is-checked {
  border-color: var(--im-accent);
  background: var(--im-accent);
}

.users__chevron {
  flex: none;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-14);
  line-height: 1;
}

/* --- 空状态 --- */
.users__empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--im-space-2);
  padding: 40px 24px;
  text-align: center;
}

.users__empty-icon {
  display: grid;
  width: 40px;
  height: 40px;
  margin-bottom: 2px;
  place-items: center;
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-subtle);
  color: var(--im-text-quaternary);
}

.users__empty-title {
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-medium);
}

.users__empty-text {
  max-width: 200px;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  line-height: 18px;
}
</style>
