<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue'
import AppIcon from './AppIcon.vue'
import { callModeLabel, nameInitial } from '../lib/call.ts'
import { useCallStore } from '../stores/call.ts'

/** 来电弹窗：被叫收到 `call:invited` 后显示；接听/拒绝后由 store 关闭 */
const call = useCallStore()
const incoming = computed(() => call.incoming)
const initial = computed(() => nameInitial(incoming.value?.creatorName ?? ''))

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && incoming.value !== null) {
    void call.rejectCall()
  }
}

onMounted(() => document.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => document.removeEventListener('keydown', onKeydown))
</script>

<template>
  <Teleport to="body">
    <div v-if="incoming !== null" class="incoming" role="dialog" aria-modal="true" aria-label="来电">
      <div class="incoming__card">
        <div class="incoming__avatar-wrap">
          <span class="incoming__ring" aria-hidden="true"></span>
          <span class="incoming__avatar">{{ initial }}</span>
        </div>
        <h2 class="incoming__name im-break">{{ incoming.creatorName || '对方' }}</h2>
        <p class="incoming__type">
          <AppIcon :name="incoming.mode === 'voice' ? 'phone' : 'video'" :size="15" />
          邀请你进行{{ callModeLabel(incoming.mode) }}
        </p>
        <div class="incoming__actions">
          <button type="button" class="incoming__action" @click="call.rejectCall()">
            <span class="incoming__btn incoming__btn--reject">
              <AppIcon name="hangup" :size="22" />
            </span>
            <span>拒绝</span>
          </button>
          <button type="button" class="incoming__action" @click="call.acceptCall()">
            <span class="incoming__btn incoming__btn--accept">
              <AppIcon :name="incoming.mode === 'voice' ? 'phone' : 'video'" :size="22" />
            </span>
            <span>接听</span>
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.incoming {
  position: fixed;
  inset: 0;
  z-index: 2100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(8, 13, 24, 0.58);
  backdrop-filter: blur(3px);
}

.incoming__card {
  display: flex;
  width: 100%;
  max-width: 340px;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 28px 24px 24px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 20px;
  background: linear-gradient(180deg, #18233a, #0f1729);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
  color: #eef3fb;
}

.incoming__avatar-wrap {
  position: relative;
  display: grid;
  width: 96px;
  height: 96px;
  place-items: center;
  margin-bottom: 8px;
}

.incoming__ring {
  position: absolute;
  inset: 0;
  border: 2px solid rgba(52, 211, 153, 0.55);
  border-radius: 999px;
  animation: incoming-pulse 1.6s ease-out infinite;
}

.incoming__avatar {
  display: grid;
  width: 76px;
  height: 76px;
  place-items: center;
  border-radius: 999px;
  background: linear-gradient(135deg, #3b5b8c, #243856);
  color: #eef3fb;
  font-size: 30px;
  font-weight: 600;
  user-select: none;
}

.incoming__name {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  text-align: center;
}

.incoming__type {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 0 0 10px;
  color: #9fb0c9;
  font-size: 13px;
}

.incoming__actions {
  display: flex;
  width: 100%;
  justify-content: space-around;
  padding-top: 8px;
}

.incoming__action {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  color: #c8d4e6;
  font-size: 12px;
  cursor: pointer;
}

.incoming__btn {
  display: grid;
  width: 58px;
  height: 58px;
  place-items: center;
  border-radius: 999px;
  color: #fff;
  transition: transform 0.12s ease, filter 0.12s ease;
}

.incoming__action:hover .incoming__btn {
  filter: brightness(1.08);
}

.incoming__action:active .incoming__btn {
  transform: scale(0.95);
}

.incoming__btn--reject {
  background: #dc2626;
}

.incoming__btn--accept {
  background: #16a34a;
}

@keyframes incoming-pulse {
  0% {
    transform: scale(0.9);
    opacity: 0.9;
  }
  100% {
    transform: scale(1.35);
    opacity: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .incoming__ring {
    animation: none;
  }
}
</style>
