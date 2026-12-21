import { test, expect } from 'vitest'
import { middleEllipsize, splitExtension } from './fileName.ts'

/** 文件气泡里的名字：中间省略、保留扩展名、不换行撑高 */

test('短文件名原样返回', () => {
  expect(middleEllipsize('需求.docx', 26)).toBe('需求.docx')
  expect(middleEllipsize('a.txt', 26)).toBe('a.txt')
})

test('长文件名在中间省略，扩展名必须保留', () => {
  const name = '2026 年第四季度华东区销售数据汇总与复盘.xlsx'
  const result = middleEllipsize(name, 18)
  expect(result.length).toBeLessThanOrEqual(18)
  expect(result.endsWith('.xlsx')).toBe(true)
  expect(result).toContain('…')
  expect(result.startsWith('2026')).toBe(true)
})

test('没有扩展名的长文件名也按中间省略', () => {
  const result = middleEllipsize('这是一个特别特别长的文件名但没有扩展名', 12)
  expect(result.length).toBeLessThanOrEqual(12)
  expect(result).toContain('…')
  expect(result.includes('是一个特别特别长的文件名')).toBe(false)
})

test('隐藏文件不把前半截当扩展名吃掉', () => {
  expect(splitExtension('.gitignore')).toEqual({ base: '.gitignore', extension: '' })
  expect(middleEllipsize('.gitignore', 26)).toBe('.gitignore')
})

test('复合扩展名按最后一段算，且能保留', () => {
  expect(splitExtension('backup.tar.gz')).toEqual({ base: 'backup.tar', extension: '.gz' })
})

test('扩展名过长时不当作扩展名（避免把整串当后缀）', () => {
  expect(splitExtension('a.verylongextension')).toEqual({
    base: 'a.verylongextension',
    extension: ''
  })
})

test('极端预算下仍能看出文件类型', () => {
  const result = middleEllipsize('非常长的报告文件名称.pdf', 8)
  expect(result.length).toBeLessThanOrEqual(8)
  expect(result.endsWith('.pdf')).toBe(true)
  expect(result).toContain('…')
})

test('空名字返回空串，避免渲染出一个孤零零的省略号', () => {
  expect(middleEllipsize('', 26)).toBe('')
  expect(middleEllipsize('   ', 26)).toBe('')
})
