import { z } from 'zod'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { requireSession } from '../auth/session.ts'
import { sendRateLimited, type RateLimit } from '../lib/ratelimit.ts'
import type { ReactionSummary, Repos } from '../repos/types.ts'
import {
  clickCardAction,
  type CardActionDeps
} from './cardActions.ts'
import { listConversations, openDirect, updateConversationPrefs } from './conversations.ts'
import { readDraft, writeDraft } from './drafts.ts'
import { ChatError } from './errors.ts'
import { exportConversation } from './export.ts'
import { addFavorite, listFavorites, removeFavorite } from './favorites.ts'
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  assertMember,
  editMessage,
  listMessages,
  markRead,
  recallMessage,
  sendMessage,
  type MessageWithAttachment
} from './messages.ts'
import {
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  searchMessages
} from './search.ts'
import { REACTION_RATE_LIMIT, toggleMessageReaction } from './reactions.ts'

/** 单聊请求体：userId 必须是非空字符串（缺省 / 非字符串一律 400） */
const directBodySchema = z.object({ userId: z.string().min(1) })

/**
 * 发消息请求体：这里只校验「类型」。
 * 空 clientMsgId / 空文本 / 缺 attachmentId 交给业务层判断——业务层先校验成员关系，
 * 非成员即使发空文本也必须拿到 404，不能让请求体校验抢在越权判断之前返回 400。
 * 类型校验本身也安排在路由的成员校验之后执行（见各 POST 路由的顺序）。
 */
const sendBodySchema = z.object({
  clientMsgId: z.string(),
  // 未知 type 在这里就拒掉（400）；业务层还有一层运行时守卫，防止非 HTTP 调用绕过
  type: z.enum(['text', 'image', 'file', 'voice', 'card']).optional(),
  text: z.string().optional(),
  attachmentId: z.string().optional(),
  /** 转发附件消息：原消息上的附件 id；服务端鉴权后复制一条新附件行（与 attachmentId 互斥） */
  forwardAttachmentId: z.string().optional(),
  /** @ 目标：只做形状校验，成员过滤与日志在业务层完成（静默剔除，不报错） */
  mentions: z.array(z.string()).optional(),
  /** 引用：目标是否属于本会话、preview 截断都由业务层校准，非法就直接剔除 */
  replyTo: z
    .object({
      messageId: z.string(),
      seq: z.number().int().optional(),
      senderName: z.string().optional(),
      preview: z.string().optional()
    })
    .optional(),
  /** 转发来源快照；不保存原消息 id，避免被转发方借它跳到原消息 */
  forwardFrom: z
    .object({ conversationName: z.string(), senderName: z.string() })
    .optional(),
  /** 卡片内容：具体上限（标题/字段/动作）在业务层逐项校验并给出中文原因 */
  card: z.unknown().optional()
})

/** 已读请求体：seq 必须是整数；负数交给业务层夹到 0 */
const readBodySchema = z.object({ seq: z.number().int() })

/**
 * 会话偏好请求体：三个字段都可选（部分更新），幂等。
 * `muted` 只接受约定的四档；未知值直接 400，避免把「静音多久」悄悄解释错。
 */
const prefsBodySchema = z
  .object({
    pinned: z.boolean().optional(),
    muted: z.enum(['off', '1h', '8h', 'forever']).optional(),
    markUnread: z.boolean().optional()
  })
  .refine(
    (body) => body.pinned !== undefined || body.muted !== undefined || body.markUnread !== undefined,
    { message: '至少需要一个字段' }
  )

/**
 * 草稿请求体：只校验「是不是字符串」。
 * 空串与 4000 字上限交给业务层判断——非成员即使传畸形 body 也必须先拿到 404。
 */
const draftBodySchema = z.object({ text: z.string() })

/** 收藏请求体：messageId 必填，note 交给业务层校验长度（超长给出中文原因） */
const favoriteBodySchema = z.object({
  messageId: z.string(),
  note: z.string().optional()
})

/**
 * 导出请求体：只校验「是不是字符串数组」。
 * 条数上限与「非成员一律 404」的先后顺序留给业务层（先判成员再校验条数）。
 */
const exportBodySchema = z.object({ messageIds: z.array(z.string()) })

