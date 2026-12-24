import { jwtVerify, type JWTVerifyGetKey } from 'jose'
import { createJwks } from './oidc.ts'

/** 外部工具接口的 SSO access_token 身份声明 */
export interface SsoBearerClaims {
  sub: string
  name: string
  dept: string
  roles: string[]
}

export interface SsoBearerVerifierDeps {
  issuer: string
  audience: string
  /** 测试可注入本地公钥/JWKS；生产缺省用 issuer 的远端 JWKS */
  jwks?: JWTVerifyGetKey
}

/**
 * 验证外部系统带来的 SSO access_token（RS256、iss、aud、exp）。
 * 仅用于用户委托的工具接口；失败返回 null，由请求方统一回 401。
 */
export function createSsoBearerVerifier(
  deps: SsoBearerVerifierDeps
): (token: string) => Promise<SsoBearerClaims | null> {
  const jwks = deps.jwks ?? createJwks(deps.issuer)
  return async (token: string): Promise<SsoBearerClaims | null> => {
    if (token.trim() === '') return null
    try {
      const { payload } = await jwtVerify(token, jwks, {
        issuer: deps.issuer,
        audience: deps.audience,
        algorithms: ['RS256']
      })
      if (typeof payload.sub !== 'string' || payload.sub.trim() === '') return null
      if (typeof payload.exp !== 'number') return null
      const roles = Array.isArray(payload.roles)
        ? payload.roles.filter((role): role is string => typeof role === 'string')
        : []
      return {
        sub: payload.sub,
        name: typeof payload.name === 'string' ? payload.name : '',
        dept: typeof payload.dept === 'string' ? payload.dept : '',
        roles
      }
    } catch {
      return null
    }
  }
}
