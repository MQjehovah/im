import type { Me } from '../api.ts'

/** 通讯录里展示一条成员所需的最小字段集，与 `/api/users` 返回的行一致 */
export type UserSummary = Me

/**
 * 「未分配部门」分组的键。
 * 不能直接用空串当键——模板里 `v-if="key"` 之类的判断、以及将来若真有部门叫「未分配」都会撞车。
 * 空串 `dept` 是真实数据里的常态（316 人里 315 人没填 departmentNumber），必须显式成组。
 */
export const UNASSIGNED_DEPT_KEY = '__unassigned__'

/** 空部门在界面上的文案 */
export const UNASSIGNED_DEPT_LABEL = '未分配部门'

/** 部门筛选左栏的一组：`key` 用于和用户行比较，`label` 用于显示 */
export interface DepartmentGroup {
  key: string
  label: string
  count: number
}

/**
 * 本地即时过滤（输入框用）。
 * 与服务端 `/api/users?q=` 的语义保持一致：姓名或工号包含关键字，大小写不敏感。
 * 关键字先 trim：用户从别处复制工号时常带首尾空格，不该因此搜不到人。
 */
export function filterUsers(users: readonly UserSummary[], q: string): UserSummary[] {
  const needle = q.trim().toLowerCase()
  if (needle === '') {
    return [...users]
  }
  return users.filter(
    (user) =>
      user.name.toLowerCase().includes(needle) || user.ssoSub.toLowerCase().includes(needle)
  )
}

/**
 * 工号的展示值：去掉前导/尾随空格。
 * 只用于显示——存储、比较、请求参数一律用原值，否则同一个人的两种写法会分叉。
 */
export function displaySsoSub(ssoSub: string): string {
  return ssoSub.trim()
}

/**
 * 把 `/api/departments` 的统计结果转成左栏分组：
 * - 空部门（含只有空白的异常值）合并成「未分配部门」，永远排在最后；
 * - 有名部门按中文名称排序（拼音序），不受服务端返回顺序影响。
 *
 * 这里不丢任何分组：即使某个部门的 count 为 0 也照常返回，界面自己决定要不要隐藏。
 */
export function departmentGroups(
  departments: readonly { dept: string; count: number }[]
): DepartmentGroup[] {
  const named: DepartmentGroup[] = []
  let unassigned = 0
  let hasUnassigned = false

  for (const item of departments) {
    if (item.dept.trim() === '') {
      hasUnassigned = true
      unassigned += item.count
      continue
    }
    named.push({ key: item.dept, label: item.dept.trim(), count: item.count })
  }

  named.sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN'))

  if (hasUnassigned) {
    named.push({ key: UNASSIGNED_DEPT_KEY, label: UNASSIGNED_DEPT_LABEL, count: unassigned })
  }
  return named
}

/**
 * 合并本地命中与服务端命中（按 `id` 去重，`primary` 的顺序在前）。
 *
 * 为什么需要合并：通讯录首屏只加载一页，本地过滤做不到「输入即响应地覆盖全量」；
 * 服务端搜索能命中尚未加载的人。两边并集既保住即时性，也不丢服务端补到的结果。
 * 两侧的比较语义已对齐（都大小写不敏感、都 trim 关键字），所以并集不会出现口径不一致。
 */
export function mergeUsers(
  primary: readonly UserSummary[],
  extra: readonly UserSummary[]
): UserSummary[] {
  const seen = new Set(primary.map((user) => user.id))
  const merged = [...primary]
  for (const user of extra) {
    if (!seen.has(user.id)) {
      seen.add(user.id)
      merged.push(user)
    }
  }
  return merged
}

/**
 * 按左栏选中的分组筛人。
 * `UNASSIGNED_DEPT_KEY` 必须匹配所有 `dept` 为空（或只有空白）的人——这正是 315 人的归属。
 */
export function usersInDepartment(users: readonly UserSummary[], key: string): UserSummary[] {
  if (key === UNASSIGNED_DEPT_KEY) {
    return users.filter((user) => user.dept.trim() === '')
  }
  return users.filter((user) => user.dept === key)
}
