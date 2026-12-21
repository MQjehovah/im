/**
 * 聊天区时间文案的分档格式化。
 *
 * 只给「气泡/分组头」用，日期分隔条仍由聊天页自己算（那条要的是「今天/昨天」）。
 * 分档规则（产品定过，别改成相对时间）：
 * - 1 分钟内：刚刚
 * - 今天：HH:mm
 * - 昨天：昨天 HH:mm
 * - 今年更早：M月D日 HH:mm
 * - 跨年：YYYY年M月D日 HH:mm
 */

/** 「刚刚」的窗口：1 分钟 */
export const JUST_NOW_MS = 60_000

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

/** 本地日期的零点：跨时区/DST 下也能正确算「隔了几天」 */
export function localDayStart(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/** 本地日期相差几天（0 = 同一天，1 = 昨天）；非整点/DST 偏差用 round 抹平 */
export function localDayDiff(from: Date, to: Date): number {
  return Math.round((localDayStart(to) - localDayStart(from)) / 86_400_000)
}

export interface MessageTimeOptions {
  /** 为 false 时只出「刚刚 / HH:mm」，用在紧跟日期分隔条的组头上避免「昨天 昨天 17:20」 */
  withDay?: boolean
}

/**
 * 把 ISO 时间串格式化成气泡侧的时间文案。
 * 无法解析时返回空串，由调用方决定不渲染（不显示 "Invalid Date"）。
 */
export function formatMessageTime(
  iso: string,
  now: Date = new Date(),
  options: MessageTimeOptions = {}
): string {
  const date = new Date(iso)
  const time = date.getTime()
  if (Number.isNaN(time)) return ''

  // 设备时钟略快时消息时间会落在未来几秒：也按「刚刚」处理，别显示成明天
  if (Math.abs(now.getTime() - time) < JUST_NOW_MS) return '刚刚'

  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  if (options.withDay === false) return clock

  const days = localDayDiff(date, now)
  if (days === 0) return clock
  if (days === 1) return `昨天 ${clock}`
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日 ${clock}`
  }
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${clock}`
}
