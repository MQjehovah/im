<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import { previewKind } from '../lib/attachmentPreview.ts'
import { formatFileSize } from '../lib/compressImage.ts'
import { withBase } from '../lib/base.ts'
import { middleEllipsize } from '../lib/fileName.ts'
import { formatDuration } from '../lib/formatDuration.ts'
import type { Message } from '../lib/messageGroup.ts'

/**
 * 气泡里的附件渲染：图片 / 文件 / 语音。
 *
 * 附件内容不随消息下发，按 `attachmentId` 去 `/api/attachments/:id` 取。
 * 同源请求会自动带登录 cookie，所以 `<img :src>` / `<a :href>` 直接写接口地址即可。
 * 地址统一过 `withBase`：子路径部署时是 `/im/api/attachments/:id`。
 * 乐观消息还没有 id，用 `message.localUrl`（blob:）先显示本地预览（外部地址不改写）。
 */
const props = defineProps<{
  message: Message
  mine: boolean
  /** 普通文件分片上传进度 0..100；非上传中为 null/undefined */
  progress?: number | null
}>()

const emit = defineEmits<{
  (event: 'preview', src: string): void
  (event: 'preview-file', message: Message): void
  (event: 'cancel-upload', clientMsgId: string): void
}>()

const attachment = computed(() => props.message.attachment ?? null)
const uploading = computed(
  () => props.message.status === 'pending' && props.progress !== null && props.progress !== undefined
)
const previewable = computed(() => {
  const info = attachment.value
  if (info === null) return false
  return previewKind({ mime: info.mime, name: info.name }) !== 'none'
})
const progressText = computed(() => Math.max(0, Math.min(100, Math.round(props.progress ?? 0))))

/** 图片本地预览优先；否则拼接口地址（id 为空说明还没上传完） */
const src = computed<string>(() => {
  const local = props.message.localUrl
  if (local !== undefined && local !== '') return local
  const id = attachment.value?.id ?? ''
  return id === '' ? '' : withBase(`/api/attachments/${encodeURIComponent(id)}`)
})

const kind = computed(() => attachment.value?.kind ?? 'file')
const nameText = computed(() => {
  const name = attachment.value?.name.trim() ?? ''
  return name === '' ? '未命名文件' : name
})
/** 气泡里只放得下一行：中间省略、保留扩展名，完整名字走 title */
const displayName = computed(() => middleEllipsize(nameText.value, 26))
const sizeText = computed(() => formatFileSize(attachment.value?.size ?? 0))
const durationText = computed(() => formatDuration(attachment.value?.duration ?? 0))

/** 图片加载态：加载完成前先铺一块同尺寸的骨架，避免气泡高度先塌一次再弹开 */
const loaded = ref(false)
const loadFailed = ref(false)

/**
 * 图片占位尺寸：服务端存了宽高就按真实比例缩到 260×240 以内，
 * 没存宽高时用 220×150 的通用比例。不做二次放大（scale 上限 1）。
 */
const imageBox = computed<{ width: string; height: string }>(() => {
  const width = attachment.value?.width ?? 0
  const height = attachment.value?.height ?? 0
  if (width <= 0 || height <= 0) return { width: '220px', height: '150px' }
  const scale = Math.min(260 / width, 240 / height, 1)
  return {
    width: `${Math.round(width * scale)}px`,
    height: `${Math.round(height * scale)}px`
  }
})

/** 换一条消息（复用组件实例时）要重新等加载 */
watch(src, () => {
  loaded.value = false
  loadFailed.value = false
})

/** 自己的淡强调底、对方的白底，与文本气泡保持一致 */
const surfaceClass = computed(() => (props.mine ? 'att--out' : 'att--in'))

/** 还没上传完（没有 id）时不是链接，不给 hover 反馈免得像可点 */
const fileHoverClass = computed(() => {
  if (src.value === '') return ''
  return props.mine ? 'is-hoverable att--out-hover' : 'is-hoverable att--in-hover'
})

function openPreview(): void {
  if (src.value === '') return
  emit('preview', src.value)
}

function onLoaded(): void {
  loaded.value = true
}

function onError(): void {
  loaded.value = true
  loadFailed.value = true
}
</script>

