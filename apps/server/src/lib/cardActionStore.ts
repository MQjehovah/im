import { Redis } from 'ioredis'
import type { CardActionStore } from '../chat/cardActions.ts'

/**
 * 卡片点击去重的 Redis 实现：`SET key 1 EX ttl NX`。
 *
 * 与限流一样使用**独立**连接，绝不复用 `chat/bus.ts` 的订阅连接——
 * PUBLISH/SUBSCRIBE 独占之后，在同一条连接上跑 SET 会互相阻塞。
 *
 * `enableOfflineQueue: false` + `maxRetriesPerRequest: 1`：Redis 不可用时立刻抛错，
 * 由调用方降级为「不去重、照常处理」，不让一次缓存故障把卡片按钮整体锁死。
 */
export interface RedisCardActionStore extends CardActionStore {
  close(): Promise<void>
}

export function createRedisCardActionStore(p: {
  url: string
  onError?: (error: unknown) => void
}): RedisCardActionStore {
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
      const result = await client.set(key, '1', 'EX', ttlSeconds, 'NX')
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
