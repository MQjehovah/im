/**
 * 建群/拉人相关的纯函数。
 * 不依赖 Vue/Pinia，方便直接单测；界面只负责把结果画出来。
 */

/** 与服务端 `GROUP_MEMBER_LIMIT` 一致：含群主在内最多 500 人 */
export const GROUP_MEMBER_LIMIT = 500

/** 与服务端 `GROUP_NAME_MAX_LENGTH` 一致：群名 1–50 字 */
export const GROUP_NAME_MAX_LENGTH = 50

export interface NormalizeMemberIdsInput {
  /** 当前登录用户 id：建群/拉人时不需要也不应该把自己放进 memberIds */
  selfId: string
  /** 界面上勾选的用户 id（可能重复、可能混进自己、可能带空串） */
  ids: readonly string[]
  /** 允许的其他成员数量上限（不含自己） */
  max: number
}

export interface NormalizeMemberIdsResult {
  /** 去重、去掉自己与空串后的 id，保持首次出现的顺序 */
  ids: string[]
  /** 为空表示通过；非空是可以直接展示给用户的中文提示 */
  error: string
}

/**
 * 规范化勾选的成员 id。
 *
 * - 去重：同一个部门里连点两次不能变成两条请求；
 * - 排除自己：建群时自己自动是群主，重复传会被服务端忽略，这里先拦掉；
 * - 空串/纯空白丢弃：目录里偶尔有脏 id，别让它变成一次 404。
 *
 * 超限时仍返回完整的去重列表（界面据此显示「已选 N 位」并禁用提交），
 * 而不是悄悄截断——截断会让用户以为选上的人真的会进群。
 */
export function normalizeMemberIds(p: NormalizeMemberIdsInput): NormalizeMemberIdsResult {
  const seen = new Set<string>()
  const ids: string[] = []
  for (const raw of p.ids) {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (id === '' || id === p.selfId || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }

  if (ids.length > p.max) {
    return { ids, error: `最多选择 ${p.max} 位成员` }
  }
  return { ids, error: '' }
}

/**
 * 群名校验：先 trim 再判长度，与服务端口径一致。
 * 返回空串表示通过；否则是可以直接展示的中文提示。
 */
export function validateGroupName(raw: string): string {
  const name = typeof raw === 'string' ? raw.trim() : ''
  if (name === '') return '群名不能为空'
  if (name.length > GROUP_NAME_MAX_LENGTH) {
    return `群名不能超过 ${GROUP_NAME_MAX_LENGTH} 字`
  }
  return ''
}