<template>
  <p v-if="attachment === null" class="att att--in att--muted">附件不可用</p>

  <!-- 图片：按真实宽高预留位置，加载中铺骨架，点击放大（overlay 由聊天页统一渲染） -->
  <button
    v-else-if="kind === 'image'"
    type="button"
    class="att-image"
    :class="surfaceClass"
    :title="loadFailed ? '图片加载失败' : '点击查看大图'"
    @click="openPreview"
  >
    <span class="att-image__frame" :style="imageBox">
      <img
        v-if="src !== ''"
        v-show="loaded && !loadFailed"
        :src="src"
        :alt="nameText"
        class="att-image__img"
        @load="onLoaded"
        @error="onError"
      />
      <span v-if="!loaded && src !== ''" class="att-image__skel im-skel" aria-hidden="true" />
      <span v-else-if="loadFailed" class="att-image__failed">图片加载失败</span>
      <span v-else-if="src === ''" class="att-image__failed">图片</span>
    </span>
  </button>

  <!-- 文件：上传中显示进度与取消；可预览类型点击打开预览并提供独立下载按钮；其它保持直接下载 -->
  <div
    v-else-if="kind === 'file'"
    class="att att-file"
    :class="[surfaceClass, uploading ? '' : fileHoverClass]"
  >
    <template v-if="uploading">
      <span class="att-file__icon" aria-hidden="true">
        <AppIcon name="file" :size="18" />
      </span>
      <span class="att-file__text">
        <span class="att-file__name im-truncate" :title="nameText">{{ displayName }}</span>
        <span class="att-file__progress-row">
          <span class="att-file__progress" role="progressbar" :aria-valuenow="progressText" aria-valuemin="0" aria-valuemax="100">
            <span class="att-file__progress-bar" :style="{ width: `${progressText}%` }" />
          </span>
          <span class="att-file__size im-num">上传中 {{ progressText }}%</span>
        </span>
      </span>
      <button
        v-if="message.clientMsgId !== undefined"
        type="button"
        class="att-file__cancel"
        title="取消上传"
        aria-label="取消上传"
        @click.stop="emit('cancel-upload', message.clientMsgId)"
      >
        取消
      </button>
    </template>
    <template v-else-if="previewable && src !== ''">
      <button
        type="button"
        class="att-file__main"
        :title="`预览 ${nameText}`"
        @click="emit('preview-file', message)"
      >
        <span class="att-file__icon" aria-hidden="true">
          <AppIcon name="file" :size="18" />
        </span>
        <span class="att-file__text">
          <span class="att-file__name im-truncate" :title="nameText">{{ displayName }}</span>
          <span class="att-file__size im-num">{{ sizeText }}</span>
        </span>
      </button>
      <a
        class="att-file__arrow att-file__download"
        :href="src"
        :download="nameText"
        title="下载文件"
        aria-label="下载文件"
        @click.stop
      >
        <AppIcon name="download" :size="16" />
      </a>
    </template>
    <a
      v-else
      :href="src === '' ? undefined : src"
      :download="nameText"
      class="att-file__main"
      :title="nameText"
    >
      <span class="att-file__icon" aria-hidden="true">
        <AppIcon name="file" :size="18" />
      </span>
      <span class="att-file__text">
        <span class="att-file__name im-truncate" :title="nameText">{{ displayName }}</span>
        <span class="att-file__size im-num">{{ sizeText }}</span>
      </span>
      <span class="att-file__arrow" aria-hidden="true">
        <AppIcon name="download" :size="16" />
      </span>
    </a>
  </div>

  <!-- 语音：原生播放器（不 autoplay），时长文本与录音时长一致 -->
  <div v-else-if="kind === 'voice'" class="att att-voice" :class="surfaceClass">
    <audio
      v-if="src !== ''"
      :src="src"
      controls
      preload="metadata"
      class="att-voice__player"
    >
      当前浏览器不支持音频播放
    </audio>
    <span v-else class="att-voice__pending">语音消息</span>
    <span class="att-voice__duration im-num">{{ durationText }}</span>
  </div>

  <p v-else class="att att--in att--muted">不支持的附件类型</p>
</template>

<style scoped>
.att {
  display: flex;
  align-items: center;
  gap: var(--im-space-3);
  border: 1px solid transparent;
  border-radius: var(--im-radius-md);
  color: var(--im-text);
  font-size: var(--im-font-14);
}

