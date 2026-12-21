/**
 * 「以下是新消息」分隔线该插在哪。
 *
 * 数据层已有 `lastReadSeq`（会话列表接口自带，进入会话时被 markRead 推进）。
 * 分隔线要插在「上次已读位置之后的第一条」上方，也就是 seq === lastReadSeq + 1 的那条。
 *
 * 边界：
 * - `lastReadSeq <= 0`：从来没读过这个会话（新会话/刚被拉进群），不算「新消息」，
 *   否则分隔线会贴在时间线最顶上，反而误导；
 * - `lastSeq <= lastReadSeq`：没有未读，不插线；
 * - 返回的 seq 可能不在当前已加载的历史窗口里（首屏只拉最近一页），由调用方判断。
 */

export interface NewDividerInput {
  /** 上次已读位置（服务端会话列表带下来的） */
  lastReadSeq: number
  /** 会话当前最大 seq */
  lastSeq: number
}

/** 返回分隔线的锚点 seq；不需要分隔线时返回 null */
export function newDividerSeq(input: NewDividerInput): number | null {
  const read = Math.floor(input.lastReadSeq)
  const last = Math.floor(input.lastSeq)
  if (!Number.isFinite(read) || !Number.isFinite(last)) return null
  if (read <= 0 || last <= read) return null
  return read + 1
}
