/**
 * 群公告的纯函数与类型（可单测，不依赖 Vue / 浏览器）。
 *
 * 对应服务端公告历史接口：列表项带个人已读标记 `read`，当前置顶公告单独返回
 * `current`，作者姓名由群成员列表映射，取不到时统一显示「群管理员」。
 */

export type AnnouncementStatus = 'scheduled' | 'published' | 'canceled'

/** 公告列表项，与 `GET /api/conversations/:id/announcements` 的行一致（日期已序列化为 ISO 串） */
export interface GroupAnnouncement {
  id: string
  conversationId: string
  authorId: string
  content: string
  status: AnnouncementStatus
  publishAt: string | null
  publishedAt: string | null
  pinned: boolean
  createdAt: string
  updatedAt: string
  read: boolean
}

/** 当前置顶的已发布公告摘要（列表接口的 `current` 字段） */
export interface AnnouncementCurrentState {
  id: string
  content: string
  publishedAt: string | null
  read: boolean
}

/** 公告已读统计，与 `GET /api/conversations/:id/announcements/:announcementId/reads` 一致 */
export interface AnnouncementReadStats {
  readCount: number
  totalMembers: number
  readUserIds: string[]
  unreadUserIds: string[]
}

/** 发布公告的快捷模板：正文 10–60 字，选择后仍可继续编辑 */
export const ANNOUNCEMENT_TEMPLATES: ReadonlyArray<{
  id: string
  label: string
  content: string
}> = [
  {
    id: 'meeting',
    label: '会议通知',
    content: '【会议通知】定于今天下午 15:00 召开例会，请各位准时参加。'
  },
  {
    id: 'duty',
    label: '值班安排',
    content: '【值班安排】本周值班表已更新，请值班同事按时到岗并做好交接记录。'
  },
  {
    id: 'holiday',
    label: '节假日提醒',
    content: '【节假日提醒】假期将至，请离开前关闭电源门窗，注意出行安全。'
  },
  {
    id: 'policy',
    label: '制度更新',
    content: '【制度更新】最新管理制度已发布，请全体成员及时查阅并遵照执行。'
  }
]

/** 公告状态的中文文案 */
export function announcementStatusLabel(status: AnnouncementStatus): string {
  switch (status) {
    case 'scheduled':
      return '定时发布中'
    case 'canceled':
      return '已取消'
    case 'published':
    default:
      return '已发布'
  }
}

/** 当前用户能否管理群公告（创建/编辑/取消/查看已读名单）：仅群主与管理员 */
export function canManageAnnouncements(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin'
}

/**
 * `datetime-local` 表单值（本地时间）转 ISO 串。
 * 空串或非法日期返回 null，调用方可据此按「立即发布」或校验失败处理。
 */
export function localInputToIso(value: string): string | null {
  const text = value.trim()
  if (text === '') return null
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString()
}

/** ISO 时间串转本地 `datetime-local` 值（`YYYY-MM-DDTHH:mm`，补零）；空/无效返回空串 */
export function isoToLocalInput(iso: string | null | undefined): string {
  if (iso === null || iso === undefined) return ''
  const text = iso.trim()
  if (text === '') return ''
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) return ''

  const pad = (value: number): string => String(value).padStart(2, '0')
  const year = String(date.getFullYear()).padStart(4, '0')
  return `${year}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * 公告作者显示名：在群成员列表里按 id 匹配姓名；
 * 成员尚未加载、已退群或姓名为空时回退为「群管理员」。
 */
export function announcementAuthorLabel(
  authorId: string,
  members: ReadonlyArray<{ id: string; name: string }>
): string {
  const member = members.find((item) => item.id === authorId)
  if (member !== undefined && member.name.trim() !== '') return member.name
  return '群管理员'
}
