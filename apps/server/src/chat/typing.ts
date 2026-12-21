import type { Bus } from './bus.ts'
import type { ConversationRepo } from '../repos/types.ts'

/**
 * 「正在输入」的内存广播器。
 *
 * 这条状态**不落库、不审计**：它只表示「此刻有人正在敲字」，本身没有历史价值，
 * 更不能因为多端状态而留下一条可以回放的行为记录。
 *
 * 节流按 `(userId, conversationId)` 计：一个人在一个会话里 3 秒内最多广播一次，
 * 否则每敲一个字都会产生一次 fan-out，500 人的群会被一个输入框打满。
 */
export const TYPING_THROTTLE_MS = 3_000

/** 广播器需要的仓储与总线（只取这两块，便于单测直接注入假实现） */
export interface TypingDeps {
  conversations: Pick<ConversationRepo, 'isMember' | 'memberIds'>
  bus: Pick<Bus, 'publish'>
}

/** 一次 typing 通知；`now` 供测试注入，缺省用当前时间 */
export interface TypingNotice {
  conversationId: string
  userId: string
  name: string
  now?: number
}

export interface TypingBroadcaster {
  /**
   * 校验成员、节流后广播给**除自己以外**的会话成员。
   * 返回 true 表示这次确实尝试广播了（节流命中或非成员时返回 false）。
   */
  broadcast(notice: TypingNotice): Promise<boolean>
  /** 当前节流表里的条目数（测试用于断言过期清理） */
  size(): number
}

export function createTypingBroadcaster(
  deps: TypingDeps,
  windowMs: number = TYPING_THROTTLE_MS
): TypingBroadcaster {
  /** key = `${userId}:${conversationId}`，value = 上次广播时间（毫秒） */
  const lastSentAt = new Map<string, number>()

  /**
   * 每次广播前顺手清掉已经过期（超过节流窗口）的条目。
   * 条目只在窗口内才有意义，清掉后表的大小自然被「最近 3 秒内在输入的人」限制住；
   * 进程闲置时最多留下最后一批条目，不会随使用时间无限增长。
   */
  function sweep(now: number): void {
    for (const [key, at] of lastSentAt) {
      if (now - at >= windowMs) lastSentAt.delete(key)
    }
  }

  return {
    async broadcast(notice: TypingNotice): Promise<boolean> {
      const now = notice.now ?? Date.now()
      sweep(now)

      // 非成员一律静默忽略：不报错、不广播，避免用它探测会话是否存在
      if (!(await deps.conversations.isMember(notice.conversationId, notice.userId))) {
        return false
      }

      const key = `${notice.userId}:${notice.conversationId}`
      const previous = lastSentAt.get(key)
      if (previous !== undefined && now - previous < windowMs) return false
      lastSentAt.set(key, now)

      const memberIds = await deps.conversations.memberIds(notice.conversationId)
      const payload = {
        type: 'typing',
        conversationId: notice.conversationId,
        userId: notice.userId,
        name: notice.name
      }
      // 排除自己：多标签页/多端都由各自的客户端按 userId 再过滤一次，
      // 服务端这里先剔掉「发送者本人」可以少一轮无意义的 fan-out。
      await Promise.allSettled(
        memberIds
          .filter((userId) => userId !== notice.userId)
          .map((userId) => deps.bus.publish(userId, payload))
      )
      return true
    },

    size(): number {
      return lastSentAt.size
    }
  }
}

/** 客户端发来的 typing 帧形状：只认 conversationId，其它字段一律忽略 */
interface TypingFrame {
  type: 'typing'
  conversationId: string
}

/**
 * 解析客户端 WS 文本帧。
 * 只处理 `{ type: 'typing', conversationId }`；脏数据/未知类型返回 null 并静默丢弃，
 * 绝不因为一条坏帧断开连接（断连的代价远大于忽略一条输入状态）。
 */
export function parseTypingFrame(data: unknown): TypingFrame | null {
  let text: string
  if (typeof data === 'string') {
    text = data
  } else if (Buffer.isBuffer(data)) {
    text = data.toString('utf8')
  } else {
    return null
  }

  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof payload !== 'object' || payload === null) return null
  const row = payload as { type?: unknown; conversationId?: unknown }
  if (row.type !== 'typing') return null
  if (typeof row.conversationId !== 'string' || row.conversationId === '') return null
  return { type: 'typing', conversationId: row.conversationId }
}
