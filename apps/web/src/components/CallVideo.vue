<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'

/**
 * 把浏览器标准 MediaStreamTrack 挂到 <video> 上播放。
 * 与 RTC 提供方无关：任何引擎给出的 MediaStreamTrack 都能用。
 * 视频元素默认静音（远端/本地音频统一由 CallAudio 处理，避免回声）。
 */
const props = withDefaults(
  defineProps<{
    track: MediaStreamTrack | null
    muted?: boolean
    mirror?: boolean
    fit?: 'cover' | 'contain'
  }>(),
  { muted: true, mirror: false, fit: 'cover' }
)

const videoEl = ref<HTMLVideoElement | null>(null)

function sync(): void {
  const el = videoEl.value
  if (el === null) return
  const track = props.track
  if (track === null) {
    el.srcObject = null
    return
  }
  if (el.srcObject instanceof MediaStream && el.srcObject.getVideoTracks()[0] === track) return
  el.srcObject = new MediaStream([track])
  void el.play().catch(() => {
    // 自动播放被拦截时静默：用户点击后浏览器会恢复
  })
}

watch(() => props.track, sync)
onMounted(sync)
onBeforeUnmount(() => {
  const el = videoEl.value
  if (el !== null) el.srcObject = null
})
</script>

<template>
  <video
    ref="videoEl"
    class="call-video"
    :class="[`call-video--${fit}`, { 'call-video--mirror': mirror }]"
    autoplay
    playsinline
    :muted="muted"
  ></video>
</template>

<style scoped>
.call-video {
  display: block;
  width: 100%;
  height: 100%;
  background: #0a0f1c;
  object-fit: cover;
}

.call-video--contain {
  object-fit: contain;
}

.call-video--mirror {
  transform: scaleX(-1);
}
</style>
