import {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  session,
  shell,
  type NativeImage
} from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { apiUrl as joinApiUrl, normalizeAppUrl } from './base-url'
import { sanitizeIncomingCallInput } from './incoming-call'
import { startLoopback } from './loopback'
import { createSsoFlow } from './sso-flow'

/**
 * 桌面壳的主进程。
 *
 * 设计原则：渲染进程就是现有的 web 应用，这里只负责「窗口 + 托盘 + 通知 + 角标
 * + 浏览器登录」，不注入任何业务逻辑；跨进程能力全部收敛到 preload 的白名单 API。
 */

/**
 * 生产地址：HTTPS + `/im/` 子路径（nginx 把 `/im` 前缀剥掉再转给服务端）。
 * 结尾斜杠是必须的：所有 API 地址都由它字符串拼接得到，不能被 URL 解析吃掉。
 */
const DEFAULT_URL = 'https://ai.xzrobot.com/im/'

/** 允许通过环境变量覆盖（本地开发常用 http://127.0.0.1:5174/，本地 dev server 不带 /im） */
const APP_URL = normalizeAppUrl(process.env.IM_DESKTOP_URL) ?? DEFAULT_URL
/** 本站 origin：同源导航留在应用内，其余 http(s) 一律交给系统浏览器 */
const SITE_ORIGIN = new URL(APP_URL).origin
/** 服务端是否走 HTTPS：决定写 cookie 时能否带 `Secure` */
const APP_IS_HTTPS = APP_URL.startsWith('https://')

/**
 * 拼接站内 API 地址。
 *
 * 不能用 `new URL('/api/x', APP_URL)`：绝对路径会丢掉 base 里的 `/im`，
 * 得到 `https://ai.xzrobot.com/api/x`（打到别的服务）。这里改成字符串拼接，
 * 入参带不带前导斜杠都行（`api/x` 与 `/api/x` 等价）。
 *
 * 例：APP_URL = `https://ai.xzrobot.com/im/`
 *     apiUrl('api/auth/desktop-exchange')
 *     → `https://ai.xzrobot.com/im/api/auth/desktop-exchange`
 */
function apiUrl(path: string): string {
  return joinApiUrl(APP_URL, path)
}

/** 企业 SSO：与 web 端使用同一个公共客户端；回调换成本机 loopback 地址 */
const SSO_ISSUER = process.env.IM_SSO_ISSUER ?? 'https://auth.xzrobot.com'
const SSO_CLIENT_ID = process.env.IM_SSO_CLIENT_ID ?? 'im'
/**
 * 回调端口必须是 SSO 端**精确匹配**的 `127.0.0.1:8095`。
 * 8095 在服务器上是 IM 服务端口，但桌面端跑在用户自己的电脑上，本机 8095 通常空闲，
 * 两者不冲突；换成未登记的端口会被 SSO 直接拒绝，浏览器到不了授权页。
 */
const LOOPBACK_PORT = 8095
const LOOPBACK_PATH = '/api/auth/oidc/callback'
const LOOPBACK_REDIRECT_URI = `http://127.0.0.1:${LOOPBACK_PORT}${LOOPBACK_PATH}`
/** 等浏览器回调的上限：超时后提示检查 8095 端口/防火墙 */
const LOGIN_TIMEOUT_MS = 60_000

/**
 * 开发模式：未打包且 NODE_ENV 不是 production。
 *
 * 只看 NODE_ENV 不够：安装包直接双击启动时环境变量是空的，会把生产当开发，
 * 托盘/开机自启全部失效。因此 `!app.isPackaged` 是必要条件。
 * 开发模式下按需求关闭托盘、开机自启，避免污染本机系统。
 */
const isDevMode = !app.isPackaged && process.env.NODE_ENV !== 'production'

const MAX_TITLE_LENGTH = 120
const MAX_BODY_LENGTH = 500
const MAX_CONVERSATION_ID_LENGTH = 128
const MAX_UNREAD = 9999
const SESSION_COOKIE_NAME = 'im_sid'

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
/** 主动退出时置 true：此时 close 不再拦截，窗口正常销毁 */
let isQuitting = false
let unreadCount = 0
/** 通知对象必须保持引用，否则可能在点击前被 GC 掉 */
const liveNotifications = new Set<Notification>()
/** 同时只允许一条登录流；重复点击按钮不重复开浏览器/占端口 */
let loginInFlight = false
/** macOS 来电 dock 弹跳 id；连续来电需要先取消旧的，避免弹跳累积泄漏 */
let incomingBounceId: number | null = null

