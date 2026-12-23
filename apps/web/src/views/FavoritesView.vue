<script setup lang="ts">
import { onMounted } from 'vue'
import { ElButton } from 'element-plus'
import AppEmptyArt from '../components/AppEmptyArt.vue'
import AppIcon from '../components/AppIcon.vue'
import SkeletonList from '../components/SkeletonList.vue'
import { formatMessageTime } from '../lib/messageTime.ts'
import { useChatStore, type FavoriteItem, type JumpTarget } from '../stores/chat.ts'

/**
 * 收藏页：列出「我收藏过的消息」。
 *
 * 列表内容是**快照**——原消息撤回、会话解散之后这里仍然读得到，
 * 所以每条都直接渲染快照字段，不再回原会话取正文。
 * 点击一条 → 交给 App 切回消息页并跳到原消息；跳转失败只给一句提示，不影响阅读快照。
 */

const emit = defineEmits<{ 'open-message': [target: JumpTarget]; back: [] }>()

const chat = useChatStore()

onMounted(() => {
  void chat.loadFavorites({ reset: true })
})

function reload(): void {
  void chat.loadFavorites({ reset: true })
}

function loadMore(): void {
  void chat.loadMoreFavorites()
}

/** 非文本消息的正文快照可能是空串：给一个类型占位，别让卡片看起来是空的 */
function previewText(item: FavoriteItem): string {
  if (item.text !== '') return item.text
  switch (item.type) {
    case 'image':
      return '[图片]'
    case 'file':
      return '[文件]'
    case 'voice':
      return '[语音]'
    case 'card':
      return '[卡片]'
    default:
      return '（无正文）'
  }
}

function favoritedAt(item: FavoriteItem): string {
  return formatMessageTime(item.favoritedAt)
}

function open(item: FavoriteItem): void {
  emit('open-message', {
    conversationId: item.conversationId,
    messageId: item.messageId,
    seq: item.seq
  })
}

async function remove(item: FavoriteItem): Promise<void> {
  await chat.unfavorite(item.messageId)
}
</script>

<template>
  <main class="favorites">
    <section class="favorites__pane">
      <header class="favorites__head">
        <button
          type="button"
          class="favorites__back"
          title="返回"
          aria-label="返回"
          @click="emit('back')"
        >
          <AppIcon name="chevron-left" :size="20" />
        </button>
        <div class="favorites__head-text">
          <h1 class="favorites__title">收藏</h1>
          <p class="favorites__subtitle">有价值的对话留在这里，原消息撤回也不影响</p>
        </div>
        <ElButton text title="刷新收藏列表" :disabled="chat.favoritesLoading" @click="reload">
          <AppIcon name="refresh" :size="16" />
          <span class="favorites__reload">刷新</span>
        </ElButton>
      </header>

      <SkeletonList
        v-if="chat.favoritesLoading && chat.favorites.length === 0"
        variant="conversation"
        :rows="6"
      />

      <div v-else-if="chat.favorites.length === 0" class="empty">
        <AppEmptyArt variant="favorites" :size="108" class="empty__art" />
        <p class="empty__title">还没有收藏</p>
        <p class="empty__text">
          把鼠标移到消息上，点星标就能收藏。<br />原文被撤回后，收藏里的那句话依然读得到。
        </p>
      </div>

      <ul v-else class="favorites__list im-scroll">
        <li v-for="item in chat.favorites" :key="item.messageId" class="fav">
          <button
            type="button"
            class="fav__main"
            :title="`跳到原消息（${item.conversationName}）`"
            @click="open(item)"
          >
            <span class="fav__star" aria-hidden="true">
              <AppIcon name="star-filled" :size="14" />
            </span>
            <span class="fav__body">
              <span class="fav__meta">
                <span class="fav__sender im-truncate">{{ item.senderName }}</span>
                <span class="fav__sep" aria-hidden="true">·</span>
                <span class="fav__conv im-truncate">{{ item.conversationName }}</span>
                <span class="fav__time im-num">收藏于 {{ favoritedAt(item) }}</span>
              </span>
              <span class="fav__text im-break">{{ previewText(item) }}</span>
              <span v-if="item.note !== null" class="fav__note im-break">备注：{{ item.note }}</span>
            </span>
          </button>
          <button
            type="button"
            class="fav__remove"
            title="取消收藏"
            :aria-label="`取消收藏：${previewText(item)}`"
            @click="remove(item)"
          >
            取消收藏
          </button>
        </li>
      </ul>

      <footer v-if="chat.favoritesNextBefore !== null" class="favorites__more">
        <ElButton size="small" text :disabled="chat.favoritesLoading" @click="loadMore">
          {{ chat.favoritesLoading ? '加载中…' : '加载更多' }}
        </ElButton>
      </footer>
    </section>
  </main>
