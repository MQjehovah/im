import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Config } from '../config.ts'
import type { Repos } from '../repos/types.ts'
import { recordAudit, requestIp, type AuditLogger } from '../audit.ts'
import { sendRateLimited, type RateLimit } from '../lib/ratelimit.ts'
import { resolveIsAdmin } from './admin.ts'
import {
  OIDC_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  createOidcTransaction,
  createSessionCookie,
  oidcCookieFlags,
  readOidcTransaction,
  requireSession,
  resolveSessionAuth,
  safeEqualString
} from './session.ts'
import type { SsoTokenService } from './ssoTokens.ts'

/**
 * 登录链路依赖的 OIDC 能力。
 * 生产由 `oidc.ts` 的真实实现提供（JWKS 在装配时绑定），测试注入内存 fake，
 * 因此路由本身不碰网络，也不会直接 import jose 之外的传输细节。
 */
export interface OidcPort {
  createPkce(): { verifier: string; challenge: string }
  createStateNonce(): { state: string; nonce: string }
  buildAuthorizeUrl(p: {
    issuer: string
    clientId: string
    redirectUri: string
    state: string
    nonce: string
    challenge: string
  }): string
  exchangeCode(p: {
    issuer: string
    clientId: string
    redirectUri: string
    code: string
    verifier: string
  }): Promise<{ idToken: string; accessToken: string; refreshToken?: string }>
  verifyIdToken(p: {
    idToken: string
    issuer: string
    clientId: string
    nonce: string
  }): Promise<{ sub: string; name: string; dept: string; roles: string[] }>
  /**
   * 桌面端 loopback 登录用的 id_token 校验：桌面端自己发起 OIDC + PKCE，
   * 服务端不是发起方，因此没有可比的 nonce，只校验签名 / iss / aud / exp。
   * 可选是为了让既有测试替身不必全部补实现；生产实现见 app.ts。
   */
  verifyDesktopIdToken?(p: {
    idToken: string
    issuer: string
    clientId: string
  }): Promise<{ sub: string; name: string; dept: string; roles: string[] }>
}

export interface AuthRouteDeps {
  config: Config
  repos: Repos
  oidc: OidcPort
  /** 限流（登录按 IP）；未注入时不限流，测试与单实例开发环境不需要 */
  rateLimit?: RateLimit
  /** 审计（登录/登出）；未注入时不记 */
  audit?: AuditLogger
  /** 用户 SSO 刷新令牌托管（供后端插件代换 RAG/Agent 下游令牌）；未注入时不保存 */
  ssoTokens?: SsoTokenService
}

/** 从 query 里取字符串参数；数组或缺失一律当空串处理，避免把非字符串塞进下游 */
function queryString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 登录回调失败时回给前端的短码；前端按码显示中文文案，URL 里不出现任何细节 */
type LoginErrorCode =
  | 'timeout'
  | 'state_invalid'
  | 'code_missing'
  | 'token_exchange_failed'
  | 'token_invalid'

/**
 * 登录回调是**浏览器顶级导航**：失败也必须回到页面。
 * 回 JSON 会让用户停在白页上，连「重新登录」的入口都没有；
 * 统一 302 到 `<基路径>?login_error=<短码>`（根路径部署是 `/?login_error=...`，
 * 子路径部署是 `/im/?login_error=...`），由前端翻译成中文并清掉 query。
 * 短码本身不含任何令牌或上游细节，可安全出现在地址栏。
 */
function redirectLoginError(
  reply: FastifyReply,
  code: LoginErrorCode,
  webBase: string
): FastifyReply {
  return reply.redirect(`${webBase}?login_error=${code}`, 302)
}

/**
 * 注册认证路由：
 * - GET  /api/auth/login            跳转到 SSO 授权地址
 * - GET  /api/auth/oidc/callback    校验登录事务、换令牌、建会话
 * - GET  /api/auth/me               返回当前登录用户的公开字段
 * - POST /api/auth/logout           删除会话并清 cookie
 */
