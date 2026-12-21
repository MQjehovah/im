import type { FastifyReply, FastifyRequest } from 'fastify'
import { hashAppKey, verifyAppKeyHash } from './appKeys.ts'
import type { AppRow, Repos } from '../repos/types.ts'
import {
  CALLBACK_TOKEN_PREFIX,
  type CallbackTokenClaims,
  type CallbackTokenCodec
} from '../lib/callbackToken.ts'

/**
 * 入站接口鉴权：App Key 与一次性回调令牌二选一。
 *
 * - `Authorization: Bearer <App Key>`：业务系统推送（原有通道）；
 * - `Authorization: Bearer imcb_...`：agent 平台回复（短时、绑定会话与机器人）。
 *
 * 与用户会话完全分离：不读 cookie。失败原因不区分「没带 / 格式不对 / 密钥错误 /
 * 应用已停用 / 令牌过期」，对外统一 401，避免泄露鉴权细节。
 */

/** 鉴权失败的统一文案 */
export const APP_UNAUTHORIZED = 'App 鉴权失败'

declare module 'fastify' {
  interface FastifyRequest {
    /** 通过 App Key 鉴权成功后挂上的应用；入站路由据此填卡片来源与限流维度 */
    imApp?: AppRow
    /** 通过一次性回调令牌鉴权成功后挂上的声明；入站路由据此校验会话与机器人绑定 */
    imCallback?: CallbackTokenClaims
  }
}

/** 从 Authorization 头解析 Bearer 密钥；格式不对返回 null */
export function parseBearerKey(header: string | undefined): string | null {
  if (typeof header !== 'string') return null
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (match === null) return null
  const key = match[1]?.trim() ?? ''
  return key === '' ? null : key
}

/**
 * 供 preHandler 使用的鉴权函数（导出便于单测直接调用）。
 * 命中后把应用挂到 `request.imApp`；每次成功鉴权都刷新 `lastUsedAt`。
 */
export async function resolveAppAuth(
  repos: Pick<Repos, 'apps'>,
  authorization: string | undefined,
  now: Date = new Date()
): Promise<AppRow | null> {
  const key = parseBearerKey(authorization)
  if (key === null) return null

  const row = await repos.apps.findByKeyHash(hashAppKey(key))
  if (row === null) return null
  // 命中索引后再做一次定长比较：即便未来查询条件被改动，也不会退化成「前缀匹配」
  if (!verifyAppKeyHash(key, row.keyHash)) return null
  if (!row.enabled) return null

  // lastUsedAt 是旁路信息：写失败不能把一次合法推送变成 500
  try {
    await repos.apps.touchLastUsed(row.id, now)
  } catch {
    // 有意吞掉：鉴权本身已经成功
  }
  return { ...row, lastUsedAt: now }
}

/** 入站接口的 preHandler：失败统一 401，成功挂 `request.imApp` */
export function requireAppKey(repos: Pick<Repos, 'apps'>) {
  return async function preHandler(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const app = await resolveAppAuth(repos, request.headers.authorization)
    if (app === null) {
      await reply.code(401).send({ error: APP_UNAUTHORIZED })
      return
    }
    request.imApp = app
  }
}

/**
 * 入站消息接口的 preHandler：App Key / 一次性令牌二选一。
 *
 * 令牌分支只做「格式 + 验签 + 过期」；与会话、机器人的绑定校验必须在路由里
 * 拿到请求体之后再做（见 inbound/routes.ts）。
 */
export function requireInboundAuth(p: {
  repos: Pick<Repos, 'apps'>
  callbackTokens: CallbackTokenCodec
}) {
  const requireKey = requireAppKey(p.repos)
  return async function preHandler(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const key = parseBearerKey(request.headers.authorization)
    if (key !== null && key.startsWith(CALLBACK_TOKEN_PREFIX)) {
      const result = p.callbackTokens.verify(key)
      if (!result.ok) {
        request.log.warn({ reason: result.reason }, '入站回调令牌校验失败')
        await reply.code(401).send({ error: APP_UNAUTHORIZED })
        return
      }
      request.imCallback = {
        botId: result.botId,
        conversationId: result.conversationId,
        messageId: result.messageId,
        exp: result.exp
      }
      return
    }
    await requireKey(request, reply)
  }
}