.att--in {
  border-color: var(--im-border-weak);
  background: var(--im-bg-bubble-in);
}

.att--out {
  border-color: var(--im-accent-border);
  background: var(--im-bg-bubble-out);
}

.att--in-hover:hover {
  background: var(--im-bg-subtle);
}

.att--out-hover:hover {
  background: var(--im-accent-soft-hover);
}

.att--muted {
  padding: 7px 12px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
}

/* --- 图片 --- */
.att-image {
  display: block;
  max-width: 100%;
  overflow: hidden;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--im-radius-md);
  cursor: zoom-in;
  transition: border-color var(--im-duration) var(--im-ease);
}

.att-image.att--in {
  border-color: var(--im-border-weak);
  background: var(--im-bg-bubble-in);
}

.att-image.att--out {
  border-color: var(--im-accent-border);
  background: var(--im-bg-bubble-out);
}

.att-image:hover {
  border-color: var(--im-gray-300);
}

.att-image:active {
  transform: scale(0.995);
}

/* 固定尺寸的外框：加载前后高度一致，聊天区不会因为图片解码而抖一下 */
.att-image__frame {
  position: relative;
  display: grid;
  max-width: min(260px, 100%);
  place-items: center;
  overflow: hidden;
  border-radius: inherit;
}

.att-image__img {
  display: block;
  width: 100%;
  height: 100%;
  border-radius: inherit;
  object-fit: cover;
}

.att-image__skel {
  position: absolute;
  inset: 0;
  border-radius: inherit;
}

.att-image__failed {
  padding: 8px 12px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
}

/* --- 文件 --- */
.att-file {
  width: 240px;
  max-width: 100%;
  padding: 9px 10px;
  text-align: left;
  transition: background-color var(--im-duration) var(--im-ease);
}

.att-file__main {
  display: flex;
  min-width: 0;
  flex: 1;
  align-items: center;
  gap: var(--im-space-3);
  color: inherit;
  text-decoration: none;
  cursor: pointer;
}

.att-file__download {
  display: grid;
  width: 28px;
  height: 28px;
  flex: none;
  place-items: center;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-tertiary);
  text-decoration: none;
}

.att-file__download:hover {
  background: var(--im-bg-subtle);
  color: var(--im-accent);
}

.att-file__progress-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.att-file__progress {
  height: 4px;
  flex: 1;
  overflow: hidden;
  border-radius: 999px;
  background: var(--im-border-weak);
}

.att-file__progress-bar {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--im-accent);
  transition: width 120ms linear;
}

.att-file__cancel {
  flex: none;
  padding: 3px 6px;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-tertiary);
  font-size: 12px;
}

.att-file__cancel:hover {
  background: var(--im-danger-soft);
  color: var(--im-danger);
}

.att-file__icon {
  display: grid;
  width: 32px;
  height: 32px;
  flex: none;
  place-items: center;
  border-radius: var(--im-radius-sm);
  background: var(--im-bg-subtle);
  color: var(--im-text-secondary);
}

.att-file.att--out .att-file__icon {
  background: var(--im-gray-0);
  color: var(--im-accent);
}

.att-file__text {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 1px;
}

.att-file__name {
  max-width: 100%;
  font-size: var(--im-font-13);
  line-height: 18px;
  white-space: nowrap;
}

.att-file__size {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 16px;
}

.att-file__arrow {
  flex: none;
  color: var(--im-text-quaternary);
}

/* --- 语音 --- */
.att-voice {
  padding: 8px 10px;
}

.att-voice__player {
  width: 220px;
  max-width: 100%;
  height: 32px;
  accent-color: var(--im-accent);
  color-scheme: light;
}

.att-voice__pending {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
}

.att-voice__duration {
  flex: none;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
}

/* 手机：图片最多 70vw，文件和语音也不撑破单栏气泡 */
@media (max-width: 767px) {
  .att-image__frame {
    max-width: 70vw;
    max-height: 70vw;
  }

  .att-file {
    width: min(240px, 70vw);
  }

  .att-file__name {
    /* 中间省略是 JS 做好的，这里再兜一层，防止极长名字把 70vw 撑开 */
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .att-voice__player {
    width: min(220px, 60vw);
  }
}
</style>
