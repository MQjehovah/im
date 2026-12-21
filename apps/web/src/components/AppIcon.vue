<script setup lang="ts">
/**
 * 统一图标：内联 SVG，线宽 1.5，端点圆头。
 * 不引图标库，避免多套图标混用导致线条粗细不一致。
 */
type IconName =
  | 'chat'
  | 'contacts'
  | 'plus'
  | 'image'
  | 'file'
  | 'mic'
  | 'stop'
  | 'smile'
  | 'send'
  | 'search'
  | 'logout'
  | 'settings'
  | 'close'
  | 'check'
  | 'group'
  | 'download'
  | 'refresh'
  | 'inbox'
  | 'user'
  | 'building'
  | 'warning'
  | 'clock'
  | 'copy'
  | 'undo'
  | 'reply'
  | 'edit'
  | 'forward'
  | 'star'
  | 'star-filled'
  | 'pin'
  | 'bell-off'
  | 'chevron-down'
  | 'chevron-left'
  | 'more'
  | 'phone'
  | 'video'
  | 'video-off'
  | 'mic-off'
  | 'hangup'
  | 'screen'
  | 'screen-off'
  | 'users'
  | 'shield'
  | 'signal'

withDefaults(defineProps<{ name: IconName; size?: number }>(), { size: 18 })
</script>

