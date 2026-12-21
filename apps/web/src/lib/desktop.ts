/**
 * 桌面端（Electron）适配层。
 *
 * 页面在浏览器与 Electron 里跑的是同一份代码：
 * - Electron：`window.imDesktop` 由 preload 注入，这里只做参数裁剪后转发；
 * - 浏览器：除通知外全部 no-op，通知走 Web Notification（仅安全上下文）。
 *
 * 渲染进程永远不直接碰 ipcRenderer，所有数据都按与主进程一致的规则先校验一遍。
 */

const MAX_TITLE_LENGTH = 120
const MAX_BODY_LENGTH = 500
const MAX_CONVERSATION_ID_LENGTH = 128
const MAX_UNREAD = 9999
const MAX_CALLER_NAME_LENGTH = 60

/** 免打扰列表的本地存储键（值为会话 id 的 JSON 数组）；当前版本还没有静音设置 UI */
const MUTE_STORAGE_KEY = 'im:muted-conversations'

export interface DesktopNotifyPayload {
  title: string
  body: string
  conversationId?: string
}

export interface IncomingCallPayload {
  callerName: string
  mode: 'voice' | 'video'
}

/**
 * 桌面通知权限状态：
 * - desktop：Electron 主进程负责原生通知，不经过浏览器权限；
 * - unsupported：非安全上下文（内网明文 HTTP）或环境没有 Notification；
 * - granted / denied / default：浏览器 Web Notification 的权限状态。
 */
export type DesktopPermission = 'granted' | 'denied' | 'default' | 'unsupported' | 'desktop'

/** preload 是否已注入（浏览器里为 false） */
function bridge(): ImDesktopApi | undefined {
  if (typeof window === 'undefined') return undefined
  return window.imDesktop
}

export function isDesktop(): boolean {
  return bridge()?.isDesktop === true
}

export function desktopPlatform(): 'win32' | 'darwin' | 'linux' | 'web' {
  return bridge()?.platform ?? 'web'
}

/**
 * 弹一条消息通知。
 *
 * Electron：交给主进程用原生 Notification 弹，点击后回传会话 id；
 * 浏览器：`window.isSecureContext` 为 false（内网明文 HTTP）时静默跳过——
 * 这种环境构造 Notification 会抛错，不能让它影响收消息。
 */
export function notifyDesktop(payload: DesktopNotifyPayload): void {
  const title = typeof payload.title === 'string' ? payload.title.trim().slice(0, MAX_TITLE_LENGTH) : ''
  if (title === '') return
  const body = typeof payload.body === 'string' ? payload.body.trim().slice(0, MAX_BODY_LENGTH) : ''
  const rawId = payload.conversationId
  const conversationId =
    typeof rawId === 'string' && rawId !== '' ? rawId.slice(0, MAX_CONVERSATION_ID_LENGTH) : undefined

  const api = bridge()
  if (api !== undefined) {
    api.notify(conversationId === undefined ? { title, body } : { title, body, conversationId })
    return
  }

  if (typeof window === 'undefined' || !window.isSecureContext) return
  if (typeof Notification === 'undefined') return
  try {
    if (Notification.permission === 'granted') {
      new Notification(title, { body })
      return
    }
    if (Notification.permission === 'default') {
      void Notification.requestPermission().then((permission) => {
        if (permission === 'granted') new Notification(title, { body })
      })
    }
  } catch {
    // 浏览器不支持/被策略禁用：通知失败不影响主流程
  }
}

/** 查询当前环境的桌面通知权限状态（只读，不触发浏览器授权弹窗） */
export function desktopNotificationPermission(): DesktopPermission {
  if (bridge() !== undefined) return 'desktop'
  if (
    typeof window === 'undefined' ||
    !window.isSecureContext ||
    typeof Notification === 'undefined'
  ) {
    return 'unsupported'
  }
  const permission = Notification.permission
  if (permission === 'granted' || permission === 'denied') return permission
  return 'default'
}

