<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { ApiError } from '../../api.ts'
import AppIcon from '../AppIcon.vue'
import {
  dailyGreeting,
  formatDailyDate,
  type DailyBrief,
  type DailyChatMessage
} from '../../lib/daily.ts'
import { formatMessageTime } from '../../lib/messageTime.ts'
import { dailyApi, resetAiConversation } from '../../lib/dailyApi.ts'

/**
 * 工作台置顶 AI 助手：
 * - 展示 AI 今日简报与今日重点；
 * - 直接向零号员工 Agent 提问（快捷问题 + 自由输入），保留当前工作台会话续聊；
 * - 重新分析按钮交给父组件刷新 daily brief。
 */
const props = defineProps<{
  brief: DailyBrief | null
  loading: boolean
  error: string
  userName: string
  userDept: string
}>()

const emit = defineEmits<{ refresh: [] }>()

interface ChatMessage {
  id: number
  role: 'user' | 'assistant'
  content: string
  error?: boolean
}

const QUICK_PROMPTS = ['今天先做什么', '生成今日总结', '下一场会议准备什么'] as const

const greeting = computed(() => dailyGreeting())
const dateLabel = computed(() => formatDailyDate())
const displayName = computed(() => props.userName.trim() || '同事')
const deptLabel = computed(() => props.userDept.trim() || '零号员工')

const updatedLabel = computed(() => {
  const iso = props.brief?.generatedAt ?? ''
  return iso === '' ? '' : formatMessageTime(iso)
})

const input = ref('')
const asking = ref(false)
const messages = ref<ChatMessage[]>([])
const chatBox = ref<HTMLElement | null>(null)
let nextMessageId = 1

async function scrollChatToBottom(): Promise<void> {
  await nextTick()
  const box = chatBox.value
  if (box !== null) box.scrollTop = box.scrollHeight
}

function messageOf(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 403) return err.message || '请退出并重新登录企业账号后再试'
    return err.message
  }
  return 'AI 助手暂时不可用，请稍后重试'
}

async function ask(rawText?: string): Promise<void> {
  const text = (rawText ?? input.value).trim()
  if (text === '' || asking.value) return
  const history: DailyChatMessage[] = messages.value
    .filter((item) => item.error !== true)
    .map((item) => ({ role: item.role, content: item.content }))
  messages.value.push({ id: nextMessageId++, role: 'user', content: text })
  if (rawText === undefined) input.value = ''
  asking.value = true
  void scrollChatToBottom()
  try {
    const content = await dailyApi.ask(text, history)
    messages.value.push({
      id: nextMessageId++,
      role: 'assistant',
      content: content.trim() === '' ? 'AI 没有返回内容，请换个说法再试。' : content
    })
  } catch (err) {
    messages.value.push({
      id: nextMessageId++,
      role: 'assistant',
      content: messageOf(err),
      error: true
    })
  } finally {
    asking.value = false
    void scrollChatToBottom()
  }
}

function openFullAgent(): void {
  window.open('/market/', '_blank', 'noopener,noreferrer')
}

function clearChat(): void {
  messages.value = []
  resetAiConversation()
}

function onInputKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    void ask()
  }
}
</script>

