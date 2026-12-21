import { ref } from 'vue'
import { defineStore } from 'pinia'
import { api, ApiError } from '../api.ts'
import type { CallHistoryFilter, CallHistoryItem } from '../lib/callHistory.ts'

export interface CallHistoryResponse {
  items: CallHistoryItem[]
  nextCursor: string | null
  unseenMissedCount: number
}

const PAGE_SIZE = 20

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback
}

/**
 * 通话历史 / 未接来电角标。
 *
 * 与 `stores/call.ts`（负责正在进行的通话状态机）分开：
 * 这里只做列表、分页、未接计数与已读，不依赖 call store，避免循环依赖。
 */
export const useCallHistoryStore = defineStore('callHistory', () => {
  const items = ref<CallHistoryItem[]>([])
  const nextCursor = ref<string | null>(null)
  const filter = ref<CallHistoryFilter>('all')
  const loading = ref(false)
  const loadingMore = ref(false)
  const loaded = ref(false)
  const error = ref('')
  const unseenMissedCount = ref(0)

  /** 拉取一页；reset=true 时替换列表，否则追加并按 id 去重 */
  async function load(options: { reset?: boolean } = {}): Promise<void> {
    const reset = options.reset !== false
    if (reset) {
      loading.value = true
      error.value = ''
    } else {
      if (loadingMore.value || nextCursor.value === null) return
      loadingMore.value = true
    }
    try {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), filter: filter.value })
      if (!reset && nextCursor.value !== null) params.set('before', nextCursor.value)
      const result = await api.get<CallHistoryResponse>(`/api/calls/history?${params.toString()}`)
      if (reset) {
        items.value = result.items
      } else {
        const seen = new Set(items.value.map((item) => item.id))
        items.value = [...items.value, ...result.items.filter((item) => !seen.has(item.id))]
      }
      nextCursor.value = result.nextCursor
      unseenMissedCount.value = result.unseenMissedCount
      loaded.value = true
      error.value = ''
    } catch (err) {
      if (reset) {
        error.value = messageOf(err, '加载通话记录失败，请稍后重试')
      }
    } finally {
      loading.value = false
      loadingMore.value = false
    }
  }

  async function loadMore(): Promise<void> {
    await load({ reset: false })
  }

  async function setFilter(next: CallHistoryFilter): Promise<void> {
    if (filter.value === next) return
    filter.value = next
    await load({ reset: true })
  }

  /** 通过轻量接口刷新未接数量（WS 事件/登录后兜底；失败静默） */
  async function refreshUnseen(): Promise<void> {
    try {
      const result = await api.get<{ calls?: unknown; unseenMissedCount?: number }>(
        '/api/calls/incoming'
      )
      if (typeof result.unseenMissedCount === 'number') {
        unseenMissedCount.value = result.unseenMissedCount
      }
    } catch {
      // 角标刷新失败不影响聊天/通话主流程
    }
  }

  /** 清零未接角标：标记服务端已查看，并把当前列表条目的未读标记去掉 */
  async function markSeen(): Promise<void> {
    const hasUnseenItems = items.value.some((item) => item.unseenMissed)
    if (unseenMissedCount.value === 0 && !hasUnseenItems) return
    try {
      await api.post('/api/calls/missed/read')
      unseenMissedCount.value = 0
      items.value = items.value.map((item) =>
        item.unseenMissed ? { ...item, unseenMissed: false } : item
      )
    } catch {
      // 标记失败保留角标，下次进入通话页再试
    }
  }

  /** 新通话事件到达时，如果通话页已加载则刷新第一页 */
  async function reloadIfLoaded(): Promise<void> {
    if (!loaded.value) return
    await load({ reset: true })
  }

  function reset(): void {
    items.value = []
    nextCursor.value = null
    filter.value = 'all'
    loading.value = false
    loadingMore.value = false
    loaded.value = false
    error.value = ''
    unseenMissedCount.value = 0
  }

  return {
    items,
    nextCursor,
    filter,
    loading,
    loadingMore,
    loaded,
    error,
    unseenMissedCount,
    load,
    loadMore,
    setFilter,
    refreshUnseen,
    markSeen,
    reloadIfLoaded,
    reset
  }
})
