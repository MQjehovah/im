<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import AppIcon from './AppIcon.vue'
import {
  EMOJI_CATEGORIES,
  EMOJI_QUICK_REACTIONS,
  filterEmoji,
  readRecentEmojis,
  rememberEmoji,
  type EmojiItem
} from '../lib/emoji.ts'

/**
 * 通用表情选择面板：输入框插入与消息回应共用。
 * 顶部快捷回应 + 最近使用，下面按分类浏览；点击外部或 Esc 关闭。
 */
const props = withDefaults(
  defineProps<{
    title?: string
    /** 是否显示顶部快捷回应行（默认显示） */
    quick?: boolean
  }>(),
  { title: '表情', quick: true }
)

const emit = defineEmits<{ select: [emoji: string]; close: [] }>()

const rootRef = ref<HTMLElement | null>(null)
const recent = ref<string[]>(readRecentEmojis())
const activeCategory = ref<string>(
  EMOJI_CATEGORIES[0]?.id ?? 'common'
)
const query = ref('')

const quickItems = computed<EmojiItem[]>(() =>
  EMOJI_QUICK_REACTIONS.map((emoji) => ({
    emoji,
    label: queryLabel(emoji)
  }))
)

function queryLabel(emoji: string): string {
  for (const category of EMOJI_CATEGORIES) {
    const hit = category.items.find((item) => item.emoji === emoji)
    if (hit !== undefined) return hit.label
  }
  return '表情'
}

const displayedItems = computed<EmojiItem[]>(() =>
  filterEmoji(query.value, query.value.trim() === '' ? activeCategory.value : undefined)
)

const recentItems = computed<EmojiItem[]>(() =>
  recent.value.map((emoji) => ({ emoji, label: queryLabel(emoji) }))
)

function choose(emoji: string): void {
  recent.value = rememberEmoji(emoji)
  emit('select', emoji)
}

function onDocumentPointerDown(event: PointerEvent): void {
  const root = rootRef.value
  if (root === null) return
  const target = event.target
  if (target instanceof Node && root.contains(target)) return
  emit('close')
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.stopPropagation()
    emit('close')
  }
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerDown)
  document.addEventListener('keydown', onDocumentKeydown, true)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown)
  document.removeEventListener('keydown', onDocumentKeydown, true)
})
</script>

<template>
  <section
    ref="rootRef"
    class="emoji-picker"
    role="dialog"
    :aria-label="props.title"
    @click.stop
    @pointerdown.stop
  >
    <header class="emoji-picker__head">
      <span class="emoji-picker__title">{{ props.title }}</span>
      <button
        type="button"
        class="emoji-picker__close"
        title="关闭表情选择"
        aria-label="关闭表情选择"
        @click="emit('close')"
      >
        <AppIcon name="close" :size="14" />
      </button>
    </header>

    <div v-if="props.quick" class="emoji-picker__quick" aria-label="快捷回应">
      <button
        v-for="item in quickItems"
        :key="item.emoji"
        type="button"
        class="emoji-picker__quick-btn"
        :title="item.label"
        :aria-label="item.label"
        @click="choose(item.emoji)"
      >
        {{ item.emoji }}
      </button>
    </div>

    <div v-if="query.trim() === '' && recentItems.length > 0" class="emoji-picker__recent">
      <p class="emoji-picker__section-label">最近使用</p>
      <div class="emoji-picker__grid emoji-picker__grid--recent">
        <button
          v-for="item in recentItems"
          :key="`recent-${item.emoji}`"
          type="button"
          class="emoji-btn"
          :title="item.label"
          :aria-label="item.label"
          @click="choose(item.emoji)"
        >
          {{ item.emoji }}
        </button>
      </div>
    </div>

    <div class="emoji-picker__search">
      <input
        v-model="query"
        type="search"
        class="emoji-picker__input"
        placeholder="搜索表情名称"
        aria-label="搜索表情名称"
      />
    </div>

    <nav v-if="query.trim() === ''" class="emoji-picker__tabs" aria-label="表情分类">
      <button
        v-for="category in EMOJI_CATEGORIES"
        :key="category.id"
        type="button"
        class="emoji-picker__tab"
        :class="{ 'is-active': activeCategory === category.id }"
        :aria-pressed="activeCategory === category.id"
        @click="activeCategory = category.id"
      >
        {{ category.label }}
      </button>
    </nav>

    <div class="emoji-picker__grid emoji-picker__body im-scroll">
      <button
        v-for="item in displayedItems"
        :key="`${item.emoji}-${item.label}`"
        type="button"
        class="emoji-btn"
        :title="item.label"
        :aria-label="item.label"
        @click="choose(item.emoji)"
      >
        {{ item.emoji }}
      </button>
      <p v-if="displayedItems.length === 0" class="emoji-picker__empty">没有匹配的表情</p>
    </div>
  </section>
