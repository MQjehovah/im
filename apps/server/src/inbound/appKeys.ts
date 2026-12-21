import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * 应用密钥（App Key）的生成与校验。
 *
 * 格式：`im_` + 32 字节随机数的 base64url（共 43 字符）。
 * 明文只在创建/轮换时返回一次；库里只保存 `sha256` 的 hex，
 * 这样即使数据库被读走，也不能直接拿去调接口。
 */

/** 密钥固定前缀：便于日志/配置里一眼认出这是 IM 的应用密钥 */
export const APP_KEY_PREFIX = 'im_'

/** 管理界面展示的明文前缀长度（含 `im_`，不泄露剩余部分） */
export const APP_KEY_PREFIX_LENGTH = 12

/** 一次生成一把新密钥；熵来自 node:crypto，不引入额外依赖 */
export function generateAppKey(): string {
  return `${APP_KEY_PREFIX}${randomBytes(32).toString('base64url')}`
}

/** 计算密钥哈希：sha256 的 hex，与 Session 表存 token 的方式一致 */
export function hashAppKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex')
}

/** 取明文前 12 字符作为 keyPrefix（明文不足 12 字符时原样返回） */
export function keyPrefixOf(key: string): string {
  return key.slice(0, APP_KEY_PREFIX_LENGTH)
}

/**
 * 定长比较两次计算的哈希。
 *
 * 主查询走 `keyHash` 唯一索引，命中的行本来就是「哈希相同」的；
 * 这里再比一次是为了保留 timing-safe 语义（避免以后有人改成逐字符比较明文）。
 * 非法十六进制 / 长度不符直接 false，绝不抛错。
 */
export function verifyAppKeyHash(key: string, storedHash: string): boolean {
  const computed = Buffer.from(hashAppKey(key), 'hex')
  const stored = Buffer.from(storedHash, 'hex')
  if (computed.length === 0 || computed.length !== stored.length) return false
  return timingSafeEqual(computed, stored)
}
