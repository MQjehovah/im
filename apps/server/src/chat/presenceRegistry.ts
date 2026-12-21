/**
 * 在线状态注册表：按 userId 统计当前进程内的 WebSocket 连接数。
 *
 * 同一用户多设备/多标签页各自持有一条连接，`count > 0` 才视为在线；
 * 没有连接时一律离线，绝不伪造在线。连接必须在鉴权成功后才计入，
 * 断开/异常关闭时由 realtime 层调用 `disconnect` 释放计数，避免泄漏。
 *
 * 目前是进程内 Map（单实例部署）；未来多实例部署时需改为 Redis 计数等共享存储，
 * 否则跨实例查询到的在线状态会不一致。
 */
export interface PresenceRegistry {
  connect(userId: string): void
  disconnect(userId: string): void
  isOnline(userId: string): boolean
  connectionCount(userId: string): number
  onlineUserIds(): string[]
  clear(): void
}

export function createPresenceRegistry(): PresenceRegistry {
  /** userId -> 当前活跃连接数；计数归零即从 Map 删除，保证 key 只代表在线用户 */
  const counts = new Map<string, number>()

  return {
    connect(userId: string): void {
      counts.set(userId, (counts.get(userId) ?? 0) + 1)
    },

    disconnect(userId: string): void {
      const current = counts.get(userId)
      // 不存在或已归零时静默忽略，绝不产生负数
      if (current === undefined) return
      if (current <= 1) {
        counts.delete(userId)
        return
      }
      counts.set(userId, current - 1)
    },

    isOnline(userId: string): boolean {
      return (counts.get(userId) ?? 0) > 0
    },

    connectionCount(userId: string): number {
      return counts.get(userId) ?? 0
    },

    onlineUserIds(): string[] {
      return [...counts.keys()]
    },

    clear(): void {
      counts.clear()
    }
  }
}
