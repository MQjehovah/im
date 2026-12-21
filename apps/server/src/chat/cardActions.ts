import { createHmac, timingSafeEqual } from 'node:crypto'
import type { AuditLogger } from '../audit.ts'
import { recordAudit } from '../audit.ts'
import type { Repos } from '../repos/types.ts'
import { ChatError } from './errors.ts'
import { validateCard, type CardAction } from './messages.ts'

/**
 * 卡片动作点击。
 *
 * ## SSRF 是怎么防的
 *
 * 1. `kind='url'` 的动作**只回地址**，服务端不代客户端发任何请求；
 * 2. `kind='callback'` 的目标地址只认卡片上的 `callbackUrl`，绝不采信动作里自带的地址，
 *    因此业务系统无法用一条消息把服务端指向任意内网地址；
 * 3. `callbackUrl` 还必须命中 `CARD_CALLBACK_ALLOWED_HOSTS`（host:port 精确匹配）。
 *    白名单为空 = 功能关闭（503），而不是「放行所有地址」。
 *
 * ## 幂等
 *
 * 抢到 Redis `SET NX EX 30` 的请求才真正处理；没抢到的直接返回 `duplicate: true`，
 * 既不再回调业务系统、也不重复写审计。键里带 userId，不同人点同一个按钮互不影响。
 */

/** 一次点击的去重窗口：30 秒内同一人点同一按钮只处理一次 */
export const CARD_ACTION_DEDUP_TTL_SECONDS = 30

/** 回调业务系统的超时：5 秒，避免业务系统卡住聊天接口 */
export const CARD_ACTION_TIMEOUT_MS = 5000

/** 业务系统无响应时给用户的提示（不回传上游响应体） */
export const CALLBACK_UNRESPONSIVE = '业务系统未响应'

/** 回调功能未配置时的提示 */
export const CALLBACK_NOT_CONFIGURED = '业务回调未配置'

/** 去重存储的最小能力：Redis 的 `SET key 1 EX ttl NX` */
export interface CardActionStore {
  /** 键不存在时写入并返回 true；已存在返回 false */
  setIfAbsent(key: string, ttlSeconds: number): Promise<boolean>
}

/** 进程内去重（未配置 Redis 时的降级实现，只保证单实例幂等） */
export function createMemoryCardActionStore(now: () => number = Date.now): CardActionStore {
  const expiries = new Map<string, number>()
  return {
    async setIfAbsent(key: string, ttlSeconds: number): Promise<boolean> {
      const current = now()
      const expiresAt = expiries.get(key)
      if (expiresAt !== undefined && expiresAt > current) return false
      expiries.set(key, current + ttlSeconds * 1000)
      // 顺手清理已经过期的键，避免进程长时间运行时 map 无限增长
      if (expiries.size > 10_000) {
        for (const [item, expiry] of expiries) {
          if (expiry <= current) expiries.delete(item)
        }
      }
      return true
    }
  }
}

/** 回调签名：HMAC-SHA256(secret, `${timestamp}.${body}`)，十六进制 */
export function signCardCallback(timestamp: string, body: string, secret: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
}

/** 常量时间比较签名（两边都要求是十六进制串）；长度不一致直接 false */
export function verifyCardCallback(
  signature: string,
  timestamp: string,
  body: string,
  secret: string
): boolean {
  const expected = signCardCallback(timestamp, body, secret)
  const received = signature.toLowerCase()
  if (!/^[0-9a-f]+$/.test(received) || received.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(received, 'hex'), Buffer.from(expected, 'hex'))
}

/**
 * host:port 白名单匹配。
 *
 * 用 `URL.host` 做精确比较：默认端口会被 URL 规范化掉（`https://a:443` → `a`），
 * 因此配置必须写成业务系统实际使用的形式。空数组表示回调功能关闭。
 */
export function isCallbackHostAllowed(callbackUrl: URL, allowedHosts: readonly string[]): boolean {
  if (allowedHosts.length === 0) return false
  const host = callbackUrl.host.toLowerCase()
  return allowedHosts.some((item) => item.trim().toLowerCase() === host)
}

export interface CardActionDeps {
  /** 去重存储；未注入时不做幂等（仅限单测/未配置 Redis 的降级场景） */
  store: CardActionStore
  /** 允许回调的 host:port 列表；为空即关闭回调 */
  allowedHosts: readonly string[]
  /** 签名密钥；为空即关闭回调 */
  secret: string | null
  /** 出站请求实现；测试注入假 fetch，生产用全局 fetch */
  fetch?: typeof fetch
  audit?: AuditLogger
  /** 测试注入假时钟 */
  now?: () => Date
  onError?: (error: unknown) => void
}

export interface ClickCardActionInput {
  conversationId: string
  messageId: string
  actionId: string
  userId: string
  /** 请求来源 IP，只写进审计 */
  ip: string
}

/**
 * 点击结果：
 * - url 动作成功 → `{ ok: true, url }`
 * - callback 成功 → `{ ok: true }`
 * - 重复点击 → `{ ok: true, duplicate: true }`
 * - 业务系统失败 → `{ ok: false, error, status }`（由路由回对应状态码）
 */
export type ClickCardActionResult =
  | { ok: true; url?: string; duplicate?: boolean }
  | { ok: false; error: string; status: number }

