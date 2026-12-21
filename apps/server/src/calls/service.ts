import { randomUUID } from 'node:crypto'
import { appendSystemMessage, type SystemMessage } from '../chat/systemMessages.ts'
import type { CallHistoryCursor, CallMode, CallRow, Repos, UserRow } from '../repos/types.ts'
import type { CallLog, CallRtcDeps, MuteKind, RtcProvider } from './provider.ts'

/**
 * 通话/会议业务逻辑（与具体 RTC 提供方无关）。
 *
 * 提供方一律通过 `deps.rtc` 解析：
 * - 新建通话/会议用 `rtc.active`（未配置 → 503）；
 * - 历史通话的接听/加入/控制按 `Call.provider` 名称解析，便于以后切换提供方。
 */

/** 1 对 1 通话振铃超时：超过后不再允许接听，也不出现在来电补拉里 */
export const RING_TIMEOUT_MS = 60_000

/** 会议人数上限（少发言人模式：少数人开麦开摄像头，其余听众静音） */
export const MEETING_MAX_PARTICIPANTS = 100

/** 会议主题长度上限 */
export const CALL_TITLE_MAX_LENGTH = 100

/** 1 对 1 通话进房凭证有效期：2 小时覆盖整场通话 + 重连 */
const DIRECT_TOKEN_TTL_SECONDS = 2 * 60 * 60

/** 会议进房凭证有效期：会议可能持续很久，给 6 小时 */
const MEETING_TOKEN_TTL_SECONDS = 6 * 60 * 60

/** 聊天业务错误：自带 HTTP 状态码，路由层直接映射成 `{ error }` */
export class CallError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'CallError'
    this.status = status
  }
}

/** 下发给客户端的通话记录形状（不含 RTC 内部细节） */
export interface PublicCall {
  id: string
  kind: 'direct' | 'meeting'
  mode: CallMode
  status: CallRow['status']
  conversationId: string | null
  creatorId: string
  creatorName: string
  calleeId: string | null
  calleeName: string | null
  title: string
  roomName: string
  maxParticipants: number
  createdAt: string
  acceptedAt: string | null
  endedAt: string | null
}

/** 客户端加入房间所需的凭证；`provider` 便于客户端诊断/未来多提供方下发不同参数 */
export interface CallRtcInfo {
  provider: string
  url: string
  token: string
}

/** 通话/会议插件依赖 */
export interface CallDeps {
  repos: Repos
  rtc: CallRtcDeps
  /** 会议邀请链接前缀，例如 `https://ai.xzrobot.com/im/?call=`（末尾带 =） */
  joinUrlBase: string
  /** 按用户频道推送 WS 事件；未注入时跳过（单测/无 Redis 环境） */
  publish?: (userId: string, payload: unknown) => Promise<void> | void
  /** 会话消息（系统通话记录 / 会议邀请卡片）落库后的广播；未注入时跳过 */
  publishMessage?: (conversationId: string, message: SystemMessage) => Promise<void> | void
  /** 测试注入时钟；缺省系统时间 */
  now?: () => Date
  /** 测试注入 id 生成器；缺省 randomUUID */
  idGenerator?: () => string
  log?: CallLog
}

/** 通话日志文案：语音通话 / 视频通话 */
function callLabel(mode: CallMode): string {
  return mode === 'voice' ? '语音通话' : '视频通话'
}

