/**
 * 服务端草稿与本地草稿的合并规则（纯函数，便于单测）。
 *
 * 多端同时编辑同一个会话时没有真正的实时合并：输入框不是协同文档，
 * 把两份文字逐字 merge 只会得到一段谁也看不懂的内容。所以这里只做「整份选新」：
 *
 * - 本地从未输入过（`localUpdatedAt === null`）：直接用服务端；
 * - 本地有输入且比服务端新：保留本地（不能因为一次 GET 把正在打的字覆盖掉）；
 * - 服务端 `updatedAt` **严格更晚**：用服务端覆盖（换端后恢复别处的内容）；
 * - 时间相同或服务端没有草稿：本地优先，避免「刚打的字被旧数据冲掉」。
 */
export interface DraftConflictInput {
  /** 本地输入框里的文本 */
  local: string
  /** 本地最后一次输入的时间戳（毫秒）；从未输入过为 null */
  localUpdatedAt: number | null
  /** 服务端返回的草稿文本 */
  server: string
  /** 服务端返回的更新时间戳（毫秒）；没有草稿为 null */
  serverUpdatedAt: number | null
}

export interface DraftChoice {
  text: string
  /** 合并后应记录的时间戳：来自胜出的一方 */
  updatedAt: number | null
  /** 胜出来源，调用方据此决定是否需要回写 ref */
  from: 'local' | 'server'
}

export function resolveDraft(input: DraftConflictInput): DraftChoice {
  const { local, localUpdatedAt, server, serverUpdatedAt } = input

  // 本地没有输入痕迹：服务端有草稿就用它，否则保持空输入框
  if (localUpdatedAt === null) {
    if (serverUpdatedAt === null) return { text: local, updatedAt: null, from: 'local' }
    return { text: server, updatedAt: serverUpdatedAt, from: 'server' }
  }

  // 服务端严格更新才覆盖；没有时间戳（没有草稿）或时间不更新都保留本地
  if (serverUpdatedAt !== null && serverUpdatedAt > localUpdatedAt) {
    return { text: server, updatedAt: serverUpdatedAt, from: 'server' }
  }
  return { text: local, updatedAt: localUpdatedAt, from: 'local' }
}