/** 表情回应请求体：op 只认 add/remove，emoji 的格式/长度由业务层统一校验 */
const reactionBodySchema = z.object({
  emoji: z.string(),
  op: z.enum(['add', 'remove'])
})

/**
 * 解析正整数查询参数。
 *
 * 只接受纯十进制数字串（`/^\d+$/`）：`1e3`、`0x10`、`+4`、`1.5`、`abc` 一律视为「未提供」。
 * 不能直接用 `Number()` 判断——它会把 `1e3` 当 1000、`0x10` 当 16，游标语义就被悄悄改写了。
 * 也绝不能把 `NaN` 透传给仓储：真实 Prisma 会因类型校验直接抛错，接口从「参数写错」变成 500。
 */
function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined
  return parsed
}

/**
 * 解析非负整数查询参数（允许 0）。
 * 与 parsePositiveInt 同一口径：只接受纯十进制数字串，非法一律视为「未提供」。
 */
function parseNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0) return undefined
  return parsed
}

/**
 * 解析时间查询参数：缺失返回 undefined；非字符串、空串或无法解析一律 400「时间参数有误」。
 */
function parseDateQuery(value: unknown): Date | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ChatError('时间参数有误', 400)
  }
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new ChatError('时间参数有误', 400)
  }
  return date
}

/** 会话不存在时的统一响应体：非成员、id 为空串、会话真的不存在都用它，不泄露差异 */
const CONVERSATION_NOT_FOUND = { error: '会话不存在' } as const

/**
 * 统一错误出口（聊天与群聊路由共用）：
 * - `ChatError` 按自带状态码原样回中文文案（404 表示非成员/不存在，不泄露会话是否存在）
 * - 其它异常一律 500，只把细节写进日志：底层错误可能带连接串、SQL 等内容，不能回显
 */
export function sendChatError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown
): FastifyReply {
  if (error instanceof ChatError) {
    return reply.code(error.status).send({ error: error.message })
  }
  request.log.error({ err: error }, '聊天接口处理失败')
  return reply.code(500).send({ error: '服务器内部错误，请稍后重试' })
}

/**
 * 写库成功后的推送通知。
 * 通知失败只告警：消息已经在库里，把 200 改成 500 会让客户端重发（虽然幂等），
 * 但「消息已发出却报错」的体验更糟；实时推送丢一条由重连补拉兜底。
 */
async function notify(request: FastifyRequest, label: string, action: () => void | Promise<void>) {
  try {
    await action()
  } catch (error) {
    request.log.warn({ err: error }, label)
  }
}

/** 实时推送钩子：Task 4 用它们接 WS/Redis；本期缺省为空实现 */
export interface ChatRouteHooks {
  /**
   * 新消息落库成功后调用；幂等重发（duplicate）不会重复触发。
   * `message` 已带 `attachment`（纯文本为 null），实时事件可以直接渲染附件。
   */
  onMessage?: (conversationId: string, message: MessageWithAttachment) => void | Promise<void>
  /** 已读位置写库成功后调用（值可能因「只前进」而未变化） */
  onRead?: (
    conversationId: string,
    userId: string,
    lastReadSeq: number
  ) => void | Promise<void>
  /**
   * 撤回成功后调用。`seq` 不变，客户端据此把对应消息就地替换成「已撤回」占位；
   * 事件体是 `{ type: 'message_revoked', conversationId, messageId, seq }`（见 app.ts）。
   */
  onRevoked?: (
    conversationId: string,
    messageId: string,
    seq: number
  ) => void | Promise<void>
  /** 消息编辑成功后调用；message 为编辑后的完整视图（含 editedAt / attachment / sender / reactions） */
  onMessageUpdated?: (
    conversationId: string,
    message: MessageWithAttachment
  ) => void | Promise<void>
  /** 用户把会话从自己的列表隐藏后调用（只推给该用户自己的其它设备） */
  onConversationHidden?: (conversationId: string, userId: string) => void | Promise<void>
  /** 消息表情回应变更后调用；reactions 为最新聚合 */
  onMessageReactions?: (
    conversationId: string,
    messageId: string,
    reactions: ReactionSummary[]
  ) => void | Promise<void>
}