<template>
  <section class="ai-card" aria-label="AI 助手">
    <header class="ai-card__head">
      <span class="ai-card__logo" aria-hidden="true">
        <AppIcon name="sparkles" :size="23" />
      </span>
      <div class="ai-card__identity">
        <div class="ai-card__title-row">
          <h2 class="ai-card__title">AI 助手</h2>
          <span class="ai-card__status">
            <span class="ai-card__status-dot" aria-hidden="true" />
            零号员工
          </span>
        </div>
        <p class="ai-card__greeting im-truncate">
          {{ greeting }}，{{ displayName }} · {{ deptLabel }}
        </p>
      </div>
      <div class="ai-card__head-actions">
        <button
          type="button"
          class="ai-card__ghost"
          title="重新分析今日工作"
          :disabled="loading"
          @click="emit('refresh')"
        >
          <AppIcon name="refresh" :size="15" />
          <span>{{ loading ? '分析中…' : '重新分析' }}</span>
        </button>
        <button
          type="button"
          class="ai-card__ghost ai-card__ghost--icon"
          title="进入完整对话"
          aria-label="进入完整对话"
          @click="openFullAgent"
        >
          <AppIcon name="external" :size="15" />
        </button>
      </div>
    </header>

    <div class="ai-card__meta">
      <span>{{ dateLabel }}</span>
      <span v-if="updatedLabel !== ''">· 简报更新于 {{ updatedLabel }}</span>
    </div>

    <!-- 今日简报 -->
    <div class="ai-card__brief" aria-live="polite">
      <div class="ai-card__brief-head">
        <span class="ai-card__brief-label">
          <AppIcon name="sparkles" :size="13" />
          AI 今日简报
        </span>
        <span v-if="brief !== null" class="ai-card__brief-tag">
          {{ brief.aiStatus === 'ai' ? 'AI 分析' : '今日概览' }}
        </span>
      </div>

      <div v-if="loading && brief === null" class="ai-card__loading">
        <span class="ai-card__spinner" aria-hidden="true" />
        <span>AI 正在分析今天的待办、会议和重要事件…</span>
      </div>

      <div v-else-if="error !== '' && brief === null" class="ai-card__load-error" role="alert">
        <span>{{ error }}</span>
        <button type="button" :disabled="loading" @click="emit('refresh')">重试</button>
      </div>

      <template v-else-if="brief !== null">
        <p class="ai-card__headline">{{ brief.headline || '今天暂无待办和日程，可以规划一下工作重点。' }}</p>
        <ul v-if="brief.focus.length > 0" class="ai-card__focus">
          <li v-for="item in brief.focus" :key="`${item.type}:${item.id}`" class="ai-card__focus-item">
            <span class="ai-card__focus-dot" aria-hidden="true" />
            <span class="ai-card__focus-title im-truncate">{{ item.title }}</span>
            <span v-if="item.reason !== ''" class="ai-card__focus-reason im-truncate">{{ item.reason }}</span>
          </li>
        </ul>
        <p v-if="error !== ''" class="ai-card__stale" role="status">
          刷新失败：{{ error }}（当前展示上一次简报）
        </p>
      </template>
    </div>

    <!-- 对话记录 -->
    <div v-if="messages.length > 0" ref="chatBox" class="ai-card__chat im-scroll" aria-live="polite">
      <div class="ai-card__chat-head">
        <span>与 AI 助手的对话</span>
        <button type="button" class="ai-card__clear" :disabled="asking" @click="clearChat">清空</button>
      </div>
      <div
        v-for="message in messages"
        :key="message.id"
        class="ai-card__msg"
        :class="[`is-${message.role}`, { 'is-error': message.error === true }]"
      >
        <p class="ai-card__msg-text">{{ message.content }}</p>
      </div>
      <div v-if="asking" class="ai-card__msg is-assistant is-pending">
        <span class="ai-card__spinner ai-card__spinner--dark" aria-hidden="true" />
        <span>AI 正在思考…</span>
      </div>
    </div>

    <!-- 快捷问题 -->
    <div class="ai-card__prompts">
      <button
        v-for="prompt in QUICK_PROMPTS"
        :key="prompt"
        type="button"
        class="ai-card__prompt"
        :disabled="asking"
        @click="ask(prompt)"
      >
        {{ prompt }}
      </button>
    </div>

    <!-- 输入框 -->
    <form class="ai-card__composer" @submit.prevent="ask()">
      <input
        v-model="input"
        class="ai-card__input"
        type="text"
        maxlength="500"
        placeholder="问 AI 助手：今天先做什么、下一场会议准备什么…"
        aria-label="向 AI 助手提问"
        :disabled="asking"
        @keydown="onInputKeydown"
      />
      <button
        type="submit"
        class="ai-card__send"
        :disabled="asking || input.trim() === ''"
        aria-label="发送"
        title="发送"
      >
        <AppIcon name="send" :size="17" />
      </button>
    </form>
  </section>
