/**
 * 语音时长格式化（纯函数，有单测）。
 *
 * 语音气泡和录音计时共用一个 `m:ss` 形状：`0:00` / `0:09` / `1:05` / `10:00`。
 * 服务端存的是整数秒（上传时四舍五入），这里再兜一层：负数/NaN/Infinity 一律当 0，
 * 免得界面上出现 `NaN:NaN` 或 `-1:-1`。
 */

/** 把秒数格式化成 `m:ss`；非法值与负数按 0 处理，小数向下取整（计时别提前跳秒） */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00'
  const whole = Math.floor(seconds)
  const minutes = Math.floor(whole / 60)
  return `${minutes}:${String(whole % 60).padStart(2, '0')}`
}
