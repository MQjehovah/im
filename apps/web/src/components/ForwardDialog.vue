<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { ElButton, ElInput } from 'element-plus'
import AppIcon from './AppIcon.vue'
import type { Conversation } from '../stores/chat.ts'

/**
 * 转发目标选择弹窗：搜索 + 勾选会话（单聊或群），可多选。
 *
 * 弹窗只负责「选哪些会话」，不构造消息内容——正文快照与 `forwardFrom` 由调用方
 * 用 `lib/forward.ts` 生成，避免这里不小心把原消息的 id 带出去。
 */
const props = defineProps<{
  /** single：单条转发；merged：合并转发（副标题里说明会带走几条快照） */
  mode: 'single' | 'merged'
  /** 合并转发时选中的消息条数（单条模式忽略） */
  recordCount: number
  /** 可选目标：直接消费 store 的会话列表，不额外发请求 */
  conversations: Conversation[]
}>()

const emit = defineEmits<{
  close: []
  confirm: [ids: string[]]
}>()

const q = ref('')
const picked = ref<string[]>([])
const searchRef = ref<InstanceType<typeof ElInput> | null>(null)

/** 单聊用对方姓名，群聊用群名：和会话列表里的展示名保持一致 */
function conversationTitle(conversation: Conversation): string {
  const peerName = conversation.peer?.name.trim() ?? ''
  if (peerName !== '') return peerName
  const name = conversation.name.trim()
  if (name !== '') return name
  return conversation.type === 'group' ? '群聊' : '会话'
}

function conversationMeta(conversation: Conversation): string {
  if (conversation.type === 'group') {
    const count = conversation.memberCount ?? 0
    return count > 0 ? `群聊 · ${count} 人` : '群聊'
  }
  const dept = conversation.peer?.dept.trim() ?? ''
  return dept === '' ? '单聊' : `单聊 · ${dept}`
}

/** 搜索匹配展示名（群名 / 对方姓名）；空关键词显示全部 */
const filtered = computed<Conversation[]>(() => {
  const keyword = q.value.trim().toLowerCase()
  if (keyword === '') return props.conversations
  return props.conversations.filter((conversation) => {
    const haystack = [conversationTitle(conversation), conversation.name, conversation.peer?.name ?? '']
      .join(' ')
      .toLowerCase()
    return haystack.includes(keyword)
  })
})

function isPicked(id: string): boolean {
  return picked.value.includes(id)
}

function toggle(conversation: Conversation): void {
  picked.value = isPicked(conversation.id)
    ? picked.value.filter((id) => id !== conversation.id)
    : [...picked.value, conversation.id]
}

const canConfirm = computed(() => picked.value.length > 0)

function close(): void {
  emit('close')
}

function confirm(): void {
  if (!canConfirm.value) return
  emit('confirm', [...picked.value])
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    close()
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  void nextTick(() => {
    // 打开即聚焦搜索框：目标是「快速找到会话」，不该再点一下
    const instance = searchRef.value as unknown as { focus?: () => void } | null
    instance?.focus?.()
  })
})

// 组件卸载时摘掉监听（Teleport 里的弹窗由 v-if 控制）
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <Teleport to="body">
    <div class="fwd" role="dialog" aria-modal="true" aria-label="转发消息" @click.self="close">
      <div class="fwd__panel">
        <header class="fwd__head">
          <div class="fwd__head-text">
            <h2 class="fwd__title">转发</h2>
            <p v-if="mode === 'merged'" class="fwd__subtitle im-num">
              合并 {{ recordCount }} 条消息为一条聊天记录
            </p>
          </div>
          <button type="button" class="im-icon-btn" title="关闭" aria-label="关闭" @click="close">
            <AppIcon name="close" :size="18" />
          </button>
        </header>

        <div class="fwd__field">
          <ElInput ref="searchRef" v-model="q" placeholder="搜索会话名称或对方姓名" clearable>
            <template #prefix>
              <AppIcon name="search" :size="15" />
            </template>
          </ElInput>
        </div>

        <ul v-if="filtered.length > 0" class="fwd__list im-scroll">
          <li v-for="conversation in filtered" :key="conversation.id">
            <button
              type="button"
              class="fwd__item"
              :class="{ 'is-picked': isPicked(conversation.id) }"
              :aria-pressed="isPicked(conversation.id)"
              @click="toggle(conversation)"
            >
              <span class="fwd__check" aria-hidden="true">
                <AppIcon v-if="isPicked(conversation.id)" name="check" :size="12" />
              </span>
              <span class="fwd__item-text">
                <span class="fwd__item-name im-truncate">{{ conversationTitle(conversation) }}</span>
                <span class="fwd__item-meta im-truncate">{{ conversationMeta(conversation) }}</span>
              </span>
            </button>
          </li>
        </ul>
        <p v-else class="fwd__empty">
          {{ conversations.length === 0 ? '还没有可以转发的会话' : '没有匹配的会话' }}
        </p>

        <footer class="fwd__foot">
          <span class="fwd__count im-num">已选 {{ picked.length }} 个会话</span>
          <div class="fwd__actions">
            <ElButton @click="close">取消</ElButton>
            <ElButton type="primary" :disabled="!canConfirm" @click="confirm">转发</ElButton>
          </div>
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.fwd {
  position: fixed;
  inset: 0;
  z-index: var(--im-z-dialog);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--im-space-8);
  background: var(--im-overlay);
}

.fwd__panel {
  display: flex;
  width: 100%;
  max-width: 440px;
  max-height: min(560px, calc(100dvh - 48px));
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
}

.fwd__head {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-3);
  padding: 12px 10px 12px 20px;
  border-bottom: 1px solid var(--im-border-weak);
}

.fwd__head-text {
  min-width: 0;
}

.fwd__title {
  font-size: var(--im-font-16);
  font-weight: var(--im-weight-semibold);
}

.fwd__subtitle {
  margin-top: 2px;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.fwd__field {
  flex: none;
  padding: 12px 20px;
}

.fwd__list {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  overflow-y: auto;
  padding: 0 8px 8px;
}

.fwd__item {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border-radius: var(--im-radius-sm);
  text-align: left;
}

.fwd__item:hover {
  background: var(--im-bg-hover);
}

.fwd__item.is-picked {
  background: var(--im-accent-soft);
}

.fwd__check {
  display: grid;
  width: 18px;
  height: 18px;
  flex: none;
  place-items: center;
  border: 1px solid var(--im-border);
  border-radius: 4px;
  background: var(--im-bg-surface);
  color: var(--im-accent);
}

.fwd__item.is-picked .fwd__check {
  border-color: var(--im-accent);
}

.fwd__item-text {
  display: flex;
  min-width: 0;
  flex-direction: column;
}

.fwd__item-name {
  color: var(--im-text);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-medium);
}

.fwd__item-meta {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.fwd__empty {
  padding: var(--im-space-9) var(--im-space-6);
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  text-align: center;
}

.fwd__foot {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-4);
  padding: 10px 16px 10px 20px;
  border-top: 1px solid var(--im-border-weak);
}

.fwd__count {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.fwd__actions {
  display: flex;
  gap: var(--im-space-3);
}
</style>