/** 聊天路由依赖：仓储 + 可选的推送钩子 */
export interface ChatRouteDeps extends ChatRouteHooks {
  repos: Repos
  /** 发消息限流（20 条 / 10 秒 / 用户）；未注入时不限流 */
  rateLimit?: RateLimit
  /**
   * 卡片动作点击所需的去重存储 / 白名单 / 签名密钥；
   * 未注入时按「回调未配置」处理（url 动作仍可返回地址）。
   */
  cardAction?: CardActionDeps
}

/** 发消息限流参数：单用户 10 秒内最多 20 条（正常打字远低于此，防的是脚本与误连点） */
export const SEND_MESSAGE_RATE_LIMIT = { limit: 20, windowMs: 10 * 1000 } as const

/**
 * 注册聊天 HTTP 接口（全部要求登录）：
 * - GET  /api/conversations                       会话列表（含未读与单聊对方）
 * - POST /api/conversations/direct                打开/创建单聊
 * - GET  /api/conversations/:id/messages          拉历史（beforeSeq 向上翻页，afterSeq 从指定位置向后补拉）
 * - POST /api/conversations/:id/messages          发消息（文本 / 图片 / 文件 / 语音 / 卡片，clientMsgId 幂等；
 *                                                 支持 mentions / replyTo / forwardFrom / card 扩展内容）
 * - PATCH /api/messages/:messageId                编辑自己的文本消息（5 分钟内）
 * - POST /api/conversations/:id/messages/:messageId/revoke  撤回（仅本人、5 分钟内）
 * - POST /api/conversations/:id/export            选中消息导出为 Markdown 文档（最多 200 条）
 * - POST /api/conversations/:id/read              标记已读
 * - PATCH /api/conversations/:id/prefs            会话偏好（置顶 / 免打扰 / 标记未读，部分更新）
 * - GET  /api/search/messages                     搜索我有权限看的消息（正文 + 附件文件名）
 * - POST /api/favorites                           收藏一条消息（保存正文与元数据快照）
 * - DELETE /api/favorites/:messageId              取消收藏
 * - GET  /api/favorites                           我的收藏（按收藏时间倒序，游标翻页）
 *
 * 非成员访问任何 `:id` 路由一律 404（不是 403），避免泄露会话是否存在。
 */
