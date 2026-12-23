import type { Config } from '../config.ts'
import { decryptSecret, encryptSecret } from '../lib/secretBox.ts'
import type { Repos } from '../repos/types.ts'

const SSO_TIMEOUT_MS = 15_000
const TOKEN_EXPIRY_MARGIN_MS = 60_000
const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange'
const ID_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:id_token'

/** 下游能力授权失败：reauth 表示需要重新登录，unavailable 表示上游/网络暂时不可用 */
export type UpstreamAuthErrorCode = 'reauth' | 'unavailable'

export class UpstreamAuthError extends Error {
  readonly code: UpstreamAuthErrorCode

  constructor(code: UpstreamAuthErrorCode, message: string) {
    super(message)
    this.name = 'UpstreamAuthError'
    this.code = code
  }
}

export interface SsoTokenServiceDeps {
  repos: Repos
  config: Config
  fetchImpl?: typeof fetch
  now?: () => number
}

/**
 * 用户 SSO 刷新令牌托管与下游令牌代换。
 *
 * - 登录时保存 refresh_token（AES-256-GCM 密文，由 SESSION_SECRET 派生密钥）；
 * - 插件按用户/受众（gateway → RAG，agent → 零号员工）按需换取短期下游令牌并进程内缓存；
 * - 同一用户的刷新/交换串行执行，避免 refresh_token 单次使用轮换时并发竞态。
 */
export class SsoTokenService {
  private readonly repos: Repos
  private readonly config: Config
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly cache = new Map<string, { token: string; expiresAt: number }>()
  private readonly queues = new Map<string, Promise<void>>()

  constructor(deps: SsoTokenServiceDeps) {
    this.repos = deps.repos
    this.config = deps.config
    this.fetchImpl = deps.fetchImpl ?? fetch
    this.now = deps.now ?? (() => Date.now())
  }

  async saveRefreshToken(userId: string, refreshToken: string): Promise<void> {
    const token = refreshToken.trim()
    if (token === '') return
    const cipher = encryptSecret(token, this.config.sessionSecret)
    await this.repos.ssoCredentials.save(userId, cipher)
    this.invalidateUser(userId)
  }

  async getToken(
    userId: string,
    audience: string,
    options: { force?: boolean } = {}
  ): Promise<string> {
    const cacheKey = `${userId}:${audience}`
    const now = this.now()
    const cached = this.cache.get(cacheKey)
    if (!options.force && cached !== undefined && cached.expiresAt - TOKEN_EXPIRY_MARGIN_MS > now) {
      return cached.token
    }
    if (options.force) this.cache.delete(cacheKey)
    return this.runExclusive(userId, async () => {
      const current = this.cache.get(cacheKey)
      if (
        !options.force &&
        current !== undefined &&
        current.expiresAt - TOKEN_EXPIRY_MARGIN_MS > this.now()
      ) {
        return current.token
      }
      return this.refreshAndExchange(userId, audience)
    })
  }

  private invalidateUser(userId: string): void {
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(`${userId}:`)) this.cache.delete(key)
    }
  }

  /** 同一用户的刷新/交换串行执行（refresh_token 单次使用，并发刷新会互相作废）。 */
  private runExclusive<T>(userId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(userId) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(task)
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    this.queues.set(userId, tail)
    void tail.finally(() => {
      if (this.queues.get(userId) === tail) this.queues.delete(userId)
    })
    return run
  }

  private async refreshAndExchange(userId: string, audience: string): Promise<string> {
    const credential = await this.repos.ssoCredentials.find(userId)
    if (credential === null) {
      throw new UpstreamAuthError(
        'reauth',
        '请先退出并重新登录企业账号，以启用该能力'
      )
    }
    let refreshToken: string
    try {
      refreshToken = decryptSecret(credential.refreshCipher, this.config.sessionSecret)
    } catch {
      await this.repos.ssoCredentials.remove(userId).catch(() => undefined)
      throw new UpstreamAuthError('reauth', '登录授权已失效，请重新登录企业账号')
    }

    const refreshed = await this.postToken({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: this.config.ssoClientId
    })
    if (refreshed === null) {
      await this.repos.ssoCredentials.remove(userId).catch(() => undefined)
      throw new UpstreamAuthError('reauth', '登录授权已过期，请重新登录企业账号')
    }
    const idToken = refreshed.id_token
    if (typeof idToken !== 'string' || idToken === '') {
      await this.repos.ssoCredentials.remove(userId).catch(() => undefined)
      throw new UpstreamAuthError('reauth', '登录授权已过期，请重新登录企业账号')
    }
    const rotated = refreshed.refresh_token
    if (typeof rotated === 'string' && rotated !== '') {
      await this.repos.ssoCredentials.save(
        userId,
        encryptSecret(rotated, this.config.sessionSecret)
      )
    }

    const exchanged = await this.postToken({
      grant_type: TOKEN_EXCHANGE_GRANT,
      client_id: this.config.ssoClientId,
      subject_token: idToken,
      subject_token_type: ID_TOKEN_TYPE,
      audience
    })
    if (exchanged === null) {
      throw new UpstreamAuthError(
        'unavailable',
        '获取下游能力授权失败，请稍后重试或联系管理员'
      )
    }
    const accessToken = exchanged.access_token
    if (typeof accessToken !== 'string' || accessToken === '') {
      throw new UpstreamAuthError('unavailable', '下游能力授权返回缺少 access_token')
    }
    const expiresIn =
      typeof exchanged.expires_in === 'number' && exchanged.expires_in > 0
        ? exchanged.expires_in
        : 3600
    this.cache.set(`${userId}:${audience}`, {
      token: accessToken,
      expiresAt: this.now() + expiresIn * 1000
    })
    return accessToken
  }

  /** 调用 SSO /token；返回 null 表示 invalid_grant（refresh_token 失效），其它错误抛 unavailable */
  private async postToken(form: Record<string, string>): Promise<Record<string, unknown> | null> {
    let response: Response
    try {
      response = await this.fetchImpl(this.config.ssoTokenUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json'
        },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(SSO_TIMEOUT_MS)
      })
    } catch {
      throw new UpstreamAuthError('unavailable', 'SSO 认证服务暂时不可用，请稍后重试')
    }
    let body: unknown = null
    try {
      body = await response.json()
    } catch {
      body = null
    }
    if (!response.ok) {
      const record =
        body !== null && typeof body === 'object' && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : null
      if (
        form.grant_type === 'refresh_token' &&
        response.status === 400 &&
        record?.error === 'invalid_grant'
      ) {
        return null
      }
      throw new UpstreamAuthError(
        'unavailable',
        response.status >= 500
          ? 'SSO 认证服务暂时不可用，请稍后重试'
          : '获取下游能力授权失败，请稍后重试'
      )
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new UpstreamAuthError('unavailable', 'SSO 认证服务返回格式有误')
    }
    return body as Record<string, unknown>
  }
}
