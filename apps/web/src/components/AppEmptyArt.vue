<script setup lang="ts">
/**
 * 空状态插画：内联 SVG，1.5px 线条与 AppIcon 一致，不引外部图片。
 * 只做「一句具体的话」的视觉锚点，不用大色块抢视线。
 */
withDefaults(
  defineProps<{
    variant?: 'conversations' | 'messages' | 'chat' | 'favorites'
    size?: number
  }>(),
  { variant: 'conversations', size: 96 }
)
</script>

<template>
  <svg
    :width="size"
    :height="Math.round(size * 0.66)"
    viewBox="0 0 96 64"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
    class="art"
  >
    <!-- 会话列表为空：两个气泡 + 一个加号，指向「开始聊 / 建群」 -->
    <template v-if="variant === 'conversations'">
      <path
        class="art__solid"
        d="M10 16.5h44a5 5 0 0 1 5 5v17a5 5 0 0 1-5 5H30l-9 8v-8h-11a5 5 0 0 1-5-5v-17a5 5 0 0 1 5-5Z"
      />
      <path class="art__ghost" d="M22 26h20M22 34h12" />
      <circle class="art__ghost" cx="72" cy="42" r="14" />
      <path class="art__accent" d="M72 36v12M66 42h12" />
    </template>

    <!-- 还没有消息：一个空白的对话气泡 + 一条待输入的虚线 -->
    <template v-else-if="variant === 'messages'">
      <path
        class="art__solid"
        d="M18 10h44a5 5 0 0 1 5 5v18a5 5 0 0 1-5 5H40l-9 9v-9H18a5 5 0 0 1-5-5V15a5 5 0 0 1 5-5Z"
      />
      <path class="art__ghost" d="M40 45h38a5 5 0 0 0 5-5V21" />
      <path class="art__accent" d="M27 24h26" />
      <path class="art__ghost" d="M27 32h14" />
    </template>

    <!-- 没选会话：一扇窗 + 光标，提示「从左侧选一个」 -->
    <!-- 收藏：一颗星 + 一条横线，指向「留一句话」 -->
    <template v-else-if="variant === 'favorites'">
      <path
        class="art__solid"
        d="M34 12l4.3 8.8 9.7 1.4-7 6.9 1.7 9.6L34 34l-8.7 4.7 1.7-9.6-7-6.9 9.7-1.4z"
      />
      <path class="art__ghost" d="M56 20h26M56 28h20M56 36h14" />
      <path class="art__accent" d="M12 52h72" />
    </template>

    <template v-else>
      <rect class="art__solid" x="12" y="10" width="72" height="44" rx="5" />
      <path class="art__ghost" d="M12 21h72" />
      <circle class="art__ghost" cx="20" cy="15.5" r="1" />
      <circle class="art__ghost" cx="26" cy="15.5" r="1" />
      <path class="art__ghost" d="M24 30h48" />
      <path class="art__accent" d="M24 38h20" />
    </template>
  </svg>
</template>

<style scoped>
.art {
  color: var(--im-gray-400);
}

/* 主体轮廓比背景再深一档 */
.art__solid {
  stroke: var(--im-gray-400);
  fill: var(--im-bg-surface);
}

/* 次要线条：浅灰，只做层次 */
.art__ghost {
  stroke: var(--im-gray-300);
}

/* 强调线条：只用一处，避免插画比正文还抢眼 */
.art__accent {
  stroke: var(--im-accent-border);
}
</style>
