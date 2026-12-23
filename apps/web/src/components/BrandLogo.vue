<script setup lang="ts">
import { useId } from 'vue'

/** Rosiwit Talk 品牌图形标：对话气泡 + AI 星芒，蓝渐变圆角方块 */
withDefaults(defineProps<{ size?: number }>(), { size: 40 })

const gradientId = `rt-logo-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
</script>

<template>
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 200 200"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true"
  >
    <defs>
      <linearGradient :id="gradientId" x1="28" y1="12" x2="172" y2="192" gradientUnits="userSpaceOnUse">
        <stop stop-color="#4497F6" />
        <stop offset="1" stop-color="#275CF6" />
      </linearGradient>
    </defs>
    <rect width="200" height="200" rx="48" :fill="`url(#${gradientId})`" />
    <path
      d="M100 43c-33 0-59.5 21.8-59.5 48.7 0 15.6 8.8 29.4 22.8 38.4L57 156l28-13.6c4.8.9 9.8 1.3 15 1.3 33 0 59.5-21.8 59.5-48.7S133 43 100 43Z"
      fill="#ffffff"
    />
    <path
      d="M100 61.5 108.4 83.6 130.5 92l-22.1 8.4L100 122.5l-8.4-22.1L69.5 92l22.1-8.4z"
      fill="#2563EB"
    />
    <circle cx="141" cy="130" r="6" fill="#BFDBFE" />
  </svg>
</template>
