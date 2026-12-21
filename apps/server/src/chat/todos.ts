import type { GroupTodoRow, Repos } from '../repos/types.ts'
import { ChatError } from './errors.ts'

/**
 * 群待办（业务层）。
 *
 * 权限模型：
 * - **不是成员** → 404「会话不存在」（不泄露群是否存在），所有接口一致；
 * - **创建**：任何成员都可以；
 * - **勾选完成**：创建者或被指派人才能点；其他成员 403
 *   （被指派人自己能勾掉，创建者也能替对方确认，避免「对方已做完但没点」卡住）；
 * - **删除**：创建者或群主/管理员；其他成员 403。
 *
 * 待办不是消息：不占 seq、不进 Message 表，删除就是真的删除（历史审计另有落点）。
 */

/** 待办文本上限（按字符计，与前端 maxlength 一致） */
export const GROUP_TODO_TEXT_MAX_LENGTH = 500

/** 群不存在 / 调用者不是成员：两种情况用同一句文案 */
const GROUP_NOT_FOUND = '会话不存在'

/** 待办不存在（或不属于该会话）：与「非成员」区分开，但同样不泄露其它群的数据 */
const TODO_NOT_FOUND = '待办不存在'

/** 业务层依赖：角色判定 + 待办表 + 成员列表 */
export type GroupTodoDeps = Pick<Repos, 'groups' | 'conversations' | 'todos'>

/** 前端直接消费的待办形状：保持仓储行不变（Date 经 JSON 序列化成 ISO） */
export type GroupTodoItem = GroupTodoRow

/**
 * 规范化待办文本：trim 后 1–500 字；空文本 400（待办不能是空的）。
 * 超长不静默截断：用户写了什么就应该看到什么，截断会悄悄改掉他的原话。
 */
export function normalizeTodoText(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new ChatError('待办内容必须是字符串', 400)
  }
  const text = raw.trim()
  if (text === '') {
    throw new ChatError('待办内容不能为空', 400)
  }
  if (Array.from(text).length > GROUP_TODO_TEXT_MAX_LENGTH) {
    throw new ChatError(`待办内容不能超过 ${GROUP_TODO_TEXT_MAX_LENGTH} 字`, 400)
  }
  return text
}

/** 指派对象：undefined / null / 空串都表示「不指定」 */
function normalizeAssignee(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string') {
    throw new ChatError('被指派人格式不正确', 400)
  }
  const id = raw.trim()
  return id === '' ? null : id
}

export interface CreateTodoInput {
  conversationId: string
  userId: string
  text: unknown
  assigneeId?: unknown
}

/**
 * 创建待办：任何成员都可以。
 * 被指派人必须在群里——指派给一个不在群里的人，这条待办永远不会有人认领。
 */
export async function createGroupTodo(
  deps: GroupTodoDeps,
  input: CreateTodoInput
): Promise<GroupTodoItem> {
  if ((await deps.groups.roleOf(input.conversationId, input.userId)) === null) {
    throw new ChatError(GROUP_NOT_FOUND, 404)
  }

  const text = normalizeTodoText(input.text)
  const assigneeId = normalizeAssignee(input.assigneeId)
  if (assigneeId !== null) {
    const memberIds = await deps.conversations.memberIds(input.conversationId)
    if (!memberIds.includes(assigneeId)) {
      throw new ChatError('被指派人不在群里', 400)
    }
  }

  return deps.todos.create({
    conversationId: input.conversationId,
    creatorId: input.userId,
    text,
    assigneeId
  })
}

export interface ListTodosInput {
  conversationId: string
  userId: string
  /** `?done=false` 只看未完成；解析失败按「不过滤」处理 */
  done?: unknown
}

/** 解析 `?done=`：只认字符串 'true' / 'false'，其它值不过滤 */
export function parseTodoDoneFilter(raw: unknown): boolean | undefined {
  if (raw === 'true') return true
  if (raw === 'false') return false
  return undefined
}

/** 列出待办：非成员 404；未完成在前、已完成置底（仓储保证顺序） */
export async function listGroupTodos(
  deps: GroupTodoDeps,
  input: ListTodosInput
): Promise<{ todos: GroupTodoItem[] }> {
  if ((await deps.groups.roleOf(input.conversationId, input.userId)) === null) {
    throw new ChatError(GROUP_NOT_FOUND, 404)
  }

  const done = parseTodoDoneFilter(input.done)
  const todos = await deps.todos.list({
    conversationId: input.conversationId,
    ...(done === undefined ? {} : { done })
  })
  return { todos }
}

/** 取待办并核对它确实属于这个会话；不存在/跨会话统一 404 */
async function requireTodo(
  deps: GroupTodoDeps,
  conversationId: string,
  todoId: string
): Promise<GroupTodoRow> {
  const todo = await deps.todos.findById(todoId)
  if (todo === null || todo.conversationId !== conversationId) {
    throw new ChatError(TODO_NOT_FOUND, 404)
  }
  return todo
}

export interface SetTodoDoneInput {
  conversationId: string
  todoId: string
  userId: string
  done: unknown
}

/**
 * 勾选 / 取消完成：创建者或被指派人。
 *
 * 权限判断顺序：非成员 404 → 待办不存在 404 → 不是创建者/被指派人 403。
 * 先判成员是为了让「外人」拿不到「这条待办存在」的信号。
 */
export async function setGroupTodoDone(
  deps: GroupTodoDeps,
  input: SetTodoDoneInput
): Promise<GroupTodoItem> {
  if ((await deps.groups.roleOf(input.conversationId, input.userId)) === null) {
    throw new ChatError(GROUP_NOT_FOUND, 404)
  }
  const todo = await requireTodo(deps, input.conversationId, input.todoId)

  if (todo.creatorId !== input.userId && todo.assigneeId !== input.userId) {
    throw new ChatError('只有创建者或被指派人可以完成该待办', 403)
  }
  if (typeof input.done !== 'boolean') {
    throw new ChatError('done 必须是布尔值', 400)
  }

  const updated = await deps.todos.setDone({
    id: todo.id,
    done: input.done,
    // 取消完成时把「谁完成的」一起清掉，避免已完成痕迹残留在未完成行上
    doneBy: input.done ? input.userId : null,
    doneAt: input.done ? new Date() : null
  })
  if (updated === null) {
    // 并发删除：刚读到的行在写入前没了，按不存在处理
    throw new ChatError(TODO_NOT_FOUND, 404)
  }
  return updated
}

export interface RemoveTodoInput {
  conversationId: string
  todoId: string
  userId: string
}

/** 删除待办：创建者或群主/管理员；其它成员 403 */
export async function removeGroupTodo(
  deps: GroupTodoDeps,
  input: RemoveTodoInput
): Promise<void> {
  const role = await deps.groups.roleOf(input.conversationId, input.userId)
  if (role === null) {
    throw new ChatError(GROUP_NOT_FOUND, 404)
  }
  const todo = await requireTodo(deps, input.conversationId, input.todoId)

  const isCreator = todo.creatorId === input.userId
  const isManager = role === 'owner' || role === 'admin'
  if (!isCreator && !isManager) {
    throw new ChatError('只有创建者或群主/管理员可以删除该待办', 403)
  }

  await deps.todos.remove(todo.id)
}
