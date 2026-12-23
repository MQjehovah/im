import { createHash, randomBytes } from 'node:crypto'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import type { JWTVerifyGetKey, JWTPayload } from 'jose'

/** PKCE verifier 的随机字节数：32 字节 → base64url 43 个字符，满足 RFC 7636 的 43~128 位要求 */
const PKCE_VERIFIER_BYTES = 32

/** state / nonce 的随机字节数：16 字节 → 128 位熵，足够抵御猜测 */
const STATE_NONCE_BYTES = 16

/** JWKS 远端缓存时长：5 分钟（SSO 轮换签名密钥后最多 5 分钟生效） */
const JWKS_CACHE_MAX_AGE_MS = 300_000

/** 换令牌请求超时：IdP 卡住时不要一直挂到 undici 的默认超时 */
const TOKEN_REQUEST_TIMEOUT_MS = 10_000

/** 错误信息里允许出现的上游响应体长度上限：避免对方回显大对象把日志撑爆 */
const ERROR_DETAIL_MAX_LENGTH = 500

/** 截断过长文本，并给出省略号提示 */
function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * 把 IdP 的失败响应体压成一句话。
 * 优先只取 `error` / `error_description` 两个标准字段；
 * 非 JSON 或字段缺失时退回原文，但一律截断，防止大响应体塞满日志。
 */
function describeErrorBody(raw: string): string {
  if (raw === '') return ''

  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      const parts: string[] = []
      for (const key of ['error', 'error_description'] as const) {
        const value = record[key]
        if (typeof value === 'string' && value !== '') {
          parts.push(`${key}=${value}`)
        }
      }
      if (parts.length > 0) {
        return truncate(parts.join(' '), ERROR_DETAIL_MAX_LENGTH)
      }
    }
  } catch {
    // 不是 JSON，走下面的原文截断
  }

  return truncate(raw, ERROR_DETAIL_MAX_LENGTH)
}

/**
 * 拼接 issuer 与路径。
 * 配置里的 issuer 若带结尾斜杠，直接拼会出现 `//authorize`，
 * 因此这里先去掉结尾斜杠；`iss` 校验仍使用调用方传入的原值。
 */
function joinUrl(issuer: string, path: string): string {
  return `${issuer.replace(/\/+$/, '')}${path}`
}

/**
 * 生成 PKCE 的 verifier 与 S256 challenge。
 * verifier 是 32 字节随机数的 base64url（43 个字符），challenge 是 verifier 的 SHA-256 的 base64url。
 */
export function createPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(PKCE_VERIFIER_BYTES).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

/**
 * 生成一次登录用的 state 与 nonce。
 * state 用于防 CSRF（回调时必须与 cookie 里的值一致），nonce 用于防 id_token 重放。
 */
export function createStateNonce(): { state: string; nonce: string } {
  return {
    state: randomBytes(STATE_NONCE_BYTES).toString('base64url'),
    nonce: randomBytes(STATE_NONCE_BYTES).toString('base64url')
  }
}

/**
 * 组装 SSO 的授权地址（授权码 + PKCE，公共客户端不带 client_secret）。
 * 参数统一交给 URLSearchParams 编码，避免 redirect_uri 里的 `:`、`/` 或 state 里的 `&` 破坏查询串。
 */
export function buildAuthorizeUrl(p: {
  issuer: string
  clientId: string
  redirectUri: string
  state: string
  nonce: string
  challenge: string
}): string {
  const url = new URL(joinUrl(p.issuer, '/authorize'))
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', p.clientId)
  url.searchParams.set('redirect_uri', p.redirectUri)
  url.searchParams.set('scope', 'openid profile')
  url.searchParams.set('state', p.state)
  url.searchParams.set('nonce', p.nonce)
  url.searchParams.set('code_challenge', p.challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  return url.toString()
}

/**
 * 用授权码换令牌。
 * `im` 是公共客户端：请求体只带 client_id 与 code_verifier，绝不能出现 client_secret。
 * 失败时抛出带状态码的错误，便于回调路由区分「换令牌失败」与「令牌校验失败」。
 */
export async function exchangeCode(p: {
  issuer: string
  clientId: string
  redirectUri: string
  code: string
  verifier: string
  fetchImpl?: typeof fetch
}): Promise<{ idToken: string; accessToken: string; refreshToken?: string }> {
  const fetchImpl = p.fetchImpl ?? fetch

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: p.code,
    redirect_uri: p.redirectUri,
    client_id: p.clientId,
    code_verifier: p.verifier
  })

  let response: Response
  try {
    response = await fetchImpl(joinUrl(p.issuer, '/token'), {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json'
      },
      body: body.toString(),
      signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS)
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`请求 SSO 令牌接口失败：${detail}`)
  }

  if (!response.ok) {
    // 只读一次 body 用于诊断，读不到也不影响主流程
    const detail = describeErrorBody(await response.text().catch(() => ''))
    const suffix = detail ? `：${detail}` : ''
    throw new Error(`SSO 令牌接口返回 ${response.status}${suffix}`)
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error('SSO 令牌接口返回的不是合法 JSON')
  }

  // 200 也可能给 `null` / 数组 / 字符串；先判空判对象，避免 `id_token` 读取抛 TypeError
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('SSO 令牌接口返回的不是合法的 JSON 对象')
  }

  const tokenResponse = payload as {
    id_token?: unknown
    access_token?: unknown
    refresh_token?: unknown
  }
  if (typeof tokenResponse.id_token !== 'string' || typeof tokenResponse.access_token !== 'string') {
    throw new Error('SSO 令牌接口返回缺少 id_token 或 access_token')
  }

  return {
    idToken: tokenResponse.id_token,
    accessToken: tokenResponse.access_token,
    ...(typeof tokenResponse.refresh_token === 'string' && tokenResponse.refresh_token !== ''
      ? { refreshToken: tokenResponse.refresh_token }
      : {})
  }
}

