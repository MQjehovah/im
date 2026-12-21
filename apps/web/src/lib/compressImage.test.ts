import { test, expect } from 'vitest'
import { formatFileSize, targetSize, MAX_IMAGE_EDGE } from './compressImage.ts'

/**
 * 图片压缩的目标尺寸与文件大小格式化。
 * 这两块是纯函数：不碰 canvas/Image，能在 node 环境直接测。
 * 关键约束来自计划：长边压到 1600、**小图不放大**（放大只会虚增体积且变糊）。
 */

test('横图按宽度缩到长边 1600，高度等比', () => {
  expect(targetSize({ width: 4000, height: 1000, max: 1600 })).toEqual({
    width: 1600,
    height: 400
  })
})

test('竖图按高度缩到长边 1600，宽度等比', () => {
  expect(targetSize({ width: 1000, height: 4000, max: 1600 })).toEqual({
    width: 400,
    height: 1600
  })
})

test('小图不放大：两条边都小于上限时原样返回', () => {
  expect(targetSize({ width: 800, height: 600, max: 1600 })).toEqual({
    width: 800,
    height: 600
  })
})

test('正方形与小图边界：长边刚好等于上限时原样返回', () => {
  expect(targetSize({ width: 1600, height: 1600, max: 1600 })).toEqual({
    width: 1600,
    height: 1600
  })
})

test('非正方形按长边缩放并四舍五入到整数', () => {
  expect(targetSize({ width: 3000, height: 2000, max: 1600 })).toEqual({
    width: 1600,
    height: 1067
  })
})

test('极端长图缩放后短边至少保留 1px', () => {
  expect(targetSize({ width: 10000, height: 3, max: 1600 })).toEqual({
    width: 1600,
    height: 1
  })
})

test('max 为 0 时原样返回（视为不压缩）', () => {
  expect(targetSize({ width: 4000, height: 2000, max: 0 })).toEqual({
    width: 4000,
    height: 2000
  })
})

test('max 为负值时原样返回', () => {
  expect(targetSize({ width: 4000, height: 2000, max: -100 })).toEqual({
    width: 4000,
    height: 2000
  })
})

test('宽高非法（0 或负数）时原样返回，不做除零', () => {
  expect(targetSize({ width: 0, height: 0, max: 1600 })).toEqual({ width: 0, height: 0 })
  expect(targetSize({ width: -5, height: 100, max: 1600 })).toEqual({ width: -5, height: 100 })
})

test('默认上限是 1600', () => {
  expect(MAX_IMAGE_EDGE).toBe(1600)
})

test('formatFileSize：0 字节', () => {
  expect(formatFileSize(0)).toBe('0 B')
})

test('formatFileSize：1024 字节是 1.0 KB', () => {
  expect(formatFileSize(1024)).toBe('1.0 KB')
})

test('formatFileSize：1048576 字节是 1.0 MB', () => {
  expect(formatFileSize(1048576)).toBe('1.0 MB')
})

test('formatFileSize：不足 1KB 显示整数 B', () => {
  expect(formatFileSize(512)).toBe('512 B')
})

test('formatFileSize：1.5KB 保留一位小数', () => {
  expect(formatFileSize(1536)).toBe('1.5 KB')
})

test('formatFileSize：上传上限 50MB', () => {
  expect(formatFileSize(50 * 1024 * 1024)).toBe('50.0 MB')
})

test('formatFileSize：负数或非法值兜底成 0 B', () => {
  expect(formatFileSize(-1)).toBe('0 B')
  expect(formatFileSize(Number.NaN)).toBe('0 B')
})
