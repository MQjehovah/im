<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { ElButton } from 'element-plus'
import AppIcon from '../AppIcon.vue'
import AdminDialog from './AdminDialog.vue'

/**
 * 一次性密钥展示弹窗：应用创建 / 轮换、机器人自动创建应用时展示明文 key。
 * - 只能通过「我已保存，关闭」关闭，避免误触遮罩或 Esc 丢失密钥；
 * - 关闭事件由父组件处理：立即清空父组件里的 secret 状态，密钥不进入列表缓存；
 * - 复制优先用 Clipboard API，非安全上下文（内网明文 HTTP）降级到 execCommand。
 */
const props = defineProps<{
  title: string
  secret: string
  description?: string
}>()

const emit = defineEmits<{ close: [] }>()

type CopyFeedback = '' | 'ok' | 'fail'
const copyFeedback = ref<CopyFeedback>('')
let feedbackTimer: ReturnType<typeof setTimeout> | null = null

function clearFeedbackTimer(): void {
  if (feedbackTimer !== null) {
    clearTimeout(feedbackTimer)
    feedbackTimer = null
  }
}

function showFeedback(next: CopyFeedback): void {
  copyFeedback.value = next
  clearFeedbackTimer()
  feedbackTimer = setTimeout(() => {
    copyFeedback.value = ''
    feedbackTimer = null
  }, 2400)
}

/** 兼容旧浏览器 / 非安全上下文的复制兜底：临时只读 textarea + execCommand */
function legacyCopy(text: string): boolean {
  try {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.top = '0'
    textarea.style.left = '0'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.focus()
    textarea.select()
    textarea.setSelectionRange(0, text.length)
    const ok = document.execCommand('copy')
    document.body.removeChild(textarea)
    return ok
  } catch {
    return false
  }
}

async function copySecret(): Promise<void> {
  let ok = false
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
      await navigator.clipboard.writeText(props.secret)
      ok = true
    }
  } catch {
    // 非安全上下文或权限被拒绝：继续尝试降级复制
    ok = false
  }
  if (!ok) ok = legacyCopy(props.secret)
  showFeedback(ok ? 'ok' : 'fail')
}

onBeforeUnmount(() => {
  clearFeedbackTimer()
})
</script>

<template>
  <AdminDialog :title="title" :closable="false" max-width="540px" @close="emit('close')">
    <div class="secret__warn" role="alert">
      <AppIcon name="warning" :size="16" />
      <span class="secret__warn-text">关闭后无法再次查看，请立即复制并妥善保存。</span>
    </div>

    <p v-if="description" class="secret__desc im-break">{{ description }}</p>

    <div class="secret__box">
      <code class="secret__value">{{ secret }}</code>
    </div>

    <div class="secret__actions">
      <ElButton type="primary" plain @click="copySecret">
        <AppIcon name="copy" :size="15" />
        <span class="secret__copy-label">复制密钥</span>
      </ElButton>
      <span v-if="copyFeedback === 'ok'" class="secret__feedback is-ok" role="status">
        已复制到剪贴板
      </span>
      <span v-else-if="copyFeedback === 'fail'" class="secret__feedback is-fail" role="status">
        复制失败，请手动选中上方密钥复制
      </span>
    </div>

    <template #footer>
      <ElButton type="primary" @click="emit('close')">我已保存，关闭</ElButton>
    </template>
  </AdminDialog>
</template>

<style scoped>
.secret__warn {
  display: flex;
  align-items: center;
  gap: var(--im-space-3);
  padding: 10px 12px;
  border: 1px solid var(--im-warning-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-warning-soft);
  color: var(--im-warning);
  font-size: var(--im-font-13);
  line-height: 19px;
}

.secret__warn-text {
  min-width: 0;
  flex: 1;
  overflow-wrap: anywhere;
}

.secret__desc {
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  line-height: 20px;
}

.secret__box {
  padding: 12px 14px;
  border: 1px dashed var(--im-accent-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-accent-soft);
}

.secret__value {
  display: block;
  color: var(--im-text);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  font-size: var(--im-font-13);
  line-height: 20px;
  overflow-wrap: anywhere;
  word-break: break-all;
  user-select: all;
}

.secret__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--im-space-3);
}

.secret__copy-label {
  margin-left: 6px;
}

.secret__feedback {
  min-width: 0;
  font-size: var(--im-font-12);
  line-height: 18px;
  overflow-wrap: anywhere;
}

.secret__feedback.is-ok {
  color: var(--im-success);
}

.secret__feedback.is-fail {
  color: var(--im-danger);
}

@media (pointer: coarse) {
  .secret__actions :deep(.el-button) {
    min-height: 44px;
  }
}

@media (max-width: 767px) {
  .secret__actions :deep(.el-button) {
    width: 100%;
    min-height: 44px;
  }
}
</style>
