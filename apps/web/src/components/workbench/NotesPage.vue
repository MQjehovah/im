<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElButton } from 'element-plus'
import { ApiError } from '../../api.ts'
import AppIcon from '../AppIcon.vue'
import { formatMessageTime } from '../../lib/messageTime.ts'
import {
  sortNotesByUpdated,
  type RagNoteSummary,
  type RagNotebook,
  type RagSearchHit
} from '../../lib/workbench.ts'
import { notesApi } from '../../lib/workbenchApi.ts'

export interface OpenNoteRequest {
  noteId: string | null
  initialNotebookId: string | null
  notebooks: RagNotebook[]
}

/**
 * 笔记列表页：复用 IM 后端 notes 插件（代理 RAG）的笔记本、列表、最近访问与语义搜索。
 */
const emit = defineEmits<{ back: []; openNote: [request: OpenNoteRequest] }>()

const loading = ref(false)
const error = ref('')
const notebooks = ref<RagNotebook[]>([])
const notes = ref<RagNoteSummary[]>([])
const recent = ref<RagNoteSummary[]>([])
const notebookFilter = ref<string | null>(null)
const keyword = ref('')
const searchInput = ref('')
const searching = ref(false)
const searchError = ref('')
const searchHits = ref<RagSearchHit[] | null>(null)
const searchedQuery = ref('')

function messageOf(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback
}

async function reload(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    const [books, list, recentList] = await Promise.all([
      notesApi.listNotebooks(),
      notesApi.listNotes({ pageSize: 100 }),
      notesApi.listRecentNotes(8)
    ])
    notebooks.value = books
    notes.value = list
    recent.value = recentList
    if (notebookFilter.value !== null && !books.some((book) => book.id === notebookFilter.value)) {
      notebookFilter.value = null
    }
  } catch (err) {
    error.value = messageOf(err, '笔记加载失败，请稍后重试')
  } finally {
    loading.value = false
  }
}

function notebookName(id: string): string {
  if (id === '') return '未分类'
  return notebooks.value.find((book) => book.id === id)?.name ?? '未分类'
}

function openNote(id: string): void {
  emit('openNote', {
    noteId: id,
    initialNotebookId: null,
    notebooks: notebooks.value
  })
}

function createNote(): void {
  emit('openNote', {
    noteId: null,
    initialNotebookId: notebookFilter.value,
    notebooks: notebooks.value
  })
}

function openRag(): void {
  window.open('/rag/notes', '_blank', 'noopener,noreferrer')
}

async function semanticSearch(): Promise<void> {
  const query = searchInput.value.trim()
  keyword.value = query
  if (query === '') {
    searchHits.value = null
    searchError.value = ''
    return
  }
  if (searching.value) return
  searching.value = true
  searchError.value = ''
  try {
    const hits = await notesApi.searchNotes(query, 20)
    searchHits.value = hits
    searchedQuery.value = query
  } catch (err) {
    searchError.value = messageOf(err, '语义搜索失败，请稍后重试')
  } finally {
    searching.value = false
  }
}

function onSearchInput(): void {
  if (searchInput.value.trim() === '') {
    keyword.value = ''
    searchHits.value = null
    searchError.value = ''
    searchedQuery.value = ''
  }
}

function clearSearch(): void {
  searchInput.value = ''
  keyword.value = ''
  searchHits.value = null
  searchError.value = ''
  searchedQuery.value = ''
}

const filteredNotes = computed(() => {
  const needle = keyword.value.trim().toLowerCase()
  const list = notes.value.filter((note) => {
    if (notebookFilter.value !== null && note.notebookId !== notebookFilter.value) return false
    if (needle !== '' && !note.title.toLowerCase().includes(needle)) return false
    return true
  })
  return sortNotesByUpdated(list)
})

const showSearchResults = computed(
  () => keyword.value.trim() !== '' && (searchHits.value !== null || searchError.value !== '')
)

const showRecent = computed(
  () => notebookFilter.value === null && keyword.value.trim() === '' && recent.value.length > 0
)

function timeLabel(note: RagNoteSummary): string {
  const iso = note.updatedAt ?? note.createdAt
  return iso === null ? '' : formatMessageTime(iso)
}