export function registerChatRoutes(app: FastifyInstance, deps: ChatRouteDeps): void {
  const auth = requireSession(deps.repos)
  // 未装配卡片回调时给一份「功能关闭」的兜底：url 动作照常返回地址，callback 一律 503
  const cardActionDeps: CardActionDeps = deps.cardAction ?? {
    store: {
      async setIfAbsent(): Promise<boolean> {
        return true
      }
    },
    allowedHosts: [],
    secret: null
  }

  /**
   * 发消息限流 preHandler，必须排在 auth 之后（要用到 userId）。
   * 维度是「用户」而不是「会话」：同一用户在多会话里狂发同样要拦。
   */
  const limitSendMessage = async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> => {
    if (deps.rateLimit === undefined) return
    const user = request.imUser
    // auth 已经拦过未登录；这里只是类型收窄，不重复报错
    if (user === undefined) return

    const result = await deps.rateLimit({ key: `msg:${user.id}`, ...SEND_MESSAGE_RATE_LIMIT })
    if (!result.allowed) {
      await sendRateLimited(reply, result.retryAfterSeconds)
    }
  }

  /** 表情回应限流：按用户 60 次 / 10 秒（Redis 故障时由 rateLimit 降级放行） */
  const limitReaction = async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> => {
    if (deps.rateLimit === undefined) return
    const user = request.imUser
    if (user === undefined) return
    const result = await deps.rateLimit({ key: `reaction:${user.id}`, ...REACTION_RATE_LIMIT })
    if (!result.allowed) {
      await sendRateLimited(reply, result.retryAfterSeconds)
    }
  }

  app.post(
    '/api/messages/:messageId/reactions',
    { preHandler: [auth, limitReaction] },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) {
        return reply.code(401).send({ error: '未登录' })
      }
      const { messageId } = request.params as { messageId: string }
      if (messageId === '') {
        return reply.code(404).send({ error: '消息不存在' })
      }
      const parsed = reactionBodySchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.code(400).send({
          error: '请求体有误：emoji 必须是字符串，op 必须是 add 或 remove'
        })
      }
      try {
        const result = await toggleMessageReaction(deps.repos, {
          messageId,
          userId: user.id,
          emoji: parsed.data.emoji,
          op: parsed.data.op
        })
        try {
          await deps.onMessageReactions?.(result.conversationId, result.messageId, result.reactions)
        } catch (error) {
          request.log.warn({ err: error }, '表情回应事件推送失败')
        }
        return reply.send(result)
      } catch (error) {
        return sendChatError(request, reply, error)
      }
    }
  )

  app.get('/api/conversations', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      // requireSession 已拦过一次，这里只做类型收窄与兜底
      return reply.code(401).send({ error: '未登录' })
    }

    try {
      const conversations = await listConversations(deps.repos, user.id)
      return reply.send({ conversations })
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })

  app.post('/api/conversations/direct', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    const parsed = directBodySchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return reply.code(400).send({ error: '请求体有误：userId 必须是非空字符串' })
    }

    try {
      const conversation = await openDirect(deps.repos, user.id, parsed.data.userId)
      return reply.send({ conversation })
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })

  /**
   * 删除会话（仅从当前用户的列表隐藏）：
   * - 只影响自己，不影响对方/群成员，消息历史全部保留；
   * - 隐藏同时推进已读、清空置顶/标记未读与个人草稿；
   * - 幂等；非成员/不存在统一 404，不泄露资源存在性。
   */
  app.delete('/api/conversations/:id', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    const { id } = request.params as { id: string }
    if (id === '') {
      return reply.code(404).send(CONVERSATION_NOT_FOUND)
    }

    try {
      await assertMember(deps.repos, id, user.id)
      const hidden = await deps.repos.conversations.hideForUser(id, user.id, new Date())
      if (!hidden) {
        return reply.code(404).send(CONVERSATION_NOT_FOUND)
      }
      // 草稿属于个人会话状态：隐藏后一并清理，失败不影响隐藏结果
      await deps.repos.drafts.remove(user.id, id).catch(() => undefined)
      try {
        await deps.onConversationHidden?.(id, user.id)
      } catch (error) {
        request.log.warn({ err: error }, '会话隐藏事件推送失败')
      }
      return reply.send({ ok: true })
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })

  app.get(
    '/api/conversations/:id/messages',
    { preHandler: auth },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) {
        return reply.code(401).send({ error: '未登录' })
      }

      const { id } = request.params as { id: string }
      if (id === '') {
        return reply.code(404).send(CONVERSATION_NOT_FOUND)
      }
      const query = request.query as { beforeSeq?: unknown; afterSeq?: unknown; limit?: unknown }
      // 非法 / 缺失都按未提供处理：beforeSeq 取最近一页，limit 用默认 30 再夹到上限 100。
      // afterSeq 允许 0；与 beforeSeq 同时出现时由 listMessages 按 beforeSeq 优先处理。
      const beforeSeq = parsePositiveInt(query.beforeSeq)
      const afterSeq = parseNonNegativeInt(query.afterSeq)
      const limit = Math.min(parsePositiveInt(query.limit) ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)

      try {
        const messages = await listMessages(deps.repos, {
          conversationId: id,
          userId: user.id,
          beforeSeq,
          afterSeq,
          limit
        })
        return reply.send({ messages })
      } catch (error) {
        return sendChatError(request, reply, error)
      }
    }
  )

  app.post(
    '/api/conversations/:id/messages',
    { preHandler: [auth, limitSendMessage] },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) {
        return reply.code(401).send({ error: '未登录' })
      }

      const { id } = request.params as { id: string }
      if (id === '') {
        return reply.code(404).send(CONVERSATION_NOT_FOUND)
      }

      try {
        // 先判成员再校验请求体：非成员即使发畸形 body 也必须 404，
        // 否则 400 与 404 的差异就能用来探测「这个会话是否存在」
        await assertMember(deps.repos, id, user.id)

        const parsed = sendBodySchema.safeParse(request.body ?? {})
        if (!parsed.success) {
          return reply.code(400).send({
            error:
              '请求体有误：clientMsgId 必须是字符串，type 必须是 text、image、file、voice 或 card'
          })
        }

        const { message, duplicate } = await sendMessage(deps.repos, {
          conversationId: id,
          userId: user.id,
          clientMsgId: parsed.data.clientMsgId,
          // 缺省按 text：老客户端不发 type 也能照常发文字
          type: parsed.data.type ?? 'text',
          // 原文逐字落库（业务层不 trim）：用户主动敲的空格属于内容
          text: parsed.data.text,
          attachmentId: parsed.data.attachmentId,
          forwardAttachmentId: parsed.data.forwardAttachmentId,
          mentions: parsed.data.mentions,
          replyTo: parsed.data.replyTo,
          forwardFrom: parsed.data.forwardFrom,
          card: parsed.data.card,
          log: (detail, message) => request.log.warn(detail, message)
        })

        // 幂等重发没有真正写库，不重复推送，避免对端收到两条一样的消息事件
        if (!duplicate) {
          await notify(request, '消息推送回调失败', () =>
            deps.onMessage?.(id, message)
          )
        }

        return reply.send({ message, duplicate })
      } catch (error) {
        return sendChatError(request, reply, error)
      }
    }
  )

  /**
   * 编辑消息：`PATCH /api/messages/:messageId`，body `{ text, mentions? }`。
   *
   * 路由刻意不提前校验 body 字段：成员、归属、状态、窗口与正文的校验顺序全部在业务层，
   * 避免非成员拿到 400 而借此探测消息是否存在（非成员一律 404）。
   */
  app.patch('/api/messages/:messageId', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    const { messageId } = request.params as { messageId: string }
    if (messageId === '') {
      return reply.code(404).send({ error: '消息不存在' })
    }

    const rawBody = request.body ?? {}
    const body =
      typeof rawBody === 'object' && rawBody !== null && !Array.isArray(rawBody)
        ? (rawBody as { text?: unknown; mentions?: unknown })
        : {}

    try {
      const message = await editMessage(deps.repos, {
        messageId,
        userId: user.id,
        text: body.text,
        mentions: body.mentions
      })
      await notify(request, '编辑消息推送回调失败', () =>
        deps.onMessageUpdated?.(message.conversationId, message)
      )
      return reply.send({ message })
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })

  app.post(
    '/api/conversations/:id/messages/:messageId/revoke',
    { preHandler: auth },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) {
        return reply.code(401).send({ error: '未登录' })
      }

      const { id, messageId } = request.params as { id: string; messageId: string }
      if (id === '' || messageId === '') {
        return reply.code(404).send(CONVERSATION_NOT_FOUND)
      }

      try {
        // 请求没有 body，不需要「先判成员再解析」：业务层第一步就是成员校验，
        // 非成员拿到 404，且不会读到任何消息内容。
        const message = await recallMessage(deps.repos, {
          conversationId: id,
          messageId,
          userId: user.id
        })

        await notify(request, '撤回推送回调失败', () =>
          deps.onRevoked?.(id, message.id, message.seq)
        )

        return reply.send({ ok: true, message })
      } catch (error) {
        return sendChatError(request, reply, error)
      }
    }
  )

  /**
   * 点击卡片动作。
   *
   * - 非成员 / 消息不在该会话 / 已撤回 / 不是卡片 / 没有该动作，一律 404；
   * - `kind='url'` 只回地址，服务端不发请求（客户端自己打开）；
   * - `kind='callback'` 按卡片上的 callbackUrl 回调业务系统（白名单 + 签名 + 5 秒超时）；
   * - 同一人 30 秒内重复点击返回 `{ ok: true, duplicate: true }`，不重复回调。
   *
   * 请求没有 body，业务层第一步就是成员校验，所以不需要「先判成员再解析」。
   */
  app.post(
    '/api/conversations/:id/messages/:messageId/actions/:actionId',
    { preHandler: auth },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) {
        return reply.code(401).send({ error: '未登录' })
      }

      const { id, messageId, actionId } = request.params as {
        id: string
        messageId: string
        actionId: string
      }
      if (id === '' || messageId === '' || actionId === '') {
        return reply.code(404).send(CONVERSATION_NOT_FOUND)
      }

      try {
        const result = await clickCardAction(
          deps.repos,
          cardActionDeps,
          {
            conversationId: id,
            messageId,
            actionId,
            userId: user.id,
            ip: request.ip
          }
        )

        if (!result.ok) {
          return reply.code(result.status).send({ ok: false, error: result.error })
        }
        return reply.send(result)
      } catch (error) {
        return sendChatError(request, reply, error)
      }
    }
  )

  app.post('/api/conversations/:id/read', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    const { id } = request.params as { id: string }
    if (id === '') {
      return reply.code(404).send(CONVERSATION_NOT_FOUND)
    }

    try {
      // 与发消息同理：先判成员，非成员畸形 body 也是 404
      await assertMember(deps.repos, id, user.id)

      const parsed = readBodySchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.code(400).send({ error: '请求体有误：seq 必须是整数' })
      }

      const { lastReadSeq } = await markRead(deps.repos, {
        conversationId: id,
        userId: user.id,
        seq: parsed.data.seq
      })
      await notify(request, '已读推送回调失败', () =>
        deps.onRead?.(id, user.id, lastReadSeq)
      )
      return reply.send({ lastReadSeq })
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })

  /**
   * 会话偏好（置顶 / 免打扰 / 标记未读）：`PATCH /api/conversations/:id/prefs`。
   *
   * - 只改传了的字段，重复调用结果一致（幂等）；
   * - 偏好写在 `ConversationMember` 上，是「当前登录人 × 该会话」的一份，
   *   不会影响同群的其他人；
   * - 非成员一律 404（先判成员再解析 body，与发消息/已读同一条顺序）。
   */
  app.patch('/api/conversations/:id/prefs', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    const { id } = request.params as { id: string }
    if (id === '') {
      return reply.code(404).send(CONVERSATION_NOT_FOUND)
    }

    try {
      await assertMember(deps.repos, id, user.id)

      const parsed = prefsBodySchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ error: '请求体有误：pinned 为布尔，muted 为 off/1h/8h/forever，markUnread 为布尔' })
      }

      const prefs = await updateConversationPrefs(deps.repos, {
        conversationId: id,
        userId: user.id,
        pinned: parsed.data.pinned,
        muted: parsed.data.muted,
        markUnread: parsed.data.markUnread
      })
      return reply.send(prefs)
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })

  /**
   * 会话草稿：跨端续写。
   *
   * - `GET` 未写过草稿时返回 `{ text: '', updatedAt: null }`，客户端据此决定是否回填；
   * - `PUT` 空串等于删除；超过 4000 字 400；
   * - 非成员一律 404，`PUT` 先判成员再解析请求体。
   *
   * 只读写当前登录人的那一份（唯一键 `userId + conversationId`），
   * 接口里不接受客户端传 userId，避免越权读写别人的草稿。
   */
  app.get('/api/conversations/:id/draft', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    const { id } = request.params as { id: string }
    if (id === '') {
      return reply.code(404).send(CONVERSATION_NOT_FOUND)
    }

    try {
      return reply.send(await readDraft(deps.repos, { conversationId: id, userId: user.id }))
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })

  app.put('/api/conversations/:id/draft', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    const { id } = request.params as { id: string }
    if (id === '') {
      return reply.code(404).send(CONVERSATION_NOT_FOUND)
    }

    try {
      // 先判成员再解析请求体：非成员即使传畸形 body 也必须 404
      await assertMember(deps.repos, id, user.id)

      const parsed = draftBodySchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.code(400).send({ error: '请求体有误：text 必须是字符串' })
      }

      return reply.send(
        await writeDraft(deps.repos, {
          conversationId: id,
          userId: user.id,
          text: parsed.data.text
        })
      )
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })

  /**
   * 导出选中消息为 Markdown 文档（最多 200 条）。
   *
   * **先判成员再解析请求体**：非成员即使传畸形 body 也必须 404，否则状态码差异
   * 就能用来探测会话是否存在。请求里的消息是否属于该会话、是否还在可导出范围内，
   * 由业务层逐条核对（任何一条不满足都整笔 404）。
   *
   * 响应是文件流：`text/markdown` + `Content-Disposition: attachment`，
   * 文件名 `<会话名>-<日期>.md`（中文名走 RFC 5987 的 `filename*`）。
   */
  app.post('/api/conversations/:id/export', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    const { id } = request.params as { id: string }
    if (id === '') {
      return reply.code(404).send(CONVERSATION_NOT_FOUND)
    }

    try {
      await assertMember(deps.repos, id, user.id)

      const parsed = exportBodySchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.code(400).send({ error: '请求体有误：messageIds 必须是字符串数组' })
      }

      const result = await exportConversation(deps.repos, {
        conversationId: id,
        userId: user.id,
        messageIds: parsed.data.messageIds
      })

      return reply
        .header('Content-Type', 'text/markdown; charset=utf-8')
        .header('Content-Disposition', result.contentDisposition)
        .send(result.markdown)
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })

  /**
   * 收藏一条消息：`{ messageId, note? }` → `{ favorite }`。
   *
   * 权限与状态都在业务层判断（非成员 404、已撤回 400），重复收藏幂等——
   * 返回的是**已有那条**，不会覆盖第一次保存的快照与备注。
   */
  app.post('/api/favorites', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    const parsed = favoriteBodySchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return reply.code(400).send({ error: '请求体有误：messageId 必须是字符串' })
    }

    try {
      const favorite = await addFavorite(deps.repos, {
        userId: user.id,
        messageId: parsed.data.messageId,
        ...(parsed.data.note === undefined ? {} : { note: parsed.data.note })
      })
      return reply.send({ favorite })
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })

  /**
   * 取消收藏：幂等。
   * 不做成员校验——收藏是私有数据，原会话解散后用户仍应能清理自己的收藏。
   */
  app.delete('/api/favorites/:messageId', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    const { messageId } = request.params as { messageId: string }
    try {
      await removeFavorite(deps.repos, { userId: user.id, messageId })
      return reply.send({ ok: true })
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })

  /**
   * 我的收藏：按收藏时间倒序，`limit` 默认 20、上限 100。
   *
   * `conversationId` 是可选过滤：进入某个会话时用它一次取回「这个会话里我收藏过哪几条」，
   * 消息气泡据此显示实心星，不需要为每条消息单独查一次。
   */
  app.get('/api/favorites', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    const query = request.query as { limit?: unknown; before?: unknown; conversationId?: unknown }
    const limit = parsePositiveInt(query.limit)
    const conversationId =
      typeof query.conversationId === 'string' && query.conversationId !== ''
        ? query.conversationId
        : undefined

    try {
      const result = await listFavorites(deps.repos, {
        userId: user.id,
        ...(limit === undefined ? {} : { limit }),
        ...(conversationId === undefined ? {} : { conversationId }),
        before: query.before
      })
      return reply.send(result)
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })

  /**
   * 消息搜索：`q` 必填（trim 后至少 2 个字符），`limit` 默认 20、上限 50。
   * 支持 `conversationId`、`senderId`、`from`/`to`（ISO，闭区间）与 `cursor` 翻页；
   * 权限边界在仓储的 SQL 里（join ConversationMember），路由层不接触别的用户的数据；
   * 关键字太短返回 400，而不是返回一个巨大的结果集——单字搜索既慢又没意义。
   * 响应固定为 `{ results, nextCursor }`，旧消费方取 `results` 不受影响。
   */
  app.get('/api/search/messages', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    const query = request.query as {
      q?: unknown
      limit?: unknown
      beforeSeq?: unknown
      conversationId?: unknown
      senderId?: unknown
      from?: unknown
      to?: unknown
      cursor?: unknown
    }
    // 非法 limit 按未提供处理；再夹到上限，防止 ?limit=100000 把库拖慢
    const limit = Math.min(
      parsePositiveInt(query.limit) ?? DEFAULT_SEARCH_LIMIT,
      MAX_SEARCH_LIMIT
    )
    const beforeSeq = parsePositiveInt(query.beforeSeq)
    const conversationId =
      typeof query.conversationId === 'string' && query.conversationId !== ''
        ? query.conversationId
        : undefined
    const senderId =
      typeof query.senderId === 'string' && query.senderId !== '' ? query.senderId : undefined
    const cursor = typeof query.cursor === 'string' ? query.cursor : undefined

    try {
      // from/to 在这里统一解析：非法时间返回 400「时间参数有误」，不把 Invalid Date 传给业务层
      const from = parseDateQuery(query.from)
      const to = parseDateQuery(query.to)
      const result = await searchMessages(deps.repos, {
        userId: user.id,
        q: query.q,
        limit,
        beforeSeq,
        ...(conversationId === undefined ? {} : { conversationId }),
        ...(senderId === undefined ? {} : { senderId }),
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
        ...(cursor === undefined ? {} : { cursor })
      })
      return reply.send(result)
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })
}
