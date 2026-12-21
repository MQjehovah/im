<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import AppIcon from './AppIcon.vue'
import { formatDuration } from '../lib/formatDuration.ts'
import { MAX_VOICE_SECONDS } from '../stores/chat.ts'

/**
 * 按住说话。
 *
 * - `pointerdown` 开始录音、`pointerup` 结束；用 Pointer Events 一套覆盖鼠标和触屏，
 *   并在按下时 `setPointerCapture`，手指/鼠标滑出按钮后再松手也能正常收尾。
 * - 最长 60 秒自动停（服务端也按 `duration <= 600` 校验）。
 * - 录音只负责「拿到一段音频 + 真实时长」，上传与发送交给聊天页，避免这里再写一份上传逻辑。
 * - 任何失败（不支持、权限被拒、没录到声音、误触）都给中文提示，绝不静默。
 */

/** 短于 1 秒视为误触直接丢弃；最长 60 秒的常量在 store 里（与服务端一致） */
const MIN_VOICE_SECONDS = 1
/** 优先 Opus，其次裸 WebM；都不支持时交给浏览器默认格式，再校验是不是 audio/* */
const PREFERRED_MIME_TYPES = ['audio/webm;codecs=opus', 'audio/webm'] as const

const emit = defineEmits<{
  (event: 'recorded', payload: { blob: Blob; duration: number; mime: string }): void
}>()

const button = ref<HTMLButtonElement | null>(null)
/** 录音中（已经真正开始录） */
const recording = ref(false)
/** 正在申请麦克风（权限弹窗/设备初始化期间） */
const starting = ref(false)
/** 已录时长（秒，含小数），录音中每 200ms 刷新一次 */
const elapsed = ref(0)
const hint = ref('')

const busy = computed(() => recording.value || starting.value)
const label = computed(() => {
  if (recording.value) return formatDuration(elapsed.value)
  if (starting.value) return '请稍候…'
  return '按住说话'
})

let stream: MediaStream | null = null
let recorder: MediaRecorder | null = null
let chunks: Blob[] = []
let startedAt = 0
let stopTimer: ReturnType<typeof setTimeout> | null = null
let tickTimer: ReturnType<typeof setInterval> | null = null
let hintTimer: ReturnType<typeof setTimeout> | null = null
/** 手指/鼠标还按着吗：异步拿到麦克风后用它判断用户是否已经松手 */
let pressing = false
/** 这次录音是取消（`pointercancel`）还是正常结束 */
let discard = false
/** 组件已卸载：`onstop` 迟到时不要再发消息 */
let disposed = false

function setHint(text: string): void {
  hint.value = text
  if (hintTimer !== null) clearTimeout(hintTimer)
  // 提示自动消失，不长期占着输入框旁边
  hintTimer = setTimeout(() => {
    hint.value = ''
    hintTimer = null
  }, 5000)
}

function clearHint(): void {
  if (hintTimer !== null) {
    clearTimeout(hintTimer)
    hintTimer = null
  }
  hint.value = ''
}

/** 浏览器/环境不支持时给一句人话，而不是按下去什么都不发生 */
function unsupportedReason(): string {
  if (typeof MediaRecorder === 'undefined') return '当前浏览器不支持录音，请使用最新版 Chrome 或 Edge'
  if (typeof navigator === 'undefined' || navigator.mediaDevices?.getUserMedia === undefined) {
    // 内网明文 HTTP 下不是安全上下文，`mediaDevices` 会是空的
    return '当前环境无法录音（需要 HTTPS 或 localhost），请改用支持录音的地址访问'
  }
  return ''
}

function describeMediaError(error: unknown): string {
  const name = error instanceof DOMException ? error.name : ''
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return '麦克风权限被拒绝，请在浏览器地址栏允许麦克风后重试'
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return '没有检测到麦克风设备'
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return '麦克风被其他程序占用，请关闭后重试'
  }
  return '无法开始录音，请检查麦克风后重试'
}

function pickMimeType(): string | undefined {
  if (typeof MediaRecorder.isTypeSupported !== 'function') return undefined
  for (const type of PREFERRED_MIME_TYPES) {
    if (MediaRecorder.isTypeSupported(type)) return type
  }
  return undefined
}

function clearTimers(): void {
  if (stopTimer !== null) {
    clearTimeout(stopTimer)
    stopTimer = null
  }
  if (tickTimer !== null) {
    clearInterval(tickTimer)
    tickTimer = null
  }
}

/** 释放麦克风与定时器；`stop` 之后统一走这里，避免轨道一直亮着录音指示灯 */
function releaseRecording(): void {
  clearTimers()
  recorder = null
  chunks = []
  recording.value = false
  starting.value = false
  elapsed.value = 0
  const current = stream
  stream = null
  if (current !== null) {
    for (const track of current.getTracks()) track.stop()
  }
}

