<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElButton, ElInput } from 'element-plus'
import AppIcon from './AppIcon.vue'
import { useCallStore } from '../stores/call.ts'
import { useChatStore } from '../stores/chat.ts'

/**
 * 发起会议弹窗：填主题 + 可选通知哪个群聊（不选则仅生成会议链接）。
 * 创建成功后自动以主持人身份进入会议。
 */
const props = defineProps<{
  defaultTitle?: string
  defaultConversationId?: string | null
}>()

const emit = defineEmits<{ close: [] }>()

const call = useCallStore()
const chat = useChatStore()
const title = ref('')
const target = ref('none')
const submitting = ref(false)

const groupOptions = computed(() => chat.conversations.filter((item) => item.type === 'group'))
const busy = computed(() => call.isActive)

watch(
  () => [props.defaultTitle, props.defaultConversationId] as const,
  () => {
    title.value = props.defaultTitle ?? ''
    target.value = props.defaultConversationId ?? 'none'
  },
  { immediate: true }
)

async function submit(): Promise<void> {
  if (submitting.value || busy.value) return
  submitting.value = true
  try {
    const ok = await call.createMeeting({
      title: title.value.trim(),
      conversationId: target.value === 'none' ? null : target.value
    })
    if (ok) emit('close')
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <div
      class="meeting-dialog"
      role="dialog"
      aria-modal="true"
      aria-label="发起会议"
      @click.self="emit('close')"
    >
      <div class="meeting-dialog__panel">
        <header class="meeting-dialog__head">
          <div>
            <h2 class="meeting-dialog__title">发起会议</h2>
            <p class="meeting-dialog__hint">最多 100 人，进入后默认静音、不开摄像头</p>
          </div>
          <button type="button" class="im-icon-btn" title="关闭" aria-label="关闭" @click="emit('close')">
            <AppIcon name="close" :size="18" />
          </button>
        </header>

        <div v-if="busy" class="meeting-dialog__warn" role="alert">
          <AppIcon name="warning" :size="15" />
          当前有通话进行中，请先退出后再发起会议
        </div>

        <label class="meeting-dialog__field">
          <span class="meeting-dialog__label">会议主题</span>
          <ElInput
            v-model="title"
            maxlength="100"
            show-word-limit
            placeholder="例如：云平台周会"
            @keyup.enter="submit"
          />
        </label>

        <label class="meeting-dialog__field">
          <span class="meeting-dialog__label">通知群聊</span>
          <select v-model="target" class="meeting-dialog__select">
            <option value="none">不通知群聊（仅生成会议链接）</option>
            <option v-for="group in groupOptions" :key="group.id" :value="group.id">
              {{ group.name || '群聊' }}
            </option>
          </select>
          <span class="meeting-dialog__tip">选择群聊后会在该群发送一张带「加入会议」按钮的邀请卡片</span>
        </label>

        <footer class="meeting-dialog__foot">
          <ElButton text @click="emit('close')">取消</ElButton>
          <ElButton type="primary" :loading="submitting" :disabled="busy || submitting" @click="submit">
            创建并进入会议
          </ElButton>
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.meeting-dialog {
  position: fixed;
  inset: 0;
  z-index: 1900;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(15, 23, 42, 0.42);
}

.meeting-dialog__panel {
  display: flex;
  width: 100%;
  max-width: 460px;
  flex-direction: column;
  gap: 14px;
  padding: 20px;
  border: 1px solid var(--im-border);
  border-radius: 16px;
  background: var(--im-bg-surface);
  box-shadow: 0 20px 48px rgba(15, 23, 42, 0.22);
}

.meeting-dialog__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.meeting-dialog__title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

.meeting-dialog__hint {
  margin: 4px 0 0;
  color: var(--im-text-tertiary);
  font-size: 12px;
}

.meeting-dialog__warn {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid var(--im-danger-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-danger-soft);
  color: var(--im-danger);
  font-size: 12px;
}

.meeting-dialog__field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.meeting-dialog__label {
  color: var(--im-text-secondary);
  font-size: 13px;
  font-weight: 500;
}

.meeting-dialog__select {
  height: 34px;
  padding: 0 10px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  color: var(--im-text);
  font-size: 13px;
}

.meeting-dialog__tip {
  color: var(--im-text-quaternary);
  font-size: 12px;
}

.meeting-dialog__foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 4px;
}
</style>
