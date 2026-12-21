import { z } from 'zod'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { requireSession } from '../auth/session.ts'
import type { Repos } from '../repos/types.ts'
import { setGroupAnnouncement } from './announcements.ts'
import {
  createAnnouncement,
  getAnnouncementReads,
  listAnnouncements,
  markAnnouncementRead,
  updateAnnouncement
} from './announcementHistory.ts'
import { listGroupFiles } from './groupFiles.ts'
import { assertMember } from './messages.ts'
import { sendChatError } from './routes.ts'
import {
  createGroupTodo,
  listGroupTodos,
  removeGroupTodo,
  setGroupTodoDone,
  type GroupTodoItem
} from './todos.ts'

/**
 * 组织协同接口：群公告 / 群文件 / 群待办。
 *
 * 三个功能都挂在 `/api/conversations/:id/...` 下，权限语义与群管理一致：
 * 非成员一律 404（不泄露群是否存在），成员但权限不足 403。
 * 全部接口都要求登录（`requireSession`）。
 */

const announcementBodySchema = z.object({ text: z.string() })
const createAnnouncementBodySchema = z.object({
  content: z.string(),
  publishAt: z.string().optional(),
  pinned: z.boolean().optional()
})
const updateAnnouncementBodySchema = z.object({
  content: z.string().optional(),
  publishAt: z.string().optional(),
  pinned: z.boolean().optional(),
  cancel: z.boolean().optional()
})
const createTodoBodySchema = z.object({
  text: z.string(),
  assigneeId: z.string().optional()
})
const setTodoDoneBodySchema = z.object({ done: z.boolean() })

/** 实时推送钩子：公告/待办写库成功后调用；未注入时不推（HTTP 照常可用） */
export interface GovernanceRouteHooks {
  /** 事件体：`{ type: 'conversation_updated', conversationId, announcement }` */
  onConversationUpdated?: (
    conversationId: string,
    announcement: string | null
  ) => void | Promise<void>
  /** 事件体：`{ type: 'todo_updated', conversationId, todo }` */
  onTodoUpdated?: (conversationId: string, todo: GroupTodoItem) => void | Promise<void>
}

/** 组织协同路由依赖：仓储 + 可选推送钩子 */
export interface GovernanceRouteDeps extends GovernanceRouteHooks {
  repos: Repos
}

/**
 * 解析正整数查询参数。
 * 只接受纯十进制数字串：`1e3`、`0x10`、`+4`、`1.5` 一律视为「未提供」，
 * 不能让 `Number()` 把游标语义悄悄改掉。
 */
function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined
  return parsed
}

