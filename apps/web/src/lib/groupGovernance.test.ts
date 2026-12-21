import { describe, expect, it } from 'vitest'
import { todoStats } from './groupGovernance.ts'

describe('todoStats', () => {
  it('空列表全为 0', () => {
    expect(todoStats([])).toEqual({ total: 0, done: 0, pending: 0 })
  })

  it('分别统计总数、已完成与待办', () => {
    expect(todoStats([{ done: false }, { done: true }, { done: false }])).toEqual({
      total: 3,
      done: 1,
      pending: 2
    })
  })

  it('只有 true 才算完成：缺字段 / 脏值按未完成处理', () => {
    expect(todoStats([{ done: true }, {}, { done: 'true' }, { done: 1 }])).toEqual({
      total: 4,
      done: 1,
      pending: 3
    })
  })

  it('null / undefined / 非数组兜底为全 0', () => {
    expect(todoStats(null)).toEqual({ total: 0, done: 0, pending: 0 })
    expect(todoStats(undefined)).toEqual({ total: 0, done: 0, pending: 0 })
  })
})