function notebookLabel(note: RagNoteSummary): string {
  return note.notebookId === '' ? '未分类' : notebookName(note.notebookId)
}

function hitContent(hit: RagSearchHit): string {
  const text = hit.content.replace(/\s+/g, ' ').trim()
  return text.length > 220 ? `${text.slice(0, 220)}…` : text
}

onMounted(() => {
  void reload()
})
</script>

<template>
  <main class="notes-page">
    <header class="wb-page-head">
      <button type="button" class="wb-page-back" title="返回" aria-label="返回" @click="emit('back')">
        <AppIcon name="chevron-left" :size="20" />
      </button>
      <div class="wb-page-head__text">
        <h1 class="wb-page-title">笔记</h1>
      </div>
      <div class="wb-page-head__actions">
        <ElButton text title="在 RAG 中打开" @click="openRag">
          <AppIcon name="external" :size="16" />
          <span class="wb-btn-text">RAG 网页端</span>
        </ElButton>
        <ElButton text title="刷新" :disabled="loading" @click="reload">
          <AppIcon name="refresh" :size="16" />
          <span class="wb-btn-text">刷新</span>
        </ElButton>
        <ElButton type="primary" @click="createNote">
          <AppIcon name="plus" :size="16" />
          <span class="wb-btn-text">新建笔记</span>
        </ElButton>
      </div>
    </header>

    <div class="notes-page__toolbar">
      <div class="notes-page__search">
        <AppIcon name="search" :size="17" />
        <input
          v-model="searchInput"
          class="notes-page__search-input"
          type="search"
          placeholder="筛选笔记标题，回车进行语义搜索"
          aria-label="搜索笔记"
          @input="onSearchInput"
          @keyup.enter="semanticSearch"
        />
        <button
          v-if="searchInput !== ''"
          type="button"
          class="notes-page__search-clear"
          title="清除"
          aria-label="清除搜索"
          @click="clearSearch"
        >
          <AppIcon name="close" :size="15" />
        </button>
        <button
          type="button"
          class="notes-page__search-ai"
          title="语义搜索"
          aria-label="语义搜索"
          :disabled="searching"
          @click="semanticSearch"
        >
          <AppIcon name="sparkles" :size="16" />
          <span>{{ searching ? '搜索中…' : '语义搜索' }}</span>
        </button>
      </div>

      <div v-if="notebooks.length > 0" class="notes-page__books">
        <button
          type="button"
          class="wb-chip"
          :class="{ 'is-active': notebookFilter === null }"
          @click="notebookFilter = null"
        >
          全部
        </button>
        <button
          v-for="book in notebooks"
          :key="book.id"
          type="button"
          class="wb-chip"
          :class="{ 'is-active': notebookFilter === book.id }"
          @click="notebookFilter = notebookFilter === book.id ? null : book.id"
        >
          <span v-if="book.icon !== ''">{{ book.icon }}</span>
          <span>{{ book.name }}</span>
        </button>
      </div>
    </div>

    <div class="notes-page__body im-scroll">
      <div class="notes-page__inner">
        <div v-if="error !== ''" class="wb-banner wb-banner--danger" role="alert">
          <AppIcon name="warning" :size="15" />
          <span class="wb-banner__text">{{ error }}</span>
          <button type="button" class="wb-banner__action" @click="reload">重试</button>
        </div>

        <div v-if="loading && notes.length === 0" class="wb-loading">正在加载笔记…</div>

        <div v-else-if="searching" class="wb-loading">正在语义搜索…</div>

        <template v-else-if="showSearchResults">
          <div v-if="searchError !== ''" class="wb-banner wb-banner--danger" role="alert">
            <AppIcon name="warning" :size="15" />
            <span class="wb-banner__text">{{ searchError }}</span>
          </div>
          <section v-if="searchError === ''" class="notes-page__section">
            <div class="notes-page__section-head">
              <h2 class="notes-page__section-title">语义搜索「{{ searchedQuery }}」</h2>
              <span class="notes-page__section-count im-num">{{ searchHits?.length ?? 0 }} 条结果</span>
            </div>
            <div v-if="(searchHits?.length ?? 0) === 0" class="wb-empty">
              <span class="wb-empty__icon"><AppIcon name="search" :size="24" /></span>
              <p class="wb-empty__title">没有找到相关笔记</p>
              <p class="wb-empty__text">换个关键词再试试，或清除搜索查看全部笔记。</p>
              <ElButton size="small" @click="clearSearch">清除搜索</ElButton>
            </div>
            <ul v-else class="notes-page__list">
              <li v-for="hit in searchHits ?? []" :key="`${hit.id}-${hit.source}`" class="note-card">
                <button type="button" class="note-card__main" @click="openNote(hit.id)">
                  <span class="note-card__icon" aria-hidden="true">🔎</span>
                  <span class="note-card__body">
                    <span class="note-card__title im-truncate">{{ hit.title }}</span>
                    <span class="note-card__excerpt">{{ hitContent(hit) }}</span>
                    <span class="note-card__meta">
                      <span v-if="hit.source !== ''" class="note-card__book">{{ hit.source }}</span>
                      <span v-if="hit.score > 0" class="im-num">相关度 {{ hit.score.toFixed(2) }}</span>
                    </span>
                  </span>
                </button>
              </li>
            </ul>
          </section>
        </template>

        <template v-else>
          <section v-if="showRecent" class="notes-page__section">
            <div class="notes-page__section-head">
              <h2 class="notes-page__section-title">最近访问</h2>
            </div>
            <div class="notes-page__recent">
              <button
                v-for="item in recent"
                :key="item.id"
                type="button"
                class="notes-page__recent-chip"
                @click="openNote(item.id)"
              >
                <span>{{ item.icon === '' ? '📄' : item.icon }}</span>
                <span class="im-truncate">{{ item.title }}</span>
              </button>
            </div>
          </section>

          <section class="notes-page__section">
            <div class="notes-page__section-head">
              <h2 class="notes-page__section-title">
                全部笔记
                <span class="notes-page__section-count im-num">{{ filteredNotes.length }}</span>
              </h2>
            </div>

            <div v-if="filteredNotes.length === 0" class="wb-empty">
              <span class="wb-empty__icon"><AppIcon name="note" :size="26" /></span>
              <p class="wb-empty__title">
                {{ keyword.trim() !== '' || notebookFilter !== null ? '没有匹配的笔记' : '还没有笔记' }}
              </p>
              <p class="wb-empty__text">
                {{
                  keyword.trim() !== '' || notebookFilter !== null
                    ? '调整筛选条件，或者新建一条笔记。'
                    : '新建第一条笔记，保存后自动同步到 RAG 知识库。'
                }}
              </p>
              <ElButton type="primary" @click="createNote">新建笔记</ElButton>
            </div>

            <ul v-else class="notes-page__list">
              <li v-for="note in filteredNotes" :key="note.id" class="note-card">
                <button type="button" class="note-card__main" @click="openNote(note.id)">
                  <span class="note-card__icon" aria-hidden="true">
                    {{ note.icon === '' ? '📄' : note.icon }}
                  </span>
                  <span class="note-card__body">
                    <span class="note-card__title im-truncate">{{ note.title }}</span>
                    <span class="note-card__meta">
                      <span class="note-card__book">{{ notebookLabel(note) }}</span>
                      <span v-if="timeLabel(note) !== ''" class="im-num">{{ timeLabel(note) }}</span>
                    </span>
                  </span>
                  <AppIcon name="chevron-right" :size="16" class="note-card__arrow" />
                </button>
              </li>
            </ul>
          </section>
        </template>
      </div>
    </div>
  </main>
