import { contextBridge, ipcRenderer } from 'electron'
import { sanitizeIncomingCallInput } from './incoming-call'

/**
 * 预加载脚本：只把需求里白名单的成员暴露给页面，不做任何业务透传。
 * 渲染进程不能直接碰 ipcRenderer / require / process。
 */

const MAX_TITLE_LENGTH = 120
const MAX_BODY_LENGTH = 500
const MAX_CONVERSATION_ID_LENGTH = 128
const MAX_UNREAD = 9999
const MAX_URL_LENGTH = 2048

interface NotifyPayload {
  title: string
  body: string
  conversationId?: string
}

function sanitizeNotifyPayload(input: unknown): NotifyPayload | null {
  if (typeof input !== 'object' || input === null) return null
  const row = input as Record<string, unknown>
  const title = typeof row.title === 'string' ? row.title.trim().slice(0, MAX_TITLE_LENGTH) : ''
  const body = typeof row.body === 'string' ? row.body.trim().slice(0, MAX_BODY_LENGTH) : ''
  if (title === '') return null
  const rawId = row.conversationId
  const conversationId =
    typeof rawId === 'string' && rawId !== '' && rawId.length <= MAX_CONVERSATION_ID_LENGTH
      ? rawId
      : undefined
  return conversationId === undefined ? { title, body } : { title, body, conversationId }
}

const api = {
  isDesktop: true as const,
  platform: process.platform as 'win32' | 'darwin' | 'linux',

  notify(payload: NotifyPayload): void {
    const safe = sanitizeNotifyPayload(payload)
    if (safe !== null) ipcRenderer.send('im:notify', safe)
  },

  setUnread(count: number): void {
    if (typeof count !== 'number' || !Number.isFinite(count)) return
    ipcRenderer.send('im:set-unread', Math.min(MAX_UNREAD, Math.max(0, Math.floor(count))))
  },

  onActivateConversation(cb: (conversationId: string) => void): void {
    if (typeof cb !== 'function') return
    ipcRenderer.on('im:activate-conversation', (_event, conversationId: unknown) => {
      if (
        typeof conversationId === 'string' &&
        conversationId !== '' &&
        conversationId.length <= MAX_CONVERSATION_ID_LENGTH
      ) {
        cb(conversationId)
      }
    })
  },

  /** 用系统默认浏览器打开 SSO 登录页（RFC 8252）；URL 由主进程拼接 */
  startBrowserLogin(): void {
    ipcRenderer.send('im:start-browser-login')
  },

  /** 打开卡片里的外链；主进程会再校验一次协议（只允许 http/https 且非本站） */
  openExternal(url: string): void {
    if (typeof url !== 'string' || url.length === 0 || url.length > MAX_URL_LENGTH) return
    ipcRenderer.send('im:open-external', url)
  },

  /** 来电提醒：校验通过才通知主进程置顶/闪烁窗口；主进程会再校验一次 */
  incomingCall(payload: unknown): void {
    const safe = sanitizeIncomingCallInput(payload)
    if (safe !== null) ipcRenderer.send('im:incoming-call', safe)
  },

  /** 来电结束（接听/拒接/超时/登出）：清除置顶与闪烁 */
  clearIncomingCall(): void {
    ipcRenderer.send('im:clear-incoming-call')
  },

  quit(): void {
    ipcRenderer.send('im:quit')
  }
}

contextBridge.exposeInMainWorld('imDesktop', api)
