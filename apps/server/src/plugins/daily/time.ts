/**
 * 工作台「每日」边界统一按 Asia/Shanghai 计算（中国无夏令时，固定 UTC+8）。
 * 避免容器默认 UTC 导致 0 点到 8 点之间把昨天/今天算错。
 */
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000

export function shanghaiDayKey(date: Date): string {
  const shifted = new Date(date.getTime() + SHANGHAI_OFFSET_MS)
  const year = shifted.getUTCFullYear()
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const day = String(shifted.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function shanghaiDayRange(date: Date): { start: Date; end: Date } {
  const shifted = new Date(date.getTime() + SHANGHAI_OFFSET_MS)
  const startUtc = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate()
  )
  const start = new Date(startUtc - SHANGHAI_OFFSET_MS)
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000)
  return { start, end }
}

/** 给 prompt 与规则文案使用的简短时间：YYYY-MM-DD HH:mm（Asia/Shanghai） */
export function shanghaiDateTime(date: Date): string {
  const shifted = new Date(date.getTime() + SHANGHAI_OFFSET_MS)
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const day = String(shifted.getUTCDate()).padStart(2, '0')
  const hour = String(shifted.getUTCHours()).padStart(2, '0')
  const minute = String(shifted.getUTCMinutes()).padStart(2, '0')
  return `${shifted.getUTCFullYear()}-${month}-${day} ${hour}:${minute}`
}

export function shanghaiTimeLabel(date: Date): string {
  return shanghaiDateTime(date).slice(11)
}
