import { z } from 'zod'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { recordAudit, requestIp, type AuditLogger } from '../audit.ts'
import { requireSession } from '../auth/session.ts'
import type { Repos } from '../repos/types.ts'
import { ChatError } from './errors.ts'
import type { MessageWithAttachment } from './messages.ts'
import {
  addMembers,
  createGroup,
  leaveGroup,
  listGroupMembers,
  removeMember,
  renameGroup
} from './groups.ts'
import { sendChatError } from './routes.ts'
import {
  addedMembersText,
  appendSystemMessage,
  createdGroupText,
  leftGroupText,
  removedMemberText,
  renamedGroupText,
  transferredOwnerText,
  type SystemMessage
} from './systemMessages.ts'

/**
 * 请求体只校验「类型」：空群名 / 超长群名交给业务层判断（中文文案与状态码都在那里）。
 * 成员 id 数组也不在这里去重、排除自己，业务层统一处理，避免两处口径漂移。
 */
const createGroupBodySchema = z.object({
  name: z.string(),
  memberIds: z.array(z.string())
})

const addMembersBodySchema = z.object({ userIds: z.array(z.string()) })

const renameBodySchema = z.object({ name: z.string() })

/** 群路由依赖：只需要仓储；错误映射复用聊天路由的 `sendChatError` */
export interface GroupRouteDeps extends GroupRouteHooks {
  repos: Repos
  /** 审计（群成员变更、退群、改名：设计文档 §6.4）；未注入时不记 */
  audit?: AuditLogger
}

/**
 * 群里「会话摘要」的最小形状：只带会随成员变更而变化的三项。
 * 客户端据此更新会话列表的名字与人数，不必为一次改名/拉人整表重拉。
 */
export interface GroupConversationSummary {
  name: string
  memberCount: number
  type: string
}

/**
 * 群操作的实时推送钩子（未注入时不推，HTTP 照常可用）。
 *
 * - `onMessage`：系统消息落库后按普通 `message` 事件推给成员，
 *   否则「XX 加入了群聊」要等下一次拉历史才看得到；
 * - `onConversationUpdated`：名字 / 人数变化。`extraUserIds` 给被踢的人用——
 *   他已经不在成员列表里，但需要先看到人数变化，再收到 `conversation_removed`；
 * - `onConversationRemoved`：只推给被移出的那一个人。
 */
export interface GroupRouteHooks {
  onMessage?: (
    conversationId: string,
    message: MessageWithAttachment
  ) => void | Promise<void>
  onConversationUpdated?: (
    conversationId: string,
    conversation: GroupConversationSummary,
    extraUserIds?: readonly string[]
  ) => void | Promise<void>
  onConversationRemoved?: (conversationId: string, userId: string) => void | Promise<void>
}

/**
 * 推送失败只告警：成员变更已经落库，把 200 改成 500 会让客户端重试
 * （重复拉人虽然幂等，但重复踢人会拿到 404）；漏掉的事件由重连补拉兜底。
 */
async function notify(
  request: FastifyRequest,
  label: string,
  action: () => void | Promise<void>
): Promise<void> {
  try {
    await action()
  } catch (error) {
    request.log.warn({ err: error }, label)
  }
}

/** 当前会话的摘要（名字 + 人数 + 类型）；会话不存在时返回 null */
async function conversationSummary(
  deps: GroupRouteDeps,
  conversationId: string
): Promise<GroupConversationSummary | null> {
  const conversation = await deps.repos.conversations.findById(conversationId)
  if (conversation === null) return null
  return {
    name: conversation.name,
    memberCount: await deps.repos.groups.countMembers(conversationId),
    type: conversation.type
  }
}

/** 写一条系统消息并推给成员；写入失败已在 appendSystemMessage 内部记日志 */
async function pushSystemMessage(
  request: FastifyRequest,
  deps: GroupRouteDeps,
  input: { conversationId: string; senderId: string; senderName: string; text: string }
): Promise<SystemMessage | null> {
  const message = await appendSystemMessage(
    { messages: deps.repos.messages, conversations: deps.repos.conversations },
    input,
    (detail, label) => request.log.warn(detail, label)
  )
  if (message === null) return null
  await notify(request, '系统消息推送失败', () => deps.onMessage?.(input.conversationId, message))
  return message
}

/** 成员变更后把新的名字/人数推给当前成员 */
async function pushConversationUpdated(
  request: FastifyRequest,
  deps: GroupRouteDeps,
  conversationId: string,
  extraUserIds: readonly string[] = []
): Promise<void> {
  const conversation = await conversationSummary(deps, conversationId)
  // 最后一人退群后成员数为 0：没有任何接收者，不必再查一次成员列表
  if (conversation === null || conversation.memberCount === 0) return
  await notify(request, '会话摘要推送失败', () =>
    deps.onConversationUpdated?.(conversationId, conversation, extraUserIds)
  )
}

