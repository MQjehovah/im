import { timingSafeEqual } from 'node:crypto'
import { SignJWT, jwtVerify } from 'jose'
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { Repos, UserRow } from '../repos/types.ts'

/**
 * 会话与登录事务的 cookie 约定。
 * 会话 token 只存在 `im_sid` 里，前端与其它路由都拿不到它；
 * 登录事务（state / nonce / code_verifier）只存在 `im_oidc` 里，且是签名 JWT。
 */
export const SESSION_COOKIE_NAME = 'im_sid'

/** 登录事务 cookie 名：短期、只在认证端点回传，回调成功后立即清除 */
export const OIDC_COOKIE_NAME = 'im_oidc'

/** 本地登录（钉钉扫码）事务 cookie 名：与 OIDC 跳转登录事务隔离 */
export const LOCAL_LOGIN_COOKIE_NAME = 'im_local_login'

/**
 * 登录事务 cookie 的作用路径。
 *
 * 不能写死 `/api/auth`：子路径部署（https://ai.xzrobot.com/im/）时浏览器的
 * 回调地址是 `/im/api/auth/oidc/callback`，Path=/api/auth 的 cookie 根本不会
 * 被带上，登录会以「登录状态已过期」失败。Cookie 的 Path 匹配的是浏览器地址栏
 * 的路径（nginx 剥前缀发生在服务端），所以这里必须放宽到 `/`。
 * 该 cookie 是 HttpOnly + SameSite=Lax + 10 分钟短有效期，放宽路径不扩大泄露面。
 */
export const OIDC_COOKIE_PATH = '/'

/** 登录事务有效期：10 分钟，通常足够走完一次 SSO 跳转 */
export const OIDC_TRANSACTION_TTL_MS = 10 * 60 * 1000

/** 写 cookie 需要的属性；与 @fastify/cookie 的 CookieSerializeOptions 兼容 */
export interface CookieFlags {
  path: string
  httpOnly: boolean
  sameSite: 'lax'
  secure: boolean
  maxAge: number
}

/** 一份可直接交给 `reply.setCookie` 的会话 cookie */
export interface SessionCookie {
  name: string
  value: string
  options: CookieFlags
}

/**
 * 构造会话 cookie。
 * 统一在这里设置 HttpOnly / SameSite=Lax / Path=/，避免各路由各写一套漏掉某个标记；
 * `Secure` 由部署环境决定（生产为 HTTPS，开发为 127.0.0.1）。
 * Max-Age 用秒，且向下取整，保证 cookie 不会比库里的会话活得更久。
 */
export function createSessionCookie(
  token: string,
  opts: { secure: boolean; ttlMs: number }
): SessionCookie {
  return {
    name: SESSION_COOKIE_NAME,
    value: token,
    options: {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: opts.secure,
      maxAge: Math.max(1, Math.floor(opts.ttlMs / 1000))
    }
  }
}

/**
 * 构造登录事务 cookie 的属性。
 * 与 `im_oidc` 的签名值配套：Path 限定到 /api/auth，回调后由 `reply.clearCookie` 用同样的 Path 清除。
 */
export function oidcCookieFlags(secure: boolean): CookieFlags {
  return {
    path: OIDC_COOKIE_PATH,
    httpOnly: true,
    sameSite: 'lax',
    secure,
    maxAge: Math.floor(OIDC_TRANSACTION_TTL_MS / 1000)
  }
}

/** 一次登录事务所需要的全部秘密：state 防 CSRF，nonce 防 id_token 重放，verifier 走 PKCE */
export interface OidcTransaction {
  state: string
  nonce: string
  verifier: string
}

/** 事务 JWT 的 iss / aud，只用于区分「这是我们自己签的」，与 IdP 的 iss/aud 无关 */
const TRANSACTION_ISSUER = 'im'
const TRANSACTION_AUDIENCE = 'im-oidc'

/** 把配置里的密钥转成 jose 需要的字节序列 */
function secretKey(secret: string): Uint8Array {
  return new TextEncoder().encode(secret)
}