/** 图标候选路径：开发时在 dist/../build，打包后在 app.asar/build（files 里已带上） */
function resolveIconPath(): string | null {
  const candidate = join(__dirname, '..', 'build', 'icon.ico')
  return existsSync(candidate) ? candidate : null
}

/**
 * 托盘图标：优先用 build/icon.ico；读不到时退到内嵌的 32x32 紫色圆点 PNG，
 * 保证「没有图标文件」也不会让托盘创建失败。
 */
function trayIcon(): NativeImage {
  const iconPath = resolveIconPath()
  if (iconPath !== null) {
    const image = nativeImage.createFromPath(iconPath)
    if (!image.isEmpty()) return image.resize({ width: 16, height: 16 })
  }
  return nativeImage.createFromDataURL(TRAY_FALLBACK_DATA_URL)
}

/**
 * 内嵌托盘兜底图：32x32 透明底 + 紫色实心圆（与 build/icon.ico 同色）。
 * 用 data URL 而不是再依赖一个资源文件，打包漏文件时托盘仍可用。
 */
const TRAY_FALLBACK_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAA1klEQVR4nM2Xyw3EIAxEUwFl+WrRArXQAi2kFhrxiRrQ7gUkEhFtWD7DYS5R0DzwAOZgkgOp1gGaSRyTeCYJTBKTQvrm0j9DARST2GTyeamQxqheANNoXAMx/wK4DuO7XCvAOdA863wLMHLmP1eiVvNZ5lnmCUB1Bq4lmKoGYBeYZ9kawIrZl6twAdALzbN0CTAz+U9yJYAHAPgSYGX9LznIABEAELcCgJcAHkL4NoQfRPCjeIvLCH4dwxuSLVqyLZrSLdryMhOwh0m5O2BPs7sgj9Op+gLexKgxpWGeTwAAAABJRU5ErkJggg=='

/**
 * 外部链接判定：mailto 一律外部打开；http/https 只有非本站才外部打开。
 * 返回 false 的（同源、javascript:、file: 等）不会交给 shell，避免被恶意页面利用。
 */
function isExternalUrl(raw: string): boolean {
  const value = raw.trim()
  const lower = value.toLowerCase()
  if (lower.startsWith('mailto:')) return value.length <= 2048
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    return url.origin !== SITE_ORIGIN
  } catch {
    return false
  }
}

function openExternal(raw: string): void {
  if (!isExternalUrl(raw)) return
  void shell.openExternal(raw.trim())
}

/**
 * 在系统浏览器打开「服务端登录页」。
 *
 * 桌面端主流程走 RFC 8252 loopback 直连 SSO（见 `startDesktopLogin`），不依赖这个页面；
 * 这里保留为排查入口：loopback 被防火墙/端口占用时，用它确认服务端登录页本身可达。
 * 必须用 `apiUrl` 拼 base，否则子路径部署会打到 `https://ai.xzrobot.com/api/auth/login`。
 */
function openServerLoginPage(): void {
  void shell.openExternal(apiUrl('api/auth/login'))
}

