<script setup lang="ts">
import { computed, watch } from 'vue'
import { ElButton } from 'element-plus'
import AppIcon from '../components/AppIcon.vue'
import PresenceDot from '../components/PresenceDot.vue'
import { presenceSummary, presenceSummaryTitle } from '../lib/presence.ts'
import { usePresenceStore } from '../stores/presence.ts'
import { useSessionStore } from '../stores/session.ts'

/**
 * 「我的」页：手机上第四个 tab 的落地页。
 * 展示当前账号、设置入口与登出入口，不承载业务数据；登出仍走 store 的 `logout()`。
 */
const emit = defineEmits<{ openSettings: []; openAdmin: [] }>()

const session = useSessionStore()
const presence = usePresenceStore()

const selfId = computed(() => session.user?.id ?? '')

// 订阅本人状态：设置页修改后、WS 推送或轮询都会更新这里显示
watch(
  selfId,
  (id) => {
    if (id !== '') presence.watchUsers([id])
  },
  { immediate: true }
)

const selfPresence = computed(() => presence.entryOf(selfId.value))

const initial = computed(() => {
  const name = session.user?.name.trim() ?? ''
  return name.charAt(0) || '?'
})

const dept = computed(() => {
  const value = session.user?.dept.trim() ?? ''
  return value === '' ? '未分配部门' : value
})
</script>

<template>
  <main class="me">
    <header class="me__head">
      <h1 class="me__title">我的</h1>
    </header>

    <div class="me__body im-scroll">
      <section class="me__card">
        <span class="me__avatar-wrap">
          <span class="me__avatar" aria-hidden="true">{{ initial }}</span>
          <PresenceDot
            v-if="selfId !== ''"
            :status="selfPresence.status"
            :size="12"
            class="me__presence"
          />
        </span>
        <div class="me__identity">
          <p class="me__name im-truncate">{{ session.user?.name ?? '未登录' }}</p>
          <!-- 本人当前在线状态：自定义文字超长时省略，悬停看完整文案 -->
          <p
            v-if="selfId !== ''"
            class="me__presence-line"
            :title="presenceSummaryTitle(selfPresence)"
          >
            <PresenceDot
              :status="selfPresence.status"
              :size="8"
              class="me__presence-inline"
            />
            <span class="me__presence-text im-truncate">{{ presenceSummary(selfPresence) }}</span>
          </p>
          <p class="me__dept im-truncate">
            <AppIcon name="building" :size="14" />
            <span>{{ dept }}</span>
          </p>
          <p v-if="session.user?.ssoSub" class="me__sso im-truncate">
            工号 {{ session.user.ssoSub }}
          </p>
        </div>
      </section>

      <section class="me__panel">
        <p class="me__panel-title">偏好与设置</p>
        <button type="button" class="me__entry" @click="emit('openSettings')">
          <span class="me__entry-icon" aria-hidden="true">
            <AppIcon name="settings" :size="18" />
          </span>
          <span class="me__entry-main">
            <span class="me__entry-title">通知与免打扰</span>
            <span class="me__entry-desc">桌面通知、提示音、免打扰时段</span>
          </span>
          <span class="me__entry-arrow" aria-hidden="true">
            <AppIcon name="chevron-left" :size="16" />
          </span>
        </button>
      </section>

      <!-- 管理后台入口仅管理员可见 -->
      <section v-if="session.user?.isAdmin === true" class="me__panel">
        <p class="me__panel-title">管理</p>
        <button type="button" class="me__entry" @click="emit('openAdmin')">
          <span class="me__entry-icon" aria-hidden="true">
            <AppIcon name="shield" :size="18" />
          </span>
          <span class="me__entry-main">
            <span class="me__entry-title">管理后台</span>
            <span class="me__entry-desc">应用密钥、外部机器人与目录数据管理</span>
          </span>
          <span class="me__entry-arrow" aria-hidden="true">
            <AppIcon name="chevron-left" :size="16" />
          </span>
        </button>
      </section>

      <section class="me__panel">
        <p class="me__panel-title">账号</p>
        <p class="me__panel-text">
          使用公司统一身份认证登录。退出后再次打开需要重新认证。
        </p>
        <ElButton
          class="me__logout"
          :disabled="session.loggingOut"
          :loading="session.loggingOut"
          @click="session.logout()"
        >
          <AppIcon v-if="!session.loggingOut" name="logout" :size="16" />
          <span>退出登录</span>
        </ElButton>
      </section>
    </div>
  </main>