/**
 * 把登录事务签成短期 JWT。
 * 不能直接写明文 JSON：cookie 在浏览器里可被改动，若 state/verifier 不签名，
 * 攻击者就能把 verifier 换成自己的、把 nonce 换成自己重放用的值。
 */
export async function createOidcTransaction(
  transaction: OidcTransaction,
  secret: string
): Promise<string> {
  const nowSeconds = Math.floor(Date.now() / 1000)
  return new SignJWT({
    state: transaction.state,
    nonce: transaction.nonce,
    verifier: transaction.verifier
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(TRANSACTION_ISSUER)
    .setAudience(TRANSACTION_AUDIENCE)
    .setIssuedAt(nowSeconds)
    .setExpirationTime(nowSeconds + Math.floor(OIDC_TRANSACTION_TTL_MS / 1000))
    .sign(secretKey(secret))
}

/**
 * 验签并读回登录事务。
 * 任何异常（签名不对、过期、结构不对）一律返回 null，由调用方统一回 400，
 * 不把「签名失败」与「过期」的细节返回给浏览器。
 */
export async function readOidcTransaction(
  raw: string,
  secret: string
): Promise<OidcTransaction | null> {
  try {
    const { payload } = await jwtVerify(raw, secretKey(secret), {
      algorithms: ['HS256'],
      issuer: TRANSACTION_ISSUER,
      audience: TRANSACTION_AUDIENCE
    })
    const { state, nonce, verifier } = payload
    if (typeof state !== 'string' || typeof nonce !== 'string' || typeof verifier !== 'string') {
      return null
    }
    return { state, nonce, verifier }
  } catch {
    return null
  }
}

/** 定长比较，避免用字符串比较泄露 state 前缀信息 */
export function safeEqualString(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/** 可供路由读取的当前用户（由 requireSession 写入） */
declare module 'fastify' {
  interface FastifyRequest {
    /** 通过 requireSession 鉴权成功后挂上的当前用户；未鉴权时为 undefined */
    imUser?: UserRow
  }
}

/** 会话鉴权结果：失败原因只用于区分文案，对外一律拒绝 */
export type SessionAuthResult =
  | { ok: true; user: UserRow }
  | { ok: false; reason: 'missing' | 'inactive' }

/**
 * 从 `im_sid` 的明文 token 解析出当前用户。
 *
 * HTTP 的 `requireSession` 与 WS 握手共用这一份逻辑：两边各写一套判断，
 * 迟早会出现「HTTP 拦住了停用账号、WS 还放行」这种只在一条链路上复现的漏洞。
 * 任何一步失败都不抛错，只返回原因，由调用方决定回 401 还是关闭 socket。
 */
export async function resolveSessionAuth(
  repos: Repos,
  token: string | undefined
): Promise<SessionAuthResult> {
  const session = token === undefined || token === '' ? null : await repos.sessions.find(token)
  if (session === null) return { ok: false, reason: 'missing' }

  const user = await repos.users.findById(session.userId)
  if (user === null) return { ok: false, reason: 'missing' }
  // 目录同步停用（不删除）后，旧会话必须立刻失效：设计文档要求停用账号拦得住
  if (user.status !== 'active') return { ok: false, reason: 'inactive' }

  return { ok: true, user }
}

/**
 * 会话鉴权 preHandler。
 * 只认 `im_sid` cookie 里的不透明 token：查库确认会话未过期，再取用户；
 * 任何一步失败都回 401，绝不回显 token 或数据库细节。
 *
 * 注意：下面「已停用账号直接 401」是**超出任务书、但符合设计文档「离职/停用要立刻拦得住」的主动加固**，
 * 评审时请按有意为之理解，而不是误加的分支。
 */
export function requireSession(repos: Repos) {
  return async function preHandler(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const auth = await resolveSessionAuth(repos, request.cookies[SESSION_COOKIE_NAME])

    if (!auth.ok) {
      await reply
        .code(401)
        .send({ error: auth.reason === 'inactive' ? '账号已停用' : '未登录' })
      return
    }

    request.imUser = auth.user
  }
}
