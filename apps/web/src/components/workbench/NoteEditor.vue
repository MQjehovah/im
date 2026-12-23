<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElButton, ElMessageBox } from 'element-plus'
import { ApiError } from '../../api.ts'
import AppIcon from '../AppIcon.vue'
import type { RagNotebook } from '../../lib/workbench.ts'
import { notesApi } from '../../lib/workbenchApi.ts'
import { formatMessageTime } from '../../lib/messageTime.ts'

/**
 * 笔记编辑器：新建 / 编辑 RAG 笔记（标题 + Markdown 正文）。
 * 保存或删除成功后 emit saved，由工作台回到上一页并刷新列表。
 */
const props = defineProps<{
  noteId?: string | null
  initialNotebookId?: string | null
  notebooks: readonly RagNotebook[]
}>()

const emit = defineEmits<{ back: []; saved: [] }>()

const isEditing = computed(() => props.noteId !== undefined && props.noteId !== null && props.noteId !== '')
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const title = ref('')
const content = ref('')
const notebookId = ref<string>(props.initialNotebookId ?? '')
const updatedAt = ref<string | null>(null)

const notebookName = computed(() => {
  const id = notebookId.value
  if (id === '') return ''
  return props.notebooks.find((item) => item.id === id)?.name ?? ''
})

function messageOf(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback
}

async function load(): Promise<void> {
  if (!isEditing.value || props.noteId === null || props.noteId === undefined) return
  loading.value = true
  error.value = ''
  try {
    const note = await notesApi.getNote(props.noteId)
    title.value = note.title
    content.value = note.content
    notebookId.value = note.notebookId
    updatedAt.value = note.updatedAt
    void notesApi.touchRecentNote(note.id)
  } catch (err) {
    error.value = messageOf(err, '加载笔记失败，请稍后重试')
  } finally {
    loading.value = false
  }
}

async function save(): Promise<void> {
  if (saving.value || loading.value) return
  const nextTitle = title.value.trim() === '' ? '无标题' : title.value.trim()
  saving.value = true
  error.value = ''
  try {
    if (isEditing.value && props.noteId !== null && props.noteId !== undefined) {
      await notesApi.updateNote(props.noteId, { title: nextTitle, content: content.value })
    } else {
      await notesApi.createNote({
        title: nextTitle,
        content: content.value,
        notebookId: notebookId.value === '' ? null : notebookId.value
      })
    }
    emit('saved')
  } catch (err) {
    error.value = `保存失败：${messageOf(err, '请稍后重试')}`
  } finally {
    saving.value = false
  }
}

async function remove(): Promise<void> {
  if (!isEditing.value || props.noteId === null || props.noteId === undefined || saving.value) {
    return
  }
  try {
    await ElMessageBox.confirm(
      '笔记会移入 RAG 回收站，可在 RAG 网页端恢复。确定删除吗？',
      '删除笔记',
      { confirmButtonText: '删除', cancelButtonText: '取消', type: 'warning' }
    )
  } catch {
    return
  }
  saving.value = true
  error.value = ''
  try {
    await notesApi.deleteNote(props.noteId)
    emit('saved')
  } catch (err) {
    error.value = `删除失败：${messageOf(err, '请稍后重试')}`
  } finally {
    saving.value = false
  }
}

onMounted(() => {
  void load()
})
</script>

