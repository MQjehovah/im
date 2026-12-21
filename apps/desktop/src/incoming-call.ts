export type IncomingCallMode = 'voice' | 'video'

export interface IncomingCallInfo {
  callerName: string
  mode: IncomingCallMode
}

const MAX_CALLER_NAME_LENGTH = 60

/**
 * 校验渲染进程传来的来电提醒参数。
 * 主进程与 preload 都过一遍：非对象/数组直接拒绝，mode 只允许 voice/video，
 * callerName 必须是字符串，trim 后为空回落「对方」，超长截断到 60 字符，忽略未知字段。
 */
export function sanitizeIncomingCallInput(input: unknown): IncomingCallInfo | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null
  const row = input as Record<string, unknown>
  const mode = row.mode
  if (mode !== 'voice' && mode !== 'video') return null
  if (typeof row.callerName !== 'string') return null
  const trimmed = row.callerName.trim().slice(0, MAX_CALLER_NAME_LENGTH)
  return {
    callerName: trimmed === '' ? '对方' : trimmed,
    mode
  }
}
