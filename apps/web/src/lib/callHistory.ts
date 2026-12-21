/**
 * 通话记录相关的纯函数（不依赖 Vue/Pinia，可直接单测）。
 */

export type CallHistoryFilter = 'all' | 'missed'

export interface CallHistoryItem {
  id: string
  kind: 'direct' | 'meeting'
  mode: 'voice' | 'video'
  status: string
  title: string
  conversationId: string | null
  direction: 'outgoing' | 'incoming' | null
  peer: { id: string; name: string; dept: string } | null
  creatorId: string
  creatorName: string
  calleeId: string | null
  calleeName: string | null
  createdAt: string
  acceptedAt: string | null
  endedAt: string | null
  durationSeconds: number | null
  missed: boolean
  unseenMissed: boolean
}

/** 把秒数格式化为 mm:ss / h:mm:ss；null 或非法值返回空串 */
export function formatCallDurationSeconds(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return ''
  const total = Math.max(0, Math.round(seconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const pad = (value: number): string => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${pad(minutes)}:${pad(secs)}`
}

/** 列表标题：单聊显示对方姓名，缺失时「未知用户」；会议显示主题，空时「会议」 */
export function callHistoryTitle(item: CallHistoryItem): string {
  if (item.kind === 'meeting') {
    const title = item.title.trim()
    return title === '' ? '会议' : title
  }
  const name = item.peer?.name.trim() ?? ''
  return name === '' ? '未知用户' : name
}

/** 列表副标题状态文案（按当前用户视角） */
export function callHistoryStatusText(item: CallHistoryItem, _selfId: string): string {
  if (item.kind === 'meeting') {
    if (item.status === 'active') return '会议进行中'
    if (item.status === 'cancelled') return '会议已取消'
    if (item.durationSeconds !== null) {
      const duration = formatCallDurationSeconds(item.durationSeconds)
      if (duration !== '') return `会议时长 ${duration}`
    }
    return '会议已结束'
  }

  if (item.missed) return '未接来电'
  if (item.status === 'cancelled') return item.direction === 'outgoing' ? '已取消' : '未接来电'
  if (item.status === 'rejected') {
    return item.direction === 'outgoing' ? '对方已拒绝' : '已拒绝'
  }
  if (item.status === 'active') return '通话中'
  if (item.status === 'ringing') return '呼叫中'
  if (item.durationSeconds !== null) {
    const duration = formatCallDurationSeconds(item.durationSeconds)
    if (duration !== '') return `通话时长 ${duration}`
  }
  return '已结束'
}

export function isMissedItem(item: CallHistoryItem): boolean {
  return item.missed
}

export function callHistoryModeLabel(mode: 'voice' | 'video'): string {
  return mode === 'voice' ? '语音' : '视频'
}
