<script setup lang="ts">
import { computed } from 'vue'
import AppIcon from './AppIcon.vue'
import CallVideo from './CallVideo.vue'
import { nameInitial } from '../lib/call.ts'
import type { CallParticipantView } from '../lib/callEngine.ts'

/**
 * 通话/会议里的一个参会者瓦片：
 * 有摄像头画面就渲染视频，否则显示姓名首字头像；正在说话时高亮边框。
 */
const props = withDefaults(
  defineProps<{
    participant: CallParticipantView
    size?: 'normal' | 'large' | 'pip' | 'strip'
    showName?: boolean
  }>(),
  { size: 'normal', showName: true }
)

const initial = computed(() => nameInitial(props.participant.name))
const hasCamera = computed(
  () => props.participant.cameraOn && props.participant.cameraTrack !== null
)
</script>

<template>
  <div
    class="tile"
    :class="[
      `tile--${size}`,
      { 'is-speaking': participant.isSpeaking && !participant.isLocal }
    ]"
  >
    <CallVideo
      v-if="hasCamera"
      :track="participant.cameraTrack"
      :mirror="participant.isLocal"
      fit="cover"
    />
    <span v-else class="tile__avatar" :class="{ 'tile__avatar--sm': size === 'pip' || size === 'strip' }">
      {{ initial }}
    </span>

    <span v-if="participant.screenOn && !hasCamera" class="tile__screen-tag">
      <AppIcon name="screen" :size="12" />
      共享中
    </span>

    <span v-if="showName" class="tile__name">
      <span class="tile__name-text im-truncate">
        {{ participant.name }}<template v-if="participant.isLocal">（我）</template>
      </span>
      <span v-if="participant.role === 'host'" class="tile__host">主持人</span>
      <span v-if="!participant.micOn" class="tile__mic-off" title="已静音">
        <AppIcon name="mic-off" :size="12" />
      </span>
    </span>
  </div>
</template>

<style scoped>
.tile {
  position: relative;
  display: flex;
  min-width: 0;
  min-height: 0;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border: 2px solid transparent;
  border-radius: 12px;
  background: #151d2e;
  transition: border-color 0.15s ease;
}

.tile.is-speaking {
  border-color: #34d399;
  box-shadow: 0 0 0 1px rgba(52, 211, 153, 0.35);
}

.tile :deep(.call-video) {
  position: absolute;
  inset: 0;
}

.tile__avatar {
  display: grid;
  width: 64px;
  height: 64px;
  place-items: center;
  border-radius: 999px;
  background: linear-gradient(135deg, #34507a, #22334f);
  color: #e5edf9;
  font-size: 26px;
  font-weight: 600;
  user-select: none;
}

.tile__avatar--sm {
  width: 40px;
  height: 40px;
  font-size: 16px;
}

.tile--large .tile__avatar {
  width: 96px;
  height: 96px;
  font-size: 38px;
}

.tile__name {
  position: absolute;
  left: 8px;
  bottom: 8px;
  display: inline-flex;
  max-width: calc(100% - 16px);
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 6px;
  background: rgba(8, 13, 24, 0.68);
  color: #eef3fb;
  font-size: 12px;
  line-height: 18px;
}

.tile__name-text {
  min-width: 0;
  max-width: 160px;
}

.tile__host {
  flex: none;
  padding: 0 4px;
  border-radius: 4px;
  background: rgba(250, 204, 21, 0.2);
  color: #facc15;
  font-size: 10px;
  line-height: 16px;
}

.tile__mic-off {
  display: inline-flex;
  flex: none;
  color: #fca5a5;
}

.tile__screen-tag {
  position: absolute;
  top: 8px;
  left: 8px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 6px;
  background: rgba(37, 99, 235, 0.8);
  color: #fff;
  font-size: 11px;
  line-height: 18px;
}
</style>
