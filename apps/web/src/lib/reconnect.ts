/**
 * 断线重连器：只管「什么时候再连一次」，不碰 WebSocket 本身。
 *
 * 为什么单独抽出来：WebSocket 的握手失败在浏览器里没有可靠的回调顺序
 * （`error` 与 `close` 谁先来、会不会都来，各版本不一致；`/ws` 落到 SPA 回退时
 * 甚至只是拿到 200 而不是 101）。把「等多久重连」和「怎么连」拆开之后：
 * - `connect` 负责一次连接，返回「这次有没有真的连上」，无论成功失败都 resolve；
 * - 重连器按 1s/2s/4s…（上限 30s）排下一次，成功连上过就重置梯度。
 *
 * 时间函数可注入，测试里用假定时器，不真的等。
 */

/** 首次重连等待：1 秒 */
export const INITIAL_BACKOFF_MS = 1000

/** 退避上限：30 秒（避免长时间断网时无限翻倍，恢复后能较快重连） */
export const MAX_BACKOFF_MS = 30_000

export interface ReconnecterOptions {
  /**
   * 建立一次连接。连接结束（连上后断开，或握手失败/抛异常）时才 resolve：
   * - `true`：这次确实连上过，退避梯度归零；
   * - `false`：没连上，继续退避。
   */
  connect: () => Promise<boolean>
  /** 每次排重连前回调，便于界面显示「N 秒后重连」 */
  onBackoff?: (delayMs: number, attempt: number) => void
  /** 注入定时器（测试用）；默认 `setTimeout` */
  setTimeoutFn?: (handler: () => void, timeoutMs: number) => number
  /** 注入定时器清理（测试用）；默认 `clearTimeout` */
  clearTimeoutFn?: (handle: number) => void
}

export interface Reconnecter {
  /** 开始：立即连一次，之后断开就退避重连。重复调用无效果 */
  start(): void
  /** 停止：清掉待定重连、不再发起新连接。幂等，停止后可以再次 start */
  stop(): void
}

/** 第 `attempt` 次重连（从 0 起）的等待时长：1000, 2000, 4000, … 封顶 30000 */
export function backoffDelay(attempt: number): number {
  // 2 ** attempt 在 attempt 较大时会变成 Infinity，Math.min 仍然给出上限，不会溢出成 NaN
  return Math.min(INITIAL_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS)
}

export function createReconnecter(options: ReconnecterOptions): Reconnecter {
  const setTimer =
    options.setTimeoutFn ??
    ((handler: () => void, timeoutMs: number): number =>
      setTimeout(handler, timeoutMs) as unknown as number)
  const clearTimer = options.clearTimeoutFn ?? ((handle: number): void => clearTimeout(handle))

  /** 是否处于运行态；stop 后为 false，迟到的连接结束事件不会再排重连 */
  let active = false
  /**
   * 世代号：stop/重新 start 时自增。
   * 连接是异步结束的，仅靠 `active` 不够——stop 后立刻 start 时，
   * 上一次连接迟到的 resolve 会把新链也带上，造成两条重连链并发。
   */
  let generation = 0
  /** 连续失败次数（成功连上过就归零） */
  let attempt = 0
  let timer: number | undefined
  /** 当前这次连接是否还在进行中，避免定时器与手动触发重入 */
  let connecting = false

  function scheduleNext(): void {
    if (!active) return
    const delay = backoffDelay(attempt)
    attempt += 1
    options.onBackoff?.(delay, attempt)

    const scheduledFor = generation
    timer = setTimer(() => {
      timer = undefined
      if (!active || scheduledFor !== generation) return
      void run()
    }, delay)
  }

  async function run(): Promise<void> {
    if (!active || connecting) return
    connecting = true
    const current = generation
    let connected = false
    try {
      connected = await options.connect()
    } catch {
      // 建连失败（断网、代理返回非 WS 响应）统一当作「这次没连上」
      connected = false
    } finally {
      connecting = false
    }

    // stop 或重新 start 过：这次连接的结果属于上一代，直接丢弃
    if (!active || current !== generation) return
    if (connected) attempt = 0
    scheduleNext()
  }

  return {
    start(): void {
      if (active) return
      active = true
      generation += 1
      attempt = 0
      void run()
    },
    stop(): void {
      if (!active && timer === undefined) return
      active = false
      generation += 1
      if (timer !== undefined) {
        clearTimer(timer)
        timer = undefined
      }
    }
  }
}
