/**
 * 「能不能撤回」与撤回占位文案的纯函数。
 * 不依赖 Vue/Pinia，方便直接单测；服务端仍会独立校验一次（前端只是提前隐藏入口）。
 */

/**
 * 撤回窗口：5 分钟。
 * 与服务端 `RECALL_WINDOW_MS` 保持一致；这是一个产品选择、可调，
 * 真正说了算的是服务端——这里只决定「菜单项要不要显示」。
 */
export const RECALL_WINDOW_MS = 5 * 60 * 1000

export interface CanRecallInput {
  /** 消息发送者 id */
  senderId: string
  /** 当前登录用户 id */
  selfId: string
  /** 消息创建时间（ISO 串或 Date） */
  createdAt: string | Date
  /** 判断时刻：毫秒时间戳或 Date（单测可注入固定值） */
  now: number | Date
  /** 窗口毫秒数，默认 RECALL_WINDOW_MS */
  windowMs?: number
}

/** 把 ISO 串 / Date / 毫秒数统一成毫秒时间戳；非法值返回 null */
function toMillis(value: string | Date | number): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const date = value instanceof Date ? value : new Date(value)
  const time = date.getTime()
  return Number.isNaN(time) ? null : time
}

/**
 * 能否撤回：必须是自己发的、未撤回（由调用方先行判断）、且在窗口内。
 *
 * 边界与服务端一致：`now - createdAt <= windowMs` 都算窗口内（正好 5 分钟仍可撤）。
 * 创建时间在未来（设备时钟偏差）时按「刚发出」处理，不让用户因为时钟问题失去撤回入口。
 */
export function canRecall(p: CanRecallInput): boolean {
  if (p.selfId === '' || p.senderId !== p.selfId) return false

  const created = toMillis(p.createdAt)
  const now = toMillis(p.now)
  if (created === null || now === null) return false

  return now - created <= (p.windowMs ?? RECALL_WINDOW_MS)
}

/** 撤回占位文案：自己撤回用「你」，别人的用发送者姓名 */
export function recallLabel(p: { mine: boolean; senderName?: string | null }): string {
  if (p.mine) return '你撤回了一条消息'
  const name = p.senderName?.trim() ?? ''
  return name === '' ? '对方撤回了一条消息' : `${name} 撤回了一条消息`
}
