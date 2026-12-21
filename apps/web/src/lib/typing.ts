/**
 * 「正在输入」的纯逻辑。
 *
 * 发送侧与服务端同一节流窗口（3 秒）：服务端还会再兜一层，
 * 这里先压住可以减少无意义的 WS 帧，避免输入时每一帧都过一次网络。
 * 展示侧同样 3 秒无新事件就消失。
 */

/** 同一会话两次 typing 之间的最小间隔 */
export const TYPING_THROTTLE_MS = 3_000

/** 收到 typing 后展示多久；超过这个时间没有新事件即视为停止输入 */
export const TYPING_TTL_MS = 3_000

/**
 * 是否需要发送一次 typing。
 *
 * - 输入框为空（或只有空白）不发：清了字还显示「正在输入」是错的；
 * - `lastSentAt` 为 null 表示这个会话本轮还没发过；
 * - 距上次不足 3 秒不再发，刚好 3 秒可以再发。
 */
export function shouldSendTyping(input: {
  lastSentAt: number | null
  now: number
  hasText: boolean
}): boolean {
  if (!input.hasText) return false
  if (input.lastSentAt === null) return true
  return input.now - input.lastSentAt >= TYPING_THROTTLE_MS
}

/** 展示中的 typing 是否还有效（未过期）；供界面在定时清理之外再做一次兜底 */
export function isTypingActive(expiresAt: number, now: number): boolean {
  return expiresAt > now
}
