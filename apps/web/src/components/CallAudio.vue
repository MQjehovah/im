<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'

/**
 * 远端音频播放器：把引擎快照里的远端音频轨（麦克风 / 屏幕共享音频）挂到隐藏 <audio> 上。
 * 放在通话界面根节点、不随瓦片分页卸载，保证翻页时声音不断。
 */
const props = defineProps<{ tracks: MediaStreamTrack[] }>()

const audioEl = ref<HTMLAudioElement | null>(null)
/** 已挂载轨道集合的指纹：引擎快照每次都会产生新数组，只有轨道真的变了才重挂 */
let attachedKey = ''

function sync(): void {
  const el = audioEl.value
  if (el === null) return
  const key = props.tracks.map((track) => track.id).join(',')
  if (key === attachedKey && el.srcObject !== null) return
  attachedKey = key
  if (props.tracks.length === 0) {
    el.srcObject = null
    return
  }
  const stream = new MediaStream(props.tracks)
  el.srcObject = stream
  void el.play().catch(() => {
    // 自动播放策略拦截时静默，用户点击界面后即可恢复
  })
}

watch(() => props.tracks, sync)
onMounted(sync)
onBeforeUnmount(() => {
  const el = audioEl.value
  if (el !== null) el.srcObject = null
  attachedKey = ''
})
</script>

<template>
  <audio ref="audioEl" class="call-audio" autoplay></audio>
</template>

<style scoped>
.call-audio {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  opacity: 0;
  pointer-events: none;
}
</style>
