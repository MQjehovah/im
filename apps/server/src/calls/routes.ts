import { z } from 'zod'
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { requireSession } from '../auth/session.ts'
import type { UserRow } from '../repos/types.ts'
import {
  CallError,
  acceptCall,
  cancelCall,
  createMeeting,
  endMeeting,
  getCall,
  joinCall,
  leaveCall,
  listCallHistory,
  listIncomingCalls,
  markMissedCallsSeen,
  muteAll,
  muteParticipant,
  rejectCall,
  removeParticipant,
  startDirectCall,
  type CallDeps
} from './service.ts'

/**
 * 音视频通话/会议 HTTP 接口（Fastify 插件，独立作用域，不污染根实例）。
 *
 * 全部要求登录；错误统一 `{ error: 中文提示 }`：
 * - CallError 按自带状态码原样返回（404 不泄露资源是否存在）；
 * - 其它异常一律 500，只写日志，不回显底层细节。
 *
 * 路由只做参数校验与 HTTP 映射，业务规则全部在 service.ts；
 * RTC 能力通过 `deps.rtc` 注入的提供方插件完成。
 */

const directBodySchema = z.object({
  conversationId: z.string().min(1),
  mode: z.enum(['voice', 'video'])
})

const meetingBodySchema = z.object({
  title: z.string().optional(),
  mode: z.enum(['voice', 'video']).optional(),
  conversationId: z.string().nullable().optional()
})

const muteBodySchema = z.object({
  kind: z.enum(['audio', 'video', 'all']).optional()
})

const muteAllBodySchema = z.object({
  kind: z.enum(['audio', 'all']).optional()
})

function sendCallError(request: FastifyRequest, reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof CallError) {
    return reply.code(error.status).send({ error: error.message })
  }
  request.log.error({ err: error }, '通话接口处理失败')
  return reply.code(500).send({ error: '服务器内部错误，请稍后重试' })
}

function currentUser(request: FastifyRequest, reply: FastifyReply): UserRow | null {
  const user = request.imUser
  if (user === undefined) {
    reply.code(401).send({ error: '未登录' })
    return null
  }
  return user
}

function paramOf(request: FastifyRequest, name: string): string {
  const params = request.params as Record<string, unknown> | undefined
  const value = params?.[name]
  return typeof value === 'string' ? value : ''
}