</template>

<style scoped>
.notes-page {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  background: var(--im-bg-app);
}

.notes-page__toolbar {
  flex: none;
  padding: 10px 20px 10px;
  border-bottom: 1px solid var(--im-border-weak);
  background: var(--im-bg-surface);
}

.notes-page__search {
  display: flex;
  max-width: 860px;
  align-items: center;
  gap: 8px;
  margin: 0 auto;
  padding: 4px 6px 4px 12px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-full);
  background: var(--im-bg-subtle);
  color: var(--im-text-tertiary);
  transition:
    border-color var(--im-duration) var(--im-ease),
    background-color var(--im-duration) var(--im-ease);
}

.notes-page__search:focus-within {
  border-color: var(--im-accent-border);
  background: var(--im-bg-surface);
}

.notes-page__search-input {
  min-width: 0;
  flex: 1;
  height: 32px;
  padding: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--im-text);
  font: inherit;
  font-size: var(--im-font-14);
}

.notes-page__search-input::-webkit-search-cancel-button {
  display: none;
}

.notes-page__search-clear {
  display: grid;
  width: 26px;
  height: 26px;
  flex: none;
  place-items: center;
  border-radius: 50%;
  color: var(--im-text-tertiary);
}

.notes-page__search-clear:hover {
  background: var(--im-bg-hover);
  color: var(--im-text);
}

