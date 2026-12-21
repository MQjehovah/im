/**
 * 新消息提示音：用 WebAudio 合成短促提示音，不引入音频资源文件。
 *
 * 任何环境异常（SSR 无 window、浏览器不支持 AudioContext、自动播放策略拒绝）
 * 都必须静默忽略，绝不能影响收消息主流程。
 */

let sharedContext: AudioContext | null = null

/** 惰性获取复用的 AudioContext；不可用时返回 null */
function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  try {
    if (sharedContext !== null && sharedContext.state !== 'closed') return sharedContext
    const w = window as typeof window & { webkitAudioContext?: typeof AudioContext }
    const AudioCtor = w.AudioContext ?? w.webkitAudioContext
    if (AudioCtor === undefined) {
      sharedContext = null
      return null
    }
    sharedContext = new AudioCtor()
    return sharedContext
  } catch {
    // 构造失败（被策略禁用 / 资源不足等）：视为无音频能力
    sharedContext = null
    return null
  }
}

function scheduleTone(context: AudioContext): void {
  const startAt = context.currentTime
  const duration = 0.08
  const oscillator = context.createOscillator()
  const gain = context.createGain()

  oscillator.type = 'sine'
  oscillator.frequency.setValueAtTime(880, startAt)
  // 短促淡出，避免结尾爆音
  gain.gain.setValueAtTime(0.08, startAt)
  gain.gain.exponentialRampToValueAtTime(0.0001, startAt + duration)

  oscillator.connect(gain)
  gain.connect(context.destination)
  oscillator.onended = () => {
    try {
      oscillator.disconnect()
      gain.disconnect()
    } catch {
      // 清理失败不影响后续播放
    }
  }
  oscillator.start(startAt)
  oscillator.stop(startAt + duration)
}

/** 播放一条新消息提示音；失败或不支持时静默 no-op */
export function playMessageSound(): void {
  try {
    const context = getAudioContext()
    if (context === null) return

    const play = (): void => {
      try {
        scheduleTone(context)
      } catch {
        // 创建/启动节点失败不影响主流程
      }
    }

    // resume() 可能因自动播放策略 reject，必须吞掉异常
    void Promise.resolve(context.resume())
      .then(play)
      .catch(() => {
        // 未获得播放许可时静默跳过
      })
  } catch {
    // 任何异常静默忽略
  }
}