function showWindow(): void {
  if (mainWindow === null || mainWindow.isDestroyed()) {
    mainWindow = createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  if (!mainWindow.isVisible()) mainWindow.show()
  mainWindow.focus()
}

/** 取消 macOS dock 弹跳；窗口已销毁时也能安全清理 */
function cancelIncomingBounce(): void {
  if (incomingBounceId !== null) {
    app.dock?.cancelBounce(incomingBounceId)
    incomingBounceId = null
  }
}

/** 来电提醒：恢复并置顶窗口、闪烁任务栏，macOS 额外让 dock 图标持续弹跳 */
function showIncomingCallAlert(): void {
  showWindow()
  // 连续来电（id 变化）时先取消旧弹跳，避免弹跳 id 泄漏
  cancelIncomingBounce()
  if (mainWindow !== null && !mainWindow.isDestroyed()) {
    mainWindow.setAlwaysOnTop(true, 'floating')
    mainWindow.flashFrame(true)
    if (process.platform === 'darwin' && app.dock !== undefined) {
      incomingBounceId = app.dock.bounce('critical')
    }
  }
}

/** 清除来电提醒：取消置顶、停止闪烁并取消 dock 弹跳（接听/拒接/超时/登出/退出时调用） */
function clearIncomingCallAlert(): void {
  cancelIncomingBounce()
  if (mainWindow !== null && !mainWindow.isDestroyed()) {
    mainWindow.setAlwaysOnTop(false)
    mainWindow.flashFrame(false)
  }
}

function createWindow(): BrowserWindow {
  const iconPath = resolveIconPath()
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 640,
    show: false,
    title: 'IM',
    backgroundColor: '#f5f6f8',
    autoHideMenuBar: true,
    ...(iconPath === null ? {} : { icon: iconPath }),
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      // 渲染进程只跑 web 应用，绝不开 Node
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      spellcheck: false
    }
  })

  win.once('ready-to-show', () => {
    win.show()
    win.focus()
  })

  // 关闭窗口 = 收进托盘（开发模式例外：没有托盘，关掉就应该退出）
  win.on('close', (event) => {
    if (isQuitting || isDevMode) return
    event.preventDefault()
    win.hide()
  })

  win.on('closed', () => {
    mainWindow = null
  })

  // 新窗口（target=_blank / window.open）：一律不开新 BrowserWindow，
  // 外链交给系统浏览器，同源或非法地址直接丢弃。
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url)
    return { action: 'deny' }
  })

  // 页面内导航：本站放行，外链拦下来交给系统浏览器
  win.webContents.on('will-navigate', (event, url) => {
    if (isExternalUrl(url)) {
      event.preventDefault()
      openExternal(url)
      return
    }
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      event.preventDefault()
    }
  })

  // 不允许渲染进程挂 webview
  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault()
  })

  void win.loadURL(APP_URL).catch((err: unknown) => {
    console.warn('[im-desktop] 加载页面失败：', APP_URL, err)
  })

  return win
}

function rebuildTrayMenu(): void {
  if (tray === null) return
  const menu = Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => showWindow() },
    { label: `未读：${unreadCount}`, enabled: false },
    { type: 'separator' },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => {
        app.setLoginItemSettings({ openAtLogin: item.checked })
        rebuildTrayMenu()
      }
    },
    { type: 'separator' },
    { label: '在浏览器中打开登录页（排查）', click: () => openServerLoginPage() },
    { type: 'separator' },
    { label: '退出', click: () => quitApp() }
  ])
  tray.setContextMenu(menu)
}

function createTray(): void {
  tray = new Tray(trayIcon())
  tray.setToolTip('IM')
  // Windows 左键单击直接唤起；右键由 setContextMenu 负责
  tray.on('click', () => showWindow())
  rebuildTrayMenu()
}

/** 开机自启只在生产模式写系统设置；开发模式不碰注册表/启动项 */
function setupAutoLaunch(): void {
  app.setLoginItemSettings({ openAtLogin: true })
}

function registerGlobalShortcut(): void {
  // 需求写的是 Ctrl+Shift+M；macOS 上 CommandOrControl 自然映射为 Cmd
  try {
    const ok = globalShortcut.register('CommandOrControl+Shift+M', () => showWindow())
    if (!ok) {
      console.warn('[im-desktop] 全局快捷键 Ctrl+Shift+M 注册失败（可能被其它程序占用）')
    }
  } catch (err) {
    // 注册失败不影响启动
    console.warn('[im-desktop] 全局快捷键注册异常：', err)
  }
}

function quitApp(): void {
  clearIncomingCallAlert()
  isQuitting = true
  app.quit()
}

/** 通知参数校验：渲染进程来的任何字段都不可信，截断 + 拒绝空标题 */
function sanitizeNotifyInput(input: unknown): {
  title: string
  body: string
  conversationId?: string
} | null {
  if (typeof input !== 'object' || input === null) return null
  const row = input as Record<string, unknown>
  const title = typeof row.title === 'string' ? row.title.trim().slice(0, MAX_TITLE_LENGTH) : ''
  const body = typeof row.body === 'string' ? row.body.trim().slice(0, MAX_BODY_LENGTH) : ''
  if (title === '') return null
  const rawId = row.conversationId
  const conversationId =
    typeof rawId === 'string' && rawId !== '' ? rawId.slice(0, MAX_CONVERSATION_ID_LENGTH) : undefined
  return conversationId === undefined ? { title, body } : { title, body, conversationId }
}

