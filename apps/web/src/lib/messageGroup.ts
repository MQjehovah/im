/**
 * 消息气泡分组的纯函数。
 * 聊天气泡按「连续同一发送者」合并成一组：同一组内只显示一次头像/昵称，视觉上不会每条都重复。
 * 不依赖 Vue/Pinia，方便直接单测。
 */

import type { MessageContent } from './content.ts'

/** 乐观发送中的本地状态：服务端返回的行没有这两个字段 */
export type MessageStatus = 'sent' | 'pending' | 'failed'

/** 附件种类；`voice` 留到语音消息那一步，前端先占位 */
export type AttachmentKind = 'image' | 'file' | 'voice'

/**
 * 消息上的附件元数据，与服务端 `AttachmentRow` 的公开字段一致。
 * 内容本身不在消息里：渲染时按 `id` 去 `/api/attachments/:id` 取（同源带 cookie）。
 */
export interface MessageAttachmentInfo {
  id: string
  kind: AttachmentKind
  /** 原始文件名（图片压缩后是 .jpg），下载时的建议文件名 */
  name: string
  /** 字节数 */
  size: number
  mime: string
  width: number | null
  height: number | null
  duration: number | null
}

/**
 * 一条消息：字段与 `/api/conversations/:id/messages` 返回的行一致；
 * `clientMsgId` / `status` / `localUrl` 由前端乐观插入时补齐。
 */
/** 消息表情回应聚合：emoji + 回应者 userIds */
export interface MessageReaction {
  emoji: string
  userIds: string[]
}

export interface Message {
  id: string
  seq: number
  senderId: string
  /** 发送者姓名：服务端随消息返回；群聊气泡靠它显示「谁说的」 */
  sender?: { id: string; name: string }
  type: string
  content: MessageContent
  createdAt: string
  /**
   * 最近一次编辑时间（ISO 串）；`null` / 缺省表示未编辑过。
   * 编辑只改正文（与 mentions），不改变 seq、发送时间与排序位置。
   */
  editedAt?: string | null
  /**
   * 撤回时间（ISO 串）；`null` 表示正常消息。
   * 服务端撤回不删行、不改 `seq`，只是把正文清空并打上这个时间戳，
   * 界面据此渲染「已撤回」占位而不是原文。
   */
  revokedAt: string | null
  /** 表情回应聚合（无回应/撤回消息为 []） */
  reactions?: MessageReaction[]
  /** 图片/文件/语音消息的附件；纯文本消息服务端给 null，撤回后这个字段直接不下发 */
  attachment?: MessageAttachmentInfo | null
  /** 发送方的幂等键：用来把乐观消息替换成服务端返回的那条 */
  clientMsgId?: string
  status?: MessageStatus
  /**
   * 乐观消息的本地预览地址（`URL.createObjectURL` 出来的 blob:）：
   * 附件还没上传完、没有 id 时先让气泡里有图可看，发送成功后释放。
   */
  localUrl?: string
}

/** 一组连续同发送者的消息 */
export interface MessageGroup {
  senderId: string
  items: Message[]
}

/**
 * 组内消息允许的最大间隔。
 * 超过 5 分钟就另起一组、重新显示头像与时间：连发时不该每条都带时间，
 * 但隔了很久再说话，没有时间戳就分不清是新话题还是上一轮的补充。
 */
export const GROUP_GAP_MS = 5 * 60 * 1000

/** 本地日历日（不是 UTC 日）：跨零点必须断开，否则「昨天 23:59」会被并进「今天 00:01」那组 */
function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

/**
 * `next` 能否并入 `prev` 所在的组：同发送者 + 同一天 + 间隔不超过 5 分钟。
 * 时间不可解析时退化成只按发送者判断（不因为脏数据把每条都拆开）。
 */
export function continuesGroup(prev: Message, next: Message): boolean {
  if (prev.senderId !== next.senderId) return false
  const before = new Date(prev.createdAt)
  const after = new Date(next.createdAt)
  if (Number.isNaN(before.getTime()) || Number.isNaN(after.getTime())) return true
  if (!isSameLocalDay(before, after)) return false
  return after.getTime() - before.getTime() <= GROUP_GAP_MS
}

/**
 * 把升序消息按「连续同发送者 + 间隔不超过 5 分钟 + 同一天」合并。
 * 只按数组顺序切分，不重排、不修改入参——顺序由服务端 `seq` 升序保证（本地乐观消息追加在末尾）。
 */
export function groupMessages(messages: readonly Message[]): MessageGroup[] {
  const groups: MessageGroup[] = []
  for (const message of messages) {
    const last = groups[groups.length - 1]
    const previous = last?.items[last.items.length - 1]
    if (last !== undefined && previous !== undefined && continuesGroup(previous, message)) {
      last.items.push(message)
      continue
    }
    groups.push({ senderId: message.senderId, items: [message] })
  }
  return groups
}

/** 是否还没被服务端确认（乐观插入后等待响应 / 已失败可重试） */
function isUnconfirmed(message: Message): boolean {
  return message.status === 'pending' || message.status === 'failed'
}

/**
 * 稳定排序：已确认的消息按 `seq` 升序；`pending` / `failed` 没有服务端 seq，统一排到末尾
 * （它们就是刚发出的最新消息）。同 seq 或同一状态内的相对顺序保持不变。
 */
export function sortMessages(messages: readonly Message[]): Message[] {
  const confirmed: Message[] = []
  const unconfirmed: Message[] = []
  for (const message of messages) {
    if (isUnconfirmed(message)) unconfirmed.push(message)
    else confirmed.push(message)
  }
  // Array.prototype.sort 自 ES2019 起保证稳定
  confirmed.sort((a, b) => a.seq - b.seq)
  return [...confirmed, ...unconfirmed]
}

/**
 * 把服务端返回的一页历史与本地状态合并成一屏消息。
 *
 * 为什么不能直接用历史覆盖：既可能「历史比本地旧」（打开会话的 GET 与刚发出的 POST 交叉，
 * POST 的那条不在历史里），也可能「本地比历史旧」（已经往前翻过几页，这次只拿到最新一页）。
 * 两种方向都不能丢，所以按 id 求并集：
 * - 同一 id 以历史（服务端返回）为准；
 * - 历史里没有的本地消息全部保留：`pending` / `failed` 待重试，`sent` 是已经落库的旧页。
 * 合并后按 seq 稳定排序，乐观消息仍在末尾。
 */
export function mergeMessages(history: readonly Message[], local: readonly Message[]): Message[] {
  const byId = new Map<string, Message>()
  // 先放历史：同 id 的本地副本会被覆盖成服务端版本
  for (const message of history) byId.set(message.id, message)
  for (const message of local) {
    if (!byId.has(message.id)) byId.set(message.id, message)
  }

  return sortMessages([...byId.values()])
}

