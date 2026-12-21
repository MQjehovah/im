import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * 一次性回调令牌（IM → agent 平台的回复凭证）。
 *
 * 背景：投递 webhook 时不把任何 App Key 放进 payload，而是给 agent 平台一枚
 * **短时、限定会话与机器人**的令牌。agent 平台回复时把令牌放进
 * `Authorization: Bearer <token>`，入站接口据此确认「这次回复确实是对这条消息的回应」。
 *
 * 格式：`imcb_<base64url(payload)>.<base64url(hmac-sha256)>`
 * - payload 是 JSON：`{ botId, conversationId, messageId, iat, exp }`
 * - 签名内容：`botId|conversationId|messageId|exp`（用 SESSION_SECRET 做 HMAC-SHA256）
 *
 * 过期判断**不直接相信 payload 里的 exp**：验签后再用 iat 重新计算允许的最长有效期
 * （exp 不得超过 iat + 60 秒），并用服务端当前时间判断是否过期。
 * 签名覆盖 exp 本身，因此篡改 exp 会直接导致验签失败。
 */

/** 令牌命名空间前缀：与 App Key 的 `im_` 明确区分 */
export const CALLBACK_TOKEN_PREFIX = 'imcb_'

/** 令牌有效期上限（秒）：签发与校验都按这个上限重新计算 */
export const CALLBACK_TOKEN_MAX_TTL_SECONDS = 60

/** 默认有效期（秒） */
export const CALLBACK_TOKEN_TTL_SECONDS = 60

export interface CallbackTokenInput {
  /** 机器人身份：与入站请求体的 senderBotId 同值（User.id） */
  botId: string
  conversationId: string
  messageId: string
  /** 有效期（秒），缺省 60；超过上限会被夹到 60 */
  ttlSec?: number
}

/** 验签成功后的声明：只暴露业务需要的三个 id */
export interface CallbackTokenClaims {
  botId: string
  conversationId: string
  messageId: string
  exp: number
}

export type CallbackTokenVerifyResult =
  | ({ ok: true } & CallbackTokenClaims)
  | { ok: false; reason: string }

export interface CallbackTokenCodec {
  issue(input: CallbackTokenInput): string
  verify(token: string): CallbackTokenVerifyResult
}

/** 令牌体内实际携带的字段（iat 只用于重算有效期，不参与签名） */
interface CallbackTokenBody {
  botId: string
  conversationId: string
  messageId: string
  /** 签发时间（秒） */
  iat: number
  /** 过期时间（秒），参与签名 */
  exp: number
}

/** 统一的失败原因（中文，便于日志排查；对外仍只回 401） */
const REASON_BAD_FORMAT = '令牌格式错误'
const REASON_BAD_SIGNATURE = '令牌签名无效'
const REASON_BAD_TIME = '令牌有效期异常'
const REASON_EXPIRED = '令牌已过期'

function signingInput(p: { botId: string; conversationId: string; messageId: string; exp: number }) {
  return `${p.botId}|${p.conversationId}|${p.messageId}|${p.exp}`
}

/** 判断 JSON 解出来的对象形状是否合规 */
function parseBody(raw: string): CallbackTokenBody | null {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  const botId = body.botId
  const conversationId = body.conversationId
  const messageId = body.messageId
  const iat = body.iat
  const exp = body.exp
  if (typeof botId !== 'string' || botId === '') return null
  if (typeof conversationId !== 'string' || conversationId === '') return null
  if (typeof messageId !== 'string' || messageId === '') return null
  if (typeof iat !== 'number' || !Number.isSafeInteger(iat) || iat <= 0) return null
  if (typeof exp !== 'number' || !Number.isSafeInteger(exp) || exp <= 0) return null
  return { botId, conversationId, messageId, iat, exp }
}

/**
 * 创建编解码器。
 * `now` 可注入，测试用它模拟时间流逝；生产用 Date.now。
 */
export function createCallbackTokenCodec(options: {
  secret: string
  now?: () => number
}): CallbackTokenCodec {
  const { secret } = options
  const now = options.now ?? Date.now

  function sign(p: { botId: string; conversationId: string; messageId: string; exp: number }): string {
    return createHmac('sha256', secret).update(signingInput(p), 'utf8').digest('base64url')
  }

  return {
    issue(input) {
      const ttl = Math.min(
        CALLBACK_TOKEN_MAX_TTL_SECONDS,
        Math.max(1, Math.floor(input.ttlSec ?? CALLBACK_TOKEN_TTL_SECONDS))
      )
      const iat = Math.floor(now() / 1000)
      const exp = iat + ttl
      const body: CallbackTokenBody = {
        botId: input.botId,
        conversationId: input.conversationId,
        messageId: input.messageId,
        iat,
        exp
      }
      const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url')
      return `${CALLBACK_TOKEN_PREFIX}${encoded}.${sign(body)}`
    },

    verify(token) {
      // 任何解析失败都当作无效令牌，绝不抛错（调用方只回 401）
      if (typeof token !== 'string' || !token.startsWith(CALLBACK_TOKEN_PREFIX)) {
        return { ok: false, reason: REASON_BAD_FORMAT }
      }
      const rest = token.slice(CALLBACK_TOKEN_PREFIX.length)
      const dot = rest.indexOf('.')
      if (dot <= 0 || dot === rest.length - 1) {
        return { ok: false, reason: REASON_BAD_FORMAT }
      }
      const encoded = rest.slice(0, dot)
      const provided = rest.slice(dot + 1)
      if (!/^[A-Za-z0-9_-]+$/.test(encoded) || !/^[A-Za-z0-9_-]+$/.test(provided)) {
        return { ok: false, reason: REASON_BAD_FORMAT }
      }

      let body: CallbackTokenBody | null
      try {
        body = parseBody(Buffer.from(encoded, 'base64url').toString('utf8'))
      } catch {
        body = null
      }
      if (body === null) return { ok: false, reason: REASON_BAD_FORMAT }

      // 重算签名：exp 参与签名，改 exp 会让这一步直接失败
      const expected = sign(body)
      const actualBuffer = Buffer.from(provided, 'base64url')
      const expectedBuffer = Buffer.from(expected, 'base64url')
      if (
        actualBuffer.length === 0 ||
        actualBuffer.length !== expectedBuffer.length ||
        !timingSafeEqual(actualBuffer, expectedBuffer)
      ) {
        return { ok: false, reason: REASON_BAD_SIGNATURE }
      }

      // 重算有效期：不允许 payload 自称一个超长 exp（即使签名正确也不行）
      const nowSec = Math.floor(now() / 1000)
      if (body.iat > nowSec) return { ok: false, reason: REASON_BAD_TIME }
      if (body.exp > body.iat + CALLBACK_TOKEN_MAX_TTL_SECONDS) {
        return { ok: false, reason: REASON_BAD_TIME }
      }
      if (nowSec >= body.exp) return { ok: false, reason: REASON_EXPIRED }

      return {
        ok: true,
        botId: body.botId,
        conversationId: body.conversationId,
        messageId: body.messageId,
        exp: body.exp
      }
    }
  }
}