function safeUnread(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.min(MAX_UNREAD, Math.max(0, Math.floor(value)))
}

function applyUnread(count: number): void {
  unreadCount = count
  if (tray !== null) {
    tray.setToolTip(count > 0 ? `IM · ${count} 条未读` : 'IM')
    rebuildTrayMenu()
  }
  if (mainWindow !== null && !mainWindow.isDestroyed()) {
    // Windows 任务栏角标说明：setOverlayIcon 需要一个「数字位图」，主进程没有 canvas
    // 现画一张，因此这里选 setTitle —— 把未读数写进窗口标题，任务栏悬浮/Alt+Tab 可见。
    // （macOS 另外走 dock badge，是系统原生数字角标。）
    mainWindow.setTitle(count > 0 ? `(${count}) IM` : 'IM')
  }
  if (process.platform === 'darwin') {
    app.setBadgeCount(count)
  }
}

interface ParsedSessionCookie {
  value: string
  secure: boolean
  maxAgeSeconds: number | null
}

/**
 * 解析服务端 `/api/auth/desktop-exchange` 返回的 `Set-Cookie`。
 * 只接受 im_sid 且值形如会话 token（base64url）；其它一律忽略。
 */
function parseSessionSetCookie(rawHeader: string): ParsedSessionCookie | null {
  const segments = rawHeader.split(';')
  const pair = segments[0] ?? ''
  const separator = pair.indexOf('=')
  if (separator <= 0) return null
  const name = pair.slice(0, separator).trim()
  const value = pair.slice(separator + 1).trim()
  if (name !== SESSION_COOKIE_NAME) return null
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(value)) return null

  let secure = false
  let maxAgeSeconds: number | null = null
  for (const segment of segments.slice(1)) {
    const [rawKey, ...rest] = segment.split('=')
    const key = (rawKey ?? '').trim().toLowerCase()
    if (key === 'secure') secure = true
    if (key === 'max-age') {
      const seconds = Number(rest.join('=').trim())
      if (Number.isFinite(seconds) && seconds > 0) maxAgeSeconds = Math.floor(seconds)
    }
  }
  return { value, secure, maxAgeSeconds }
}

/**
 * 用 id_token 换服务端会话。
 * 服务端会重新验签（不信任客户端传来的 claims），成功时回 Set-Cookie: im_sid。
 */
async function exchangeIdToken(idToken: string): Promise<ParsedSessionCookie | null> {
  const endpoint = apiUrl('api/auth/desktop-exchange')
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ idToken }),
    signal: AbortSignal.timeout(15_000)
  })
  if (!response.ok) return null

  const headers = response.headers as Headers & { getSetCookie?: () => string[] }
  const setCookies =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : [headers.get('set-cookie') ?? '']
  for (const raw of setCookies) {
    const parsed = parseSessionSetCookie(raw)
    if (parsed !== null) return parsed
  }
  return null
}

/**
 * 把 im_sid 写进 Electron 的默认会话。
 *
 * `Secure` 跟随服务端：生产是 HTTPS，Cookie 必须存成 Secure；本地 http 开发时
 * 服务端也不带 Secure，所以照旧能写入。若在 http 下强行写 Secure，Chromium 会
 * 直接拒收，表现为「登录成功但仍是未登录」，因此登录后会再检查一次（见
 * `verifySessionCookie`），失败时给出明确的 HTTPS 提示。
 */
async function applySessionCookie(parsed: ParsedSessionCookie): Promise<void> {
  const expirationDate =
    parsed.maxAgeSeconds === null
      ? undefined
      : Math.floor(Date.now() / 1000) + parsed.maxAgeSeconds
  await session.defaultSession.cookies.set({
    // cookie 的 Path 是 `/`（与服务端一致），用 origin 根地址写入最稳妥
    url: new URL('/', APP_URL).toString(),
    name: SESSION_COOKIE_NAME,
    value: parsed.value,
    path: '/',
    httpOnly: true,
    secure: parsed.secure || APP_IS_HTTPS,
    sameSite: 'lax',
    ...(expirationDate === undefined ? {} : { expirationDate })
  })
}

