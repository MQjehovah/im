/**
 * 未读窗口的前端纯函数（不依赖 Vue/Pinia，可直接单测）。
 *
 * 规则：
 * - 未读超过一页时，进入会话先定位到第一条未读，不直接跳到底部；
 * - 已读只按连续已加载的 seq 推进，未加载的未读不会被跳过；
 * - 剩余未读数只取决于最后一条 seq 与已推进前沿，不允许为负。
 */

/** 未读展示模式：`latestSkipped` 表示已跳到底部但中间仍有未读 */
export type UnreadMode = 'normal' | 'firstUnread' | 'latestSkipped'

/** 进入会话时的初始定位计划 */
export interface InitialUnreadPlan {
  mode: 'normal' | 'firstUnread'
  /** `firstUnread` 模式下拉取该 seq 之后的消息（即第一条未读） */
  afterSeq: number | null
}

/**
 * 根据未读条数与单页大小决定初始定位：
 * 未读为 0 或能在一页内放下时回到最新；超过一页时定位到 `lastReadSeq` 之后。
 */
export function initialUnreadPlan(input: {
  unread: number
  lastReadSeq: number
  pageSize: number
}): InitialUnreadPlan {
  if (input.unread <= 0 || input.unread <= input.pageSize) {
    return { mode: 'normal', afterSeq: null }
  }
  const lastReadSeq = Number.isFinite(input.lastReadSeq)
    ? Math.floor(input.lastReadSeq)
    : 0
  return { mode: 'firstUnread', afterSeq: Math.max(0, lastReadSeq) }
}

/**
 * 从 `frontierSeq + 1` 起，只要 seq 连续存在于已加载集合中就持续推进。
 * 重复、乱序或缺口之后的更大 seq 都不会让前沿越过未加载的消息。
 */
export function advanceFrontier(input: {
  frontierSeq: number
  loadedSeqs: readonly number[]
}): number {
  if (!Number.isFinite(input.frontierSeq)) return 0
  const loaded = new Set<number>()
  for (const seq of input.loadedSeqs) {
    if (Number.isFinite(seq)) loaded.add(seq)
  }
  let frontier = input.frontierSeq
  while (loaded.has(frontier + 1)) frontier += 1
  return frontier
}

/** 剩余未读条数：最后一条 seq 减去已推进前沿，最小为 0 */
export function remainingUnread(input: { lastSeq: number; frontierSeq: number }): number {
  return Math.max(0, input.lastSeq - input.frontierSeq)
}
