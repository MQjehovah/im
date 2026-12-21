import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { OFFLINE_PRESENCE, type PresenceEntry } from '../lib/presence.ts'
import { usePresenceStore } from './presence.ts'

function makeEntry(online: boolean, updatedAt: string | null): PresenceEntry {
  return {
    online,
    status: online ? 'online' : 'offline',
    customStatus: null,
    customEmoji: null,
    updatedAt
  }
}

function requestedIds(input: RequestInfo | URL): string[] {
  const url = new URL(String(input), 'http://localhost')
  return (url.searchParams.get('userIds') ?? '').split(',').filter((id) => id !== '')
}

/** 按请求里的 userIds 返回全在线状态，便于断言每次实际请求了哪些 id */
function presenceFetchMock(): ReturnType<typeof vi.fn> {
  return vi.fn(async (input: RequestInfo | URL) => {
    const presences: Record<string, PresenceEntry> = {}
    for (const id of requestedIds(input)) {
      presences[id] = makeEntry(true, '2026-12-22T10:00:00.000Z')
    }
    return new Response(JSON.stringify({ presences }), { status: 200 })
  })
}

describe('presence store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('watchUsers requests every new user in chunks of at most 200', async () => {
    const fetchMock = presenceFetchMock()
    vi.stubGlobal('fetch', fetchMock)

    const store = usePresenceStore()
    const ids = Array.from({ length: 316 }, (_, index) => `u${index}`)
    store.watchUsers(ids)

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(Object.keys(store.entries)).toHaveLength(316)
    })
    const chunks = fetchMock.mock.calls.map(([input]) => requestedIds(input as RequestInfo | URL))
    expect(chunks.map((chunk) => chunk.length)).toEqual([200, 116])
    expect(chunks.flat()).toEqual(ids)
    expect(store.entryOf('u200').online).toBe(true)
    expect(store.entryOf('u315').online).toBe(true)

    // 重复订阅同一批用户不再发请求
    store.watchUsers(ids)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('refreshWatched refreshes all watched users across chunks', async () => {
    const fetchMock = presenceFetchMock()
    vi.stubGlobal('fetch', fetchMock)

    const store = usePresenceStore()
    const ids = Array.from({ length: 316 }, (_, index) => `u${index}`)
    await store.loadPresence(ids)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    fetchMock.mockClear()

    await store.refreshWatched()
    const chunks = fetchMock.mock.calls.map(([input]) => requestedIds(input as RequestInfo | URL))
    expect(chunks.map((chunk) => chunk.length)).toEqual([200, 116])
    expect(chunks.flat()).toEqual(ids)
    expect(store.entryOf('u200').online).toBe(true)
    expect(store.entryOf('u315').online).toBe(true)
  })

  it('reset discards in-flight chunk responses and stops further chunks', async () => {
    const resolvers: Array<(response: Response) => void> = []
    let callCount = 0
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      callCount += 1
      if (callCount === 1) {
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve)
        })
      }
      const presences: Record<string, PresenceEntry> = {}
      for (const id of requestedIds(input)) {
        presences[id] = makeEntry(true, '2026-12-22T10:00:00.000Z')
      }
      return Promise.resolve(new Response(JSON.stringify({ presences }), { status: 200 }))
    })
    vi.stubGlobal('fetch', fetchMock)

    const store = usePresenceStore()
    const ids = Array.from({ length: 201 }, (_, index) => `u${index}`)
    const pending = store.loadPresence(ids)
    await vi.waitFor(() => expect(resolvers).toHaveLength(1))
    store.reset()
    resolvers[0]?.(
      new Response(JSON.stringify({ presences: { u0: makeEntry(true, '2026-12-22T10:00:00.000Z') } }), {
        status: 200
      })
    )
    await pending

    expect(store.entries).toEqual({})
    expect(store.entryOf('u0')).toEqual(OFFLINE_PRESENCE)
    // reset 后第一块的旧响应丢弃，也不再继续请求第二块
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await store.refreshWatched()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