</template>

<style scoped>
.ai-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border-radius: var(--im-radius-lg);
  background: linear-gradient(135deg, #1d4ed8 0%, #2563eb 52%, #3b82f6 100%);
  box-shadow: 0 10px 24px -12px rgba(37, 99, 235, 0.55);
  color: #ffffff;
}

.ai-card__head {
  display: flex;
  align-items: center;
  gap: 11px;
}

.ai-card__logo {
  display: grid;
  width: 44px;
  height: 44px;
  flex: none;
  place-items: center;
  border: 1px solid rgba(255, 255, 255, 0.22);
  border-radius: 13px;
  background: rgba(255, 255, 255, 0.18);
}

.ai-card__identity {
  min-width: 0;
  flex: 1;
}

.ai-card__title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.ai-card__title {
  font-size: 17px;
  font-weight: var(--im-weight-bold);
  line-height: 22px;
  letter-spacing: 0.2px;
}

.ai-card__status {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: var(--im-radius-full);
  background: rgba(255, 255, 255, 0.16);
  color: rgba(255, 255, 255, 0.88);
  font-size: 10.5px;
  font-weight: var(--im-weight-medium);
  line-height: 17px;
}

.ai-card__status-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #86efac;
}

.ai-card__greeting {
  margin-top: 2px;
  color: rgba(255, 255, 255, 0.86);
  font-size: var(--im-font-12);
  line-height: 17px;
}

.ai-card__head-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 4px;
}

.ai-card__ghost {
  display: inline-flex;
  height: 30px;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 0 9px;
  border: 1px solid rgba(255, 255, 255, 0.2);
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.12);
  color: #ffffff;
  font-size: 11.5px;
  font-weight: var(--im-weight-medium);
  transition: background-color var(--im-duration) var(--im-ease);
}

.ai-card__ghost:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.22);
}

.ai-card__ghost:disabled {
  opacity: 0.6;
  cursor: progress;
}

.ai-card__ghost--icon {
  width: 30px;
  padding: 0;
}

.ai-card__meta {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: -4px;
  color: rgba(255, 255, 255, 0.72);
  font-size: 11px;
}

.ai-card__brief {
  padding: 11px 12px 12px;
  border: 1px solid rgba(255, 255, 255, 0.15);
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.13);
}

.ai-card__brief-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 5px;
}

.ai-card__brief-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: rgba(255, 255, 255, 0.86);
  font-size: 11px;
  font-weight: var(--im-weight-semibold);
}

.ai-card__brief-tag {
  padding: 1px 6px;
  border-radius: var(--im-radius-full);
  background: rgba(255, 255, 255, 0.16);
  color: rgba(255, 255, 255, 0.86);
  font-size: 10px;
  line-height: 15px;
}

.ai-card__headline {
  color: #ffffff;
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
  line-height: 21px;
  overflow-wrap: anywhere;
}

.ai-card__focus {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 8px;
}

.ai-card__focus-item {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
}

.ai-card__focus-dot {
  width: 4px;
  height: 4px;
  flex: none;
  border-radius: 50%;
  background: #bfdbfe;
}

.ai-card__focus-title {
  max-width: 48%;
  flex: 0 1 auto;
  font-weight: var(--im-weight-medium);
}

.ai-card__focus-reason {
  min-width: 0;
  flex: 0 1 auto;
  color: rgba(255, 255, 255, 0.74);
}

.ai-card__loading,
.ai-card__load-error {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  color: rgba(255, 255, 255, 0.92);
  font-size: var(--im-font-13);
  line-height: 19px;
}

.ai-card__load-error button {
  flex: none;
  padding: 3px 9px;
  border-radius: 7px;
  background: #ffffff;
  color: var(--im-accent);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-semibold);
}

.ai-card__stale {
  margin-top: 6px;
  color: #fde68a;
  font-size: 11px;
  line-height: 16px;
}

