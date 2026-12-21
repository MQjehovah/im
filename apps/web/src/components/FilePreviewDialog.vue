<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import { withBase } from '../lib/base.ts'
import {
  canTextPreview,
  previewKind,
  type PreviewKind
} from '../lib/attachmentPreview.ts'
import type { MessageAttachmentInfo } from '../lib/messageGroup.ts'

/**
 * 文件预览弹窗：支持 PDF/PDF 内嵌、文本、视频、音频与图片（file 类型的图片）。
 * 安全类型由 previewKind 判定；HTML/SVG 等不会打开本弹窗而是直接下载。
 */
const props = defineProps<{ attachment: MessageAttachmentInfo }>()
const emit = defineEmits<{ close: [] }>()

const kind = computed<PreviewKind>(() =>
  previewKind({ mime: props.attachment.mime, name: props.attachment.name })
)
const downloadUrl = computed(() => withBase(`/api/attachments/${encodeURIComponent(props.attachment.id)}`))
const previewUrl = computed(() => `${downloadUrl.value}?preview=1`)

const textState = ref<'idle' | 'loading' | 'ready' | 'error'>('idle')
const textContent = ref('')
const textError = ref('')

async function loadText(): Promise<void> {
  if (kind.value !== 'text') return
  if (!canTextPreview(props.attachment.size)) {
    textState.value = 'error'
    textError.value = '文件较大，请下载查看'
    return
  }
  textState.value = 'loading'
  textError.value = ''
  try {
    const response = await fetch(previewUrl.value, { credentials: 'include' })
    if (!response.ok) throw new Error(String(response.status))
    textContent.value = await response.text()
    textState.value = 'ready'
  } catch {
    textState.value = 'error'
    textError.value = '文本预览失败，请下载查看'
  }
}

watch(
  () => [props.attachment.id, kind.value],
  () => {
    textContent.value = ''
    textState.value = 'idle'
    void loadText()
  },
  { immediate: true }
)

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.stopPropagation()
    emit('close')
  }
}

onMounted(() => {
  document.addEventListener('keydown', onKeydown, true)
})

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown, true)
})
</script>

<template>
  <Teleport to="body">
    <div
      class="file-preview"
      role="dialog"
      aria-modal="true"
      :aria-label="`文件预览：${props.attachment.name}`"
      @click.self="emit('close')"
    >
      <div class="file-preview__panel">
        <header class="file-preview__head">
          <div class="file-preview__title-wrap">
            <h2 class="file-preview__title im-truncate" :title="props.attachment.name">
              {{ props.attachment.name }}
            </h2>
          </div>
          <div class="file-preview__actions">
            <a
              class="file-preview__download"
              :href="downloadUrl"
              :download="props.attachment.name"
              title="下载文件"
            >
              <AppIcon name="download" :size="15" />
              <span>下载</span>
            </a>
            <button
              type="button"
              class="file-preview__close"
              title="关闭预览"
              aria-label="关闭文件预览"
              @click="emit('close')"
            >
              <AppIcon name="close" :size="16" />
            </button>
          </div>
        </header>

        <div class="file-preview__body">
          <template v-if="kind === 'pdf'">
            <iframe
              class="file-preview__frame"
              :src="previewUrl"
              :title="`PDF 预览：${props.attachment.name}`"
            />
          </template>

          <template v-else-if="kind === 'text'">
            <p v-if="textState === 'loading'" class="file-preview__hint">正在加载文本…</p>
            <p v-else-if="textState === 'error'" class="file-preview__hint">{{ textError }}</p>
            <pre v-else-if="textState === 'ready'" class="file-preview__text">{{ textContent }}</pre>
          </template>

          <template v-else-if="kind === 'video'">
            <video
              class="file-preview__video"
              :src="previewUrl"
              controls
              preload="metadata"
            >
              当前浏览器不支持视频播放
            </video>
          </template>

          <template v-else-if="kind === 'audio'">
            <div class="file-preview__audio-wrap">
              <AppIcon name="file" :size="32" />
              <audio class="file-preview__audio" :src="previewUrl" controls preload="metadata">
                当前浏览器不支持音频播放
              </audio>
            </div>
          </template>

          <template v-else-if="kind === 'image'">
            <img class="file-preview__image" :src="previewUrl" :alt="props.attachment.name" />
          </template>

          <template v-else>
            <p class="file-preview__hint">该类型暂不支持在线预览，请下载查看。</p>
          </template>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.file-preview {
  position: fixed;
  inset: 0;
  z-index: 2000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(15, 23, 42, 0.6);
}

.file-preview__panel {
  display: flex;
  width: min(1000px, 100%);
  height: min(760px, 100%);
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
  box-shadow: 0 20px 50px rgba(15, 23, 42, 0.25);
}

.file-preview__head {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px 10px 16px;
  border-bottom: 1px solid var(--im-border-weak);
}

.file-preview__title-wrap {
  min-width: 0;
}

.file-preview__title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
}

.file-preview__actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 6px;
}

.file-preview__download {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  text-decoration: none;
}

.file-preview__download:hover {
  background: var(--im-bg-subtle);
  color: var(--im-text);
}

.file-preview__close {
  display: grid;
  width: 32px;
  height: 32px;
  place-items: center;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-tertiary);
}

.file-preview__close:hover {
  background: var(--im-bg-subtle);
  color: var(--im-text);
}

.file-preview__body {
  display: flex;
  min-height: 0;
  flex: 1;
  align-items: center;
  justify-content: center;
  overflow: auto;
  background: var(--im-bg-app);
}

.file-preview__frame {
  width: 100%;
  height: 100%;
  border: none;
  background: #ffffff;
}

.file-preview__text {
  width: 100%;
  height: 100%;
  margin: 0;
  padding: 16px;
  overflow: auto;
  color: var(--im-text);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 13px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

.file-preview__video {
  max-width: 100%;
  max-height: 100%;
  background: #000000;
}

.file-preview__audio-wrap {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  color: var(--im-text-tertiary);
}

.file-preview__audio {
  width: min(420px, 80vw);
}

.file-preview__image {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}

.file-preview__hint {
  padding: 24px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  text-align: center;
}

@media (max-width: 767px) {
  .file-preview {
    padding: 0;
  }

  .file-preview__panel {
    width: 100%;
    height: 100%;
    border: none;
    border-radius: 0;
  }
}
</style>
