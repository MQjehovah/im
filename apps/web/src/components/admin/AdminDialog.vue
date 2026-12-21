<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue'
import AppIcon from '../AppIcon.vue'

/**
 * 管理后台通用弹窗：自定义遮罩 + 居中面板，与群信息等既有弹窗风格一致。
 * - 移动端限制最大高度，内容区滚动，不溢出屏幕；
 * - `closable=false` 时（提交中 / 一次性密钥展示）禁用关闭按钮、遮罩点击与 Esc；
 * - 页脚仅在传入 footer 插槽时渲染。
 */
const props = withDefaults(
  defineProps<{
    title: string
    closable?: boolean
    maxWidth?: string
  }>(),
  { closable: true, maxWidth: '480px' }
)

const emit = defineEmits<{ close: [] }>()

function requestClose(): void {
  if (!props.closable) return
  emit('close')
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') requestClose()
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <Teleport to="body">
    <div
      class="admin-dialog"
      role="dialog"
      aria-modal="true"
      :aria-label="title"
      @click.self="requestClose"
    >
      <div class="admin-dialog__panel" :style="{ maxWidth: maxWidth }">
        <header class="admin-dialog__head">
          <h2 class="admin-dialog__title im-truncate">{{ title }}</h2>
          <button
            v-if="closable"
            type="button"
            class="im-icon-btn"
            aria-label="关闭"
            title="关闭"
            @click="requestClose"
          >
            <AppIcon name="close" :size="18" />
          </button>
        </header>

        <div class="admin-dialog__body im-scroll">
          <slot />
        </div>

        <footer v-if="$slots.footer" class="admin-dialog__foot">
          <slot name="footer" />
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.admin-dialog {
  position: fixed;
  inset: 0;
  z-index: var(--im-z-dialog);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: var(--im-overlay);
}

.admin-dialog__panel {
  display: flex;
  width: 100%;
  max-height: calc(100dvh - 32px);
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
  box-shadow: var(--im-shadow-md);
  animation: admin-dialog-in 160ms var(--im-ease);
}

.admin-dialog__head {
  display: flex;
  min-height: 52px;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-3);
  padding: 4px 8px 4px 20px;
  border-bottom: 1px solid var(--im-border-weak);
}

.admin-dialog__title {
  min-width: 0;
  color: var(--im-text);
  font-size: var(--im-font-16);
  font-weight: var(--im-weight-semibold);
  line-height: 24px;
}

.admin-dialog__body {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  gap: 14px;
  padding: 16px 20px;
  overflow-y: auto;
}

.admin-dialog__foot {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: var(--im-space-3);
  padding: 12px 20px;
  border-top: 1px solid var(--im-border-weak);
}

.admin-dialog__foot :deep(.el-button + .el-button) {
  margin-left: 0;
}

@keyframes admin-dialog-in {
  from {
    opacity: 0;
    transform: translateY(8px) scale(0.98);
  }

  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@media (pointer: coarse) {
  .admin-dialog__head :deep(.im-icon-btn) {
    width: 44px;
    height: 44px;
  }

  .admin-dialog__foot :deep(.el-button) {
    min-height: 44px;
  }
}

@media (max-width: 767px) {
  .admin-dialog {
    padding: 8px;
  }

  .admin-dialog__panel {
    max-height: calc(100dvh - 16px);
  }

  .admin-dialog__head {
    padding: 2px 4px 2px 16px;
  }

  .admin-dialog__head :deep(.im-icon-btn) {
    width: 44px;
    height: 44px;
  }

  .admin-dialog__body {
    padding: 14px 16px;
  }

  .admin-dialog__foot {
    padding: 10px 16px;
  }

  .admin-dialog__foot :deep(.el-button) {
    min-height: 44px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .admin-dialog__panel {
    animation: none;
  }
}
</style>