/** 非成员 / 群不存在统一文案，与聊天接口完全一致，不泄露群是否存在 */
const GROUP_NOT_FOUND = '会话不存在'

/**
 * 先判成员再校验 body：非成员即使发畸形请求体也必须 404。
 * 否则「400 与 404」的差异就能用来探测「这个群是否存在」。
 * 这里只判「是不是成员」，管理权限（owner/admin）由业务层判断并返回 403。
 */
async function assertGroupMember(
  deps: GroupRouteDeps,
  conversationId: string,
  userId: string
): Promise<void> {
  if ((await deps.repos.groups.roleOf(conversationId, userId)) === null) {
    throw new ChatError(GROUP_NOT_FOUND, 404)
  }
}

/**
 * 注册群聊 HTTP 接口（全部要求登录）：
 * - POST   /api/conversations/group                  建群
 * - POST   /api/conversations/:id/members            拉人（owner/admin）
 * - DELETE /api/conversations/:id/members/:userId    踢人（owner/admin）
 * - POST   /api/conversations/:id/leave              退群（任何成员）
 * - PATCH  /api/conversations/:id                    改名（owner/admin）
 * - GET    /api/conversations/:id/members            成员列表（任何成员）
 *
 * 非成员访问任何 `:id` 路由一律 404（不是 403），避免泄露群是否存在。
 */