/**
 * 登录自检：确认刚换到的 im_sid 真的进了 Cookie 存储。
 *
 * 最常见的失败是 base 还是 `http://` 而服务端 Cookie 带 `Secure`：
 * Chromium 会静默丢弃，页面随后白屏/回登录页，用户完全看不出原因。
 * 这里直接把原因写成中文提示，不让用户对着白屏猜。
 */
async function verifySessionCookie(expectedValue: string): Promise<boolean> {
  try {
    const cookies = await session.defaultSession.cookies.get({ name: SESSION_COOKIE_NAME })
    return cookies.some((cookie) => cookie.value === expectedValue)
  } catch (error) {
    console.warn('[im-desktop] 读取会话 cookie 失败：', error)
    return false
  }
}

/** 登录未生效时的统一文案（含当前 base，方便用户/客服核对地址） */
function loginNotPersistedMessage(): string {
  return `登录未生效：请确认使用 HTTPS 地址（当前 ${APP_URL}）`
}

/** 授权码 + PKCE：verifier 只在主进程内存里，浏览器只见到 challenge */
const ssoFlow = createSsoFlow({
  issuer: () => SSO_ISSUER,
  clientId: () => SSO_CLIENT_ID,
  redirectUri: () => LOOPBACK_REDIRECT_URI,
  openExternal: (url) => shell.openExternal(url),
  beginCallback: async (state, timeoutMs) => {
    const loopback = await startLoopback({
      port: LOOPBACK_PORT,
      path: LOOPBACK_PATH,
      state,
      timeoutMs
    })
    return { code: loopback.code, close: loopback.close }
  }
})

/** 登录失败时给用户看的中文说明（保留端口/防火墙这类可操作信息） */
function describeLoginError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  // 自检提示已经写清楚原因，原样展示，不要被下面的兜底文案覆盖
  if (message.includes('登录未生效')) return message
  if (message.includes('EADDRINUSE') || message.includes('端口被占用')) {
    return '本地端口 8095 被占用，无法接收登录回调。请关闭占用该端口的程序（例如本机运行的开发服务器）后重试。'
  }
  if (message.includes('超时')) {
    return '等待浏览器登录超时（60 秒）。请检查本地 8095 端口是否被占用，或防火墙是否拦截了本地回环回调。'
  }
  if (message.includes('token') || message.includes('令牌')) {
    return '企业 SSO 登录未完成，请重试。若持续失败，请联系管理员检查 SSO 客户端回调地址。'
  }
  if (message.includes('拒绝')) {
    return '服务端拒绝了本次登录，请重试；若持续失败，请联系管理员。'
  }
  return '登录未完成，请重试。若浏览器没有回到本应用，请检查本地 8095 端口是否可用。'
}

/**
 * 浏览器登录（RFC 8252 loopback）：
 * 主进程起 127.0.0.1:8095 接收回调 → 打开系统浏览器完成 SSO → 换 id_token →
 * 交给服务端验签换 im_sid → 写入 Electron 会话 → 重新加载页面。
 */
async function startDesktopLogin(): Promise<void> {
  if (loginInFlight) return
  loginInFlight = true
  try {
    const tokens = await ssoFlow.authorize(LOGIN_TIMEOUT_MS)
    const idToken = tokens.id_token
    if (typeof idToken !== 'string' || idToken === '') {
      throw new Error('SSO 未返回 id_token')
    }
    const cookie = await exchangeIdToken(idToken)
    if (cookie === null) {
      throw new Error('服务端拒绝了本次登录')
    }
    await applySessionCookie(cookie)
    // 启动自检：cookie 没落库（多半是 http 下丢了 Secure）时立刻说明原因，避免白屏
    if (!(await verifySessionCookie(cookie.value))) {
      throw new Error(loginNotPersistedMessage())
    }
    showWindow()
    if (mainWindow !== null && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(APP_URL)
    }
  } catch (error) {
    console.warn('[im-desktop] 浏览器登录失败：', error)
    showWindow()
    dialog.showErrorBox('登录未完成', describeLoginError(error))
  } finally {
    loginInFlight = false
  }
}

