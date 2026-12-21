import { randomUUID } from 'node:crypto'
import { recordAudit, type AuditLogger } from '../audit.ts'
import { MAX_TEXT_LENGTH, validateCard, type MessageCard } from '../chat/messages.ts'
import type { MessageWithAttachment } from '../chat/messages.ts'
import type { BotRow, Repos } from '../repos/types.ts'

/**
 * 入站消息落库与投递。
 *
 * 与用户发消息走**同一条链路**：`messages.append` 取号写库 → 推进机器人自己的已读位置 →
 * 通过 `publishToMembers` 广播给会话成员。前端因此零改动，收到的事件与普通消息完全一致。
 *
 * 权限边界只有一条：**机器人必须是目标会话成员**。业务系统不能借 App Key、
 * agent 平台也不能借回调令牌往机器人不在的会话里推消息——这是泄漏时的最后一道隔离。
 */

/** 入站接口的业务错误：带 HTTP 状态码，由路由统一映射成 JSON */
export class InboundError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'InboundError'
    this.status = status
  }
}

/** 目标：会话 id 与用户 id 列表二选一 */
export interface InboundTarget {
  conversationId?: string
  userIds?: string[]
}

/**
 * 入站消息的鉴权主体。
 * - `app`：业务系统用 App Key 推送，审计 actorId 是应用 id；
 * - `callback`：agent 平台用一次性回调令牌回复，审计 actorId 是机器人 userId。
 */
export interface InboundActor {
  id: string
  /** 卡片来源名；未提供时用机器人名称 */
  name?: string
  source: 'app' | 'callback'
}

export interface DeliverInboundInput {
  actor: InboundActor
  target: InboundTarget
  /** 机器人身份：优先按 User.id 解析，兼容传 Bot.id */
  senderBotId: string
  type: 'card' | 'text'
  /** type=card 时的原始卡片（投递前统一过 validateCard） */
  card?: unknown
  /** type=text 时的正文 */
  text?: string
  /** 请求来源 IP，只写审计 */
  ip: string
}

export interface InboundDeps {
  repos: Repos
  audit?: AuditLogger
  /** 消息落库后的广播出口；未注入时只落库（测试/未配置 Redis 的场景） */
  publish?: (conversationId: string, message: MessageWithAttachment) => Promise<void>
  /** 广播失败回调；默认静默，路由接日志 */
  onError?: (error: unknown) => void
}

/** userIds 单次投递上限：防止一条请求扇出几百个单聊 */
export const INBOUND_MAX_USER_TARGETS = 100

/** 校验 target 形状：两者都给或都不给都算错 */
export function normalizeTarget(target: InboundTarget): {
  conversationId?: string
  userIds?: string[]
} {
  const conversationId =
    typeof target.conversationId === 'string' && target.conversationId !== ''
      ? target.conversationId
      : undefined
  const userIds =
    Array.isArray(target.userIds) && target.userIds.length > 0
      ? [...new Set(target.userIds)]
      : undefined

  if (conversationId !== undefined && userIds !== undefined) {
    throw new InboundError('target 只能是 conversationId 或 userIds 其一', 400)
  }
  if (conversationId === undefined && userIds === undefined) {
    throw new InboundError('target 必须提供 conversationId 或 userIds', 400)
  }
  if (userIds !== undefined) {
    if (userIds.some((id) => typeof id !== 'string' || id === '')) {
      throw new InboundError('userIds 必须是非空字符串数组', 400)
    }
    if (userIds.length > INBOUND_MAX_USER_TARGETS) {
      throw new InboundError(`userIds 一次最多 ${INBOUND_MAX_USER_TARGETS} 个`, 400)
    }
  }
  return {
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(userIds === undefined ? {} : { userIds })
  }
}

/** 解析机器人身份：按 userId 找，找不到再按 Bot.id 找（管理接口返回的是 Bot.id） */
async function resolveBot(repos: Repos, senderBotId: string): Promise<BotRow> {
  if (typeof senderBotId !== 'string' || senderBotId === '') {
    throw new InboundError('senderBotId 不能为空', 400)
  }
  const bot =
    (await repos.bots.findByUserId(senderBotId)) ?? (await repos.bots.findById(senderBotId))
  if (bot === null) {
    throw new InboundError('senderBotId 不是机器人', 400)
  }
  if (!bot.enabled) {
    throw new InboundError('机器人已停用', 400)
  }
  return bot
}