export function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps): void {
  const { config, repos, oidc } = deps

  app.get('/api/auth/login', async (request, reply) => {
    // 登录按 IP 限流：这条路由是公开的，防的是「反复打 SSO」把上游拖垮或试探 state 重放，
    // 而不是防某个具体用户，所以维度用 IP 而不是 userId（此时还没有用户身份）
    if (deps.rateLimit !== undefined) {
      const result = await deps.rateLimit({
        key: `login:${requestIp(request)}`,
        limit: 30,
        windowMs: 60 * 1000
      })
      if (!result.allowed) {
        return sendRateLimited(reply, result.retryAfterSeconds)
      }
    }

    const pkce = oidc.createPkce()
    const { state, nonce } = oidc.createStateNonce()

    // state / nonce / verifier 全部进签名 cookie，回调时只从 cookie 读，
    // 绝不信任 query 里带回来的同名参数
    const transaction = await createOidcTransaction(
      { state, nonce, verifier: pkce.verifier },
      config.sessionSecret
    )
    reply.setCookie(OIDC_COOKIE_NAME, transaction, oidcCookieFlags(config.cookieSecure))

    const authorizeUrl = oidc.buildAuthorizeUrl({
      issuer: config.ssoIssuer,
      clientId: config.ssoClientId,
      redirectUri: config.ssoRedirectUri,
      state,
      nonce,
      challenge: pkce.challenge
    })
    return reply.redirect(authorizeUrl, 302)
  })

  app.get('/api/auth/oidc/callback', async (request, reply) => {
    const rawTransaction = request.cookies[OIDC_COOKIE_NAME]

    // 一次性登录事务：无论这次回调成功与否都清掉，避免同一个 state 被重放
    reply.clearCookie(OIDC_COOKIE_NAME, oidcCookieFlags(config.cookieSecure))

    if (rawTransaction === undefined) {
      return redirectLoginError(reply, 'timeout', config.webBase)
    }

    const transaction = await readOidcTransaction(rawTransaction, config.sessionSecret)
    if (transaction === null) {
      // 签名不对或已过期（登录页停留超过 10 分钟）：对用户来说都是「这次登录过期了」
      return redirectLoginError(reply, 'timeout', config.webBase)
    }

    // state 只信 cookie 里的那份；query 里的 state 只是用来比对
    const returnedState = queryString((request.query as { state?: unknown }).state)
    if (!safeEqualString(returnedState, transaction.state)) {
      // 典型场景：同时开了两个登录标签页，后一次覆盖了 im_oidc，前一次的回调对不上
      return redirectLoginError(reply, 'state_invalid', config.webBase)
    }

    const code = queryString((request.query as { code?: unknown }).code)
    if (code === '') {
      // 用户在 SSO 侧点了取消，回调里就没有 code
      return redirectLoginError(reply, 'code_missing', config.webBase)
    }

    // 换令牌失败只可能是网络/上游问题（oidc.ts 对非 2xx 也是抛这里），记 error 让运维查 SSO
    const exchanged = await oidc
      .exchangeCode({
        issuer: config.ssoIssuer,
        clientId: config.ssoClientId,
        redirectUri: config.ssoRedirectUri,
        code,
        verifier: transaction.verifier
      })
      .catch((error: unknown) => {
        // 上游细节只进日志：可能是 IdP 返回体，也可能含令牌片段
        request.log.error({ err: error }, 'SSO 令牌交换失败（上游/网络）')
        return null
      })
    if (exchanged === null) {
      return redirectLoginError(reply, 'token_exchange_failed', config.webBase)
    }

    // 验签/nonce 失败是「这枚令牌不可接受」，不是上游坏了：
    // 若报成上游故障，运维会去查 SSO，而真正的原因（重放、时钟、客户端配错）被淹没
    const claims = await oidc
      .verifyIdToken({
        idToken: exchanged.idToken,
        issuer: config.ssoIssuer,
        clientId: config.ssoClientId,
        // nonce 来自本次登录事务，用于拦住重放的 id_token
        nonce: transaction.nonce
      })
      .catch((error: unknown) => {
        request.log.warn({ err: error }, 'id_token 校验失败，已拒绝本次登录')
        return null
      })
    if (claims === null) {
      return redirectLoginError(reply, 'token_invalid', config.webBase)
    }

    // 管理员身份 = SSO roles ∪ 工号白名单（白名单是部门数据补全前的临时通道）
    const isAdmin = resolveIsAdmin({
      ssoSub: claims.sub,
      roles: claims.roles,
      adminSubs: config.adminSubs
    })

    // 登录只「补全」资料：claim 是空串时不能覆盖目录同步来的姓名/部门，
    // 否则 SSO 少给一个字段就会把通讯录里的名字刷空
    const existing = await repos.users.findBySsoSub(claims.sub)
    const user = await repos.users.upsertBySsoSub({
      // 工号逐字保存，不 trim、不改大小写
      ssoSub: claims.sub,
      name: claims.name.trim() !== '' ? claims.name : (existing?.name ?? ''),
      dept: claims.dept.trim() !== '' ? claims.dept : (existing?.dept ?? ''),
      status: 'active',
      isAdmin
    })

    // 托管 refresh_token：仅后端插件代换下游令牌使用，失败不阻断 IM 登录
    if (exchanged.refreshToken !== undefined && deps.ssoTokens !== undefined) {
      try {
        await deps.ssoTokens.saveRefreshToken(user.id, exchanged.refreshToken)
      } catch (error) {
        request.log.warn({ err: error }, '保存 SSO 刷新令牌失败（浏览器登录）')
      }
    }

    const token = await repos.sessions.create(user.id, config.sessionTtlMs)
    const cookie = createSessionCookie(token, {
      secure: config.cookieSecure,
      ttlMs: config.sessionTtlMs
    })
    reply.setCookie(cookie.name, cookie.value, cookie.options)

    // 登录成功：记一条审计。detail 只放工号，不放任何 claim 全文或令牌
    await recordAudit(
      deps.audit,
      {
        actorId: user.id,
        action: 'auth.login',
        targetType: 'user',
        targetId: user.id,
        detail: { ssoSub: user.ssoSub },
        ip: requestIp(request)
      },
      (error) => request.log.warn({ err: error }, '审计日志写入失败（auth.login）')
    )

    // 登录成功回到页面：子路径部署时是 `/im/`（nginx 再剥前缀转发到这里）
    return reply.redirect(config.webBase, 302)
  })

  /**
   * 桌面端登录入口：校验桌面客户端经 loopback OIDC 拿到的 id_token，换 im_sid。
   *
   * 桌面端自己作为公共客户端发起授权码 + PKCE 流程，服务端不是发起方，
   * 因此没有 nonce 可比；安全性来自 RS256 验签 + iss + aud + exp 校验。
   * 失败一律 401，不区分「伪造 / 过期 / aud 错」。
   */
  app.post('/api/auth/desktop-exchange', async (request, reply) => {
    const body: unknown = request.body
    const rawIdToken =
      typeof body === 'object' && body !== null && typeof (body as Record<string, unknown>).idToken === 'string'
        ? ((body as Record<string, unknown>).idToken as string).trim()
        : ''
    const rawRefreshToken =
      typeof body === 'object' &&
      body !== null &&
      typeof (body as Record<string, unknown>).refreshToken === 'string'
        ? ((body as Record<string, unknown>).refreshToken as string).trim()
        : ''

    if (rawIdToken === '' || rawIdToken.length > 8192 || rawRefreshToken.length > 4096) {
      return reply.code(401).send({ error: '登录凭证无效或已过期' })
    }
    const idToken = rawIdToken

    const verify = oidc.verifyDesktopIdToken
    if (verify === undefined) {
      request.log.error('桌面端登录未配置 id_token 校验器')
      return reply.code(500).send({ error: '登录服务暂时不可用' })
    }

    let claims: { sub: string; name: string; dept: string; roles: string[] }
    try {
      claims = await verify({
        idToken,
        issuer: config.ssoIssuer,
        clientId: config.ssoClientId
      })
    } catch (error) {
      request.log.warn({ err: error }, '桌面端 id_token 校验失败，已拒绝本次登录')
      return reply.code(401).send({ error: '登录凭证无效或已过期' })
    }

    // 验签通过也要再要求 sub：工号是后续权限与目录关联的唯一键
    if (claims.sub.trim() === '') {
      return reply.code(401).send({ error: '登录凭证无效或已过期' })
    }

    // 与浏览器登录同口径：管理员 = SSO roles ∪ 工号白名单；claim 为空时不覆盖目录数据
    const isAdmin = resolveIsAdmin({
      ssoSub: claims.sub,
      roles: claims.roles,
      adminSubs: config.adminSubs
    })
    const existing = await repos.users.findBySsoSub(claims.sub)
    const user = await repos.users.upsertBySsoSub({
      ssoSub: claims.sub,
      name: claims.name.trim() !== '' ? claims.name : (existing?.name ?? ''),
      dept: claims.dept.trim() !== '' ? claims.dept : (existing?.dept ?? ''),
      status: 'active',
      isAdmin
    })

    if (rawRefreshToken !== '' && deps.ssoTokens !== undefined) {
      try {
        await deps.ssoTokens.saveRefreshToken(user.id, rawRefreshToken)
      } catch (error) {
        request.log.warn({ err: error }, '保存 SSO 刷新令牌失败（桌面端登录）')
      }
    }

    const token = await repos.sessions.create(user.id, config.sessionTtlMs)
    const cookie = createSessionCookie(token, {
      secure: config.cookieSecure,
      ttlMs: config.sessionTtlMs
    })
    reply.setCookie(cookie.name, cookie.value, cookie.options)

    // 只记工号与登录通道；id_token / 会话 token 一律不落日志
    await recordAudit(
      deps.audit,
      {
        actorId: user.id,
        action: 'auth.login',
        targetType: 'user',
        targetId: user.id,
        detail: { ssoSub: user.ssoSub, via: 'desktop' },
        ip: requestIp(request)
      },
      (error) => request.log.warn({ err: error }, '审计日志写入失败（auth.login/desktop）')
    )

    return reply.header('Cache-Control', 'no-store').send({ ok: true })
  })

  app.get(
    '/api/auth/me',
    { preHandler: requireSession(repos) },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.imUser
      if (user === undefined) {
        // requireSession 已拦过一次，这里只做类型收窄与兜底
        return reply.code(401).send({ error: '未登录' })
      }
      // 字段白名单：只回公开资料，绝不带任何 token
      return reply.send({
        id: user.id,
        ssoSub: user.ssoSub,
        name: user.name,
        dept: user.dept,
        status: user.status,
        isAdmin: user.isAdmin
      })
    }
  )

  app.post('/api/auth/logout', async (request, reply) => {
    const token = request.cookies[SESSION_COOKIE_NAME]
    // 先解析出是谁在登出：删库之后就查不到 userId 了，审计需要在这里拿到
    const auth = await resolveSessionAuth(repos, token)
    // 先删库里的会话再清 cookie：只清 cookie 的话，被抄走的 token 仍然有效
    if (token !== undefined) {
      await repos.sessions.delete(token)
    }

    // 已失效的会话（过期后再点登出）不记审计：没有可信的操作者身份，记了也追溯不了
    if (auth.ok) {
      await recordAudit(
        deps.audit,
        {
          actorId: auth.user.id,
          action: 'auth.logout',
          targetType: 'user',
          targetId: auth.user.id,
          detail: { ssoSub: auth.user.ssoSub },
          ip: requestIp(request)
        },
        (error) => request.log.warn({ err: error }, '审计日志写入失败（auth.logout）')
      )
    }

    reply.clearCookie(SESSION_COOKIE_NAME, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: config.cookieSecure
    })
    return reply.code(204).send()
  })
}
