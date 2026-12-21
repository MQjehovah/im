<script setup lang="ts">
import { presenceLabel, type PresenceStatus } from '../lib/presence.ts'

/**
 * 在线状态圆点：纯展示组件，不订阅数据。
 * 颜色只表示服务端确认的状态；未缓存时由调用方传入 offline，不伪造在线。
 * 外圈描边颜色可通过 `--presence-ring` 覆盖，以贴合所在行的背景。
 */
const props = withDefaults(
  defineProps<{
    status: PresenceStatus
    size?: number
  }>(),
  { size: 10 }
)
</script>

<template>
  <span
    class="presence-dot"
    :class="`presence-dot--${props.status}`"
    :style="{ width: `${props.size}px`, height: `${props.size}px` }"
    :title="presenceLabel(props.status)"
    aria-hidden="true"
  />
</template>

<style scoped>
.presence-dot {
  display: inline-block;
  box-sizing: content-box;
  flex: none;
  border: 2px solid var(--presence-ring, var(--im-bg-surface));
  border-radius: var(--im-radius-full);
  background: var(--im-gray-300);
  line-height: 0;
  vertical-align: middle;
}

.presence-dot--online {
  background: var(--im-success);
}

.presence-dot--busy {
  background: var(--im-danger);
}

.presence-dot--away {
  background: #eab308;
}

.presence-dot--dnd {
  background: #7c3aed;
}

.presence-dot--offline {
  background: var(--im-gray-300);
}
</style>