</template>

<style scoped>
.favorites {
  display: flex;
  min-width: 0;
  flex: 1;
  height: 100%;
  background: var(--im-bg-surface);
}

.favorites__pane {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
}

.favorites__head {
  display: flex;
  height: var(--im-header-height);
  flex: none;
  align-items: center;
  gap: var(--im-space-2);
  padding: 0 12px 0 6px;
  border-bottom: 1px solid var(--im-border-weak);
}

.favorites__back {
  display: grid;
  width: 40px;
  height: 40px;
  flex: none;
  place-items: center;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-secondary);
  transition:
    background-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.favorites__back:hover {
  background: var(--im-bg-hover);
  color: var(--im-text);
}

.favorites__head-text {
  min-width: 0;
  flex: 1;
}

.favorites__title {
  font-size: var(--im-font-16);
  font-weight: var(--im-weight-semibold);
  line-height: 22px;
}

.favorites__subtitle {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 16px;
}

.favorites__reload {
  margin-left: 4px;
  font-size: var(--im-font-13);
}

.favorites__list {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px 24px;
  overflow-y: auto;
  list-style: none;
}

.fav {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  border-radius: var(--im-radius-sm);
  transition: background-color var(--im-duration) var(--im-ease);
}

.fav:hover {
  background: var(--im-bg-hover);
}

.fav__main {
  display: flex;
  min-width: 0;
  flex: 1;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 8px;
  text-align: left;
}

.fav__star {
  display: grid;
  width: 24px;
  height: 24px;
  flex: none;
  place-items: center;
  border-radius: var(--im-radius-sm);
  background: var(--im-warning-soft);
  color: var(--im-warning);
}

.fav__body {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 3px;
}

.fav__meta {
  display: flex;
  min-width: 0;
  align-items: baseline;
  gap: 6px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
}

.fav__sender {
  max-width: 140px;
  color: var(--im-text-secondary);
  font-weight: var(--im-weight-medium);
}

.fav__conv {
  max-width: 220px;
}

.fav__time {
  margin-left: auto;
  flex: none;
}

.fav__text {
  color: var(--im-text);
  font-size: var(--im-font-13);
  line-height: var(--im-leading-13);
}

.fav__note {
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.fav__remove {
  flex: none;
  margin: 10px 10px 0 0;
  padding: 2px 6px;
  border-radius: 4px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  opacity: 0;
  transition:
    opacity var(--im-duration) var(--im-ease),
    background-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.fav:hover .fav__remove,
.fav__remove:focus-visible {
  opacity: 1;
}

/* 触屏没有 hover：取消收藏按钮常驻显示，否则手机上无法取消收藏 */
@media (hover: none) {
  .fav__remove {
    opacity: 1;
  }
}

.fav__remove:hover {
  background: var(--im-danger-soft);
  color: var(--im-danger);
}

.favorites__more {
  display: flex;
  flex: none;
  justify-content: center;
  padding: 8px 0 16px;
}

.empty {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 24px;
  text-align: center;
}

.empty__art {
  margin-bottom: 6px;
}

.empty__title {
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-medium);
}

.empty__text {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  line-height: 20px;
}

/* 手机：单栏收藏列表，左右留白收窄，取消收藏按钮保持可点 */
@media (max-width: 767px) {
  .favorites__head {
    padding: 0 12px;
  }

  .favorites__subtitle {
    display: none;
  }

  .favorites__list {
    padding: 6px 8px 20px;
  }

  .fav__main {
    padding: 12px 8px;
  }

  .fav__remove {
    min-width: 44px;
    min-height: 44px;
  }
}
</style>