/** 把毫秒时长格式化成 `mm:ss`（超过 1 小时用 `h:mm:ss`） */
export function formatCallDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const pad = (value: number): string => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`
}

/** 通话结束时写进单聊的系统消息文案 */
function callLogText(
  call: CallRow,
  outcome: 'ended' | 'cancelled' | 'rejected' | 'missed'
): string {
  const label = callLabel(call.mode)
  if (outcome === 'ended') {
    const start = call.acceptedAt ?? call.createdAt
    const end = call.endedAt ?? start
    return `${label} ${formatCallDuration(end.getTime() - start.getTime())}`
  }
  if (outcome === 'cancelled') return `${label} 已取消`
  if (outcome === 'rejected') return `${label} 已拒绝`
  return `${label} 未接听`
}

function nowOf(deps: CallDeps): Date {
  return deps.now?.() ?? new Date()
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 未配置 RTC 提供方：明确 503，而不是把错误吞成 500 */
function requireActiveRtc(deps: CallDeps): RtcProvider {
  const provider = deps.rtc.active
  if (provider === null) throw new CallError('音视频通话未配置', 503)
  return provider
}

/** 按通话记录里的 provider 名称解析提供方；提供方被移除时返回 503 */
function providerForCall(deps: CallDeps, call: CallRow): RtcProvider {
  const provider = deps.rtc.get(call.provider)
  if (provider === null) throw new CallError('通话服务提供方不可用', 503)
  return provider
}

async function requireCall(deps: CallDeps, callId: string): Promise<CallRow> {
  const call = await deps.repos.calls.findById(callId)
  if (call === null) throw new CallError('通话不存在', 404)
  return call
}

/** 把通话行补上发起人/被叫人姓名，转成可下发/可推送的形状 */
export async function toPublicCall(deps: Pick<CallDeps, 'repos'>, call: CallRow): Promise<PublicCall> {
  const ids = [call.creatorId, ...(call.calleeId === null ? [] : [call.calleeId])]
  const users = await deps.repos.users.findByIds(ids)
  return {
    id: call.id,
    kind: call.kind,
    mode: call.mode,
    status: call.status,
    conversationId: call.conversationId,
    creatorId: call.creatorId,
    creatorName: users.get(call.creatorId)?.name ?? '',
    calleeId: call.calleeId,
    calleeName: call.calleeId === null ? null : (users.get(call.calleeId)?.name ?? ''),
    title: call.title,
    roomName: call.roomName,
    maxParticipants: call.maxParticipants,
    createdAt: call.createdAt.toISOString(),
    acceptedAt: call.acceptedAt?.toISOString() ?? null,
    endedAt: call.endedAt?.toISOString() ?? null
  }
}

/** 按用户频道推送事件：失败只告警（调用方多半已经写库成功，不能让推送把请求变成 500） */
async function notify(deps: CallDeps, userId: string, payload: unknown): Promise<void> {
  if (deps.publish === undefined) return
  try {
    await deps.publish(userId, payload)
  } catch (error) {
    deps.log?.({ err: describeError(error), userId }, '通话事件推送失败')
  }
}

async function notifyUsers(deps: CallDeps, userIds: string[], payload: unknown): Promise<void> {
  for (const userId of new Set(userIds)) {
    if (userId === '') continue
    await notify(deps, userId, payload)
  }
}

async function notifyMessage(deps: CallDeps, conversationId: string, message: SystemMessage): Promise<void> {
  if (deps.publishMessage === undefined) return
  try {
    await deps.publishMessage(conversationId, message)
  } catch (error) {
    deps.log?.({ err: describeError(error), conversationId }, '会话消息推送失败')
  }
}

/** 在通话所在会话写一条系统记录（通话时长/已取消/已拒绝/未接听）并广播；失败只告警 */
async function logCallSystemMessage(
  deps: CallDeps,
  call: CallRow,
  outcome: 'ended' | 'cancelled' | 'rejected' | 'missed'
): Promise<void> {
  const conversationId = call.conversationId
  if (conversationId === null) return
  try {
    const senderId = outcome === 'rejected' ? (call.calleeId ?? call.creatorId) : call.creatorId
    const sender = await deps.repos.users.findById(senderId)
    const message = await appendSystemMessage(
      { messages: deps.repos.messages, conversations: deps.repos.conversations },
      {
        conversationId,
        senderId,
        senderName: sender?.name ?? '',
        text: callLogText(call, outcome)
      },
      deps.log
    )
    if (message !== null) await notifyMessage(deps, conversationId, message)
  } catch (error) {
    deps.log?.({ err: describeError(error), callId: call.id }, '通话记录系统消息写入失败')
  }
}

/** 会议访问资格：创建者、已登记的参与者，或（独立会议）任意登录用户；绑定会话时必须是会话成员 */
async function canAccessMeeting(deps: CallDeps, call: CallRow, userId: string): Promise<boolean> {
  if (call.creatorId === userId) return true
  const participant = await deps.repos.calls.findParticipant(call.id, userId)
  if (participant !== null) return true
  if (call.conversationId === null) return true
  return await deps.repos.conversations.isMember(call.conversationId, userId)
}

/** 凭据组装：统一形状 `{ provider, url, token }` */
async function issueRtc(
  provider: RtcProvider,
  input: {
    call: CallRow
    user: UserRow
    role: 'host' | 'member'
    ttlSeconds: number
  }
): Promise<CallRtcInfo> {
  const credentials = await provider.join({
    roomName: input.call.roomName,
    identity: input.user.id,
    name: input.user.name,
    metadata: {
      callId: input.call.id,
      provider: provider.name,
      kind: input.call.kind,
      mode: input.call.mode,
      role: input.role
    },
    ttlSeconds: input.ttlSeconds
  })
  return { provider: provider.name, url: credentials.url, token: credentials.token }
}

// --------------------------------------------------------------------------- //
//  1 对 1 通话
// --------------------------------------------------------------------------- //

export interface StartDirectResult {
  call: PublicCall
  rtc: CallRtcInfo
}

export interface StartDirectInput {
  conversationId: string
  mode: CallMode
}

/**
 * 在单聊里发起语音/视频通话。
 *
 * 幂等/防重：
 * - 同一会话已有振铃中的通话且是「对方打给我」→ 409，避免双方同时占线；
 * - 同一会话已有我发起/我参与的通话 → 复用并重新签发凭证（刷新页面/多端点击不会产生两条记录）；
 * - 已超时的 ringing 先标记 missed 并通知双方，再创建新通话。
 */
export async function startDirectCall(
  deps: CallDeps,
  user: UserRow,
  input: StartDirectInput
): Promise<StartDirectResult> {
  const activeProvider = requireActiveRtc(deps)
  const conversation = await deps.repos.conversations.findById(input.conversationId)
  if (
    conversation === null ||
    !(await deps.repos.conversations.isMember(conversation.id, user.id))
  ) {
    throw new CallError('会话不存在', 404)
  }
  if (conversation.type !== 'direct') {
    throw new CallError('仅支持在单聊中发起语音/视频通话', 400)
  }
  const members = await deps.repos.conversations.memberIds(conversation.id)
  const calleeId = members.find((id) => id !== user.id)
  if (calleeId === undefined) {
    throw new CallError('会话成员不完整，无法发起通话', 400)
  }

  const now = nowOf(deps)
  const existing = await deps.repos.calls.findActiveOrRingingForConversation(conversation.id)
  if (existing !== null && existing.kind === 'direct') {
    const expired =
      existing.status === 'ringing' && now.getTime() - existing.createdAt.getTime() > RING_TIMEOUT_MS
    if (expired) {
      // 条件更新：与 sweeper / 并发请求竞争时只有一方成功，避免重复写系统消息
      const missed = await deps.repos.calls.markMissedIfRinging(existing.id, now)
      if (missed !== null) {
        await logCallSystemMessage(deps, missed, 'missed')
        await notifyUsers(
          deps,
          [missed.creatorId, missed.calleeId ?? ''],
          { type: 'call:ended', call: await toPublicCall(deps, missed) }
        )
      }
    } else if (existing.status === 'ringing' && existing.calleeId === user.id) {
      throw new CallError('对方正在呼叫你，请先处理来电', 409)
    } else if (existing.status === 'ringing' || existing.status === 'active') {
      const provider = providerForCall(deps, existing)
      const role = existing.creatorId === user.id ? 'host' : 'member'
      await deps.repos.calls.upsertParticipant(existing.id, user.id, role)
      const rtc = await issueRtc(provider, {
        call: existing,
        user,
        role,
        ttlSeconds: DIRECT_TOKEN_TTL_SECONDS
      })
      return { call: await toPublicCall(deps, existing), rtc }
    }
  }

  const id = deps.idGenerator?.() ?? randomUUID()
  const created = await deps.repos.calls.create({
    id,
    provider: activeProvider.name,
    kind: 'direct',
    mode: input.mode,
    status: 'ringing',
    conversationId: conversation.id,
    creatorId: user.id,
    calleeId,
    title: '',
    roomName: `call-${id}`,
    maxParticipants: 2,
    participants: [
      { userId: user.id, role: 'host' },
      { userId: calleeId, role: 'member' }
    ]
  })
  await activeProvider.ensureRoom(created.roomName, { maxParticipants: 2 })
  const rtc = await issueRtc(activeProvider, {
    call: created,
    user,
    role: 'host',
    ttlSeconds: DIRECT_TOKEN_TTL_SECONDS
  })
  const publicCall = await toPublicCall(deps, created)
  await notify(deps, calleeId, { type: 'call:invited', call: publicCall })
  return { call: publicCall, rtc }
}

/** 被叫接听：ringing → active，给被叫签发凭证并通知主叫 */
export async function acceptCall(
  deps: CallDeps,
  user: UserRow,
  callId: string
): Promise<StartDirectResult> {
  const call = await requireCall(deps, callId)
  if (call.kind !== 'direct') throw new CallError('该通话无需接听', 400)
  if (call.creatorId !== user.id && call.calleeId !== user.id) {
    throw new CallError('通话不存在', 404)
  }
  if (call.calleeId !== user.id) throw new CallError('只有被叫可以接听', 403)
  const provider = providerForCall(deps, call)

  if (call.status === 'active') {
    // 幂等：多端/重复点击接听时重新签发凭证，不重复改状态
    await deps.repos.calls.markJoined(call.id, user.id)
    const rtc = await issueRtc(provider, {
      call,
      user,
      role: 'member',
      ttlSeconds: DIRECT_TOKEN_TTL_SECONDS
    })
    return { call: await toPublicCall(deps, call), rtc }
  }
  if (call.status !== 'ringing') throw new CallError('通话已结束', 409)

  const now = nowOf(deps)
  if (now.getTime() - call.createdAt.getTime() > RING_TIMEOUT_MS) {
    const missed = await deps.repos.calls.markMissedIfRinging(call.id, now)
    if (missed !== null) {
      await logCallSystemMessage(deps, missed, 'missed')
      await notifyUsers(deps, [missed.creatorId, missed.calleeId ?? ''], {
        type: 'call:ended',
        call: await toPublicCall(deps, missed)
      })
    }
    throw new CallError('通话已超时', 410)
  }

  const updated = await deps.repos.calls.updateStatusFrom(call.id, 'ringing', {
    status: 'active',
    acceptedAt: now
  })
  if (updated === null) throw new CallError('通话已结束', 409)
  await deps.repos.calls.markJoined(call.id, user.id)
  await deps.repos.calls.markJoined(call.id, call.creatorId)
  const publicCall = await toPublicCall(deps, updated)
  // 通知双方：主叫开始进房；被叫的其他设备停止响铃
  await notifyUsers(deps, [call.creatorId, call.calleeId], {
    type: 'call:accepted',
    call: publicCall
  })
  const rtc = await issueRtc(provider, {
    call: updated,
    user,
    role: 'member',
    ttlSeconds: DIRECT_TOKEN_TTL_SECONDS
  })
  return { call: publicCall, rtc }
}

/** 被叫拒接：仅 ringing 可拒接，并通知双方 */
export async function rejectCall(deps: CallDeps, user: UserRow, callId: string): Promise<{ call: PublicCall }> {
  const call = await requireCall(deps, callId)
  if (call.kind !== 'direct') throw new CallError('该通话无需拒接', 400)
  if (call.calleeId !== user.id) {
    if (call.creatorId === user.id) throw new CallError('只有被叫可以拒接', 403)
    throw new CallError('通话不存在', 404)
  }
  if (call.status !== 'ringing') throw new CallError('通话已结束', 409)
  const updated = await deps.repos.calls.updateStatusFrom(call.id, 'ringing', {
    status: 'rejected',
    endedAt: nowOf(deps)
  })
  if (updated === null) throw new CallError('通话已结束', 409)
  await logCallSystemMessage(deps, updated, 'rejected')
  const publicCall = await toPublicCall(deps, updated)
  await notifyUsers(deps, [call.creatorId, call.calleeId], {
    type: 'call:rejected',
    call: publicCall
  })
  return { call: publicCall }
}

/** 主叫取消振铃中的通话；会议调用时等价于结束会议（仅创建者） */
export async function cancelCall(deps: CallDeps, user: UserRow, callId: string): Promise<{ call?: PublicCall; ok?: true }> {
  const call = await requireCall(deps, callId)
  if (call.creatorId !== user.id) {
    if (call.calleeId === user.id) throw new CallError('只有发起人可以取消', 403)
    throw new CallError('通话不存在', 404)
  }
  if (call.kind === 'meeting') return await endMeeting(deps, user, callId)
  if (call.status !== 'ringing') throw new CallError('通话已结束', 409)
  const updated = await deps.repos.calls.updateStatusFrom(call.id, 'ringing', {
    status: 'cancelled',
    endedAt: nowOf(deps)
  })
  if (updated === null) throw new CallError('通话已结束', 409)
  await logCallSystemMessage(deps, updated, 'cancelled')
  const publicCall = await toPublicCall(deps, updated)
  await notifyUsers(
    deps,
    [call.creatorId, call.calleeId ?? ''],
    { type: 'call:cancelled', call: publicCall }
  )
  return { call: publicCall }
}

/** 挂断/离开：1 对 1 结束通话并关房；会议只记录离开（不结束会议） */
export async function leaveCall(deps: CallDeps, user: UserRow, callId: string): Promise<{ call: PublicCall }> {
  const call = await requireCall(deps, callId)
  if (call.kind === 'meeting') {
    if (!(await canAccessMeeting(deps, call, user.id))) throw new CallError('会议不存在', 404)
    if (call.status === 'active') await deps.repos.calls.markLeft(call.id, user.id)
    return { call: await toPublicCall(deps, call) }
  }
  if (call.creatorId !== user.id && call.calleeId !== user.id) {
    throw new CallError('通话不存在', 404)
  }
  if (call.status === 'ringing') {
    const result = call.creatorId === user.id
      ? await cancelCall(deps, user, callId)
      : await rejectCall(deps, user, callId)
    if (result.call === undefined) throw new CallError('通话不存在', 404)
    return { call: result.call }
  }
  if (call.status !== 'active') return { call: await toPublicCall(deps, call) }

  const updated = await deps.repos.calls.updateStatusFrom(call.id, 'active', {
    status: 'ended',
    endedAt: nowOf(deps)
  })
  if (updated === null) throw new CallError('通话已结束', 409)
  await deps.repos.calls.markLeft(call.id, call.creatorId)
  if (call.calleeId !== null) await deps.repos.calls.markLeft(call.id, call.calleeId)
  const provider = deps.rtc.get(updated.provider)
  if (provider !== null) await provider.closeRoom(updated.roomName)
  await logCallSystemMessage(deps, updated, 'ended')
  const publicCall = await toPublicCall(deps, updated)
  await notifyUsers(
    deps,
    [call.creatorId, call.calleeId ?? ''],
    { type: 'call:ended', call: publicCall }
  )
  return { call: publicCall }
}

// --------------------------------------------------------------------------- //
//  会议 / 群通话
// --------------------------------------------------------------------------- //

export interface CreateMeetingInput {
  title?: string
  mode?: CallMode
  conversationId?: string | null
}

export interface CreateMeetingResult {
  call: PublicCall
  joinUrl: string
}

/** 会议邀请卡片写进会话并广播；失败只告警（会议本身已经创建成功） */
async function postMeetingCard(
  deps: CallDeps,
  user: UserRow,
  call: CallRow,
  joinUrl: string
): Promise<void> {
  const conversationId = call.conversationId
  if (conversationId === null) return
  try {
    const { message } = await deps.repos.messages.append({
      conversationId,
      senderId: user.id,
      // 同一会议只应有一张邀请卡：用固定幂等键
      clientMsgId: `meeting:${call.id}`,
      type: 'card',
      content: {
        card: {
          title: `会议邀请：${call.title}`,
          text: `${user.name} 邀请你加入${call.mode === 'voice' ? '语音' : '视频'}会议`,
          fields: [
            { label: '会议主题', value: call.title },
            { label: '发起人', value: user.name },
            { label: '参与方式', value: '点击下方按钮加入会议' }
          ],
          source: 'IM 会议',
          actions: [{ id: 'join', label: '加入会议', kind: 'url', url: joinUrl }]
        }
      }
    })
    await deps.repos.conversations.markRead(conversationId, user.id, message.seq)
    await notifyMessage(deps, conversationId, {
      ...message,
      attachment: null,
      sender: { id: user.id, name: user.name }
    })
  } catch (error) {
    deps.log?.({ err: describeError(error), callId: call.id }, '会议邀请卡片发送失败')
  }
}

/**
 * 创建会议（最多 100 人）。
 * - 绑定会话时（群聊/单聊）：校验成员并在会话里发一张带「加入会议」按钮的邀请卡片；
 * - 不绑定会话：独立会议，凭返回的 joinUrl 加入。
 */
export async function createMeeting(
  deps: CallDeps,
  user: UserRow,
  input: CreateMeetingInput
): Promise<CreateMeetingResult> {
  const activeProvider = requireActiveRtc(deps)
  const mode: CallMode = input.mode === 'voice' ? 'voice' : 'video'
  const rawTitle = (input.title ?? '').trim()
  if (Array.from(rawTitle).length > CALL_TITLE_MAX_LENGTH) {
    throw new CallError(`会议主题不能超过 ${CALL_TITLE_MAX_LENGTH} 字`, 400)
  }
  const conversationId =
    input.conversationId === undefined || input.conversationId === null || input.conversationId === ''
      ? null
      : input.conversationId
  let conversationName = ''
  if (conversationId !== null) {
    const conversation = await deps.repos.conversations.findById(conversationId)
    if (
      conversation === null ||
      !(await deps.repos.conversations.isMember(conversationId, user.id))
    ) {
      throw new CallError('会话不存在', 404)
    }
    conversationName = conversation.name.trim()
  }
  const title =
    rawTitle !== ''
      ? rawTitle
      : conversationName !== ''
        ? `${conversationName}的会议`
        : `${user.name}的会议`

  const id = deps.idGenerator?.() ?? randomUUID()
  const created = await deps.repos.calls.create({
    id,
    provider: activeProvider.name,
    kind: 'meeting',
    mode,
    status: 'active',
    conversationId,
    creatorId: user.id,
    calleeId: null,
    title,
    roomName: `call-${id}`,
    maxParticipants: MEETING_MAX_PARTICIPANTS,
    participants: [{ userId: user.id, role: 'host' }]
  })
  await activeProvider.ensureRoom(created.roomName, { maxParticipants: created.maxParticipants })
  const joinUrl = `${deps.joinUrlBase}${encodeURIComponent(id)}`
  if (conversationId !== null) {
    await postMeetingCard(deps, user, created, joinUrl)
  }
  return { call: await toPublicCall(deps, created), joinUrl }
}

/** 加入通话/会议：校验资格、记录加入并签发进房凭证 */
export async function joinCall(
  deps: CallDeps,
  user: UserRow,
  callId: string
): Promise<StartDirectResult> {
  const call = await requireCall(deps, callId)
  const provider = providerForCall(deps, call)
  if (call.kind === 'direct') {
    if (call.creatorId !== user.id && call.calleeId !== user.id) {
      throw new CallError('通话不存在', 404)
    }
    if (call.status === 'ringing' && call.calleeId === user.id) {
      throw new CallError('请先接听通话', 409)
    }
    if (call.status !== 'ringing' && call.status !== 'active') {
      throw new CallError('通话已结束', 410)
    }
  } else {
    if (!(await canAccessMeeting(deps, call, user.id))) throw new CallError('会议不存在', 404)
    if (call.status !== 'active') throw new CallError('会议已结束', 410)
    const participant = await deps.repos.calls.findParticipant(call.id, user.id)
    if (participant?.removed === true) throw new CallError('你已被移出会议', 403)
  }
  const role = call.creatorId === user.id ? 'host' : 'member'
  await deps.repos.calls.upsertParticipant(call.id, user.id, role)
  await deps.repos.calls.markJoined(call.id, user.id)
  // 房间可能因空置被回收（emptyTimeout）：每次加入前确保存在（已存在会被提供方忽略）
  await provider.ensureRoom(call.roomName, { maxParticipants: call.maxParticipants })
  const rtc = await issueRtc(provider, {
    call,
    user,
    role,
    ttlSeconds: call.kind === 'meeting' ? MEETING_TOKEN_TTL_SECONDS : DIRECT_TOKEN_TTL_SECONDS
  })
  return { call: await toPublicCall(deps, call), rtc }
}

/** 查询通话/会议详情：非参与者/无资格者一律 404，不泄露是否存在 */
export async function getCall(deps: CallDeps, user: UserRow, callId: string): Promise<{ call: PublicCall }> {
  const call = await requireCall(deps, callId)
  const allowed =
    call.kind === 'direct'
      ? call.creatorId === user.id || call.calleeId === user.id
      : await canAccessMeeting(deps, call, user.id)
  if (!allowed) throw new CallError('通话不存在', 404)
  return { call: await toPublicCall(deps, call) }
}

/** 当前用户 60 秒内未过期的来电（断线重连/刷新后补拉）+ 未读未接来电数量 */
export async function listIncomingCalls(
  deps: CallDeps,
  user: UserRow
): Promise<{ calls: PublicCall[]; unseenMissedCount: number }> {
  await sweepExpiredRingingCalls(deps)
  const now = nowOf(deps)
  const cutoff = new Date(now.getTime() - RING_TIMEOUT_MS)
  const rows = await deps.repos.calls.listRingingForCallee(user.id, cutoff)
  const calls: PublicCall[] = []
  for (const row of rows) calls.push(await toPublicCall(deps, row))
  const unseenMissedCount = await deps.repos.calls.countUnseenMissed(user.id)
  return { calls, unseenMissedCount }
}

/** 主持人操作前的统一校验：会议存在、操作者是创建者、会议仍在进行 */
async function requireHostMeeting(
  deps: CallDeps,
  user: UserRow,
  callId: string
): Promise<{ call: CallRow; provider: RtcProvider }> {
  const call = await requireCall(deps, callId)
  if (call.kind !== 'meeting') throw new CallError('仅会议支持该操作', 400)
  if (call.creatorId !== user.id) {
    if (!(await canAccessMeeting(deps, call, user.id))) throw new CallError('会议不存在', 404)
    throw new CallError('只有主持人可以操作', 403)
  }
  if (call.status !== 'active') throw new CallError('会议已结束', 410)
  return { call, provider: providerForCall(deps, call) }
}

/** 主持人静音指定成员 */
export async function muteParticipant(
  deps: CallDeps,
  user: UserRow,
  callId: string,
  targetUserId: string,
  kind: MuteKind
): Promise<{ ok: true }> {
  const { call, provider } = await requireHostMeeting(deps, user, callId)
  await provider.muteParticipant(call.roomName, targetUserId, kind)
  return { ok: true }
}

/** 主持人全员静音 */
export async function muteAll(
  deps: CallDeps,
  user: UserRow,
  callId: string,
  kind: MuteKind
): Promise<{ ok: true }> {
  const { call, provider } = await requireHostMeeting(deps, user, callId)
  await provider.muteAll(call.roomName, kind)
  return { ok: true }
}

/** 主持人移出成员：记录 removed 并踢出房间，通知对方关闭通话界面 */
export async function removeParticipant(
  deps: CallDeps,
  user: UserRow,
  callId: string,
  targetUserId: string
): Promise<{ ok: true }> {
  const { call, provider } = await requireHostMeeting(deps, user, callId)
  if (targetUserId === user.id) throw new CallError('不能移出自己', 400)
  await deps.repos.calls.upsertParticipant(call.id, targetUserId, 'member')
  await deps.repos.calls.markRemoved(call.id, targetUserId)
  await provider.removeParticipant(call.roomName, targetUserId)
  await notify(deps, targetUserId, { type: 'call:removed', callId: call.id })
  return { ok: true }
}

/** 主持人结束会议：结束记录、关房、通知所有参会者与绑定会话成员 */
export async function endMeeting(
  deps: CallDeps,
  user: UserRow,
  callId: string
): Promise<{ ok: true; call: PublicCall }> {
  const call = await requireCall(deps, callId)
  if (call.kind !== 'meeting') throw new CallError('仅会议支持该操作', 400)
  if (call.creatorId !== user.id) {
    if (!(await canAccessMeeting(deps, call, user.id))) throw new CallError('会议不存在', 404)
    throw new CallError('只有主持人可以操作', 403)
  }
  if (call.status === 'ended') {
    return { ok: true, call: await toPublicCall(deps, call) }
  }
  const provider = deps.rtc.get(call.provider)
  const updated =
    (await deps.repos.calls.updateStatus(call.id, {
      status: 'ended',
      endedAt: nowOf(deps)
    })) ?? call
  if (provider !== null) await provider.closeRoom(updated.roomName)

  const participants = await deps.repos.calls.listParticipants(call.id)
  const recipients = new Set<string>(participants.map((item) => item.userId))
  recipients.add(call.creatorId)
  if (call.conversationId !== null) {
    try {
      for (const memberId of await deps.repos.conversations.memberIds(call.conversationId)) {
        recipients.add(memberId)
      }
    } catch (error) {
      deps.log?.({ err: describeError(error), callId: call.id }, '查询会议绑定会话成员失败')
    }
  }
  const publicCall = await toPublicCall(deps, updated)
  await notifyUsers(deps, [...recipients], { type: 'call:ended', call: publicCall })
  return { ok: true, call: publicCall }
}

// -------------------------------------------------------------------------- //
//  通话记录 / 未接来电
// -------------------------------------------------------------------------- //

/** 当前用户视角是否属于未接来电：被叫未接听（超时 missed 或主叫取消 cancelled） */
export function isMissedForMe(
  call: Pick<CallRow, 'kind' | 'calleeId' | 'status'>,
  userId: string
): boolean {
  return (
    call.kind === 'direct' &&
    call.calleeId === userId &&
    (call.status === 'missed' || call.status === 'cancelled')
  )
}

/** 通话时长（整秒）：direct 需 acceptedAt+endedAt；meeting 以 acceptedAt ?? createdAt 为起点 */
export function callDurationSeconds(
  call: Pick<CallRow, 'kind' | 'createdAt' | 'acceptedAt' | 'endedAt'>
): number | null {
  if (call.endedAt === null) return null
  let start: Date | null
  if (call.kind === 'direct') {
    start = call.acceptedAt
  } else {
    start = call.acceptedAt ?? call.createdAt
  }
  if (start === null) return null
  return Math.max(0, Math.round((call.endedAt.getTime() - start.getTime()) / 1000))
}

/** 通话历史游标：`<ISO 时间>|<id>`（与收藏/审计游标同一套 keyset 口径） */
export function encodeCallCursor(row: Pick<CallRow, 'createdAt' | 'id'>): string {
  return `${row.createdAt.toISOString()}|${row.id}`
}

export function parseCallCursor(raw: unknown): CallHistoryCursor | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined
  const at = raw.indexOf('|')
  if (at <= 0) return undefined
  const time = Date.parse(raw.slice(0, at))
  const id = raw.slice(at + 1)
  if (!Number.isFinite(time) || id === '') return undefined
  return { createdAt: new Date(time), id }
}

/**
 * 收口过期振铃：把 createdAt 早于 now-60s 的 ringing 条件更新为 missed，
 * 成功转态后写系统消息并通知双方。单条失败只记日志，返回成功数量。
 */
export async function sweepExpiredRingingCalls(deps: CallDeps): Promise<number> {
  const now = nowOf(deps)
  const cutoff = new Date(now.getTime() - RING_TIMEOUT_MS)
  let expired: CallRow[]
  try {
    expired = await deps.repos.calls.listExpiredRinging(cutoff)
  } catch (error) {
    deps.log?.({ err: describeError(error) }, '查询过期振铃通话失败')
    return 0
  }
  let transitioned = 0
  for (const row of expired) {
    try {
      const missed = await deps.repos.calls.markMissedIfRinging(row.id, now)
      if (missed === null) continue
      transitioned += 1
      await logCallSystemMessage(deps, missed, 'missed')
      await notifyUsers(
        deps,
        [missed.creatorId, missed.calleeId ?? ''],
        { type: 'call:ended', call: await toPublicCall(deps, missed) }
      )
    } catch (error) {
      deps.log?.({ err: describeError(error), callId: row.id }, '收口过期振铃通话失败')
    }
  }
  return transitioned
}

export interface CallHistoryItem {
  id: string
  kind: 'direct' | 'meeting'
  mode: CallMode
  status: CallRow['status']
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

export interface CallHistoryResult {
  items: CallHistoryItem[]
  nextCursor: string | null
  unseenMissedCount: number
}

function parseHistoryLimit(raw: unknown): number {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return 20
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return 20
  return Math.min(parsed, 50)
}

/** 通话历史：仅返回当前用户参与的 direct 通话或创建/参加过的 meeting，按时间倒序翻页 */
export async function listCallHistory(
  deps: CallDeps,
  user: UserRow,
  query: { filter?: unknown; limit?: unknown; before?: unknown }
): Promise<CallHistoryResult> {
  // 先收口过期振铃，保证未接数量与状态即时准确；失败不阻断查询
  await sweepExpiredRingingCalls(deps)
  const filter = query.filter === 'missed' ? 'missed' : 'all'
  const limit = parseHistoryLimit(query.limit)
  const before = parseCallCursor(query.before)
  const rows = await deps.repos.calls.listHistoryForUser({
    userId: user.id,
    filter,
    limit,
    ...(before === undefined ? {} : { before })
  })

  // 批量补用户资料（peer / 姓名），避免逐条查
  const userIds = new Set<string>()
  for (const row of rows) {
    userIds.add(row.creatorId)
    if (row.calleeId !== null) userIds.add(row.calleeId)
  }
  const users = await deps.repos.users.findByIds([...userIds])

  const items: CallHistoryItem[] = rows.map((row) => {
    const missed = isMissedForMe(row, user.id)
    let direction: 'outgoing' | 'incoming' | null = null
    let peer: { id: string; name: string; dept: string } | null = null
    if (row.kind === 'direct') {
      direction = row.creatorId === user.id ? 'outgoing' : 'incoming'
      const peerId = row.creatorId === user.id ? row.calleeId : row.creatorId
      const profile = peerId === null ? undefined : users.get(peerId)
      if (profile !== undefined) {
        peer = { id: profile.id, name: profile.name, dept: profile.dept }
      }
    }
    return {
      id: row.id,
      kind: row.kind,
      mode: row.mode,
      status: row.status,
      title: row.title,
      conversationId: row.conversationId,
      direction,
      peer,
      creatorId: row.creatorId,
      creatorName: users.get(row.creatorId)?.name ?? '',
      calleeId: row.calleeId,
      calleeName: row.calleeId === null ? null : (users.get(row.calleeId)?.name ?? ''),
      createdAt: row.createdAt.toISOString(),
      acceptedAt: row.acceptedAt?.toISOString() ?? null,
      endedAt: row.endedAt?.toISOString() ?? null,
      durationSeconds: callDurationSeconds(row),
      missed,
      unseenMissed: missed && row.missedSeenAt === null
    }
  })

  const last = rows[rows.length - 1]
  const nextCursor = rows.length === limit && last !== undefined ? encodeCallCursor(last) : null
  const unseenMissedCount = await deps.repos.calls.countUnseenMissed(user.id)
  return { items, nextCursor, unseenMissedCount }
}

/** 标记当前用户所有未接来电为已查看（角标清零） */
export async function markMissedCallsSeen(
  deps: CallDeps,
  user: UserRow
): Promise<{ unseenMissedCount: number }> {
  await deps.repos.calls.markMissedSeen(user.id, nowOf(deps))
  return { unseenMissedCount: 0 }
}
