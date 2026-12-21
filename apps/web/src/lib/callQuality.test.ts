import { describe, expect, it } from 'vitest'
import {
  combineQuality,
  qualityHint,
  qualityText,
  shouldShowQuality
} from './callQuality.ts'

describe('combineQuality', () => {
  it('combineQuality picks worst known quality and ignores unknown', () => {
    expect(combineQuality(['unknown', 'excellent', 'good'])).toBe('good')
    expect(combineQuality(['good', 'poor'])).toBe('poor')
    expect(combineQuality(['excellent', 'poor'])).toBe('poor')
    expect(combineQuality(['excellent'])).toBe('excellent')
    expect(combineQuality([])).toBe('unknown')
    expect(combineQuality(['unknown'])).toBe('unknown')
    expect(combineQuality(['unknown', 'unknown'])).toBe('unknown')
  })

  it('combineQuality 只有远端已知时取远端质量', () => {
    expect(combineQuality(['unknown', 'good', 'unknown'])).toBe('good')
    expect(combineQuality(['unknown', 'excellent'])).toBe('excellent')
  })
})

describe('qualityText / qualityHint / shouldShowQuality', () => {
  it('quality text and hint', () => {
    expect(qualityText('excellent')).toBe('良好')
    expect(qualityText('good')).toBe('良好')
    expect(qualityText('poor')).toBe('较差')
    expect(qualityText('unknown')).toBe('未知')

    expect(qualityHint('excellent')).toBe('当前通话质量良好')
    expect(qualityHint('good')).toBe('当前通话质量良好')
    expect(qualityHint('poor')).toBe('网络较差，可尝试关闭视频或切换网络')
    expect(qualityHint('poor')).toContain('关闭视频')
    expect(qualityHint('poor')).toContain('切换网络')
    expect(qualityHint('unknown')).toBe('')

    expect(shouldShowQuality('good')).toBe(true)
    expect(shouldShowQuality('poor')).toBe(true)
    expect(shouldShowQuality('excellent')).toBe(false)
    expect(shouldShowQuality('unknown')).toBe(false)
  })
})