<template>
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    <!-- 会话 -->
    <template v-if="name === 'chat'">
      <path d="M20.5 11.6a8.4 8.4 0 0 1-12.2 7.5L3.5 20.3l1.2-4.6A8.4 8.4 0 1 1 20.5 11.6Z" />
      <path d="M8.5 11.5h.01M12 11.5h.01M15.5 11.5h.01" />
    </template>

    <!-- 通讯录 -->
    <template v-else-if="name === 'contacts'">
      <circle cx="9" cy="8" r="3.2" />
      <path d="M2.8 19.2a6.2 6.2 0 0 1 12.4 0" />
      <path d="M16.4 5.6a3.2 3.2 0 0 1 0 5" />
      <path d="M18 14.7a5.4 5.4 0 0 1 3.2 4.5" />
    </template>

    <template v-else-if="name === 'plus'">
      <path d="M12 5.5v13M5.5 12h13" />
    </template>

    <template v-else-if="name === 'image'">
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <circle cx="8.7" cy="9.7" r="1.3" />
      <path d="M20.5 15.2 16 10.7 7.5 19.5" />
    </template>

    <template v-else-if="name === 'file'">
      <path d="M14 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8z" />
      <path d="M14 3.5V8h4.5" />
    </template>

    <template v-else-if="name === 'mic'">
      <rect x="9" y="3" width="6" height="10" rx="3" />
      <path d="M5.5 11.2a6.5 6.5 0 0 0 13 0" />
      <path d="M12 17.7V21" />
    </template>

    <template v-else-if="name === 'stop'">
      <rect x="7.5" y="7.5" width="9" height="9" rx="2" />
    </template>

    <template v-else-if="name === 'smile'">
      <circle cx="12" cy="12" r="8.7" />
      <path d="M8.6 14.3a4.3 4.3 0 0 0 6.8 0" />
      <path d="M9.2 9.6h.01M14.8 9.6h.01" stroke-width="2" />
    </template>

    <template v-else-if="name === 'send'">
      <path d="M20.6 3.4 10.4 13.6" />
      <path d="M20.6 3.4 14.2 20.6l-3.8-7-7-3.8z" />
    </template>

    <template v-else-if="name === 'search'">
      <circle cx="11" cy="11" r="6.8" />
      <path d="M20.2 20.2 16 16" />
    </template>

    <template v-else-if="name === 'logout'">
      <path d="M9.5 20.5H5.8a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2h3.7" />
      <path d="M16.2 16.5 20.7 12l-4.5-4.5" />
      <path d="M20.7 12H9.4" />
    </template>

    <!-- 设置：三组滑杆 -->
    <template v-else-if="name === 'settings'">
      <path d="M4 6.5h7.5M16.5 6.5H20" />
      <path d="M4 12h2.5M11.5 12H20" />
      <path d="M4 17.5h9.5M18.5 17.5H20" />
      <circle cx="14" cy="6.5" r="2" />
      <circle cx="9" cy="12" r="2" />
      <circle cx="16" cy="17.5" r="2" />
    </template>

    <template v-else-if="name === 'close'">
      <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
    </template>

    <template v-else-if="name === 'check'">
      <path d="M4.8 12.6 9.6 17.4 19.2 7.2" />
    </template>

    <template v-else-if="name === 'group'">
      <circle cx="9.5" cy="8.5" r="3.3" />
      <path d="M3.2 19.4a6.4 6.4 0 0 1 12.6 0" />
      <path d="M16.4 5.9a3.3 3.3 0 0 1 0 5.2" />
      <path d="M18.2 15.1a5.2 5.2 0 0 1 2.8 4.3" />
    </template>

    <template v-else-if="name === 'download'">
      <path d="M12 3.8v11.4" />
      <path d="M7.4 11 12 15.6 16.6 11" />
      <path d="M4.5 20.2h15" />
    </template>

    <template v-else-if="name === 'refresh'">
      <path d="M20 12a8 8 0 1 1-2.4-5.7" />
      <path d="M20 4.2v5.2h-5.2" />
    </template>

    <template v-else-if="name === 'inbox'">
      <path d="M3.5 13.5 6 4.8h12l2.5 8.7v4.2a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
      <path d="M3.5 13.5H8l1.2 2.6h5.6l1.2-2.6h4.5" />
    </template>

    <template v-else-if="name === 'user'">
      <circle cx="12" cy="8.2" r="3.7" />
      <path d="M4.6 20a7.4 7.4 0 0 1 14.8 0" />
    </template>

    <template v-else-if="name === 'building'">
      <path d="M4.5 20.5V5.2a1.7 1.7 0 0 1 1.7-1.7h7.6a1.7 1.7 0 0 1 1.7 1.7v15.3" />
      <path d="M15.5 9.5h2.3a1.7 1.7 0 0 1 1.7 1.7v9.3" />
      <path d="M8 7.5h4M8 11h4M8 14.5h4" />
      <path d="M3 20.5h18" />
    </template>

    <template v-else-if="name === 'warning'">
      <path d="M12 4.2 3.2 19.4h17.6z" />
      <path d="M12 9.4v4.2M12 16.6h.01" />
    </template>

    <template v-else-if="name === 'clock'">
      <circle cx="12" cy="12" r="8.6" />
      <path d="M12 7.4V12l3 1.8" />
    </template>

    <!-- 复制：两张叠起来的纸，线宽与其它图标一致 -->
    <template v-else-if="name === 'copy'">
      <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
      <path d="M15.5 5.5H6.5a2 2 0 0 0-2 2v9" />
    </template>

    <!-- 撤回：逆时针回转箭头 -->
    <template v-else-if="name === 'undo'">
      <path d="M4.5 12.5a7.5 7.5 0 1 1 2.6 5.7" />
      <path d="M4.2 7.6v5.2h5.2" />
    </template>

    <!-- 回复：指向左边的回转箭头 -->
    <template v-else-if="name === 'reply'">
      <path d="M9.2 6.2 3.6 11.4l5.6 5.2" />
      <path d="M3.6 11.4h9.1a7.7 7.7 0 0 1 7.7 7.7" />
    </template>

    <!-- 编辑：铅笔 -->
    <template v-else-if="name === 'edit'">
      <path d="M4.5 19.5h4l10.2-10.2a2.1 2.1 0 0 0-3-3L5.5 16.5z" />
      <path d="M14.2 7.8l2.9 2.9" />
    </template>

    <!-- 转发：指向右边的箭头，与「回复」镜像 -->
    <template v-else-if="name === 'forward'">
      <path d="M14.8 6.2l5.6 5.2-5.6 5.2" />
      <path d="M20.4 11.4h-9.1a7.7 7.7 0 0 0-7.7 7.7" />
    </template>

    <!-- 收藏：空心星 / 实心星（已收藏） -->
    <template v-else-if="name === 'star'">
      <path
        d="M12 3.8l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 10l5.9-.9z"
      />
    </template>

    <template v-else-if="name === 'star-filled'">
      <path
        d="M12 3.8l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 10l5.9-.9z"
        fill="currentColor"
        stroke="currentColor"
      />
    </template>

    <template v-else-if="name === 'chevron-down'">
      <path d="M6.5 9.8 12 15.2l5.5-5.4" />
    </template>

    <template v-else-if="name === 'chevron-left'">
      <path d="M14.5 5.5 8 12l6.5 6.5" />
    </template>

    <template v-else-if="name === 'more'">
      <circle cx="5.5" cy="12" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="12" r="1.2" fill="currentColor" stroke="none" />
    </template>

    <!-- 置顶：图钉 -->
    <template v-else-if="name === 'pin'">
      <path d="M14.5 3.8 20.2 9.5" />
      <path d="M17.4 6.7 12.8 8.1 8.3 12.6l3.1 3.1 4.5-4.5 1.4-4.7z" />
      <path d="M9.1 14.9 4.2 19.8" />
    </template>

    <!-- 免打扰：铃铛 + 斜杠 -->
    <template v-else-if="name === 'bell-off'">
      <path d="M18.2 15.4a2.4 2.4 0 0 1-1.1-2V9.7a5.1 5.1 0 0 0-5.1-5.1 5 5 0 0 0-2.4.6" />
      <path d="M8.4 8.2a5.1 5.1 0 0 0-.5 2.2v3.1a2.4 2.4 0 0 1-1.1 2h10.1" />
      <path d="M10.2 18.6a2 2 0 0 0 3.6 0" />
      <path d="M4.2 4.2l15.6 15.6" />
    </template>

    <!-- 语音通话：听筒 -->
    <template v-else-if="name === 'phone'">
      <path
        d="M7.2 4.2 9.9 8.7 8 10.8a12.6 12.6 0 0 0 5.2 5.2l2.1-1.9 4.5 2.7-.9 2.4a1.8 1.8 0 0 1-2 1.1C10 19.3 4.7 14 3.7 7.1a1.8 1.8 0 0 1 1.1-2z"
      />
    </template>

    <!-- 视频通话：摄像机 -->
    <template v-else-if="name === 'video'">
      <rect x="3.2" y="6.2" width="11.6" height="11.6" rx="2.2" />
      <path d="m14.8 10.6 5.2-2.8v8.4l-5.2-2.8" />
    </template>

    <template v-else-if="name === 'video-off'">
      <path d="M10.8 6.2h2a2 2 0 0 1 2 2v3.1" />
      <path d="M14.8 14.1v1.7a2 2 0 0 1-2 2H5.4a2.2 2.2 0 0 1-2.2-2.2V8.4a2.2 2.2 0 0 1 2.2-2.2" />
      <path d="m14.8 10.6 5.2-2.8v8.4l-2.2-1.2" />
      <path d="M4 4l16 16" />
    </template>

    <template v-else-if="name === 'mic-off'">
      <path d="M9 9.2V6a3 3 0 0 1 6 0v5a3 3 0 0 1-.4 1.5" />
      <path d="M5.5 11.2a6.5 6.5 0 0 0 10.2 5.2" />
      <path d="M18.5 11.2a6.5 6.5 0 0 1-.4 2.2" />
      <path d="M12 17.7V21" />
      <path d="M4 4l16 16" />
    </template>

    <!-- 挂断：朝下的听筒 -->
    <template v-else-if="name === 'hangup'">
      <path d="M3.8 13.6c5.1-3.7 11.3-3.7 16.4 0l-1.8 3-3.3-1.5.1-1.8a10 10 0 0 0-6.4 0l.1 1.8-3.3 1.5z" />
    </template>

    <!-- 屏幕共享 -->
    <template v-else-if="name === 'screen'">
      <rect x="3" y="4.5" width="18" height="12.5" rx="2" />
      <path d="M8.5 20.5h7M12 17v3.5" />
    </template>

    <template v-else-if="name === 'screen-off'">
      <path d="M8.2 4.5h10.8a2 2 0 0 1 2 2v8.5a2 2 0 0 1-1.2 1.8" />
      <path d="M18.8 17H4a1 1 0 0 1-1-1V6.5a2 2 0 0 1 .6-1.4" />
      <path d="M8.5 20.5h7M12 17v3.5" />
      <path d="M4 4l16 16" />
    </template>

    <!-- 参会成员 -->
    <template v-else-if="name === 'users'">
      <circle cx="9" cy="8.4" r="3.2" />
      <path d="M2.8 19.2a6.2 6.2 0 0 1 12.4 0" />
      <path d="M16.2 5.6a3.2 3.2 0 0 1 0 5.4" />
      <path d="M18 14.6a5.3 5.3 0 0 1 3.2 4.6" />
    </template>

    <!-- 管理后台：带对勾的盾牌 -->
    <template v-else-if="name === 'shield'">
      <path d="M12 3.2 5.2 5.8v5.6c0 4.1 2.8 7.4 6.8 9.4 4-2 6.8-5.3 6.8-9.4V5.8z" />
      <path d="m9.2 11.9 2 2 3.8-4" />
    </template>

    <!-- 通话质量：四格递增信号条 -->
    <template v-else-if="name === 'signal'">
      <path d="M4.5 19.5v-4" />
      <path d="M9.5 19.5v-8" />
      <path d="M14.5 19.5v-12" />
      <path d="M19.5 19.5v-15" />
    </template>
  </svg>
</template>
