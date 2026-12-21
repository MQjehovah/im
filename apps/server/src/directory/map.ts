import type { UserStatus } from '../repos/types.ts'
import { SCIM_ENTERPRISE_SCHEMA, type ScimUserResource } from './scim.ts'

/** SCIM 资源映射后的用户字段；`isAdmin` 不在这里，由同步逻辑保留原值 */
export interface MappedScimUser {
  /** 工号，逐字保留（生产数据里有 " P202504000042" 这种带前导空格的值） */
  ssoSub: string
  name: string
  dept: string
  status: UserStatus
}

/** 判断姓名候选值是否可用：空白串视为缺失，但不改动原值本身 */
function usableName(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== '' ? value : undefined
}

/**
 * 把一条 SCIM 用户资源映射成仓储字段。
 *
 * 关键约束：`userName` **绝不 trim**——登录签发的 `sub` 与 SCIM 的 `userName` 是同一个原始值，
 * 单侧做规范化会把同一个人拆成两条用户。
 */
export function mapScimResource(resource: ScimUserResource): MappedScimUser {
  return {
    ssoSub: resource.userName,
    // 姓名依次回落到 displayName 与 userName，保证通讯录里不会出现空名字
    name:
      usableName(resource.name?.formatted) ??
      usableName(resource.displayName) ??
      resource.userName,
    // 部门缺失时存空串（库里 dept 的默认值也是空串）
    dept: resource[SCIM_ENTERPRISE_SCHEMA]?.department ?? '',
    // SCIM 未给 active 时按在职处理；只有显式 false 才算离职
    status: resource.active === false ? 'inactive' : 'active'
  }
}
