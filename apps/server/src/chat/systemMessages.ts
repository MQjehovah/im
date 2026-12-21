import { randomUUID } from 'node:crypto'
import type { MessageRow, Repos } from '../repos/types.ts'

/**
 * 系统消息（群成员变更记录）。
 *
 * 与普通消息共用 `Message` 表与同一套 `seq` 分配：客户端按 seq 做缺口检测，
 * 系统消息如果插在序列之外（例如 seq = 0 或时间戳排序），前端会把历史判成「缺页」。
 * 因此这里**不走 `sendMessage`**（那会校验成员、推进发送者已读、解析 @、触发限流），
 * 直接调 `MessageRepo.append` 取号落库，再按需推进发送者的已读位置。
 *
 * `senderId` 记的是**触发这次操作的人**（建群者 / 拉人者 / 踢人者 / 退群者），
 * 好处是不需要额外造一行「系统用户」、外键永远有效、审计也能顺着 senderId 回溯；
 * 前端对 `type === 'system'` 的消息不渲染头像与气泡，所以这个 senderId 只用于数据追溯。
 */

/** 系统消息的类型标记；客户端的发送类型白名单不包含它，用户无法伪造 */
export const SYSTEM_MESSAGE_TYPE = 'system'

/** 名字列表内联展示的人数上限：超过就用「等 N 人」收尾 */
export const MEMBER_NAMES_INLINE_LIMIT = 3

/** 名字缺失时的兜底：宁可显示「有人」，也不要渲染出「 创建了群聊」 */
function nameOr(value: string): string {
  const name = value.trim()
  return name === '' ? '有人' : name
}

/**
 * 把一组姓名渲染成一句话里的成员列表。
 * - 1–3 人：`张三、李四`
 * - 超过 3 人：`张三、李四、王五 等 8 人`（N 是**总人数**，不是剩余人数）
 */
export function formatMemberNames(names: readonly string[]): string {
  const clean = names.map((name) => name.trim()).filter((name) => name !== '')
  if (clean.length === 0) return ''
  if (clean.length <= MEMBER_NAMES_INLINE_LIMIT) return clean.join('、')
  return `${clean.slice(0, MEMBER_NAMES_INLINE_LIMIT).join('、')} 等 ${clean.length} 人`
}

/** `张三 创建了群聊` */
export function createdGroupText(actorName: string): string {
  return `${nameOr(actorName)} 创建了群聊`
}

/** `张三 邀请 李四、王五 加入了群聊`；人多了是 `张三 邀请 李四、王五、赵六 等 5 人 加入了群聊` */
export function addedMembersText(actorName: string, names: readonly string[]): string {
  const who = formatMemberNames(names)
  if (who === '') return ''
  return `${nameOr(actorName)} 邀请 ${who} 加入了群聊`
}

/** `张三 将 李四 移出了群聊` */
export function removedMemberText(actorName: string, targetName: string): string {
  return `${nameOr(actorName)} 将 ${nameOr(targetName)} 移出了群聊`
}

/** `李四 退出了群聊` */
export function leftGroupText(name: string): string {
  return `${nameOr(name)} 退出了群聊`
}

/** `群名已改为「新名字」` */
export function renamedGroupText(name: string): string {
  return `群名已改为「${name.trim()}」`
}

/** `张三 将群主转让给了 李四` */
export function transferredOwnerText(fromName: string, toName: string): string {
  return `${nameOr(fromName)} 将群主转让给了 ${nameOr(toName)}`
}

/**
 * 系统消息写入语句。
 *
 * 允许注入 `senderId` 是因为它必须是一个真实存在的用户；
 * `text` 由上面的文案函数生成，不接受客户端输入。
 */
export interface AppendSystemMessageInput {
  conversationId: string
  /** 触发操作的人；只用于数据追溯，前端不展示其头像 */
  senderId: string
  senderName: string
  text: string
}

/** 系统消息的对外形状：与 `MessageWithAttachment` 一致，附件固定为 null */
export interface SystemMessage extends MessageRow {
  attachment: null
  sender: { id: string; name: string }
}

/** 与 pino 的 warn 同形；写入失败只记日志，不影响触发它的主操作 */
export type SystemMessageLog = (detail: Record<string, unknown>, message: string) => void

/** 依赖：只需要消息与会话仓储（推进发送者已读） */
export type SystemMessageDeps = Pick<Repos, 'messages' | 'conversations'>

/**
 * 写一条系统消息并推进触发者的已读位置。
 *
 * 失败返回 null 而不抛错：调用点都是「成员变更已经成功」之后，
 * 为了一条记录把整个操作改成 500 会让客户端重试（可能重复拉人/踢人）——
 * 记日志、让下次历史补拉兜底更安全。
 */
export async function appendSystemMessage(
  deps: SystemMessageDeps,
  input: AppendSystemMessageInput,
  log?: SystemMessageLog
): Promise<SystemMessage | null> {
  try {
    const { message } = await deps.messages.append({
      conversationId: input.conversationId,
      senderId: input.senderId,
      // 系统消息不是客户端发起的，没有重试语义；随机幂等键只为满足唯一约束
      clientMsgId: `sys:${randomUUID()}`,
      type: SYSTEM_MESSAGE_TYPE,
      content: { text: input.text }
    })

    // 谁触发的操作，谁的未读数就不该因为这条记录 +1。
    // 退群时触发者已不是成员，仓储的 markRead 会落空（只前进、不报错）。
    await deps.conversations.markRead(input.conversationId, input.senderId, message.seq)

    return {
      ...message,
      attachment: null,
      sender: { id: input.senderId, name: input.senderName }
    }
  } catch (error) {
    log?.({ err: error, conversationId: input.conversationId }, '系统消息写入失败')
    return null
  }
}
