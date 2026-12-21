import { createHash } from 'node:crypto'
import { PrismaClient } from '@prisma/client'

/**
 * 创建 Prisma 客户端。
 * 连接串由配置层传入（`loadConfig().databaseUrl`），不在这里读 process.env，
 * 便于测试与部署时显式注入。
 */
export function createPrismaClient(databaseUrl: string): PrismaClient {
  return new PrismaClient({ datasources: { db: { url: databaseUrl } } })
}

/**
 * 会话令牌的存储键：sha256(token) 的十六进制。
 * Session.token 只存这个哈希，即使数据库被读走也无法直接拿去冒充会话。
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}
