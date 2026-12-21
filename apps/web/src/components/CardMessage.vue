<script setup lang="ts">
import { computed, ref } from 'vue'
import { api, ApiError } from '../api.ts'
import {
  CARD_FALLBACK_TEXT,
  cardSummary,
  resolveCardAction,
  type SafeCard
} from '../lib/card.ts'
import type { ForwardFrom } from '../lib/content.ts'
import { openExternal } from '../lib/desktop.ts'
import { parseMeetingCallId } from '../lib/call.ts'
import { useCallStore } from '../stores/call.ts'

/**
 * 结构化卡片气泡：标题 → 正文 → 字段表 → 动作按钮。
 *
 * 动作按钮点击后进入 loading，由服务端统一处理（url 只回地址、callback 回调业务系统）：
 * - 成功：url 打开新标签；callback 提示「已提交」；
 * - 重复点击：提示「已处理，请勿重复提交」；
 * - 失败：把服务端的中文原因（业务系统未响应 / 业务回调未配置）交给外层提示。
 *
 * 安全：所有内容走 `{{ }}` 插值，Vue 默认转义；本组件没有任何 v-html。
 * `card === null` 说明结构不合法（缺 title / fields 不是数组），降级成一条普通文本。
 */
const props = defineProps<{
  /** `safeCard()` 的结果；null 表示降级为普通文本 */
  card: SafeCard | null
  /** 自己的消息：淡强调底；对方的：白底 */
  mine: boolean
  /** 所在会话与消息 id：动作点击接口需要 */
  conversationId: string
  messageId: string
  /** 单条转发卡片顶部的「来自 XX 的转发」 */
  forwardFrom?: ForwardFrom
}>()

const emit = defineEmits<{
  /** 顶部轻提示 */
  (event: 'hint', text: string): void
}>()

const summary = computed(() => cardSummary(props.card))
/** 聊天记录在气泡里只放前 3 条，完整快照在弹窗里 */
const previewFields = computed(() => summary.value.previews)

/** 每个按钮的点击方式（url / callback / 禁用原因） */
const actionViews = computed(() => {
  const card = props.card
  if (card === null) return []
  return card.actions.map((action) => ({
    action,
    resolution: resolveCardAction(action, card)
  }))
})

/** 正在处理的按钮 id：处理期间所有按钮禁用，避免连点造成多条请求 */
const pendingId = ref<string | null>(null)

function disabledReason(index: number): string {
  const view = actionViews.value[index]
  if (view === undefined) return ''
  if (view.resolution.mode === 'callback' && view.resolution.disabled !== undefined) {
    return view.resolution.disabled
  }
  return ''
}

async function onActionClick(index: number): Promise<void> {
  const view = actionViews.value[index]
  if (view === undefined || pendingId.value !== null) return

  const reason = disabledReason(index)
  if (reason !== '') {
    emit('hint', reason)
    return
  }

  // 会议邀请卡片（或任何带 ?call=<id> 的卡片按钮）：不走外链，直接在应用内入会
  if (view.resolution.mode === 'url') {
    const callId = parseMeetingCallId(view.resolution.url)
    if (callId !== null) {
      void useCallStore().joinMeeting(callId)
      return
    }
  }

  pendingId.value = view.action.id
  try {
    const result = await api.post<{
      ok: boolean
      url?: string
      duplicate?: boolean
      error?: string
    }>(
      `/api/conversations/${encodeURIComponent(props.conversationId)}` +
        `/messages/${encodeURIComponent(props.messageId)}` +
        `/actions/${encodeURIComponent(view.action.id)}`
    )

    if (result.duplicate === true) {
      emit('hint', '已处理，请勿重复提交')
      return
    }

    if (view.resolution.mode === 'url') {
      // 服务端返回的地址更权威；缺省时回落到本地已校验的地址
      const target =
        typeof result.url === 'string' && result.url !== '' ? result.url : view.resolution.url
      if (!openExternal(target)) emit('hint', '无法打开该链接')
      return
    }

    if (result.ok) {
      emit('hint', '已提交')
      return
    }
    emit('hint', result.error ?? '提交失败，请稍后重试')
  } catch (error) {
    // 服务端把 502/503 的中文原因放在 error 字段里，ApiError 会原样带出
    emit('hint', error instanceof ApiError ? error.message : '提交失败，请稍后重试')
  } finally {
    pendingId.value = null
  }
}
</script>