.notes-page__search-ai {
  display: inline-flex;
  height: 32px;
  flex: none;
  align-items: center;
  gap: 5px;
  padding: 0 12px;
  border-radius: var(--im-radius-full);
  background: var(--im-accent-soft);
  color: var(--im-accent);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-medium);
  transition: background-color var(--im-duration) var(--im-ease);
}

.notes-page__search-ai:hover:not(:disabled) {
  background: var(--im-accent-soft-hover);
}

.notes-page__search-ai:disabled {
  opacity: 0.6;
  cursor: progress;
}

.notes-page__books {
  display: flex;
  max-width: 860px;
  align-items: center;
  gap: 6px;
  margin: 9px auto 0;
  padding-bottom: 2px;
  overflow-x: auto;
  scrollbar-width: none;
}

.notes-page__books::-webkit-scrollbar {
  display: none;
}

.notes-page__body {
  min-height: 0;
  flex: 1;
  padding: 16px 20px 32px;
  overflow-y: auto;
}

.notes-page__inner {
  display: flex;
  max-width: 860px;
  margin: 0 auto;
  flex-direction: column;
  gap: 16px;
}

.notes-page__section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.notes-page__section-head {
  display: flex;
  align-items: baseline;
  gap: 6px;
}

.notes-page__section-title {
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-semibold);
}

.notes-page__section-count {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-regular);
}

.notes-page__recent {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.notes-page__recent-chip {
  display: inline-flex;
  max-width: 220px;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-full);
  background: var(--im-bg-surface);
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
  transition:
    border-color var(--im-duration) var(--im-ease),
    background-color var(--im-duration) var(--im-ease);
}

.notes-page__recent-chip:hover {
  border-color: var(--im-accent-border);
  background: var(--im-accent-soft);
  color: var(--im-accent);
}

.notes-page__list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.note-card {
  overflow: hidden;
  border: 1px solid var(--im-border-weak);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
  transition:
    border-color var(--im-duration) var(--im-ease),
    background-color var(--im-duration) var(--im-ease);
}

.note-card:hover {
  border-color: var(--im-accent-border);
  background: var(--im-accent-soft);
}

.note-card__main {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 12px;
  padding: 12px 14px;
  text-align: left;
}

.note-card__icon {
  display: grid;
  width: 36px;
  height: 36px;
  flex: none;
  place-items: center;
  border-radius: var(--im-radius-sm);
  background: var(--im-accent-soft);
  font-size: 17px;
}

.note-card:hover .note-card__icon {
  background: var(--im-bg-surface);
}

.note-card__body {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 4px;
}

.note-card__title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-medium);
}

.note-card__excerpt {
  display: -webkit-box;
  overflow: hidden;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  line-height: 19px;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.note-card__meta {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.note-card__book {
  padding: 1px 7px;
  border-radius: var(--im-radius-full);
  background: var(--im-bg-subtle);
  color: var(--im-text-tertiary);
  font-size: 11px;
}

.note-card__arrow {
  flex: none;
  color: var(--im-text-quaternary);
}

@media (max-width: 767px) {
  .notes-page__toolbar {
    padding: 10px 12px;
  }

  .notes-page__search-ai span {
    display: none;
  }

  .notes-page__search-ai {
    width: 32px;
    justify-content: center;
    padding: 0;
  }

  .notes-page__body {
    padding: 12px 12px 28px;
  }
}
</style>
