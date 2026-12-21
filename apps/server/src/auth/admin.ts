import type { UserRepo } from '../repos/types.ts'

/**
 * 管理员身份判定。
 *
 * 两条来源取并集：
 * 1. SSO `id_token` 里的 `roles` claim（正常路径，由 SSO 的 `dept_role_map` 按部门映射）；
 * 2. 工号白名单 `IM_ADMIN_SUBS`（**临时通道**）。
 *
 * 为什么需要白名单：SSO 的 `dept_role_map` 只按部门映射管理员，而生产目录里 316 人中有 315 人的
 * `dept` 是空的，结果没有任何人能拿到 `admin` 角色 —— `POST /api/admin/sync` 永远 403，
 * 骤降闸门的 `force` 逃生口不可达。等 LDAP/目录的部门数据补全后，应删除这条白名单通道。
 *
 * 比较必须**逐字**：目录里存在 " P202504000042" 这种带前导空格的工号，
 * 这里绝不能 trim 或改大小写（配置项自身的 trim 在解析 `IM_ADMIN_SUBS` 时已经做过）。
 */
export function resolveIsAdmin(p: {
  ssoSub: string
  roles: string[]
  adminSubs: string[]
}): boolean {
  return p.roles.includes('admin') || p.adminSubs.includes(p.ssoSub)
}

/**
 * 找出白名单里在用户表中**不存在**的工号。
 * 服务启动同步后用它自检：配了 `IM_ADMIN_SUBS` 却一个都对不上，等于「配了但永远无效」，
 * 必须显式告警而不是静默失败。
 */
export async function findUnmatchedAdminSubs(
  users: UserRepo,
  adminSubs: string[]
): Promise<string[]> {
  const missing: string[] = []
  for (const sub of adminSubs) {
    const row = await users.findBySsoSub(sub)
    if (row === null) missing.push(sub)
  }
  return missing
}
