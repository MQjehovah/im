import type { ConversationRow, GroupRole, Repos } from '../repos/types.ts'
import { ChatError } from './errors.ts'

/**
 * 群业务层：建群、拉人、踢人、退群、改名。
 *
 * 权限模型只有一条主线：
 * - **不是成员** → 一律 404，文案与「会话不存在」完全一致，
 *   调用方无法通过状态码或文案判断「这个群存在但你没权限」。
 * - **是成员但只是 member** → 403，管理员操作（拉人/踢人/改名）不开放给普通成员。
 *
 * 人数上限在业务层判断（仓储只负责落库）：含群主在内最多 500 人。
 */
export type GroupDeps = Pick<Repos, 'groups' | 'conversations' | 'users'>

/** 群名长度上限（按 JS 字符计，与前端 maxlength 口径一致） */
export const GROUP_NAME_MAX_LENGTH = 50

/** 群成员上限（含群主） */
export const GROUP_MEMBER_LIMIT = 500

/** 群不存在 / 调用者不是成员：两种情况用同一句文案，避免泄露群是否存在 */
const GROUP_NOT_FOUND = '会话不存在'

/** 名字去空白后必须是 1–50 字；返回规范化后的名字 */
function normalizeGroupName(raw: string): string {
  // 运行时兜底：调用方可能绕过 TS 传进非字符串（例如旧客户端）
  if (typeof raw !== 'string') {
    throw new ChatError('群名不能为空', 400)
  }
  const name = raw.trim()
  if (name === '') {
    throw new ChatError('群名不能为空', 400)
  }
  if (name.length > GROUP_NAME_MAX_LENGTH) {
    throw new ChatError(`群名不能超过 ${GROUP_NAME_MAX_LENGTH} 字`, 400)
  }
  return name
}

/** 成员 id 去重；非数组直接按参数错误处理，避免后续 `findById(undefined)` */
function uniqueIds(ids: string[]): string[] {
  if (!Array.isArray(ids)) {
    throw new ChatError('成员列表格式不正确', 400)
  }
  return [...new Set(ids)]
}

/** 逐个确认用户存在；任何一个人不存在都按 404 处理，不建半截群、不加半截人 */
async function assertUsersExist(deps: GroupDeps, userIds: string[]): Promise<void> {
  if (userIds.length === 0) return
  const rows = await Promise.all(userIds.map((id) => deps.users.findById(id)))
  if (rows.some((row) => row === null)) {
    throw new ChatError('成员不存在', 404)
  }
}

/**
 * 校验调用者有管理权限，返回其角色。
 * 先判「是不是成员」再判角色：非成员必须是 404，不能因为「不是 owner」而返回 403。
 */
async function requireGroupManager(
  deps: GroupDeps,
  conversationId: string,
  userId: string
): Promise<GroupRole> {
  const role = await deps.groups.roleOf(conversationId, userId)
  if (role === null) {
    throw new ChatError(GROUP_NOT_FOUND, 404)
  }
  if (role === 'member') {
    throw new ChatError('只有群主或管理员可以执行该操作', 403)
  }
  return role
}

export interface CreateGroupInput {
  userId: string
  name: string
  /** 其他成员；含自己时会被去重排除 */
  memberIds: string[]
}

/**
 * 建群：调用者自动成为群主。
 * 名字先 trim 再校验 1–50 字；成员去重、排除自己，含自己的总数不超过 500。
 */
export async function createGroup(
  deps: GroupDeps,
  p: CreateGroupInput
): Promise<ConversationRow> {
  const name = normalizeGroupName(p.name)
  const memberIds = uniqueIds(p.memberIds).filter((id) => id !== p.userId)

  // 上限先于存在性校验：超限是「请求本身不合法」，不该因为成员 id 是否真实而改变状态码
  if (memberIds.length + 1 > GROUP_MEMBER_LIMIT) {
    throw new ChatError(`群成员不能超过 ${GROUP_MEMBER_LIMIT} 人`, 400)
  }
  await assertUsersExist(deps, memberIds)

  return deps.groups.createGroup({ ownerId: p.userId, name, memberIds })
}

export interface AddMembersInput {
  conversationId: string
  userId: string
  memberIds: string[]
}

/**
 * 拉人：仅 owner/admin。
 * 已在群里的人由仓储计入 `skipped`（不报错）；新人写入当前 `lastSeq` 作为 joinedSeq。
 * 人数上限只算「真正会新增的人」，重复拉同一批已满员群不会被误判为超限。
 */
export async function addMembers(
  deps: GroupDeps,
  p: AddMembersInput
): Promise<{ added: number; skipped: number }> {
  await requireGroupManager(deps, p.conversationId, p.userId)

  const requested = uniqueIds(p.memberIds)
  if (requested.length === 0) return { added: 0, skipped: 0 }

  const members = await deps.groups.listMembers(p.conversationId)
  const existing = new Set(members.map((row) => row.userId))
  const fresh = requested.filter((id) => !existing.has(id))

  if (members.length + fresh.length > GROUP_MEMBER_LIMIT) {
    throw new ChatError(`群成员不能超过 ${GROUP_MEMBER_LIMIT} 人`, 400)
  }
  await assertUsersExist(deps, fresh)

  return deps.groups.addMembers(p.conversationId, requested)
}

export interface RemoveMemberInput {
  conversationId: string
  userId: string
  targetId: string
}