/**
 * 申请桌面通知权限。
 * Electron 与不支持的环境直接返回对应状态；浏览器仅在尚未决定（default）时弹授权框，
 * 已授权/已拒绝不再打扰用户。requestPermission 异常或返回未知值时按 default 兜底。
 */
export async function requestDesktopNotificationPermission(): Promise<DesktopPermission> {
  const current = desktopNotificationPermission()
  if (current !== 'default') return current
  try {
    const permission = await Notification.requestPermission()
    if (permission === 'granted' || permission === 'denied') return permission
    return 'default'
  } catch {
    return 'default'
  }
}

/** 把总未读数同步给托盘/任务栏；浏览器 no-op */
export function setDesktopUnread(count: number): void {
  const api = bridge()
  if (api === undefined) return
  if (!Number.isFinite(count)) return
  api.setUnread(Math.min(MAX_UNREAD, Math.max(0, Math.floor(count))))
}

/** 注册「点击通知后打开会话」回调；浏览器 no-op */
export function onActivateConversation(callback: (conversationId: string) => void): void {
  bridge()?.onActivateConversation(callback)
}

/**
 * 桌面端登录：交给系统默认浏览器完成 SSO（密码管理器/MFA/客户端证书都在浏览器里）。
 * 浏览器里 no-op，调用方应回落到页面内跳转。
 */
export function startBrowserLogin(): void {
  bridge()?.startBrowserLogin()
}

/** 退出应用（托盘菜单之外给页面留的入口）；浏览器 no-op */
export function quitDesktop(): void {
  bridge()?.quit()
}

/**
 * 来电提醒：让桌面端恢复/置顶/闪烁窗口。
 * 渲染进程先按主进程同样的规则裁剪（mode 只允许 voice/video，姓名 trim 截断 60、空回落「对方」）；
 * 浏览器或旧版 preload 没有该能力时静默跳过，不影响来电弹窗。
 */
export function notifyIncomingCall(payload: IncomingCallPayload): void {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return
  const rawMode: unknown = payload.mode
  if (rawMode !== 'voice' && rawMode !== 'video') return
  const rawName: unknown = payload.callerName
  const trimmed = typeof rawName === 'string' ? rawName.trim().slice(0, MAX_CALLER_NAME_LENGTH) : ''
  const callerName = trimmed === '' ? '对方' : trimmed
  bridge()?.incomingCall?.({ callerName, mode: rawMode })
}

/** 来电结束（接听/拒接/超时/登出）：清除桌面端置顶与闪烁；浏览器 no-op */
export function clearIncomingCall(): void {
  bridge()?.clearIncomingCall?.()
}

/**
 * 打开外部链接（卡片 url 动作）。
 *
 * 只接受 http(s)：`javascript:` / `data:` / `file:` 一律不打开。
 * 桌面端优先走主进程的 shell.openExternal（窗口不会被 IM 页面占用）；
 * 没有该桥接时回落到 `window.open`（浏览器与旧版 Electron）。
 */
export function openExternal(url: string): boolean {
  const value = typeof url === 'string' ? url.trim() : ''
  if (!/^https?:\/\//i.test(value)) return false

  const api = bridge()
  if (api?.openExternal !== undefined) {
    api.openExternal(value)
    return true
  }
  if (typeof window !== 'undefined') {
    window.open(value, '_blank', 'noopener,noreferrer')
    return true
  }
  return false
}

/**
 * 会话是否被免打扰。
 *
 * 当前版本没有免打扰设置界面，先从 localStorage 读一个预留键：
 * 存储内容是会话 id 数组，读不到/格式不对一律视为「未静音」。
 * 以后做静音开关时只需要往这个键里写 id，通知逻辑不用再改。
 */
export function isConversationMuted(conversationId: string): boolean {
  if (typeof localStorage === 'undefined') return false
  if (typeof conversationId !== 'string' || conversationId === '') return false
  try {
    const raw = localStorage.getItem(MUTE_STORAGE_KEY)
    if (raw === null || raw === '') return false
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) && parsed.includes(conversationId)
  } catch {
    return false
  }
}
