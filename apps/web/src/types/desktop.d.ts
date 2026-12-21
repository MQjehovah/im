/**
 * Electron 桌面端在 preload 里通过 contextBridge 暴露的受限 API。
 *
 * 与 `apps/desktop/src/preload.ts` 的暴露对象严格一一对应：多一个都不要声明，
 * 渲染进程只能看到这里列出的白名单成员。
 *
 * 这里刻意不加 import/export：文件保持全局脚本，`Window.imDesktop` 对全项目可见。
 */

interface ImDesktopNotifyPayload {
  title: string
  body: string
  /** 点击通知后要打开的会话；缺省时只唤起窗口 */
  conversationId?: string
}

interface ImDesktopIncomingCall {
  callerName: string
  mode: 'voice' | 'video'
}

interface ImDesktopApi {
  readonly isDesktop: true
  readonly platform: 'win32' | 'darwin' | 'linux'
  notify(payload: ImDesktopNotifyPayload): void
  setUnread(count: number): void
  onActivateConversation(callback: (conversationId: string) => void): void
  /** 用系统默认浏览器打开公司 SSO 登录页（桌面端推荐路径） */
  startBrowserLogin(): void
  /** 用系统默认浏览器打开外部链接（只允许 http(s)，由主进程再校验一次） */
  openExternal?(url: string): void
  /** 来电提醒：主进程会再校验并按白名单恢复/置顶/闪烁窗口（渲染进程只传裁剪后的安全值） */
  incomingCall(payload: ImDesktopIncomingCall): void
  /** 来电结束：清除窗口置顶与闪烁（浏览器端 no-op） */
  clearIncomingCall(): void
  quit(): void
}

interface Window {
  readonly imDesktop?: ImDesktopApi
}