export const callRoutes: FastifyPluginAsync<CallDeps> = async (app, deps) => {
  const auth = requireSession(deps.repos)

  /** 在单聊里发起 1 对 1 语音/视频通话（同一会话已有进行中/振铃中通话时复用） */
  app.post('/api/calls/direct', { preHandler: auth }, async (request, reply) => {
    const user = currentUser(request, reply)
    if (user === null) return reply
    const parsed = directBodySchema.safeParse(request.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: '请求参数有误' })
    try {
      const result = await startDirectCall(deps, user, parsed.data)
      return reply.send(result)
    } catch (error) {
      return sendCallError(request, reply, error)
    }
  })

  /** 创建会议（最多 100 人）；绑定会话时在会话里写一张会议邀请卡片 */
  app.post('/api/calls/meeting', { preHandler: auth }, async (request, reply) => {
    const user = currentUser(request, reply)
    if (user === null) return reply
    const parsed = meetingBodySchema.safeParse(request.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: '请求参数有误' })
    try {
      const result = await createMeeting(deps, user, parsed.data)
      return reply.code(201).send(result)
    } catch (error) {
      return sendCallError(request, reply, error)
    }
  })

  /** 当前用户 60 秒内的未接来电（刷新/重连后补拉）——必须在 /:id 之前注册 */
  app.get('/api/calls/incoming', { preHandler: auth }, async (request, reply) => {
    const user = currentUser(request, reply)
    if (user === null) return reply
    try {
      return reply.send(await listIncomingCalls(deps, user))
    } catch (error) {
      return sendCallError(request, reply, error)
    }
  })

  /** 通话历史：filter=all|missed、limit、before 游标；必须在 /:id 之前注册 */
  app.get('/api/calls/history', { preHandler: auth }, async (request, reply) => {
    const user = currentUser(request, reply)
    if (user === null) return reply
    const query = request.query as { filter?: unknown; limit?: unknown; before?: unknown }
    try {
      return reply.send(await listCallHistory(deps, user, query))
    } catch (error) {
      return sendCallError(request, reply, error)
    }
  })

  /** 清零未接来电角标（仅标记当前用户为已查看）——必须在 /:id 之前注册 */
  app.post('/api/calls/missed/read', { preHandler: auth }, async (request, reply) => {
    const user = currentUser(request, reply)
    if (user === null) return reply
    try {
      return reply.send(await markMissedCallsSeen(deps, user))
    } catch (error) {
      return sendCallError(request, reply, error)
    }
  })

  app.get('/api/calls/:id', { preHandler: auth }, async (request, reply) => {
    const user = currentUser(request, reply)
    if (user === null) return reply
    try {
      return reply.send(await getCall(deps, user, paramOf(request, 'id')))
    } catch (error) {
      return sendCallError(request, reply, error)
    }
  })

  /** 被叫接听（1 对 1） */
  app.post('/api/calls/:id/accept', { preHandler: auth }, async (request, reply) => {
    const user = currentUser(request, reply)
    if (user === null) return reply
    try {
      return reply.send(await acceptCall(deps, user, paramOf(request, 'id')))
    } catch (error) {
      return sendCallError(request, reply, error)
    }
  })

  /** 被叫拒接（1 对 1） */
  app.post('/api/calls/:id/reject', { preHandler: auth }, async (request, reply) => {
    const user = currentUser(request, reply)
    if (user === null) return reply
    try {
      return reply.send(await rejectCall(deps, user, paramOf(request, 'id')))
    } catch (error) {
      return sendCallError(request, reply, error)
    }
  })

  /** 主叫取消（1 对 1）；会议创建者调用时等价于结束会议 */
  app.post('/api/calls/:id/cancel', { preHandler: auth }, async (request, reply) => {
    const user = currentUser(request, reply)
    if (user === null) return reply
    try {
      return reply.send(await cancelCall(deps, user, paramOf(request, 'id')))
    } catch (error) {
      return sendCallError(request, reply, error)
    }
  })

  /** 挂断/离开：1 对 1 结束并关房；会议只记录离开 */
  app.post('/api/calls/:id/leave', { preHandler: auth }, async (request, reply) => {
    const user = currentUser(request, reply)
    if (user === null) return reply
    try {
      return reply.send(await leaveCall(deps, user, paramOf(request, 'id')))
    } catch (error) {
      return sendCallError(request, reply, error)
    }
  })

  /** 加入通话/会议：校验资格并返回进房凭证 */
  app.post('/api/calls/:id/join', { preHandler: auth }, async (request, reply) => {
    const user = currentUser(request, reply)
    if (user === null) return reply
    try {
      return reply.send(await joinCall(deps, user, paramOf(request, 'id')))
    } catch (error) {
      return sendCallError(request, reply, error)
    }
  })

  /** 主持人静音指定成员 */
  app.post('/api/calls/:id/participants/:userId/mute', { preHandler: auth }, async (request, reply) => {
    const user = currentUser(request, reply)
    if (user === null) return reply
    const targetUserId = paramOf(request, 'userId')
    if (targetUserId === '') return reply.code(400).send({ error: '请求参数有误' })
    const parsed = muteBodySchema.safeParse(request.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: '静音类型有误' })
    try {
      return reply.send(
        await muteParticipant(deps, user, paramOf(request, 'id'), targetUserId, parsed.data.kind ?? 'all')
      )
    } catch (error) {
      return sendCallError(request, reply, error)
    }
  })

  /** 主持人全员静音 */
  app.post('/api/calls/:id/mute-all', { preHandler: auth }, async (request, reply) => {
    const user = currentUser(request, reply)
    if (user === null) return reply
    const parsed = muteAllBodySchema.safeParse(request.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: '静音类型有误' })
    try {
      return reply.send(await muteAll(deps, user, paramOf(request, 'id'), parsed.data.kind ?? 'audio'))
    } catch (error) {
      return sendCallError(request, reply, error)
    }
  })

  /** 主持人移出成员 */
  app.post('/api/calls/:id/participants/:userId/remove', { preHandler: auth }, async (request, reply) => {
    const user = currentUser(request, reply)
    if (user === null) return reply
    const targetUserId = paramOf(request, 'userId')
    if (targetUserId === '') return reply.code(400).send({ error: '请求参数有误' })
    try {
      return reply.send(await removeParticipant(deps, user, paramOf(request, 'id'), targetUserId))
    } catch (error) {
      return sendCallError(request, reply, error)
    }
  })

  /** 主持人结束会议（通知所有参会者并关闭房间） */
  app.post('/api/calls/:id/end', { preHandler: auth }, async (request, reply) => {
    const user = currentUser(request, reply)
    if (user === null) return reply
    try {
      return reply.send(await endMeeting(deps, user, paramOf(request, 'id')))
    } catch (error) {
      return sendCallError(request, reply, error)
    }
  })
}
