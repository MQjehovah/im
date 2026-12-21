import { createHash, randomBytes } from 'node:crypto'

/**
 * OIDC 授权码 + PKCE 流程（依赖全部注入，不 import Electron，便于单测）。
 *
 * 与参考实现一致：桌面端是公共客户端，`code_verifier` 只存主进程内存，
 * token 请求体绝不携带 `client_secret`。差异化点是我们不保存 id_token，
 * 而是把它交给自家服务端验签并换 `im_sid` 会话 cookie（见 main.ts）。
 */

export interface SsoTokenResponse {
  id_token?: string
  access_token?: string
  expires_in?: number
}

export interface SsoFlowDeps {
  issuer: () => string
  clientId: () => string
  redirectUri: () => string
  /** 用系统默认浏览器打开授权页 */
  openExternal: (url: string) => Promise<void>
  /** 打开浏览器前注册回环回调：返回等待授权码的 Promise 与关闭函数 */
  beginCallback: (
    state: string,
    timeoutMs: number
  ) => Promise<{ code: Promise<string>; close: () => void }>
  fetchImpl?: typeof fetch
}

export interface SsoFlow {
  /** 授权码 + PKCE 登录：生成 verifier/challenge → 打开授权页 → 等回调 → 换 token */
  authorize: (timeoutMs?: number) => Promise<SsoTokenResponse>
}

/** verifier = 32 字节随机数的 base64url（43 字符）；challenge = base64url(sha256(verifier)) */
export function createPkcePair(): {
  codeVerifier: string
  codeChallenge: string
  codeChallengeMethod: 'S256'
} {
  const codeVerifier = randomBytes(32).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
  return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256' }
}

/** issuer 末尾可能带斜杠；拼接前去掉，避免出现 `//authorize` */
function issuerBase(issuer: string): string {
  return issuer.replace(/\/+$/, '')
}

export function createSsoFlow(deps: SsoFlowDeps): SsoFlow {
  const fetchImpl = deps.fetchImpl ?? fetch

  async function authorize(timeoutMs = 60_000): Promise<SsoTokenResponse> {
    const clientId = deps.clientId()
    const redirectUri = deps.redirectUri()
    const pkce = createPkcePair()
    const state = randomBytes(16).toString('hex')
    const callback = await deps.beginCallback(state, timeoutMs)

    try {
      const params = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: 'openid profile',
        state,
        code_challenge: pkce.codeChallenge,
        code_challenge_method: pkce.codeChallengeMethod
      })
      await deps.openExternal(`${issuerBase(deps.issuer())}/authorize?${params.toString()}`)

      const code = await callback.code

      // 公共客户端：只带 client_id + code_verifier，任何情况下都不出现 client_secret
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: pkce.codeVerifier
      })

      const response = await fetchImpl(`${issuerBase(deps.issuer())}/token`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json'
        },
        body: body.toString(),
        signal: AbortSignal.timeout(15_000)
      })

      if (!response.ok) {
        throw new Error(`SSO token 交换失败（HTTP ${response.status}）`)
      }

      const payload: unknown = await response.json().catch(() => null)
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('SSO token 响应不是合法的 JSON 对象')
      }
      return payload as SsoTokenResponse
    } finally {
      callback.close()
    }
  }

  return { authorize }
}
