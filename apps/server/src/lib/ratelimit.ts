import { Redis } from 'ioredis'
import type { FastifyReply } from 'fastify'

/**
 * 请求限流（设计文档 §8：登录、发消息、上传分别限流）。
 *
 * ## 为什么用「固定窗口」而不是滑动窗口
 *
 * 固定窗口只需要 `INCR` + `PEXPIRE` 两条命令，且窗口边界由**客户端时钟无关的服务端时间**
 * 直接算出（`bucket = floor(now / windowMs)`），不需要读 Redis 的 TTL：
 * - `Retry-After` 可以在一次往返里算准，不必再发 `PTTL`；
 * - 假实现（测试）只需要 `incr` / `pexpire` 两个方法，不必模拟 Redis 的过期语义。
 *
 * 代价是窗口边界处最多能放过 2 × limit 的瞬时突刺（例如 20 条/10 秒的上限，
 * 在 09:59.9 和 10:00.0 各发 20 条）。对本系统要防的「误点连发 / 脚本刷接口」足够，
 * 而滑动窗口需要 Lua 脚本或 ZSET 逐条计数，复杂度和 Redis 压力都不划算。
 * 真出现需要严格匀速的场景（例如第三方开放接口）再单独上令牌桶。
 *
 * ## Redis 不可用时为什么放行
 *
 * 限流是**保护**（防误用把数据库/对象存储打满），不是**门禁**（不是权限判断）。
 * Redis 抖动时把发消息、上传整体 503 掉，等于用一次缓存故障制造一次聊天中断——
 * 代价远大于「这几分钟少了一层保护」。因此失败一律降级为放行，并记一条 warn；
 * 同一段故障期内只记一次，避免 Redis 挂 10 分钟把日志刷爆。
 */

/** 限流需要的最小 Redis 能力子集；单独抽象是为了测试注入假实现，绝不连真 Redis */
export interface RateLimitStore {
  /** 对 key 自增 1 并返回自增后的值；Redis 不可用时必须**抛错**（不能返回假值） */
  incr(key: string): Promise<number>
  /** 给 key 设置毫秒级过期时间；仅在该窗口的第一次自增时调用 */
  pexpire(key: string, milliseconds: number): Promise<unknown>
}

/** 一次限流检查的参数：key 由调用方按「维度 + 动作」拼好（用户 id / IP） */
export interface RateLimitOptions {
  /** 计数维度，例如 `msg:<userId>`、`login:<ip>`；前缀由 createRateLimiter 统一加 */
  key: string
  /** 窗口内允许的次数 */
  limit: number
  /** 窗口长度（毫秒） */
  windowMs: number
}

/** 限流结果；`allowed=false` 时调用方必须回 429 并带上 retryAfterSeconds */
export interface RateLimitResult {
  allowed: boolean
  /** 本次生效的上限（回给客户端做诊断，不参与判断） */
  limit: number
  /** 本窗口还剩多少次（已超限时为 0） */
  remaining: number
  /** 建议的 `Retry-After` 秒数（至少 1）；降级放行时为 0 */
  retryAfterSeconds: number
  /** 是否因 Redis 故障而降级放行（仅用于日志/测试断言，不返回给客户端） */
  degraded: boolean
}

/** 绑定好 Redis 与前缀之后的限流函数；路由只需要调用它 */
export type RateLimit = (options: RateLimitOptions) => Promise<RateLimitResult>

export interface CreateRateLimiterOptions {
  store: RateLimitStore
  /** key 前缀；该 Redis 与其他应用共用，默认 `im:rl:`，必须带命名空间 */
  prefix?: string
  /** 当前时间（毫秒），测试注入假时钟；缺省 Date.now */
  now?: () => number
  /** Redis 故障回调（同一段故障只回调一次），由调用方接日志 */
  onError?: (error: unknown) => void
}

/**
 * 创建限流函数。
 *
 * key 形如 `im:rl:msg:<userId>:<bucket>`：bucket 是窗口序号，窗口一换 key 就变，
 * 旧 key 到期自动消失，不需要「清理计数」这种额外任务。
 */
