/**
 * 响应式断点（只做纯函数，方便单测；组件里通过 `useLayout` 拿到响应式宽高）。
 *
 * - `>= 1024px`：三栏（导航条 + 会话列表 + 聊天区）
 * - `768–1023px`：两栏（导航条 + 列表/聊天），列表可收起
 * - `< 768px`：单栏 + 页面切换（列表 ↔ 聊天），导航条变成底部 tab
 */

/** 手机断点：小于它就进入单栏模式 */
export const MOBILE_MAX_WIDTH = 768

/** 平板断点：小于它就收起成两栏 */
export const DESKTOP_MIN_WIDTH = 1024

/** 手机 / 单栏布局：宽度严格小于 768 */
export function isMobileLayout(width: number): boolean {
  return width < MOBILE_MAX_WIDTH
}

/** 平板 / 两栏布局：768 起、小于 1024 */
export function isTabletLayout(width: number): boolean {
  return width >= MOBILE_MAX_WIDTH && width < DESKTOP_MIN_WIDTH
}

/** 桌面 / 三栏布局：1024 起 */
export function isDesktopLayout(width: number): boolean {
  return width >= DESKTOP_MIN_WIDTH
}