/**
 * 从已通过 `jwtVerify` 的 payload 中提取登录所需声明。
 * 浏览器登录与桌面端 loopback 登录共用，避免两边字段口径漂移。
 */
function claimsFromPayload(payload: JWTPayload): {
  sub: string
  name: string
  dept: string
  roles: string[]
} {
  // jose 对缺少 exp 的 token 会跳过过期校验，必须显式要求 exp 是数字
  if (typeof payload.exp !== 'number') {
    throw new Error('id_token 缺少 exp 或 exp 不是数字，已拒绝')
  }

  const sub = payload.sub
  if (typeof sub !== 'string' || sub === '') {
    throw new Error('id_token 缺少 sub')
  }

  return {
    sub,
    name: typeof payload.name === 'string' ? payload.name : '',
    dept: typeof payload.dept === 'string' ? payload.dept : '',
    roles: Array.isArray(payload.roles)
      ? payload.roles.filter((role): role is string => typeof role === 'string')
      : []
  }
}

/**
 * 校验 id_token 并取出登录所需的声明。
 * `jwtVerify` 只校验签名、iss、aud、exp 等标准声明，**不会校验 nonce**，
 * 因此这里必须显式比对 nonce，否则同一枚 id_token 可以被重放登录。
 */
export async function verifyIdToken(p: {
  idToken: string
  issuer: string
  clientId: string
  nonce: string
  jwks: JWTVerifyGetKey
}): Promise<{ sub: string; name: string; dept: string; roles: string[] }> {
  let payload: JWTPayload
  try {
    const result = await jwtVerify(p.idToken, p.jwks, {
      issuer: p.issuer,
      audience: p.clientId,
      algorithms: ['RS256']
    })
    payload = result.payload
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`id_token 校验失败：${detail}`)
  }

  // nonce 必须由调用方显式比对（jwtVerify 不处理 nonce）
  if (payload.nonce !== p.nonce) {
    throw new Error('id_token 的 nonce 与本次登录不一致，已拒绝')
  }

  return claimsFromPayload(payload)
}

/**
 * 桌面端 loopback 登录的 id_token 校验。
 *
 * 桌面端自己发起授权码 + PKCE，服务端不是发起方，没有可比的 nonce；
 * 安全性完全依赖 RS256 签名、iss、aud、exp 与 sub 校验（见 claimsFromPayload）。
 */
export async function verifyDesktopIdToken(p: {
  idToken: string
  issuer: string
  clientId: string
  jwks: JWTVerifyGetKey
}): Promise<{ sub: string; name: string; dept: string; roles: string[] }> {
  let payload: JWTPayload
  try {
    const result = await jwtVerify(p.idToken, p.jwks, {
      issuer: p.issuer,
      audience: p.clientId,
      algorithms: ['RS256']
    })
    payload = result.payload
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`id_token 校验失败：${detail}`)
  }

  return claimsFromPayload(payload)
}

/**
 * 构造远端 JWKS 取键函数（SSO 的 `/.well-known/jwks.json`）。
 * 构造本身不发起网络请求，首次验签时才拉取，并按 cacheMaxAge 缓存 5 分钟。
 */
export function createJwks(issuer: string): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(joinUrl(issuer, '/.well-known/jwks.json')), {
    cacheMaxAge: JWKS_CACHE_MAX_AGE_MS
  })
}
