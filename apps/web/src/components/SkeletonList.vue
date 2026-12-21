<script setup lang="ts">
/**
 * 骨架屏：列表 / 成员 / 消息三种形态。
 * 只用灰阶色块，不出现转圈，避免加载时页面跳来跳去。
 */
withDefaults(
  defineProps<{
    variant?: 'conversation' | 'user' | 'message'
    rows?: number
  }>(),
  { variant: 'conversation', rows: 8 }
)
</script>

<template>
  <div class="skel" :class="`skel--${variant}`" aria-hidden="true">
    <template v-if="variant === 'message'">
      <div
        v-for="index in rows"
        :key="index"
        class="skel__msg"
        :class="index % 3 === 1 ? 'skel__msg--out' : 'skel__msg--in'"
      >
        <span class="im-skel skel__avatar" />
        <div class="skel__body">
          <span class="im-skel skel__line skel__line--meta" />
          <span
            class="im-skel skel__bubble"
            :style="{ width: `${index % 3 === 1 ? 42 : 56}%` }"
          />
        </div>
      </div>
    </template>

    <template v-else>
      <div v-for="index in rows" :key="index" class="skel__row">
        <span class="im-skel skel__avatar" />
        <div class="skel__body">
          <span class="im-skel skel__line" :style="{ width: `${64 + ((index * 7) % 24)}%` }" />
          <span
            class="im-skel skel__line skel__line--sub"
            :style="{ width: `${44 + ((index * 11) % 30)}%` }"
          />
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.skel {
  padding: 8px;
}

.skel__row,
.skel__msg {
  display: flex;
  align-items: center;
  gap: 10px;
  height: var(--im-row-height);
  padding: 0 8px;
}

.skel--user .skel__row {
  height: var(--im-contact-row-height);
}

.skel__avatar {
  width: 40px;
  height: 40px;
  flex: none;
  border-radius: var(--im-radius-md);
}

.skel--user .skel__avatar {
  width: 36px;
  height: 36px;
}

.skel__body {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 8px;
}

.skel__line {
  height: 10px;
  border-radius: var(--im-radius-sm);
}

.skel__line--sub {
  height: 8px;
  opacity: 0.65;
}

/* 消息骨架：左右交错，接近真实对话的节奏 */
.skel--message {
  width: 100%;
  max-width: 920px;
  margin: 0 auto;
  padding: 0;
}

.skel__msg {
  align-items: flex-start;
  height: auto;
  padding: 10px 8px;
}

.skel__msg--out {
  flex-direction: row-reverse;
}

.skel__msg--out .skel__body {
  align-items: flex-end;
}

.skel__msg .skel__avatar {
  width: 32px;
  height: 32px;
  margin-top: 4px;
}

.skel__line--meta {
  width: 30%;
  height: 8px;
}

.skel__bubble {
  height: 40px;
  border-radius: var(--im-radius-md);
}
</style>