export function registerGroupRoutes(app: FastifyInstance, deps: GroupRouteDeps): void {
  const auth = requireSession(deps.repos)

  app.post('/api/conversations/group', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      // requireSession 已拦过一次，这里只做类型收窄与兜底
      return reply.code(401).send({ error: '未登录' })
    }

    const parsed = createGroupBodySchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return reply.code(400).send({
        error: '请求体有误：name 必须是字符串，memberIds 必须是用户 id 数组'
      })
    }

    try {
      const conversation = await createGroup(deps.repos, {
        userId: user.id,
        name: parsed.data.name,
        memberIds: parsed.data.memberIds
      })
      // 建群也留一条系统消息，新成员进群后能看到「这个群是谁建的」
      await pushSystemMessage(request, deps, {
        conversationId: conversation.id,
        senderId: user.id,
        senderName: user.name,
        text: createdGroupText(user.name)
      })
      // 建群不广播 conversation_updated：创建者会刷新会话列表；
      // 被邀请的人本地还没有这一行，改无处可落——他们通过上面那条系统消息的
      // `message` 事件触发整表刷新，效果与「收到会话更新」等价。
      // 拉人 / 改名 / 踢人 / 退群改变的是**已存在**会话的名字与人数，才需要这个事件。
      return reply.send({ conversation })
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })

  app.post(
    '/api/conversations/:id/members',
    { preHandler: auth },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) {
        return reply.code(401).send({ error: '未登录' })
      }

      const { id } = request.params as { id: string }

      try {
        await assertGroupMember(deps, id, user.id)

        const parsed = addMembersBodySchema.safeParse(request.body ?? {})
        if (!parsed.success) {
          return reply.code(400).send({ error: '请求体有误：userIds 必须是用户 id 数组' })
        }

        // 业务层只返回 added / skipped 两个数字，系统消息需要具体是谁进来了；
        // 先留一份「加之前的成员」，再用请求 id 减去它得到真正新增的人。
        const before = new Set(
          (await deps.repos.groups.listMembers(id)).map((row) => row.userId)
        )

        const result = await addMembers(deps.repos, {
          conversationId: id,
          userId: user.id,
          memberIds: parsed.data.userIds
        })
        // 审计只放 id 与数量：群成员 id 属于元数据，不会把聊天内容带进审计表
        await recordAudit(
          deps.audit,
          {
            actorId: user.id,
            action: 'conversation.member_add',
            targetType: 'conversation',
            targetId: id,
            detail: {
              userIds: [...new Set(parsed.data.userIds)],
              added: result.added,
              skipped: result.skipped
            },
            ip: requestIp(request)
          },
          (error) => request.log.warn({ err: error }, '审计日志写入失败（member_add）')
        )

        if (result.added > 0) {
          const addedIds = [...new Set(parsed.data.userIds)].filter((uid) => !before.has(uid))
          const profiles = await deps.repos.users.findByIds(addedIds)
          const names = addedIds.map((uid) => profiles.get(uid)?.name ?? '未知用户')
          await pushSystemMessage(request, deps, {
            conversationId: id,
            senderId: user.id,
            senderName: user.name,
            text: addedMembersText(user.name, names)
          })
          // 新成员加完之后就是「当前成员」了，publishToMembers 会一并推给他
          await pushConversationUpdated(request, deps, id)
        }
        return reply.send(result)
      } catch (error) {
        return sendChatError(request, reply, error)
      }
    }
  )

  app.delete(
    '/api/conversations/:id/members/:userId',
    { preHandler: auth },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) {
        return reply.code(401).send({ error: '未登录' })
      }

      const { id, userId: targetId } = request.params as { id: string; userId: string }

      try {
        // 没有请求体要校验：权限与目标校验都在业务层，非成员先拿到 404
        const result = await removeMember(deps.repos, {
          conversationId: id,
          userId: user.id,
          targetId
        })
        await recordAudit(
          deps.audit,
          {
            actorId: user.id,
            action: 'conversation.member_remove',
            targetType: 'conversation',
            targetId: id,
            detail: { targetUserId: targetId },
            ip: requestIp(request)
          },
          (error) => request.log.warn({ err: error }, '审计日志写入失败（member_remove）')
        )

        // 用户行与被移出状态无关：删成员不会删账号，这里仍能取到姓名
        const target = await deps.repos.users.findById(targetId)
        await pushSystemMessage(request, deps, {
          conversationId: id,
          senderId: user.id,
          senderName: user.name,
          text: removedMemberText(user.name, target?.name ?? '未知用户')
        })
        // 被踢的人已经不在成员列表里：额外单独给他推一份人数变更，再推「会话已移除」，
        // 这样他的客户端先看到人数变化，再整条会话消失，不会停在一个过期的群名称上。
        await pushConversationUpdated(request, deps, id, [targetId])
        await notify(request, '移出会话推送失败', () =>
          deps.onConversationRemoved?.(id, targetId)
        )
        return reply.send(result)
      } catch (error) {
        return sendChatError(request, reply, error)
      }
    }
  )

  app.post(
    '/api/conversations/:id/leave',
    { preHandler: auth },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) {
        return reply.code(401).send({ error: '未登录' })
      }

      const { id } = request.params as { id: string }

      try {
        const { transferredTo } = await leaveGroup(deps.repos, {
          conversationId: id,
          userId: user.id
        })
        await recordAudit(
          deps.audit,
          {
            actorId: user.id,
            action: 'conversation.leave',
            targetType: 'conversation',
            targetId: id,
            detail: { transferredTo },
            ip: requestIp(request)
          },
          (error) => request.log.warn({ err: error }, '审计日志写入失败（conversation.leave）')
        )

        // 群主退出会先转让群主：两条记录按发生顺序写入，历史读起来是连贯的
        if (transferredTo !== null) {
          const successor = await deps.repos.users.findById(transferredTo)
          await pushSystemMessage(request, deps, {
            conversationId: id,
            senderId: user.id,
            senderName: user.name,
            text: transferredOwnerText(user.name, successor?.name ?? '未知用户')
          })
        }
        await pushSystemMessage(request, deps, {
          conversationId: id,
          senderId: user.id,
          senderName: user.name,
          text: leftGroupText(user.name)
        })
        // 退群者已不是成员：这条只发给留下的人（最后一人退出时没有接收者）
        await pushConversationUpdated(request, deps, id)
        // 只有群主退群且确实转给了别人时才带 transferredTo，前端据此提示「群主已转让」
        return reply.send(
          transferredTo === null ? { ok: true } : { ok: true, transferredTo }
        )
      } catch (error) {
        return sendChatError(request, reply, error)
      }
    }
  )

  app.patch('/api/conversations/:id', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    const { id } = request.params as { id: string }

    try {
      // 与拉人同理：先判成员，非成员发空 body 也是 404
      await assertGroupMember(deps, id, user.id)

      const parsed = renameBodySchema.safeParse(request.body ?? {})
      if (!parsed.success) {
        return reply.code(400).send({ error: '请求体有误：name 必须是字符串' })
      }

      const conversation = await renameGroup(deps.repos, {
        conversationId: id,
        userId: user.id,
        name: parsed.data.name
      })
      await recordAudit(
        deps.audit,
        {
          actorId: user.id,
          action: 'conversation.rename',
          targetType: 'conversation',
          targetId: id,
          // 群名是名称类元数据（不是聊天正文），审计需要它才能判断「改成了什么」
          detail: { name: conversation.name },
          ip: requestIp(request)
        },
        (error) => request.log.warn({ err: error }, '审计日志写入失败（conversation.rename）')
      )

      await pushSystemMessage(request, deps, {
        conversationId: id,
        senderId: user.id,
        senderName: user.name,
        text: renamedGroupText(conversation.name)
      })
      await pushConversationUpdated(request, deps, id)
      return reply.send({ conversation })
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })

  app.get(
    '/api/conversations/:id/members',
    { preHandler: auth },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) {
        return reply.code(401).send({ error: '未登录' })
      }

      const { id } = request.params as { id: string }

      try {
        const members = await listGroupMembers(deps.repos, {
          conversationId: id,
          userId: user.id
        })
        return reply.send({ members })
      } catch (error) {
        return sendChatError(request, reply, error)
      }
    }
  )
}