<template>
  <main class="note-editor">
    <header class="wb-page-head">
      <button
        type="button"
        class="wb-page-back"
        title="返回"
        aria-label="返回"
        @click="emit('back')"
      >
        <AppIcon name="chevron-left" :size="20" />
      </button>
      <div class="wb-page-head__text">
        <h1 class="wb-page-title">{{ isEditing ? '编辑笔记' : '新建笔记' }}</h1>
      </div>
      <div class="wb-page-head__actions">
        <ElButton
          v-if="isEditing"
          text
          type="danger"
          :disabled="saving || loading"
          @click="remove"
        >
          <AppIcon name="trash" :size="16" />
          <span class="wb-btn-text">删除</span>
        </ElButton>
        <ElButton type="primary" :loading="saving" :disabled="loading" @click="save">
          保存
        </ElButton>
      </div>
    </header>

    <div class="note-editor__body im-scroll">
      <div class="note-editor__inner">
        <div v-if="error !== ''" class="wb-banner wb-banner--danger" role="alert">
          <AppIcon name="warning" :size="15" />
          <span>{{ error }}</span>
          <button
            v-if="loading"
            type="button"
            class="wb-banner__action"
            @click="load"
          >
            重试
          </button>
        </div>

        <div v-if="loading" class="wb-loading">加载中…</div>

        <section v-else class="note-editor__card">
          <div v-if="!isEditing && notebooks.length > 0" class="note-editor__notebook">
            <label class="note-editor__notebook-label" for="note-notebook">笔记本</label>
            <select id="note-notebook" v-model="notebookId" class="note-editor__select">
              <option value="">未分类</option>
              <option v-for="book in notebooks" :key="book.id" :value="book.id">
                {{ book.icon }} {{ book.name }}
              </option>
            </select>
          </div>
          <div v-else-if="notebookName !== ''" class="note-editor__chip">
            <AppIcon name="folder" :size="14" />
            <span>{{ notebookName }}</span>
          </div>

          <input
            v-model="title"
            class="note-editor__title"
            type="text"
            placeholder="笔记标题"
            aria-label="笔记标题"
          />
          <div class="note-editor__divider" />
          <textarea
            v-model="content"
            class="note-editor__content"
            placeholder="支持 Markdown，记录你的想法、会议纪要或项目资料…"
            aria-label="笔记正文"
          />
          <p class="note-editor__foot">
            <template v-if="updatedAt !== null">最近更新：{{ formatMessageTime(updatedAt) }} · </template>
            保存后自动同步到 RAG 知识库并建立索引
          </p>
        </section>
      </div>
    </div>
  </main>
</template>

<style scoped>
.note-editor {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  background: var(--im-bg-app);
}

.note-editor__body {
  min-height: 0;
  flex: 1;
  padding: 18px 20px 32px;
  overflow-y: auto;
}

.note-editor__inner {
  display: flex;
  max-width: 900px;
  margin: 0 auto;
  flex-direction: column;
  gap: 12px;
}

.note-editor__card {
  display: flex;
  flex-direction: column;
  padding: 20px 22px 18px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-lg);
  background: var(--im-bg-surface);
}

.note-editor__notebook {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 14px;
}

.note-editor__notebook-label {
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
}

.note-editor__select {
  height: 34px;
  max-width: 260px;
  padding: 0 8px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-surface);
  color: var(--im-text);
  font: inherit;
  font-size: var(--im-font-13);
}

.note-editor__chip {
  display: inline-flex;
  align-self: flex-start;
  align-items: center;
  gap: 5px;
  margin-bottom: 12px;
  padding: 4px 10px;
  border-radius: var(--im-radius-full);
  background: var(--im-accent-soft);
  color: var(--im-accent);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-medium);
}

.note-editor__title {
  width: 100%;
  padding: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--im-text);
  font: inherit;
  font-size: 22px;
  font-weight: var(--im-weight-bold);
  line-height: 1.35;
}

.note-editor__title::placeholder {
  color: var(--im-text-quaternary);
  font-weight: var(--im-weight-semibold);
}

.note-editor__divider {
  height: 1px;
  margin: 14px 0;
  background: var(--im-border-weak);
}

.note-editor__content {
  width: 100%;
  min-height: 320px;
  flex: 1;
  padding: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--im-text-secondary);
  font: inherit;
  font-size: 15px;
  line-height: 1.7;
  resize: vertical;
}

.note-editor__content::placeholder {
  color: var(--im-text-quaternary);
}

.note-editor__foot {
  margin-top: 16px;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

@media (max-width: 767px) {
  .note-editor__body {
    padding: 12px 12px 28px;
  }

  .note-editor__card {
    padding: 16px 14px;
  }

  .note-editor__title {
    font-size: 20px;
  }
}
</style>