</template>

<style scoped>
.emoji-picker {
  z-index: var(--im-z-popover, 60);
  display: flex;
  width: 312px;
  max-width: calc(100vw - 24px);
  max-height: min(420px, 70dvh);
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
  box-shadow: var(--im-shadow-md, 0 12px 32px rgba(15, 23, 42, 0.14));
  color: var(--im-text);
}

.emoji-picker__head {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  padding: 8px 8px 4px 12px;
}

.emoji-picker__title {
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-semibold);
}

.emoji-picker__close {
  display: grid;
  width: 28px;
  height: 28px;
  place-items: center;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-tertiary);
}

.emoji-picker__close:hover {
  background: var(--im-bg-subtle);
  color: var(--im-text);
}

.emoji-picker__quick {
  display: flex;
  flex: none;
  gap: 2px;
  padding: 2px 8px 6px;
  border-bottom: 1px solid var(--im-border-weak);
}

.emoji-picker__quick-btn {
  display: grid;
  width: 36px;
  height: 32px;
  flex: 1;
  place-items: center;
  border-radius: var(--im-radius-sm);
  font-size: 20px;
  line-height: 1;
}

.emoji-picker__quick-btn:hover {
  background: var(--im-bg-subtle);
}

.emoji-picker__recent {
  flex: none;
  padding: 6px 8px 2px;
}

.emoji-picker__section-label {
  padding: 0 4px 2px;
  color: var(--im-text-tertiary);
  font-size: 11px;
  line-height: 16px;
}

.emoji-picker__search {
  flex: none;
  padding: 4px 8px 6px;
}

.emoji-picker__input {
  width: 100%;
  height: 30px;
  padding: 0 8px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-subtle);
  color: var(--im-text);
  font-size: 13px;
  outline: none;
}

.emoji-picker__input:focus {
  border-color: var(--im-accent);
  box-shadow: 0 0 0 2px var(--im-accent-soft);
}

.emoji-picker__tabs {
  display: flex;
  flex: none;
  gap: 2px;
  padding: 0 8px 4px;
  overflow-x: auto;
}

.emoji-picker__tab {
  flex: none;
  height: 26px;
  padding: 0 8px;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-secondary);
  font-size: 12px;
}

.emoji-picker__tab:hover {
  background: var(--im-bg-subtle);
}

.emoji-picker__tab.is-active {
  background: var(--im-accent-soft);
  color: var(--im-accent);
  font-weight: var(--im-weight-semibold);
}

.emoji-picker__grid {
  display: grid;
  grid-template-columns: repeat(8, 1fr);
  gap: 2px;
}

.emoji-picker__grid--recent {
  grid-template-columns: repeat(8, 1fr);
}

.emoji-picker__body {
  min-height: 0;
  flex: 1;
  padding: 4px 8px 8px;
  overflow-y: auto;
}

.emoji-btn {
  display: grid;
  width: 100%;
  min-width: 28px;
  height: 32px;
  place-items: center;
  border-radius: var(--im-radius-sm);
  font-size: 20px;
  line-height: 1;
}

.emoji-btn:hover,
.emoji-btn:focus-visible {
  background: var(--im-bg-subtle);
  outline: none;
}

.emoji-btn:focus-visible {
  box-shadow: 0 0 0 2px var(--im-accent-soft);
}

.emoji-picker__empty {
  grid-column: 1 / -1;
  padding: 16px 0;
  color: var(--im-text-tertiary);
  font-size: 12px;
  text-align: center;
}

@media (max-width: 767px) {
  .emoji-picker {
    width: calc(100vw - 24px);
    max-height: 46dvh;
  }

  .emoji-btn,
  .emoji-picker__quick-btn {
    height: 40px;
    font-size: 22px;
  }
}
</style>