/**
 * 踢人：仅 owner/admin。
 * 不能踢自己（退群走 `leaveGroup`，否则 owner 会留下一个没有群主的群）；群主不能被踢。
 * 目标不在群里 → 404，与「非成员」同一口径。
 */
export async function removeMember(
  deps: GroupDeps,
  p: RemoveMemberInput
): Promise<{ ok: true }> {
  await requireGroupManager(deps, p.conversationId, p.userId)

  if (p.targetId === p.userId) {
    throw new ChatError('不能把自己移出群聊，请使用退群', 400)
  }

  const targetRole = await deps.groups.roleOf(p.conversationId, p.targetId)
  if (targetRole === null) {
    throw new ChatError('成员不存在', 404)
  }
  if (targetRole === 'owner') {
    throw new ChatError('不能移除群主', 403)
  }

  await deps.groups.removeMember(p.conversationId, p.targetId)
  return { ok: true }
}

export interface LeaveGroupInput {
  conversationId: string
  userId: string
}

export interface LeaveGroupResult {
  /** 群主退出时接手的新群主；普通成员退出或群已空为 null */
  transferredTo: string | null
}

/**
 * 退群：任何成员都可以。
 *
 * 群主退出时不能留下「没有群主」的群：按入群先后把群主转给最早的 admin，
 * 没有 admin 就转给最早的 member，并在返回值里告诉调用方转给了谁。
 * 最后一人退出时把群标记为 inactive（不物理删除，历史仍可追溯）。
 */
export async function leaveGroup(
  deps: GroupDeps,
  p: LeaveGroupInput
): Promise<LeaveGroupResult> {
  const role = await deps.groups.roleOf(p.conversationId, p.userId)
  if (role === null) {
    throw new ChatError(GROUP_NOT_FOUND, 404)
  }

  const members = await deps.groups.listMembers(p.conversationId)

  // 只剩自己：直接退出并把群置为 inactive
  if (members.length <= 1) {
    await deps.groups.removeMember(p.conversationId, p.userId)
    await deps.groups.deactivate(p.conversationId)
    return { transferredTo: null }
  }

  let transferredTo: string | null = null
  if (role === 'owner') {
    // listMembers 已按 joinedSeq 升序；同一批入群时按 userId，顺序稳定可复现
    const candidates = members.filter((row) => row.userId !== p.userId)
    const successor =
      candidates.find((row) => row.role === 'admin') ??
      candidates.find((row) => row.role === 'member') ??
      candidates[0]

    if (successor === undefined) {
      // 理论上不可达：members.length > 1 且已排除自己，必然还有别人
      throw new ChatError('群主转让失败', 500)
    }
    // 先转移再移除：任何时刻群里都恰好有一个 owner
    await deps.groups.transferOwner(p.conversationId, successor.userId)
    transferredTo = successor.userId
  }

  await deps.groups.removeMember(p.conversationId, p.userId)
  return { transferredTo }
}

export interface RenameGroupInput {
  conversationId: string
  userId: string
  name: string
}

/** 改名：仅 owner/admin；名字先 trim 再校验 1–50 字。返回更新后的会话行 */
export async function renameGroup(
  deps: GroupDeps,
  p: RenameGroupInput
): Promise<ConversationRow> {
  await requireGroupManager(deps, p.conversationId, p.userId)

  const name = normalizeGroupName(p.name)
  await deps.groups.renameGroup(p.conversationId, name)

  const conversation = await deps.conversations.findById(p.conversationId)
  if (conversation === null) {
    // 是成员就一定有会话；仍按 404 处理，避免把内部不一致暴露出去
    throw new ChatError(GROUP_NOT_FOUND, 404)
  }
  return conversation
}

/** 成员列表项：成员行 + 用户资料，供群信息面板直接渲染 */
export interface GroupMemberProfile {
  id: string
  name: string
  /** 工号：@ 选择器要按姓名或工号过滤成员 */
  ssoSub: string
  dept: string
  role: GroupRole
  /**
   * 该成员已读到的 seq：前端用它批量算「自己发的消息有几人已读」，
   * 不为每条消息单独请求一次（群消息一屏 30 条，逐条问就是 30 个请求）。
   */
  lastReadSeq: number
}

/**
 * 群成员列表：非成员 404。
 *
 * 用户资料用 `findByIds` 一次取齐——逐条 `findById` 是 N+1，500 人的群会多打 500 次库。
 * 用户行缺失（账号被物理删除等异常）时仍返回该成员，用中文占位名兜底，
 * 否则群信息面板会少一个人，人数对不上。
 */
export async function listGroupMembers(
  deps: GroupDeps,
  p: { conversationId: string; userId: string }
): Promise<GroupMemberProfile[]> {
  if ((await deps.groups.roleOf(p.conversationId, p.userId)) === null) {
    throw new ChatError(GROUP_NOT_FOUND, 404)
  }

  const members = await deps.groups.listMembers(p.conversationId)
  if (members.length === 0) return []

  const profiles = await deps.users.findByIds(members.map((row) => row.userId))
  return members.map((row) => {
    const user = profiles.get(row.userId)
    return {
      id: row.userId,
      name: user?.name ?? '未知用户',
      ssoSub: user?.ssoSub ?? '',
      dept: user?.dept ?? '',
      role: row.role,
      lastReadSeq: row.lastReadSeq
    }
  })
}
