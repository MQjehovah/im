import type { UserRepo } from '../repos/types.ts'
import { resolveIsAdmin } from '../auth/admin.ts'
import { mapScimResource, type MappedScimUser } from './map.ts'
import type { ScimUserResource } from './scim.ts'

/** 一次目录同步的统计结果 */
export interface SyncResult {
  /** 目录里去重后的用户数 */
  total: number
  created: number
  updated: number
  /** 本次被标记为 inactive 的人数（不删除用户） */
  deactivated: number
}

/**
 * 闸门拒绝同步（空目录 / 在职人数骤降）。
 * 这不是故障而是「拒绝执行危险操作」：路由层据此回 409，
 * 调用方确认上游无误后用 `force: true` 重跑。
 */
export class SyncRejectedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SyncRejectedError'
  }
}

/** 触发骤降保护的库内在职人数下限：小目录（试点期）不设这个闸门 */
const DROP_GUARD_MIN_ACTIVE = 20

/**
 * 全量同步目录到本地用户表。
 *
 * 顺序是刻意的：先一次性拉全量并校验，再看库内基线、写库，最后停用「目录里已经消失」的人。
 * 任何一步失败都发生在写入之前，绝不会因为上游抖一下就把全员停用。
 */
export async function syncDirectory(p: {
  users: UserRepo
  fetchUsers: () => Promise<ScimUserResource[]>
  /** 明确确认上游数据无误，跳过「在职人数骤降」闸门（空目录永远拒绝） */
  force?: boolean
  /** IM 管理员工号白名单（默认空 = 不改变任何既有语义） */
  adminSubs?: string[]
}): Promise<SyncResult> {
  const adminSubs = p.adminSubs ?? []
  const resources = await p.fetchUsers()

  // 空目录几乎一定是上游异常；放行会通过 markInactiveExcept([]) 停用所有人（含管理员）
  if (resources.length === 0) {
    throw new SyncRejectedError(
      '同步被拒绝：目录返回 0 人，疑似上游异常，已停止同步（未做任何写入）'
    )
  }

  // 先全部映射并校验，再动手写库：数据不合法时整体失败，不留半套目录
  const mapped = new Map<string, MappedScimUser>()
  for (const [index, resource] of resources.entries()) {
    if (typeof resource?.userName !== 'string' || resource.userName === '') {
      throw new Error(`SCIM 第 ${index + 1} 条用户缺少 userName，无法同步`)
    }
    const user = mapScimResource(resource)
    // 同一工号重复出现时以最后一条为准；total 统计的是去重后的人数
    mapped.set(user.ssoSub, user)
  }

  // 骤降保护：停用是批量且要靠下次同步才能恢复的，残缺快照必须挡在写入之前。
  // 这里比的是「目录条数」而不是「目录里 active 的条数」：上游明确把一批人标成离职
  // 属于可信数据，不算快照残缺；条数骤降才说明很可能没抓全。
  const before = await p.users.countActive()
  const after = mapped.size
  if (
    p.force !== true &&
    before >= DROP_GUARD_MIN_ACTIVE &&
    after < Math.floor(before * 0.5)
  ) {
    throw new SyncRejectedError(
      `同步被拒绝：在职人数从 ${before} 降到 ${after}，疑似上游异常；确认无误请用 force 重跑`
    )
  }

  let created = 0
  let updated = 0
  const activeSubs: string[] = []

  for (const user of mapped.values()) {
    const existing = await p.users.findBySsoSub(user.ssoSub)
    await p.users.upsertBySsoSub({
      ssoSub: user.ssoSub,
      name: user.name,
      dept: user.dept,
      status: user.status,
      // SCIM 不携带角色：新用户默认非管理员，已存在的用户保留人工授予的管理员身份；
      // 命中工号白名单的人在这里直接置 true，不必等他先登录一次（白名单是临时通道，
      // 部门数据补全后应连同 auth/admin.ts 一起移除）。注意这里只「加」不「减」：
      // 不在白名单里的现有管理员仍按原值保留，不会被同步清掉。
      isAdmin:
        existing?.isAdmin === true ||
        resolveIsAdmin({ ssoSub: user.ssoSub, roles: [], adminSubs })
    })

    if (existing === null) created += 1
    else updated += 1

    // 只有目录里明确在职的人才算「应当保留」，其余一律停用
    if (user.status === 'active') activeSubs.push(user.ssoSub)
  }

  // 注意：目录里消失的管理员也会在这一步被停用，随后 requireSession 返回 401，
  // 直到他被重新加回目录。这是「以 SSO 目录为准」的有意行为（不在目录里 = 已离职），
  // 不是 bug；排查「管理员突然登不进来」时先看目录里还有没有这个人。
  const deactivated = await p.users.markInactiveExcept(activeSubs)
  return { total: mapped.size, created, updated, deactivated }
}

/**
 * 给同步动作加一层**进程内互斥**（不需要分布式锁）。
 *
 * 语义：并发触发时不是丢弃后来的请求，而是排队——后一次等前一次彻底结束后，
 * 再完整跑一遍。这样管理员点「同步」总能拿到一次基于最新数据的结果，
 * 也避免两次同步各自的 id 快照交叉执行 `markInactiveExcept`。
 *
 * 实现是一个 Promise 链：链尾吞掉错误，保证前一次失败不会让后续调用永远被拒绝。
 */
export function createSerializedSync<Args extends unknown[], T>(
  run: (...args: Args) => Promise<T>
): (...args: Args) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()

  return (...args: Args) => {
    // 无论前一次成功还是失败，都在它结束后再执行本次（各自的参数在闭包里互不影响）
    const next = tail.then(
      () => run(...args),
      () => run(...args)
    )
    tail = next.catch(() => {})
    return next
  }
}
