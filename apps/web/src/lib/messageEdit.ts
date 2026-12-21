/**
 * 消息编辑的前端纯函数（不依赖 Vue/Pinia，可直接单测）。
 *
 * 判定口径与服务端保持一致：仅本人发送、`type === 'text'`、未撤回、已落库
 * （`status` 缺省或 `'sent'`）且距发送时间不超过 5 分钟的消息可编辑。
 */

/** 可编辑时间窗口：5 分钟，与服务端 `EDIT_WINDOW_MS` 保持一致 */
export const EDIT_WINDOW_MS = 5 * 60 * 1000

/** 判定可编辑所需的字段（与消息行结构对齐，避免纯函数依赖具体类型） */
export interface EditableMessageInput {
  senderId: string
  selfId: string
  type: string
  createdAt: string
  revokedAt?: string | null
  status?: 'sending' | 'sent' | 'failed'
  now: number | Date
}

/** 是否已被撤回：`null` / `undefined` / 空串都视为未撤回 */
function isRevoked(revokedAt: string | null | undefined): boolean {
  return revokedAt !== undefined && revokedAt !== null && revokedAt !== ''
}

/**
 * 判断一条消息当前是否可进入编辑态。
 *
 * 只判断 `now - createdAt <= EDIT_WINDOW_MS`，不拒绝「未来时间」：
 * 客户端与服务端存在时钟偏差时，createdAt 略微超前仍应允许编辑。
 * 时间无法解析时一律判为不可编辑，避免 NaN 比较悄悄放行。
 */
export function canEditMessage(input: EditableMessageInput): boolean {
  if (input.selfId === '' || input.senderId !== input.selfId) return false
  if (input.type !== 'text') return false
  if (isRevoked(input.revokedAt)) return false
  if (input.status !== undefined && input.status !== 'sent') return false

  const created = Date.parse(input.createdAt)
  const now = input.now instanceof Date ? input.now.getTime() : input.now
  if (!Number.isFinite(created) || !Number.isFinite(now)) return false
  return now - created <= EDIT_WINDOW_MS
}

/**
 * 消息时间旁的「已编辑」标签文案：未编辑或已撤回时返回 `null`（不显示）。
 * 已撤回的消息即使曾经编辑过也不再露出标签。
 */
export function editedLabel(
  editedAt: string | null | undefined,
  revokedAt?: string | null
): '已编辑' | null {
  if (isRevoked(revokedAt)) return null
  if (editedAt === undefined || editedAt === null || editedAt.trim() === '') return null
  return '已编辑'
}