.ai-card__spinner {
  width: 14px;
  height: 14px;
  flex: none;
  border: 2px solid rgba(255, 255, 255, 0.35);
  border-top-color: #ffffff;
  border-radius: 50%;
  animation: ai-spin 0.8s linear infinite;
}

.ai-card__spinner--dark {
  border-color: var(--im-accent-border);
  border-top-color: var(--im-accent);
}

@keyframes ai-spin {
  to {
    transform: rotate(360deg);
  }
}

/* 对话记录 */
.ai-card__chat {
  display: flex;
  max-height: 230px;
  flex-direction: column;
  gap: 7px;
  padding: 9px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 12px;
  background: rgba(15, 23, 42, 0.14);
  overflow-y: auto;
}

.ai-card__chat-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: rgba(255, 255, 255, 0.72);
  font-size: 10.5px;
}

.ai-card__clear {
  color: rgba(255, 255, 255, 0.8);
  font-size: 10.5px;
  text-decoration: underline;
}

.ai-card__clear:disabled {
  opacity: 0.5;
}

.ai-card__msg {
  display: flex;
  max-width: 88%;
  align-self: flex-start;
  align-items: flex-start;
  gap: 6px;
  padding: 7px 10px;
  border-radius: 10px;
  background: #ffffff;
  color: var(--im-text);
  font-size: var(--im-font-13);
  line-height: 19px;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
}

.ai-card__msg.is-user {
  align-self: flex-end;
  background: rgba(255, 255, 255, 0.2);
  color: #ffffff;
  box-shadow: none;
}

.ai-card__msg.is-error {
  border: 1px solid #fecaca;
  background: #fef2f2;
  color: #b91c1c;
}

.ai-card__msg.is-pending {
  align-items: center;
  color: var(--im-text-secondary);
}

.ai-card__msg-text {
  min-width: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* 快捷问题 + 输入 */
.ai-card__prompts {
  display: flex;
  flex-wrap: nowrap;
  gap: 6px;
  padding-bottom: 2px;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  scrollbar-width: none;
  -webkit-overflow-scrolling: touch;
}

.ai-card__prompts::-webkit-scrollbar {
  display: none;
}

.ai-card__prompt {
  height: 27px;
  flex: none;
  padding: 0 10px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  border-radius: var(--im-radius-full);
  background: rgba(255, 255, 255, 0.13);
  color: rgba(255, 255, 255, 0.94);
  font-size: 11.5px;
  font-weight: var(--im-weight-medium);
  white-space: nowrap;
  transition: background-color var(--im-duration) var(--im-ease);
}

.ai-card__prompt:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.24);
}

.ai-card__prompt:disabled {
  opacity: 0.55;
  cursor: progress;
}

.ai-card__composer {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 4px 4px 12px;
  border-radius: 12px;
  background: #ffffff;
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.12);
}

.ai-card__input {
  min-width: 0;
  flex: 1;
  height: 34px;
  padding: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--im-text);
  font: inherit;
  font-size: var(--im-font-14);
}

.ai-card__input::placeholder {
  color: #94a3b8;
}

.ai-card__send {
  display: grid;
  width: 34px;
  height: 34px;
  flex: none;
  place-items: center;
  border-radius: 9px;
  background: var(--im-accent);
  color: #ffffff;
  transition:
    background-color var(--im-duration) var(--im-ease),
    opacity var(--im-duration) var(--im-ease);
}

.ai-card__send:hover:not(:disabled) {
  background: var(--im-accent-hover);
}

.ai-card__send:disabled {
  opacity: 0.4;
  cursor: default;
}

@media (max-width: 767px) {
  .ai-card {
    gap: 10px;
    padding: 14px;
  }

  .ai-card__ghost span {
    display: none;
  }

  .ai-card__ghost {
    width: 30px;
    padding: 0;
  }

  .ai-card__focus-title {
    max-width: 58%;
  }

  .ai-card__input {
    font-size: 16px;
  }
}
</style>
