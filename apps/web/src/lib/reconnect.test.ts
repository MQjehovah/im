import { test, expect, vi } from 'vitest'
import {
  createReconnecter,
  INITIAL_BACKOFF_MS,
  MAX_BACKOFF_MS
} from './reconnect.ts'

/**
 * 断线重连器的纯逻辑单测。
 * 时间完全注入：既不真的等，也不依赖 vitest 的假时钟跨 await 行为，
 * 只要断言「排了一个多少毫秒的定时器」以及「定时器触发后是否再连」。
 */

interface Scheduled {
  id: number
  ms: number
  fn: () => void
}

/** 假定时器：只记录、不自动执行，由测试决定何时触发哪一个 */
function createFakeTimer() {
  let nextId = 1
  const pending = new Map<number, Scheduled>()

  return {
    setTimeoutFn: (fn: () => void, ms: number): number => {
      const id = nextId
      nextId += 1
      pending.set(id, { id, ms, fn })
      return id
    },
    clearTimeoutFn: (id: number): void => {
      pending.delete(id)
    },
    /** 当前排队的延迟（按排队顺序）；正常情况下同时最多一个 */
    delays: (): number[] => Array.from(pending.values(), (item) => item.ms),
    size: (): number => pending.size,
    /** 触发最早排队的那一个，并让出微任务让重连流程跑完 */
    async fireNext(): Promise<void> {
      const first = pending.values().next().value
      if (first === undefined) throw new Error('没有待触发的重连定时器')
      pending.delete(first.id)
      first.fn()
      await flushMicrotasks()
    }
  }
}

/** 连接流程里有若干 await，用几轮微任务把 Promise 链跑完（不依赖真实时间） */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve()
  }
}

test('连接失败后按 1s / 2s / 4s / 8s 退避', async () => {
  const timer = createFakeTimer()
  const delays: number[] = []
  // 每次都以「握手没成功」结束，模拟服务端没起 / /ws 落到 SPA 回退
  const connect = vi.fn(async () => false)

  const reconnecter = createReconnecter({
    connect,
    onBackoff: (ms) => delays.push(ms),
    setTimeoutFn: timer.setTimeoutFn,
    clearTimeoutFn: timer.clearTimeoutFn
  })

  reconnecter.start()
  await flushMicrotasks()
  expect(connect).toHaveBeenCalledTimes(1)
  expect(timer.delays()).toEqual([INITIAL_BACKOFF_MS])

  await timer.fireNext()
  expect(connect).toHaveBeenCalledTimes(2)
  expect(timer.delays()).toEqual([INITIAL_BACKOFF_MS * 2])

  await timer.fireNext()
  expect(timer.delays()).toEqual([INITIAL_BACKOFF_MS * 4])

  await timer.fireNext()
  expect(delays).toEqual([1000, 2000, 4000, 8000])
})

test('退避上限 30s，不会无限翻倍', async () => {
  const timer = createFakeTimer()
  const delays: number[] = []
  const connect = vi.fn(async () => false)

  const reconnecter = createReconnecter({
    connect,
    onBackoff: (ms) => delays.push(ms),
    setTimeoutFn: timer.setTimeoutFn,
    clearTimeoutFn: timer.clearTimeoutFn
  })

  reconnecter.start()
  await flushMicrotasks()
  // 1,2,4,8,16,30,30...：第 6 次开始顶到上限
  for (let i = 0; i < 8; i += 1) {
    await timer.fireNext()
  }

  expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, MAX_BACKOFF_MS, MAX_BACKOFF_MS, MAX_BACKOFF_MS, MAX_BACKOFF_MS])
})

test('连上过一次后断开，退避从 1s 重新开始', async () => {
  const timer = createFakeTimer()
  const delays: number[] = []
  // 第一次失败、第二次成功、之后成功连上又断开
  const results = [false, true, true]
  const connect = vi.fn(async () => results.shift() ?? true)

  const reconnecter = createReconnecter({
    connect,
    onBackoff: (ms) => delays.push(ms),
    setTimeoutFn: timer.setTimeoutFn,
    clearTimeoutFn: timer.clearTimeoutFn
  })

  reconnecter.start()
  await flushMicrotasks()
  // 失败一次：排 1s
  expect(timer.delays()).toEqual([1000])
  await timer.fireNext()
  // 成功一次后断开：仍从 1s 起
  expect(timer.delays()).toEqual([1000])
  await timer.fireNext()
  expect(timer.delays()).toEqual([1000])
  expect(delays).toEqual([1000, 1000, 1000])
})

test('stop() 后不再重连，且定时器被清掉', async () => {
  const timer = createFakeTimer()
  const connect = vi.fn(async () => false)

  const reconnecter = createReconnecter({
    connect,
    setTimeoutFn: timer.setTimeoutFn,
    clearTimeoutFn: timer.clearTimeoutFn
  })

  reconnecter.start()
  await flushMicrotasks()
  expect(connect).toHaveBeenCalledTimes(1)
  expect(timer.size()).toBe(1)

  reconnecter.stop()
  expect(timer.size()).toBe(0)

  await flushMicrotasks()
  expect(connect).toHaveBeenCalledTimes(1)
})

test('stop() 在连接进行中调用也不会再排重连', async () => {
  const timer = createFakeTimer()
  const connect = vi.fn(async () => {
    // 模拟长连接：start 后马上 stop，之后才「断开」
    reconnecter.stop()
    return true
  })

  const reconnecter = createReconnecter({
    connect,
    setTimeoutFn: timer.setTimeoutFn,
    clearTimeoutFn: timer.clearTimeoutFn
  })

  reconnecter.start()
  await flushMicrotasks()
  expect(connect).toHaveBeenCalledTimes(1)
  expect(timer.size()).toBe(0)
})

test('stop() 幂等：重复调用不报错也不产生额外连接', async () => {
  const timer = createFakeTimer()
  const connect = vi.fn(async () => false)
  const reconnecter = createReconnecter({
    connect,
    setTimeoutFn: timer.setTimeoutFn,
    clearTimeoutFn: timer.clearTimeoutFn
  })

  // 没 start 就 stop 也是无操作
  expect(() => {
    reconnecter.stop()
    reconnecter.stop()
  }).not.toThrow()

  reconnecter.start()
  await flushMicrotasks()
  reconnecter.stop()
  reconnecter.stop()
  await flushMicrotasks()

  expect(connect).toHaveBeenCalledTimes(1)
  expect(timer.size()).toBe(0)
})

test('connect 抛异常也按断线处理，不中断重连', async () => {
  const timer = createFakeTimer()
  const connect = vi.fn(async () => {
    throw new Error('握手失败')
  })

  const reconnecter = createReconnecter({
    connect,
    setTimeoutFn: timer.setTimeoutFn,
    clearTimeoutFn: timer.clearTimeoutFn
  })

  reconnecter.start()
  await flushMicrotasks()
  expect(connect).toHaveBeenCalledTimes(1)
  expect(timer.delays()).toEqual([1000])

  await timer.fireNext()
  expect(connect).toHaveBeenCalledTimes(2)
})

test('重复 start 不会开出第二条重连链', async () => {
  const timer = createFakeTimer()
  const connect = vi.fn(async () => false)
  const reconnecter = createReconnecter({
    connect,
    setTimeoutFn: timer.setTimeoutFn,
    clearTimeoutFn: timer.clearTimeoutFn
  })

  reconnecter.start()
  reconnecter.start()
  await flushMicrotasks()

  expect(connect).toHaveBeenCalledTimes(1)
  expect(timer.size()).toBe(1)
})
