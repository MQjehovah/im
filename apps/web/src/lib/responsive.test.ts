import { test, expect } from 'vitest'
import {
  DESKTOP_MIN_WIDTH,
  MOBILE_MAX_WIDTH,
  isDesktopLayout,
  isMobileLayout,
  isTabletLayout
} from './responsive.ts'

test('手机与桌面之间的 768 边界：767 是手机，768 是平板', () => {
  expect(isMobileLayout(767)).toBe(true)
  expect(isMobileLayout(768)).toBe(false)
  expect(isTabletLayout(767)).toBe(false)
  expect(isTabletLayout(768)).toBe(true)
})

test('桌面与平板之间的 1024 边界：1023 是平板，1024 是桌面', () => {
  expect(isMobileLayout(1024)).toBe(false)
  expect(isTabletLayout(1023)).toBe(true)
  expect(isTabletLayout(1024)).toBe(false)
  expect(isDesktopLayout(1023)).toBe(false)
  expect(isDesktopLayout(1024)).toBe(true)
})

test('典型手机宽度都落在单栏断点里', () => {
  expect(isMobileLayout(320)).toBe(true)
  expect(isMobileLayout(375)).toBe(true)
  expect(isMobileLayout(430)).toBe(true)
  expect(MOBILE_MAX_WIDTH).toBe(768)
  expect(DESKTOP_MIN_WIDTH).toBe(1024)
})