/**
 * 推送失败只告警：数据已经落库，把 200 改成 500 会让客户端重试（虽然写操作幂等），
 * 但「已经改成功却报错」的体验更糟；漏掉的事件由重连补拉兜底。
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

export function registerGovernanceRoutes(
  app: FastifyInstance,
  deps: GovernanceRouteDeps
): void {
  const auth = requireSession(deps.repos)

  /**
   * 群公告：`{ text }` → `{ conversationId, announcement }`。
   * 空串视为清空（落库 NULL）；超过 2000 字 400；member 403；非成员 404。
   */
  app.patch(
    '/api/conversations/:id/announcement',
    { preHandler: auth },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) {
        return reply.code(401).send({ error: '未登录' })
      }

      const { id } = request.params as { id: string }
      if (id === '') {
        return reply.code(404).send({ error: '会话不存在' })
      }

      try {
        // 先判成员再解析 body：非成员即使发畸形请求体也必须是 404
        await assertMember(deps.repos, id, user.id)

        const parsed = announcementBodySchema.safeParse(request.body ?? {})
        if (!parsed.success) {
          return reply.code(400).send({ error: '请求体有误：text 必须是字符串' })
        }

        const result = await setGroupAnnouncement(deps.repos, {
          conversationId: id,
          userId: user.id,
          text: parsed.data.text
        })

        await notify(request, '群公告推送回调失败', () =>
          deps.onConversationUpdated?.(id, result.announcement)
        )
        return reply.send(result)
      } catch (error) {
        return sendChatError(request, reply, error)
      }
    }
  )

  /**
   * 公告列表：`?limit=&cursor=` → `{ announcements, nextCursor, current }`。
   * 普通成员只能看到已发布公告；owner/admin 可看到全部状态（含定时与已取消）。
   */
  app.get(
    '/api/conversations/:id/announcements',
    { preHandler: auth },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) {
        return reply.code(401).send({ error: '未登录' })
      }

      const { id } = request.params as { id: string }
      if (id === '') {
        return reply.code(404).send({ error: '会话不存在' })
      }

      const query = request.query as { limit?: unknown; cursor?: unknown }
      try {
        const result = await listAnnouncements(deps.repos, {
          conversationId: id,
          userId: user.id,
          limit: parsePositiveInt(query.limit),
          // 非字符串（例如重复参数数组）原样交给业务层，由 cursor 校验统一返回 400
          cursor: query.cursor as string | undefined
        })
        return reply.send(result)
      } catch (error) {
        return sendChatError(request, reply, error)
      }
    }
  )

  /**
   * 创建公告：`{ content, publishAt?, pinned? }` → `{ announcement, current }`。
   * 缺失 `publishAt` 或 `publishAt <= now` 立即发布；未来时间为 scheduled。
   */
  app.post(
    '/api/conversations/:id/announcements',
    { preHandler: auth },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) {
        return reply.code(401).send({ error: '未登录' })
      }

      const { id } = request.params as { id: string }
      if (id === '') {
        return reply.code(404).send({ error: '会话不存在' })
      }

      try {
        // 先判成员再解析 body：非成员即使发畸形请求体也必须是 404
        await assertMember(deps.repos, id, user.id)

        const parsed = createAnnouncementBodySchema.safeParse(request.body ?? {})
        if (!parsed.success) {
          return reply.code(400).send({ error: '请求参数有误' })
        }

        const result = await createAnnouncement(deps.repos, {
          conversationId: id,
          userId: user.id,
          content: parsed.data.content,
          ...(parsed.data.publishAt === undefined ? {} : { publishAt: parsed.data.publishAt }),
          ...(parsed.data.pinned === undefined ? {} : { pinned: parsed.data.pinned })
        })

        if (result.conversationChanged) {
          await notify(request, '群公告推送回调失败', () =>
            deps.onConversationUpdated?.(id, result.conversationAnnouncement)
          )
        }
        return reply.send({
          announcement: result.announcement,
          current: result.conversationAnnouncement
        })
      } catch (error) {
        return sendChatError(request, reply, error)
      }
    }
  )

  /**
   * 更新公告：body 可选 `content` / `publishAt` / `pinned` / `cancel`，至少一个字段。
   * 只有会话当前公告发生变化（conversationChanged）时才广播，避免无意义推送。
   */
  app.patch(
    '/api/conversations/:id/announcements/:announcementId',
    { preHandler: auth },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) {
        return reply.code(401).send({ error: '未登录' })
      }

      const { id, announcementId } = request.params as { id: string; announcementId: string }
      if (id === '') {
        return reply.code(404).send({ error: '会话不存在' })
      }
      if (announcementId === '') {
        return reply.code(404).send({ error: '公告不存在' })
      }

      try {
        await assertMember(deps.repos, id, user.id)

        const parsed = updateAnnouncementBodySchema.safeParse(request.body ?? {})
        if (!parsed.success) {
          return reply.code(400).send({ error: '请求参数有误' })
        }
        const patch = parsed.data
        if (
          patch.content === undefined &&
          patch.publishAt === undefined &&
          patch.pinned === undefined &&
          patch.cancel === undefined
        ) {
          return reply.code(400).send({ error: '请求参数有误：至少需要一个字段' })
        }

        const result = await updateAnnouncement(deps.repos, {
          conversationId: id,
          announcementId,
          userId: user.id,
          ...(patch.content === undefined ? {} : { content: patch.content }),
          ...(patch.publishAt === undefined ? {} : { publishAt: patch.publishAt }),
          ...(patch.pinned === undefined ? {} : { pinned: patch.pinned }),
          ...(patch.cancel === undefined ? {} : { cancel: patch.cancel })
        })

        if (result.conversationChanged) {
          await notify(request, '群公告推送回调失败', () =>
            deps.onConversationUpdated?.(id, result.conversationAnnouncement)
          )
        }
        return reply.send({
          announcement: result.announcement,
          current: result.conversationAnnouncement
        })
      } catch (error) {
        return sendChatError(request, reply, error)
      }
    }
  )

  /** 确认已读：仅已发布公告可确认，重复确认幂等；返回 `{ ok: true, readAt }` */
  app.post(
    '/api/conversations/:id/announcements/:announcementId/read',
    { preHandler: auth },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) {
        return reply.code(401).send({ error: '未登录' })
      }

      const { id, announcementId } = request.params as { id: string; announcementId: string }
      if (id === '') {
        return reply.code(404).send({ error: '会话不存在' })
      }
      if (announcementId === '') {
        return reply.code(404).send({ error: '公告不存在' })
      }

      try {
        const result = await markAnnouncementRead(deps.repos, {
          conversationId: id,
          announcementId,
          userId: user.id
        })
        return reply.send(result)
      } catch (error) {
        return sendChatError(request, reply, error)
      }
    }
  )

  /** 公告已读统计：仅 owner/admin 可查看；普通成员与非成员分别 403 / 404 */
  app.get(
    '/api/conversations/:id/announcements/:announcementId/reads',
    { preHandler: auth },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) {
        return reply.code(401).send({ error: '未登录' })
      }

      const { id, announcementId } = request.params as { id: string; announcementId: string }
      if (id === '') {
        return reply.code(404).send({ error: '会话不存在' })
      }
      if (announcementId === '') {
        return reply.code(404).send({ error: '公告不存在' })
      }

      try {
        const result = await getAnnouncementReads(deps.repos, {
          conversationId: id,
          announcementId,
          userId: user.id
        })
        return reply.send(result)
      } catch (error) {
        return sendChatError(request, reply, error)
      }
    }
  )

  /**
   * 群文件：`?limit=50&before=<ISO|id>&kind=image|file|voice`
   * → `{ files: [{ attachmentId, name, size, mime, kind, uploaderName, messageId, createdAt }] }`。
   * 只返回该会话里仍可见（消息未撤回）的附件，按附件时间倒序；非成员 404。
   */
  app.get('/api/conversations/:id/files', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    const { id } = request.params as { id: string }
    if (id === '') {
      return reply.code(404).send({ error: '会话不存在' })
    }

    const query = request.query as { limit?: unknown; before?: unknown; kind?: unknown }

    try {
      const result = await listGroupFiles(deps.repos, {
        conversationId: id,
        userId: user.id,
        limit: parsePositiveInt(query.limit),
        kind: query.kind,
        before: query.before
      })
      return reply.send(result)
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })

  /** 创建待办：任何成员都可以；`{ text, assigneeId? }` → `{ todo }` */
  app.post(
    '/api/conversations/:id/todos',
    { preHandler: auth },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) {
        return reply.code(401).send({ error: '未登录' })
      }

      const { id } = request.params as { id: string }
      if (id === '') {
        return reply.code(404).send({ error: '会话不存在' })
      }

      try {
        await assertMember(deps.repos, id, user.id)

        const parsed = createTodoBodySchema.safeParse(request.body ?? {})
        if (!parsed.success) {
          return reply
            .code(400)
            .send({ error: '请求体有误：text 必须是字符串，assigneeId 必须是字符串' })
        }

        const todo = await createGroupTodo(deps.repos, {
          conversationId: id,
          userId: user.id,
          text: parsed.data.text,
          assigneeId: parsed.data.assigneeId
        })

        await notify(request, '待办推送回调失败', () =>
          deps.onTodoUpdated?.(id, todo)
        )
        return reply.send({ todo })
      } catch (error) {
        return sendChatError(request, reply, error)
      }
    }
  )

  /** 待办列表：`?done=false` 只看未完成；未完成在前、已完成置底 */
  app.get('/api/conversations/:id/todos', { preHandler: auth }, async (request, reply) => {
    const user = request.imUser
    if (user === undefined) {
      return reply.code(401).send({ error: '未登录' })
    }

    const { id } = request.params as { id: string }
    if (id === '') {
      return reply.code(404).send({ error: '会话不存在' })
    }

    const query = request.query as { done?: unknown }
    try {
      const result = await listGroupTodos(deps.repos, {
        conversationId: id,
        userId: user.id,
        done: query.done
      })
      return reply.send(result)
    } catch (error) {
      return sendChatError(request, reply, error)
    }
  })

  /**
   * 勾选 / 取消完成：创建者或被指派人；其他成员 403。
   * 非成员与「待办不存在」都是 404，但文案不同——只在通过成员校验后才可能看到后者。
   */
  app.patch(
    '/api/conversations/:id/todos/:todoId',
    { preHandler: auth },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) {
        return reply.code(401).send({ error: '未登录' })
      }

      const { id, todoId } = request.params as { id: string; todoId: string }
      if (id === '' || todoId === '') {
        return reply.code(404).send({ error: '会话不存在' })
      }

      try {
        await assertMember(deps.repos, id, user.id)

        const parsed = setTodoDoneBodySchema.safeParse(request.body ?? {})
        if (!parsed.success) {
          return reply.code(400).send({ error: '请求体有误：done 必须是布尔值' })
        }

        const todo = await setGroupTodoDone(deps.repos, {
          conversationId: id,
          todoId,
          userId: user.id,
          done: parsed.data.done
        })

        await notify(request, '待办推送回调失败', () =>
          deps.onTodoUpdated?.(id, todo)
        )
        return reply.send({ todo })
      } catch (error) {
        return sendChatError(request, reply, error)
      }
    }
  )

  /** 删除待办：创建者或群主/管理员；其他成员 403，非成员 404 */
  app.delete(
    '/api/conversations/:id/todos/:todoId',
    { preHandler: auth },
    async (request, reply) => {
      const user = request.imUser
      if (user === undefined) {
        return reply.code(401).send({ error: '未登录' })
      }

      const { id, todoId } = request.params as { id: string; todoId: string }
      if (id === '' || todoId === '') {
        return reply.code(404).send({ error: '会话不存在' })
      }

      try {
        await assertMember(deps.repos, id, user.id)
        await removeGroupTodo(deps.repos, {
          conversationId: id,
          todoId,
          userId: user.id
        })
        return reply.send({ ok: true })
      } catch (error) {
        return sendChatError(request, reply, error)
      }
    }
  )
}