function setupIpc(): void {
  ipcMain.on('im:notify', (_event, payload: unknown) => {
    const safe = sanitizeNotifyInput(payload)
    if (safe === null) return
    if (!Notification.isSupported()) return

    const notification = new Notification({
      title: safe.title,
      body: safe.body,
      silent: false
    })
    liveNotifications.add(notification)
    notification.on('close', () => liveNotifications.delete(notification))
    notification.on('click', () => {
      liveNotifications.delete(notification)
      showWindow()
      if (safe.conversationId !== undefined) {
        mainWindow?.webContents.send('im:activate-conversation', safe.conversationId)
      }
    })
    notification.show()
    // 窗口不在前台时闪一下任务栏，提醒用户有新消息
    if (mainWindow !== null && !mainWindow.isFocused()) mainWindow.flashFrame(true)
  })

  ipcMain.on('im:set-unread', (_event, value: unknown) => {
    const count = safeUnread(value)
    if (count !== null) applyUnread(count)
  })

  // 渲染进程只传「我要登录」这个意图；SSO 地址与回调全部由主进程控制
  ipcMain.on('im:start-browser-login', () => {
    void startDesktopLogin()
  })

  // 卡片外链：主进程统一走 isExternalUrl 校验（只放行 http/https 且非本站）
  ipcMain.on('im:open-external', (_event, url: unknown) => {
    if (typeof url === 'string') openExternal(url)
  })

  // 来电提醒：主进程再校验一次入参；界面由渲染进程自己的来电弹窗展示
  ipcMain.on('im:incoming-call', (_event, payload: unknown) => {
    const safe = sanitizeIncomingCallInput(payload)
    if (safe === null) return
    showIncomingCallAlert()
  })

  ipcMain.on('im:clear-incoming-call', () => {
    clearIncomingCallAlert()
  })

  ipcMain.on('im:quit', () => quitApp())
}

/**
 * 音视频通话所需的媒体权限：
 * - 麦克风/摄像头（media）、屏幕共享（display-capture）只放行本应用页面来源；
 * - 屏幕共享通过 desktopCapturer 取主屏幕（桌面壳没有二次选择 UI，保证一键共享可用）。
 */
function setupMediaPermissions(): void {
  let appOrigin = ''
  try {
    appOrigin = new URL(APP_URL).origin
  } catch {
    return
  }
  const allowedPermissions = new Set([
    'media',
    'display-capture',
    'clipboard-read',
    'clipboard-sanitized-write'
  ])
  const isTrusted = (url: string): boolean => {
    try {
      return new URL(url).origin === appOrigin
    } catch {
      return false
    }
  }

  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const requestingUrl = details.requestingUrl || webContents.getURL()
    callback(isTrusted(requestingUrl) && allowedPermissions.has(permission))
  })
  session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    return isTrusted(requestingOrigin) && allowedPermissions.has(permission)
  })
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    void desktopCapturer
      .getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } })
      .then((sources) => {
        const source = sources.find((item) => item.id.startsWith('screen:')) ?? sources[0]
        if (source === undefined) {
          callback({})
          return
        }
        callback({ video: source })
      })
      .catch(() => {
        callback({})
      })
  })
}

function onReady(): void {
  // 启动自检：http 下服务端若发 Secure cookie 会被静默丢弃，先提醒一声
  if (!APP_IS_HTTPS) {
    console.warn(
      '[im-desktop] 当前地址不是 HTTPS，服务端 Cookie 若带 Secure 将无法保存：',
      APP_URL
    )
  }

  // Windows/Linux 下不需要默认菜单；开发模式保留（方便 DevTools/Reload）
  if (!isDevMode) Menu.setApplicationMenu(null)

  setupIpc()
  setupMediaPermissions()

  if (!isDevMode) {
    createTray()
    setupAutoLaunch()
  }

  mainWindow = createWindow()
  registerGlobalShortcut()
}

// 单实例：重复启动时只唤起已有窗口，避免多个托盘/多份通知
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => showWindow())

  app.on('window-all-closed', () => {
    // 窗口全部销毁：置顶/闪烁/弹跳一并清掉（即使 mainWindow 已为 null 也能取消 dock 弹跳）
    clearIncomingCallAlert()
    // 生产：窗口全关也不退出，靠托盘常驻；开发：没有托盘，正常退出
    if (isDevMode) app.quit()
  })

  app.on('before-quit', () => {
    clearIncomingCallAlert()
    isQuitting = true
  })

  app.on('activate', () => {
    showWindow()
  })

  app.on('will-quit', () => {
    globalShortcut.unregisterAll()
  })

  void app.whenReady().then(onReady)
}