<template>
  <!-- 结构不合法：降级成一条普通文本气泡，不能让页面崩掉 -->
  <p
    v-if="card === null"
    class="msg-bubble"
    :class="mine ? 'msg-bubble--out' : 'msg-bubble--in'"
  >{{ CARD_FALLBACK_TEXT }}</p>

  <div
    v-else
    class="msg-card"
    :class="[mine ? 'msg-card--out' : 'msg-card--in', { 'msg-card--record': card.record }]"
  >
    <!-- 转发来源只显示会话名：没有原消息 id，也就没有「跳回原消息」的入口 -->
    <span v-if="forwardFrom" class="msg-forward">
      来自「{{ forwardFrom.conversationName }}」的转发
    </span>

    <!-- 标题行：标题单行省略，来源应用名（流程入口推来的卡片）在右上角淡淡显示 -->
    <div class="msg-card__head">
      <p class="msg-card__title im-truncate" :title="card.title">{{ card.title }}</p>
      <span v-if="card.source" class="msg-card__source">from {{ card.source }}</span>
    </div>

    <!-- 正文：最多 3 行，超出省略 -->
    <p v-if="card.text !== ''" class="msg-card__text im-break">{{ card.text }}</p>

    <!-- 聊天记录：前 3 条摘要 + 共 N 条，点整卡展开全部快照 -->
    <template v-if="card.record">
      <p class="msg-card__meta im-num">{{ summary.totalText }} · 点击查看</p>
      <ul v-if="previewFields.length > 0" class="msg-card__fields">
        <li
          v-for="(field, index) in previewFields"
          :key="index"
          class="msg-card__field"
        >
          <span class="msg-card__label im-truncate" :title="field.label">{{ field.label }}</span>
          <span class="msg-card__value im-break">{{ field.value }}</span>
        </li>
      </ul>
    </template>

    <!-- 普通业务卡片：字段表最多 8 行，超出显示「还有 N 项」 -->
    <template v-else>
      <ul v-if="card.fields.length > 0" class="msg-card__fields">
        <li
          v-for="(field, index) in card.fields"
          :key="index"
          class="msg-card__field"
        >
          <span class="msg-card__label im-truncate" :title="field.label">{{ field.label }}</span>
          <span class="msg-card__value im-break">{{ field.value }}</span>
        </li>
      </ul>
      <p v-if="card.hiddenFieldCount > 0" class="msg-card__meta">
        还有 {{ card.hiddenFieldCount }} 项
      </p>
    </template>

    <!-- 动作按钮：点击走服务端接口；处理期间禁用并转圈，避免连点 -->
    <div v-if="actionViews.length > 0" class="msg-card__actions">
      <button
        v-for="(view, index) in actionViews"
        :key="view.action.id"
        type="button"
        class="msg-card__action"
        :class="{ 'msg-card__action--busy': pendingId === view.action.id }"
        :disabled="disabledReason(index) !== '' || pendingId !== null"
        :title="disabledReason(index)"
        @click.stop="onActionClick(index)"
      >
        <span
          v-if="pendingId === view.action.id"
          class="msg-card__spinner"
          aria-hidden="true"
        ></span>
        {{ view.action.label }}
      </button>
    </div>
  </div>
</template>

<style scoped>
/* 降级气泡：与 ChatView 的文本气泡保持一致（scoped 样式不会从父组件继承） */
.msg-bubble {
  max-width: 100%;
  padding: 9px 12px;
  border-radius: var(--im-radius-md);
  color: var(--im-text);
  font-size: var(--im-font-14);
  line-height: 1.6;
  white-space: pre-wrap;
}

.msg-bubble--in {
  border: 1px solid var(--im-border-weak);
  background: var(--im-bg-bubble-in);
}

.msg-bubble--out {
  border: 1px solid var(--im-accent-border);
  background: var(--im-bg-bubble-out);
}

/* 卡片：宽度上限由外层 .msg-content（62%）控制，这里只占满可用宽度 */
.msg-card {
  display: flex;
  max-width: 100%;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--im-border-weak);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-bubble-in);
  font-size: var(--im-font-14);
  line-height: 1.6;
}

.msg-card--in {
  background: var(--im-bg-bubble-in);
}

.msg-card--out {
  border-color: var(--im-accent-border);
  background: var(--im-bg-bubble-out);
}

.msg-card--record {
  cursor: pointer;
}

/* 转发来源：与文本气泡同一行样式 */
.msg-forward {
  display: block;
  margin-bottom: 4px;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-regular);
  line-height: 16px;
}

.msg-card__head {
  display: flex;
  gap: 8px;
  align-items: center;
  min-width: 0;
}

.msg-card__title {
  min-width: 0;
  flex: 1;
  color: var(--im-text);
  font-weight: var(--im-weight-semibold);
}

/* 来源应用名：不抢标题视觉，只在右上角做一个淡淡的归属标记 */
.msg-card__source {
  flex: none;
  color: var(--im-text-quaternary);
  font-size: 11px;
  font-weight: var(--im-weight-regular);
  line-height: 16px;
  white-space: nowrap;
}

/* 正文最多 3 行：超过就省略，不让一张卡片把整屏顶走 */
.msg-card__text {
  display: -webkit-box;
  overflow: hidden;
  color: var(--im-text-secondary);
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
}

.msg-card__meta {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.msg-card__fields {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.msg-card__field {
  display: flex;
  gap: var(--im-space-3);
  align-items: baseline;
  min-width: 0;
}

/* label 固定宽度、左侧灰字：多行 value 的左边缘才对得齐 */
.msg-card__label {
  width: 88px;
  max-width: 45%;
  flex: none;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
}

/* 长字符串 / 换行 / emoji 都交给 im-break + word-break 换行 */
.msg-card__value {
  min-width: 0;
  flex: 1;
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  overflow-wrap: anywhere;
  word-break: break-word;
}

.msg-card__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding-top: 2px;
  border-top: 1px solid var(--im-border-weak);
}

.msg-card__action {
  display: inline-flex;
  gap: 5px;
  align-items: center;
  padding: 3px 10px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
  line-height: 18px;
  cursor: pointer;
}

.msg-card__action:hover:not(:disabled) {
  border-color: var(--im-accent-border);
  color: var(--im-accent);
}

.msg-card__action:disabled {
  color: var(--im-text-tertiary);
  cursor: not-allowed;
}

/* 转圈：纯 CSS 边框，不引入额外图标依赖 */
.msg-card__spinner {
  width: 10px;
  height: 10px;
  flex: none;
  border: 2px solid var(--im-border);
  border-top-color: var(--im-accent);
  border-radius: 999px;
  animation: msg-card-spin 0.7s linear infinite;
}

@keyframes msg-card-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .msg-card__spinner {
    animation-duration: 1.4s;
  }
}
</style>