/** 从消息 content 里取出已校验的卡片；不合法返回 null */
function readCard(content: unknown): { callbackUrl?: string; actions: CardAction[] } | null {
  if (typeof content !== 'object' || content === null || Array.isArray(content)) return null
  const raw = (content as { card?: unknown }).card
  const result = validateCard(raw)
  if (!result.ok) return null
  return { callbackUrl: result.card.callbackUrl, actions: result.card.actions ?? [] }
}

/** 写一条卡片动作审计：detail 只放定位信息，绝不放 payload */
async function writeAudit(
  deps: CardActionDeps,
  input: ClickCardActionInput,
  action: string
): Promise<void> {
  await recordAudit(
    deps.audit,
    {
      actorId: input.userId,
      action,
      targetType: 'message',
      targetId: input.messageId,
      detail: {
        messageId: input.messageId,
        actionId: input.actionId,
        userId: input.userId
      },
      ip: input.ip
    },
    deps.onError
  )
}

/**
 * 处理一次卡片动作点击。
 *
 * 判定顺序（与其它聊天接口一致，顺序本身就是安全边界）：
 * 1. 非成员 404（不区分会话不存在与无权限）；
 * 2. 消息不存在 / 不属于该会话 / 已撤回 404；
 * 3. 不是卡片消息、或没有该动作 404；
 * 4. 幂等去重；
 * 5. 按动作类型返回地址或回调业务系统。
 */
export async function clickCardAction(
  repos: Pick<Repos, 'conversations' | 'messages' | 'users'>,
  deps: CardActionDeps,
  input: ClickCardActionInput
): Promise<ClickCardActionResult> {
  if (!(await repos.conversations.isMember(input.conversationId, input.userId))) {
    throw new ChatError('会话不存在', 404)
  }

  const message = await repos.messages.findById(input.messageId)
  if (
    message === null ||
    message.conversationId !== input.conversationId ||
    message.revokedAt !== null
  ) {
    throw new ChatError('消息不存在', 404)
  }
  if (message.type !== 'card') {
    throw new ChatError('消息不存在', 404)
  }

  const card = readCard(message.content)
  if (card === null) {
    throw new ChatError('消息不存在', 404)
  }
  const action = card.actions.find((item) => item.id === input.actionId)
  if (action === undefined) {
    throw new ChatError('消息不存在', 404)
  }

  // 幂等键包含 userId：同一按钮不同人点互不干扰；Redis 故障时降级为「照常处理」
  const dedupKey = `im:card-action:${input.messageId}:${input.actionId}:${input.userId}`
  let firstClick = true
  try {
    firstClick = await deps.store.setIfAbsent(dedupKey, CARD_ACTION_DEDUP_TTL_SECONDS)
  } catch (error) {
    deps.onError?.(error)
  }
  if (!firstClick) {
    return { ok: true, duplicate: true }
  }

  if (action.kind === 'url') {
    // 服务端只回地址，不发起任何出站请求（url 已在发卡片时校验为 http(s)）
    return { ok: true, url: action.url ?? '' }
  }

  // ---- callback ----
  if (deps.allowedHosts.length === 0 || deps.secret === null || deps.secret === '') {
    throw new ChatError(CALLBACK_NOT_CONFIGURED, 503)
  }
  const callbackUrl = card.callbackUrl
  if (callbackUrl === undefined) {
    throw new ChatError(CALLBACK_NOT_CONFIGURED, 503)
  }
  let target: URL
  try {
    target = new URL(callbackUrl)
  } catch {
    throw new ChatError('回调地址无效', 503)
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new ChatError('回调地址无效', 503)
  }
  if (!isCallbackHostAllowed(target, deps.allowedHosts)) {
    throw new ChatError('回调地址不在白名单内', 403)
  }

  const user = await repos.users.findById(input.userId)
  const clickedAt = (deps.now?.() ?? new Date()).toISOString()
  // 字段顺序固定：签名与 body 是同一个字符串，客户端/业务系统可原样验签
  const body = JSON.stringify({
    messageId: input.messageId,
    actionId: input.actionId,
    actionLabel: action.label,
    conversationId: input.conversationId,
    userId: input.userId,
    ssoSub: user?.ssoSub ?? '',
    userName: user?.name ?? '',
    payload: action.payload ?? null,
    clickedAt
  })
  const timestamp = String(Math.floor((deps.now?.() ?? new Date()).getTime() / 1000))
  const signature = signCardCallback(timestamp, body, deps.secret)

  const fetchImpl = deps.fetch ?? fetch
  let ok = false
  try {
    const response = await fetchImpl(target.toString(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-im-signature': `sha256=${signature}`,
        'x-im-timestamp': timestamp,
        'idempotency-key': `${input.messageId}:${input.actionId}:${input.userId}`
      },
      body,
      signal: AbortSignal.timeout(CARD_ACTION_TIMEOUT_MS)
    })
    ok = response.ok
    // 有意不读取 response body：上游内容既不记日志也不回传，避免把内部错误页透给客户端
  } catch (error) {
    // 超时 / DNS / 连接拒绝都按「业务系统未响应」处理
    deps.onError?.(error)
    ok = false
  }

  if (!ok) {
    await writeAudit(deps, input, 'card_action_failed')
    return { ok: false, error: CALLBACK_UNRESPONSIVE, status: 502 }
  }

  await writeAudit(deps, input, 'card_action')
  return { ok: true }
}