async function onPressStart(event: PointerEvent): Promise<void> {
  if (busy.value) return
  clearHint()

  const reason = unsupportedReason()
  if (reason !== '') {
    setHint(reason)
    return
  }

  pressing = true
  discard = false
  starting.value = true
  // 捕获指针：滑出按钮再松手也会回到这里收尾，不会留下一直在录的麦克风
  try {
    button.value?.setPointerCapture(event.pointerId)
  } catch {
    // 某些浏览器/设备不支持或已释放，忽略即可
  }

  let media: MediaStream
  try {
    media = await navigator.mediaDevices.getUserMedia({ audio: true })
  } catch (error) {
    starting.value = false
    pressing = false
    if (!disposed) setHint(describeMediaError(error))
    return
  }

  // 权限弹窗期间用户已经松手（或组件已卸载）：不要开录，顺手关掉麦克风
  if (disposed || !pressing) {
    for (const track of media.getTracks()) track.stop()
    starting.value = false
    if (!disposed) setHint('松开太快了，请按住按钮说话，说完再松手')
    return
  }

  const mimeType = pickMimeType()
  let next: MediaRecorder
  try {
    next = mimeType === undefined ? new MediaRecorder(media) : new MediaRecorder(media, { mimeType })
  } catch {
    for (const track of media.getTracks()) track.stop()
    starting.value = false
    pressing = false
    if (!disposed) setHint('当前浏览器无法开始录音，请更换浏览器后重试')
    return
  }

  stream = media
  recorder = next
  chunks = []
  discard = false

  next.ondataavailable = (event: BlobEvent): void => {
    if (event.data.size > 0) chunks.push(event.data)
  }
  next.onstop = (): void => {
    const seconds = startedAt === 0 ? 0 : (performance.now() - startedAt) / 1000
    const mime = (next.mimeType === '' ? mimeType : next.mimeType) ?? 'audio/webm'
    const blob = new Blob(chunks, { type: mime })
    const cancelled = discard
    startedAt = 0
    releaseRecording()

    if (disposed) return
    if (cancelled) {
      setHint('已取消录音')
      return
    }
    if (seconds < MIN_VOICE_SECONDS) {
      setHint('录音太短，请按住按钮多说一会儿')
      return
    }
    if (blob.size === 0) {
      setHint('没有录到声音，请检查麦克风后重试')
      return
    }
    if (!mime.startsWith('audio/')) {
      setHint('当前浏览器的录音格式不受支持，请更换浏览器')
      return
    }
    emit('recorded', { blob, duration: Math.round(seconds), mime })
  }

  startedAt = performance.now()
  next.start()
  starting.value = false
  recording.value = true
  elapsed.value = 0

  tickTimer = setInterval(() => {
    if (startedAt === 0) return
    elapsed.value = Math.min(MAX_VOICE_SECONDS, (performance.now() - startedAt) / 1000)
  }, 200)
  // 「按住不放」也会自动收尾：录满 60 秒就停，不会无限增长
  stopTimer = setTimeout(() => {
    if (recorder !== null && recorder.state !== 'inactive') recorder.stop()
  }, MAX_VOICE_SECONDS * 1000)
}

/** 松手：结束录音并交给上层上传/发送 */
function onPressEnd(): void {
  pressing = false
  if (recorder === null) return
  if (recorder.state !== 'inactive') recorder.stop()
}

/** 系统手势/来电等打断：丢弃这段录音 */
function onPressCancel(): void {
  pressing = false
  if (recorder === null) return
  discard = true
  if (recorder.state !== 'inactive') recorder.stop()
}

onBeforeUnmount(() => {
  disposed = true
  pressing = false
  discard = true
  clearTimers()
  if (hintTimer !== null) clearTimeout(hintTimer)
  if (recorder !== null && recorder.state !== 'inactive') recorder.stop()
  const current = stream
  stream = null
  if (current !== null) {
    for (const track of current.getTracks()) track.stop()
  }
})
</script>

<template>
  <div class="voice">
    <button
      ref="button"
      type="button"
      class="voice__btn"
      :class="{ 'is-recording': recording, 'is-starting': starting }"
      :aria-disabled="starting"
      :aria-pressed="recording"
      :aria-label="recording ? '正在录音，松手发送' : '按住说话'"
      :title="
        recording ? '正在录音，松手发送，最长 60 秒' : '按住说话，松手发送，最长 60 秒'
      "
      @pointerdown.prevent="onPressStart"
      @pointerup="onPressEnd"
      @pointercancel="onPressCancel"
      @contextmenu.prevent
    >
      <AppIcon :name="recording ? 'stop' : 'mic'" :size="18" />
    </button>

    <span v-if="recording" class="voice__timer im-num">
      <span class="voice__dot" aria-hidden="true" />
      {{ label }}
      <span class="voice__limit">/ 1:00</span>
    </span>
    <span v-else-if="starting" class="voice__timer is-idle">准备中…</span>

    <p v-if="hint !== ''" role="alert" class="voice__hint">{{ hint }}</p>
  </div>
</template>

<style scoped>
.voice {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--im-space-2);
}

.voice__btn {
  display: grid;
  width: 32px;
  height: 32px;
  flex: none;
  place-items: center;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-tertiary);
  touch-action: none;
  user-select: none;
  transition:
    background-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.voice__btn:hover {
  background: var(--im-bg-hover);
  color: var(--im-text);
}

.voice__btn:active {
  transform: translateY(1px);
}

.voice__btn.is-starting {
  opacity: 0.6;
  cursor: progress;
}

.voice__btn.is-recording {
  background: var(--im-danger);
  color: var(--im-text-inverse);
}

.voice__btn.is-recording:hover {
  background: var(--im-danger);
  color: var(--im-text-inverse);
}

.voice__timer {
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--im-danger);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.voice__timer.is-idle {
  color: var(--im-text-tertiary);
}

.voice__dot {
  width: 6px;
  height: 6px;
  border-radius: var(--im-radius-full);
  background: currentColor;
  animation: voice-blink 1s steps(2, start) infinite;
}

.voice__limit {
  color: var(--im-text-quaternary);
}

@keyframes voice-blink {
  50% {
    opacity: 0.25;
  }
}

/* 提示浮在工具条上方，不把输入区撑高 */
.voice__hint {
  position: absolute;
  bottom: calc(100% + 8px);
  left: -8px;
  z-index: var(--im-z-menu);
  width: max-content;
  max-width: 280px;
  padding: 5px 8px;
  border: 1px solid var(--im-warning-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-warning-soft);
  color: var(--im-warning);
  font-size: var(--im-font-12);
  line-height: 18px;
  white-space: normal;
}
</style>