/** 组装并校验卡片：来源名由服务端写入，业务系统传的 source 会被覆盖 */
function buildCard(sourceName: string, card: unknown): MessageCard {
  const merged =
    typeof card === 'object' && card !== null && !Array.isArray(card)
      ? { ...(card as Record<string, unknown>), source: sourceName }
      : { source: sourceName }
  const validated = validateCard(merged)
  if (!validated.ok) {
    throw new InboundError(`卡片格式有误：${validated.reason}`, 400)
  }
  return validated.card
}

/** 校验正文：入站文本必须非空且不超过与用户端一致的上限 */
function buildText(text: unknown): string {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new InboundError('text 不能为空', 400)
  }
  if (text.length > MAX_TEXT_LENGTH) {
    throw new InboundError(`text 不能超过 ${MAX_TEXT_LENGTH} 字`, 400)
  }
  return text
}

/** 解析目标会话；userIds 会对每个用户取或建单聊（幂等复用已有会话） */
async function resolveConversations(
  repos: Repos,
  bot: BotRow,
  target: InboundTarget
): Promise<string[]> {
  const normalized = normalizeTarget(target)

  if (normalized.conversationId !== undefined) {
    // 不存在与非成员统一 400：机器人只能往自己所在的会话推消息
    if (!(await repos.conversations.isMember(normalized.conversationId, bot.userId))) {
      throw new InboundError('机器人不在目标会话中', 400)
    }
    return [normalized.conversationId]
  }

  const userIds = (normalized.userIds ?? []).filter((id) => id !== bot.userId)
  if (userIds.length === 0) {
    throw new InboundError('userIds 不能为空', 400)
  }
  const users = await repos.users.findByIds(userIds)
  const missing = userIds.filter((id) => !users.has(id))
  if (missing.length > 0) {
    throw new InboundError(`用户不存在：${missing[0]}`, 400)
  }

  // 逐个 createDirect：仓储内部按 directKey 幂等，第二次调用不会重复建会话
  const conversationIds: string[] = []
  for (const userId of userIds) {
    const conversation = await repos.conversations.createDirect(bot.userId, userId)
    conversationIds.push(conversation.id)
  }
  return conversationIds
}

/**
 * 投递一条入站消息。
 * 返回落库的 messageId 列表（一个请求可能扇出多个单聊）。
 */
export async function deliverInboundMessage(
  deps: InboundDeps,
  input: DeliverInboundInput
): Promise<{ messageIds: string[] }> {
  const { repos } = deps
  const bot = await resolveBot(repos, input.senderBotId)
  // 回调令牌分支没有 App 行：卡片来源与审计主体都落在机器人自己身上
  const sourceName = input.actor.name ?? bot.name

  let card: MessageCard | undefined
  let text = ''
  if (input.type === 'card') {
    card = buildCard(sourceName, input.card)
  } else {
    text = buildText(input.text)
  }

  const conversationIds = await resolveConversations(repos, bot, input.target)
  const messageIds: string[] = []

  for (const conversationId of conversationIds) {
    const content: { text: string; card?: MessageCard } = { text }
    if (card !== undefined) content.card = card

    const { message } = await repos.messages.append({
      conversationId,
      senderId: bot.userId,
      clientMsgId: randomUUID(),
      type: input.type,
      content
    })

    // 与用户发消息一致：机器人自己发的消息不算自己的未读
    await repos.conversations.markRead(conversationId, bot.userId, message.seq)
    await repos.conversations.clearMarkedAt(conversationId)

    const view: MessageWithAttachment = {
      ...message,
      attachment: null,
      sender: { id: bot.userId, name: bot.name }
    }

    // 广播失败不影响已落库的消息：客户端重连后仍会拉到
    if (deps.publish !== undefined) {
      try {
        await deps.publish(conversationId, view)
      } catch (error) {
        deps.onError?.(error)
      }
    }

    // 审计只记定位信息，绝不含正文 / 卡片内容
    await recordAudit(
      deps.audit,
      {
        actorId: input.actor.id,
        action: 'inbound.message',
        targetType: 'conversation',
        targetId: conversationId,
        detail: {
          authSource: input.actor.source,
          actorId: input.actor.id,
          conversationId,
          messageId: message.id
        },
        ip: input.ip
      },
      deps.onError
    )

    messageIds.push(message.id)
  }

  return { messageIds }
}
