import { ref } from 'vue'
import { defineStore } from 'pinia'
import { api, ApiError } from '../api.ts'
import {
  OFFLINE_PRESENCE,
  isPresenceEntry,
  type PresenceEntry,
  type PresenceStatus
} from '../lib/presence.ts'
import { useSessionStore } from './session.ts'

/** 批量查询上限：与服务端 `GET /api/presence` 的「最多 200 个」保持一致 */
const MAX_PRESENCE_USER_IDS = 200

const SAVE_PRESENCE_FALLBACK_ERROR = '保存个人状态失败，请稍后重试'

/** `PUT /api/me/presence` 的入参：ttlSeconds 缺省不改到期时间、null 不过期 */
export interface PresenceUpdateInput {
  status: Exclude<PresenceStatus, 'offline'>
  customStatus?: string | null
  customEmoji?: string | null
  ttlSeconds?: number | null
}

/** 去空白、去重并保持首次出现顺序 */
function normalizeUserIds(userIds: readonly string[]): string[] {
  const seen = new Set<string>()
  const ids: string[] = []
  for (const raw of userIds) {
    const id = raw.trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

/** 新条目的 updatedAt 是否严格早于现有条目；任一方为空或无法解析时视为不旧（可覆盖） */
function isOlderEntry(existing: PresenceEntry | undefined, incoming: PresenceEntry): boolean {
  if (existing === undefined) return false
  if (existing.updatedAt === null || incoming.updatedAt === null) return false
  const existingTime = Date.parse(existing.updatedAt)
  const incomingTime = Date.parse(incoming.updatedAt)
  if (Number.isNaN(existingTime) || Number.isNaN(incomingTime)) return false
  return incomingTime < existingTime
}

function sameEntry(a: PresenceEntry, b: PresenceEntry): boolean {
  return (
    a.online === b.online &&
    a.status === b.status &&
    a.customStatus === b.customStatus &&
    a.customEmoji === b.customEmoji &&
    a.updatedAt === b.updatedAt
  )
}

/**
 * 在线状态缓存与轮询兜底。
 *
 * 组件通过 `watchUsers` 订阅需要展示的用户，store 批量拉取并缓存；
 * WS `presence_updated` 由 chat store 转发到 `applyEvent` 即时更新。
 * 只依赖 api / session / lib，不反向 import chat store，避免循环依赖。
 */
export const usePresenceStore = defineStore('presence', () => {
  /** userId → 最近一次确认的状态 */
  const entries = ref<Record<string, PresenceEntry>>({})
  /** 最近一次 `updatePresence` 失败的中文提示；成功后清空 */
  const lastError = ref('')
  /** 已被组件订阅（需要轮询刷新）的用户 id；非响应式即可 */
  const watchedIds = new Set<string>()

  /**
   * 请求世代号：同一用户被更晚发起的请求或 WS 事件写入后，
   * 更早的在途响应即使后到也不得覆盖（防止旧响应盖掉新状态）。
   */
  let requestSeq = 0
  /** 每个用户最近一次写入所对应的世代号 */
  const appliedGen = new Map<string, number>()
  /** 会话纪元：reset（登出/切换账号）后递增，之前发出的在途响应全部丢弃 */
  let sessionEpoch = 0

  function entryOf(userId: string): PresenceEntry {
    return entries.value[userId] ?? OFFLINE_PRESENCE
  }

  /** 合并单条状态：时间戳更旧的丢弃；内容未变不替换对象，避免无意义触发响应式更新 */
  function mergeEntry(userId: string, incoming: PresenceEntry): void {
    const existing = entries.value[userId]
    if (existing !== undefined) {
      if (isOlderEntry(existing, incoming)) return
      if (sameEntry(existing, incoming)) return
    }
    entries.value = { ...entries.value, [userId]: { ...incoming } }
  }

  /** 拉取单块（≤200 个 id）并合并；失败静默，由轮询兜底 */
  async function fetchPresenceChunk(
    userIds: readonly string[],
    gen: number,
    epoch: number
  ): Promise<void> {
    try {
      const result = await api.get<{ presences?: unknown }>(
        `/api/presence?userIds=${encodeURIComponent(userIds.join(','))}`
      )
      // reset 之后返回的旧响应整块丢弃，避免把上一个账号的状态带回新会话
      if (epoch !== sessionEpoch) return
      const presences = result?.presences
      if (typeof presences !== 'object' || presences === null) return
      for (const [id, raw] of Object.entries(presences)) {
        if (!isPresenceEntry(raw)) continue
        // 同一 id 已被更晚发起的请求或 WS 事件写入：旧响应跳过该用户
        if ((appliedGen.get(id) ?? 0) > gen) continue
        mergeEntry(id, raw)
        appliedGen.set(id, gen)
      }
    } catch (err) {
      if (epoch === sessionEpoch) console.warn('拉取在线状态失败，等待下次轮询重试', err)
    }
  }

  /**
   * 对已归一化、已登记的 id 顺序分块请求（每块 ≤200 个），一次调用共用一个请求世代。
   * reset 后立即停止后续分块；某块失败不影响其它分块。
   */
  async function requestPresence(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return
    const epoch = sessionEpoch
    const gen = ++requestSeq
    for (let start = 0; start < ids.length; start += MAX_PRESENCE_USER_IDS) {
      if (epoch !== sessionEpoch) return
      const chunk = ids.slice(start, start + MAX_PRESENCE_USER_IDS)
      await fetchPresenceChunk(chunk, gen, epoch)
    }
  }

  /**
   * 批量拉取在线状态并合并进缓存（保留其它用户已有缓存）。
   * 超过单次 200 个上限时自动分块顺序拉取，保证所有 id 都被实际请求。
   * 请求失败静默：轮询会兜底，不弹全局错误打断聊天。
   */
  async function loadPresence(userIds: readonly string[]): Promise<void> {
    const ids = normalizeUserIds(userIds)
    if (ids.length === 0) return
    for (const id of ids) watchedIds.add(id)
    await requestPresence(ids)
  }

  /** 订阅一批用户：只对新增 id 发起一次拉取；组件可重复调用 */
  function watchUsers(userIds: readonly string[]): void {
    const fresh: string[] = []
    for (const id of normalizeUserIds(userIds)) {
      if (watchedIds.has(id)) continue
      watchedIds.add(id)
      fresh.push(id)
    }
    if (fresh.length > 0) void requestPresence(fresh)
  }

  /** 轮询/重连/回到前台时刷新全部已订阅用户（按 200 个一块遍历；无订阅不发请求） */
  async function refreshWatched(): Promise<void> {
    if (watchedIds.size === 0) return
    await requestPresence(Array.from(watchedIds))
  }

  /** 保存本人手工状态与自定义状态；失败写入 lastError 并返回 false */
  async function updatePresence(input: PresenceUpdateInput): Promise<boolean> {
    lastError.value = ''
    try {
      await api.put<{ presence?: unknown }>('/api/me/presence', input)
    } catch (err) {
      lastError.value = err instanceof ApiError ? err.message : SAVE_PRESENCE_FALLBACK_ERROR
      console.warn('保存个人状态失败', err)
      return false
    }
    const selfId = useSessionStore().user?.id
    if (selfId !== undefined && selfId !== '') await loadPresence([selfId])
    return true
  }

  /** WS `presence_updated`：按时间戳防旧覆盖写入缓存 */
  function applyEvent(userId: string, entry: PresenceEntry): void {
    if (userId.trim() === '') return
    const existing = entries.value[userId]
    if (existing !== undefined) {
      if (isOlderEntry(existing, entry)) return
      if (sameEntry(existing, entry)) return
    }
    // WS 事件视为比当前所有在途请求更新：先前发出的请求后到时不得覆盖
    appliedGen.set(userId, requestSeq + 1)
    mergeEntry(userId, entry)
  }

  /** 登出/切换账号：清空缓存与订阅、停止把在途响应写入缓存 */
  function reset(): void {
    sessionEpoch += 1
    entries.value = {}
    watchedIds.clear()
    appliedGen.clear()
    lastError.value = ''
  }

  return {
    entries,
    lastError,
    entryOf,
    loadPresence,
    watchUsers,
    refreshWatched,
    updatePresence,
    applyEvent,
    reset
  }
})
