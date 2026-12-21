/**
 * 群组织协同的纯函数（可单测，不依赖 Vue / 浏览器）。
 *
 * `todoStats` 只给「待办」标签页的角标用：算总数、已完成、待办数，
 * 口径与服务端列表一致——`done === true` 才算完成，脏数据（缺字段）按未完成处理。
 */

export interface TodoStats {
  /** 全部待办条数 */
  total: number
  /** 已完成条数 */
  done: number
  /** 未完成条数（= total - done） */
  pending: number
}

/**
 * 统计待办：标签页角标显示 `pending`，已完成数量用于「已完成」分组标题。
 * 传入非数组 / null 时返回全 0，调用方不必先判空。
 */
export function todoStats(todos: readonly { done?: unknown }[] | null | undefined): TodoStats {
  if (!Array.isArray(todos)) return { total: 0, done: 0, pending: 0 }

  let done = 0
  for (const todo of todos) {
    if (todo !== null && typeof todo === 'object' && todo.done === true) done += 1
  }
  const total = todos.length
  return { total, done, pending: total - done }
}
