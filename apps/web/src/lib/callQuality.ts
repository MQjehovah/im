/**
 * 通话质量纯函数（与具体 RTC SDK 无关）。
 *
 * 引擎把各参与者的原始质量映射成 `CallQuality` 后交给这里汇总；
 * 界面只依赖 `qualityText` / `qualityHint` / `shouldShowQuality` 决定展示文案与显隐。
 */

export type CallQuality = 'excellent' | 'good' | 'poor' | 'unknown'

/**
 * 合并多个参与者的质量：忽略 unknown，取已知质量中最差的一档。
 * 只有全部 unknown（或列表为空）时才返回 unknown。
 */
export function combineQuality(qualities: readonly CallQuality[]): CallQuality {
  let hasGood = false
  let hasExcellent = false
  for (const quality of qualities) {
    if (quality === 'poor') return 'poor'
    if (quality === 'good') hasGood = true
    if (quality === 'excellent') hasExcellent = true
  }
  if (hasGood) return 'good'
  if (hasExcellent) return 'excellent'
  return 'unknown'
}

/** 质量徽标文案 */
export function qualityText(q: CallQuality): string {
  if (q === 'excellent' || q === 'good') return '良好'
  if (q === 'poor') return '较差'
  return '未知'
}

/** 质量徽标悬停提示 */
export function qualityHint(q: CallQuality): string {
  if (q === 'poor') return '网络较差，可尝试关闭视频或切换网络'
  if (q === 'good' || q === 'excellent') return '当前通话质量良好'
  return ''
}

/** 仅 good / poor 在通话界面显式提示 */
export function shouldShowQuality(q: CallQuality): boolean {
  return q === 'good' || q === 'poor'
}