export function createRateLimiter(deps: CreateRateLimiterOptions): RateLimit {
  const prefix = deps.prefix ?? 'im:rl:'
  // 故障期标记：同一次 Redis 故障只报一次 warn；任意一次自增成功后复位
  let degraded = false

  return async function rateLimit(options: RateLimitOptions): Promise<RateLimitResult> {
    const now = deps.now?.() ?? Date.now()
    // 防御性收窄：limit/windowMs 传 0 会让窗口退化成「永远超限」，宁可当成配置错误也不锁死功能
    const limit = Math.max(1, Math.floor(options.limit))
    const windowMs = Math.max(1, Math.floor(options.windowMs))

    const bucket = Math.floor(now / windowMs)
    const redisKey = `${prefix}${options.key}:${bucket}`
    // 窗口结束的剩余时间：由服务端时间算出，不依赖 Redis 的 PTTL
    const retryAfterSeconds = Math.max(1, Math.ceil((windowMs - (now % windowMs)) / 1000))

    let count: number
    try {
      count = await deps.store.incr(redisKey)
    } catch (error) {
      // 降级放行：限流是保护不是门禁，Redis 故障不能把聊天与上传整体打挂
      if (!degraded) {
        degraded = true
        deps.onError?.(error)
      }
      return { allowed: true, limit, remaining: limit, retryAfterSeconds: 0, degraded: true }
    }

    // 只有第一次自增时设置过期：每次都 PEXPIRE 会把这个 key 的生命周期不断延长，
    // 长时间高频的 key（例如最活跃的用户）就会永远留在 Redis 里
    if (count === 1) {
      try {
        await deps.store.pexpire(redisKey, windowMs)
      } catch (error) {
        // 过期设置失败不影响本次判定：bucket 会随窗口更换 key，这个 key 最多影响它自己那一个窗口；
        // 仍要告警，否则 Redis 只读/权限异常时会静默积累无过期键
        deps.onError?.(error)
      }
    }

    degraded = false
    return {
      allowed: count <= limit,
      limit,
      remaining: Math.max(0, limit - count),
      retryAfterSeconds,
      degraded: false
    }
  }
}

/**
 * 独立 Redis 连接上的计数存储。
 *
 * **不复用 `chat/bus.ts` 的连接**：总线里那条订阅连接被 SUBSCRIBE 独占，
 * 在它上面跑 INCR 会与订阅命令互相阻塞，Redis 抖一下就会连带影响实时推送。
 * 计数连接是纯命令连接，可以随时失败、随时重连，与推送互不干扰。
 *
 * `enableOfflineQueue: false` + `maxRetriesPerRequest: 1`：Redis 不可用时立刻失败，
 * 由 rateLimit 降级放行；否则每条消息都要等满 connectTimeout 才发出去，比限流本身更伤体验。
 */
export interface RedisRateLimitStore extends RateLimitStore {
  /** 关闭连接；重复调用安全（测试与优雅退出用） */
  close(): Promise<void>
}

export function createRedisRateLimitStore(p: {
  url: string
  /** 连接级异常（重连失败等）；ioredis 的 error 事件必须有人监听，否则会变成未捕获异常 */
  onError?: (error: unknown) => void
}): RedisRateLimitStore {
  const client = new Redis(p.url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 3000,
    // 后台一直重连（间隔上限 3 秒）：Redis 恢复后不需要重启服务
    retryStrategy: (attempt) => Math.min(attempt * 200, 3000)
  })
  client.on('error', (error) => {
    p.onError?.(error)
  })

  return {
    incr: (key: string): Promise<number> => client.incr(key),
    pexpire: (key: string, milliseconds: number): Promise<unknown> =>
      client.pexpire(key, milliseconds),
    async close(): Promise<void> {
      try {
        await client.quit()
      } catch {
        client.disconnect()
      }
    }
  }
}

/**
 * 「抢占一次」存储：Redis `SET key 1 EX ttl NX` 的抽象。
 * 机器人回复限流用它；与 RateLimitStore 一样必须使用**独立连接**，绝不能复用订阅总线。
 */
export interface SetNxStore {
  /** 成功写入返回 true；key 已存在返回 false */
  setIfAbsent(key: string, ttlSeconds: number): Promise<boolean>
  close(): Promise<void>
}

/**
 * 独立 Redis 连接上的 SET NX EX 实现。
 * 失败策略与限流一致：Redis 抖动时抛错，由调用方决定「放行」还是「静默跳过」。
 */
export function createRedisSetNxStore(p: {
  url: string
  onError?: (error: unknown) => void
}): SetNxStore {
  const client = new Redis(p.url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 3000,
    retryStrategy: (attempt) => Math.min(attempt * 200, 3000)
  })
  client.on('error', (error) => {
    p.onError?.(error)
  })

  return {
    async setIfAbsent(key: string, ttlSeconds: number): Promise<boolean> {
      const result = await client.set(key, '1', 'EX', Math.max(1, Math.floor(ttlSeconds)), 'NX')
      return result === 'OK'
    },
    async close(): Promise<void> {
      try {
        await client.quit()
      } catch {
        client.disconnect()
      }
    }
  }
}

/** 超限时的统一中文文案：不告诉客户端具体阈值，避免帮攻击者调参 */
export const RATE_LIMITED_MESSAGE = '请求过于频繁，请稍后再试'

/**
 * 回 429 + `Retry-After`。
 * Retry-After 用秒（HTTP 规范），客户端可以据此倒计时；不返回 JSON 里的重试时间，
 * 避免同一份信息有两种口径。
 */
export function sendRateLimited(reply: FastifyReply, retryAfterSeconds: number): FastifyReply {
  return reply
    .code(429)
    .header('Retry-After', String(Math.max(1, Math.ceil(retryAfterSeconds))))
    .send({ error: RATE_LIMITED_MESSAGE })
}
