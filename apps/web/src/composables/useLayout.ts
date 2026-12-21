import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { isDesktopLayout, isMobileLayout, isTabletLayout } from '../lib/responsive.ts'

/**
 * 响应式视口：组件里判断「现在是手机 / 平板 / 桌面」用这个。
 *
 * 断点判断本身是纯函数（`lib/responsive.ts`），这里只负责监听窗口尺寸。
 * 不用 `matchMedia` 是为了让边界值（767/768/1023/1024）与单测完全一致。
 */
export function useLayout() {
  const width = ref(typeof window === 'undefined' ? 1440 : window.innerWidth)

  function update(): void {
    width.value = window.innerWidth
  }

  onMounted(() => {
    update()
    window.addEventListener('resize', update, { passive: true })
    window.addEventListener('orientationchange', update, { passive: true })
  })

  onBeforeUnmount(() => {
    window.removeEventListener('resize', update)
    window.removeEventListener('orientationchange', update)
  })

  return {
    width,
    mobile: computed(() => isMobileLayout(width.value)),
    tablet: computed(() => isTabletLayout(width.value)),
    desktop: computed(() => isDesktopLayout(width.value))
  }
}
