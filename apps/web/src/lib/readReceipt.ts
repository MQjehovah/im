/**
 * 已读回执的纯函数（不依赖 Vue/Pinia，可直接单测）。
 *
 * 产品口径：
 * - **单聊**：只看对方的已读位置，把自己**最后一条**消息标成「已读 / 未读」；
 * - **群聊**：不暴露「谁看了没回」（会有社交压力），只给聚合的「N 人已读」，
 *   且只在自己发的消息上算，别人发的消息不显示任何回执。
 */

/** 群已读统计需要的最小成员形状：`GET /api/conversations/:id/members` 直接带 lastReadSeq */
export interface ReadMember {
  id: string
  lastReadSeq: number
}

export type ReadState = '已读' | '未读'

/**
 * 单聊回执：对方已读位置 >= 我最后一条的 seq 就是「已读」，否则「未读」。
 *
 * `myLastSeq <= 0`（没有自己发的消息 / 还是没落库的乐观消息）一律按「未读」处理——
 * 调用方本就不该渲染它，这里只是兜底，避免 0 >= 0 变成「已读」。
 */
export function readState(input: {
  myLastSeq: number
  peerLastReadSeq: number | null
}): ReadState {
  if (!Number.isFinite(input.myLastSeq) || input.myLastSeq <= 0) return '未读'
  const peer = input.peerLastReadSeq ?? 0
  return peer >= input.myLastSeq ? '已读' : '未读'
}

/**
 * 群聊回执：成员里（排除自己）已读到 `seq` 及之后的人数。
 *
 * 一次算完一屏里所有「我发的消息」，不要为每条消息各请求一次成员接口。
 */
export function groupReadCount(input: {
  seq: number
  members: readonly ReadMember[]
  selfId: string
}): number {
  if (!Number.isFinite(input.seq) || input.seq <= 0) return 0
  let count = 0
  for (const member of input.members) {
    if (member.id === input.selfId) continue
    if (member.lastReadSeq >= input.seq) count += 1
  }
  return count
}

/** 群回执的展示文案：0 人时说「未读」，避免出现「0 人已读」这种别扭的说法 */
export function groupReadLabel(count: number): string {
  return count > 0 ? `${count} 人已读` : '未读'
}

/** 多端已读同步需要的最小会话形状：只动已读位置、未读数与 @ 标记 */
export interface SelfReadConversation {
  lastSeq: number
  lastReadSeq: number
  unread: number
  hasMention: boolean
}

/**
 * 处理「自己」的 `read` 事件：同账号在另一台设备读了消息时推进本设备的已读位置。
 *
 * 只前进不回退（多端事件可能乱序到达）；未读数按 `lastSeq - lastReadSeq` 重算，
 * 读空了就顺手清掉 @ 提醒。返回新对象，store 直接替换/写回即可。
 *
 * 调用方**不要**因为这条事件再发一次 `POST /read`：那会把同一条已读事件
 * 在设备之间来回放大（A 端收到 B 端的已读 → 又发一次 → B 端又收到……）。
 */
export function applySelfRead<T extends SelfReadConversation>(input: {
  conversation: T
  lastReadSeq: number
}): T {
  const { conversation } = input
  const nextReadSeq = Math.max(conversation.lastReadSeq, input.lastReadSeq)
  const unread = Math.max(0, conversation.lastSeq - nextReadSeq)
  return {
    ...conversation,
    lastReadSeq: nextReadSeq,
    unread,
    hasMention: unread === 0 ? false : conversation.hasMention
  }
}