</template>

<style scoped>
.me {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  background: var(--im-bg-app);
}

.me__head {
  display: flex;
  height: var(--im-header-height);
  flex: none;
  align-items: center;
  padding: 0 16px;
  border-bottom: 1px solid var(--im-border-weak);
  background: var(--im-bg-surface);
}

.me__title {
  font-size: var(--im-font-16);
  font-weight: var(--im-weight-semibold);
  line-height: var(--im-leading-16);
}

.me__body {
  min-height: 0;
  flex: 1;
  padding: 16px;
  background: var(--im-bg-app);
}

.me__card {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 18px 16px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
}

.me__avatar-wrap {
  position: relative;
  width: 56px;
  height: 56px;
  flex: none;
}

.me__avatar {
  display: grid;
  width: 56px;
  height: 56px;
  flex: none;
  place-items: center;
  border: 1px solid var(--im-accent-border);
  border-radius: var(--im-radius-md);
  background: var(--im-accent-soft);
  color: var(--im-accent);
  font-size: var(--im-font-20);
  font-weight: var(--im-weight-semibold);
  user-select: none;
}

/* 本人状态点：头像右下角 */
.me__presence {
  position: absolute;
  right: -3px;
  bottom: -3px;
  --presence-ring: var(--im-bg-surface);
}

.me__identity {
  min-width: 0;
  flex: 1;
}

.me__name {
  color: var(--im-text);
  font-size: var(--im-font-16);
  font-weight: var(--im-weight-semibold);
  line-height: 24px;
}

.me__presence-line {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.me__presence-inline {
  --presence-ring: var(--im-bg-surface);
}

.me__presence-text {
  min-width: 0;
  flex: 0 1 auto;
}

.me__dept {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 2px;
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
}

.me__sso {
  margin-top: 2px;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.me__panel {
  margin-top: 12px;
  padding: 14px 16px 16px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
}

.me__panel-title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-medium);
}

.me__panel-text {
  margin-top: 4px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  line-height: 20px;
}

.me__entry {
  display: flex;
  width: 100%;
  min-height: 56px;
  align-items: center;
  gap: 12px;
  margin-top: 10px;
  padding: 10px 12px;
  border: 1px solid var(--im-border-weak);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-subtle);
  text-align: left;
  cursor: pointer;
  transition:
    background-color var(--im-duration) var(--im-ease),
    border-color var(--im-duration) var(--im-ease);
}

.me__entry:hover {
  border-color: var(--im-accent-border);
  background: var(--im-accent-soft);
}

.me__entry:active {
  background: var(--im-accent-soft-hover);
}

.me__entry-icon {
  display: grid;
  width: 36px;
  height: 36px;
  flex: none;
  place-items: center;
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  color: var(--im-accent);
}

.me__entry-main {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 2px;
}

.me__entry-title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-medium);
  line-height: 20px;
}

.me__entry-desc {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.me__entry-arrow {
  display: grid;
  flex: none;
  place-items: center;
  color: var(--im-text-quaternary);
  transform: rotate(180deg);
}

.me__logout {
  width: 100%;
  height: 40px;
  margin-top: 14px;
  gap: 6px;
  --el-button-bg-color: var(--im-danger-soft);
  --el-button-border-color: var(--im-danger-border);
  --el-button-text-color: var(--im-danger);
  --el-button-hover-bg-color: #fee2e2;
  --el-button-hover-border-color: var(--im-danger-border);
  --el-button-hover-text-color: var(--im-danger);
}
</style>
