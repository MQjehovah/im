/**
 * 工作台插件的接口封装：笔记（IM 代理 RAG）、Agent、日程、云盘。
 * 统一走 `api.ts`（自动带基路径 / cookie / 非 2xx 转 ApiError），下载接口单独读 blob。
 */

import { api, ApiError } from '../api.ts'
import { withBase } from './base.ts'
import {
  parseAgentSession,
  parseAgentStatus,
  parseCalendarEvent,
  parseCalendarEventList,
  parseDriveItem,
  parseDriveItems,
  parseDriveListing,
  parseRagNote,
  parseRagNoteSummary,
  parseRagNotebook,
  parseRagSearchHit,
  type AgentSession,
  type AgentStatus,
  type CalendarEvent,
  type DriveItem,
  type DriveListing,
  type RagNote,
  type RagNoteSummary,
  type RagNotebook,
  type RagSearchHit
} from './workbench.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function queryString(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value))
  }
  const text = search.toString()
  return text === '' ? '' : `?${text}`
}

function listFrom(raw: unknown, key: string): unknown[] {
  if (!isRecord(raw)) return []
  const value = raw[key]
  return Array.isArray(value) ? value : []
}

export interface EnabledPlugin {
  id: string
  name: string
  description: string
}

/** 当前 IM 后端启用的插件列表（用于工作台概览） */
export const systemApi = {
  async listPlugins(): Promise<EnabledPlugin[]> {
    const raw = await api.get<unknown>('/api/plugins')
    return listFrom(raw, 'plugins')
      .filter(isRecord)
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : '',
        name: typeof item.name === 'string' ? item.name : '',
        description: typeof item.description === 'string' ? item.description : ''
      }))
      .filter((item) => item.id !== '')
  }
}

/* -------------------------------------------------------------------------- */
/*  笔记（IM 后端 notes 插件代理 RAG）                                          */
/* -------------------------------------------------------------------------- */

export const notesApi = {
  async listNotebooks(): Promise<RagNotebook[]> {
    const raw = await api.get<unknown>('/api/notes/notebooks')
    return listFrom(raw, 'notebooks')
      .map(parseRagNotebook)
      .filter((item) => item.id !== '')
  },

  async listNotes(options: {
    notebookId?: string
    page?: number
    pageSize?: number
  } = {}): Promise<RagNoteSummary[]> {
    const raw = await api.get<unknown>(
      `/api/notes${queryString({
        notebook_id: options.notebookId,
        page: options.page ?? 1,
        page_size: options.pageSize ?? 100
      })}`
    )
    return listFrom(raw, 'items')
      .map(parseRagNoteSummary)
      .filter((item) => item.id !== '')
  },

  async listRecentNotes(limit = 12): Promise<RagNoteSummary[]> {
    const raw = await api.get<unknown>(`/api/notes/recent${queryString({ limit })}`)
    return listFrom(raw, 'items')
      .map(parseRagNoteSummary)
      .filter((item) => item.id !== '')
  },

  async getNote(id: string): Promise<RagNote> {
    const raw = await api.get<unknown>(`/api/notes/${encodeURIComponent(id)}`)
    return parseRagNote(raw)
  },

  async createNote(input: {
    title: string
    content: string
    notebookId?: string | null
  }): Promise<RagNote> {
    const body: Record<string, unknown> = {
      title: input.title,
      content: input.content
    }
    if (input.notebookId !== undefined && input.notebookId !== null && input.notebookId !== '') {
      body.notebook_id = input.notebookId
    }
    const raw = await api.post<unknown>('/api/notes', body)
    return parseRagNote(raw)
  },

  async updateNote(
    id: string,
    input: { title?: string; content?: string }
  ): Promise<RagNote> {
    const raw = await api.put<unknown>(`/api/notes/${encodeURIComponent(id)}`, input)
    return parseRagNote(raw)
  },

  async deleteNote(id: string): Promise<void> {
    await api.remove<void>(`/api/notes/${encodeURIComponent(id)}`)
  },

  async searchNotes(query: string, topK = 20): Promise<RagSearchHit[]> {
    const raw = await api.post<unknown>('/api/notes/search', { query, top_k: topK })
    return listFrom(raw, 'results')
      .map(parseRagSearchHit)
      .filter((item) => item.id !== '' || item.title !== '')
  },

  /** 记录最近访问；失败静默，不影响编辑 */
  async touchRecentNote(id: string): Promise<void> {
    try {
      await api.post(`/api/notes/${encodeURIComponent(id)}/recent`)
    } catch {
      // 最近访问不是关键路径
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  Agent（零号员工）                                                           */
/* -------------------------------------------------------------------------- */

export const agentApi = {
  async getStatus(): Promise<AgentStatus> {
    const raw = await api.get<unknown>('/api/agent/status')
    return parseAgentStatus(raw)
  },

  async listSessions(limit = 5): Promise<AgentSession[]> {
    const raw = await api.get<unknown>(`/api/agent/sessions${queryString({ limit })}`)
    return listFrom(raw, 'sessions')
      .map(parseAgentSession)
      .filter((item) => item.id !== '')
  },

  /** 工作台 AI 助手同步提问：服务端聚合 Agent 流式回答后返回 */
  async ask(
    message: string,
    sessionId?: string | null
  ): Promise<{ sessionId: string; content: string }> {
    const body: Record<string, unknown> = { message }
    if (sessionId !== undefined && sessionId !== null && sessionId !== '') {
      body.session_id = sessionId
    }
    const raw = await api.post<unknown>('/api/agent/ask', body)
    const record = isRecord(raw) ? raw : {}
    return {
      sessionId: typeof record.session_id === 'string' ? record.session_id : '',
      content: typeof record.content === 'string' ? record.content : ''
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  日程                                                                        */
/* -------------------------------------------------------------------------- */

export interface CalendarEventInput {
  title: string
  description: string
  location: string
  startAt: string
  endAt: string
  allDay: boolean
  remindMinutes: number | null
}

export const calendarApi = {
  async listEvents(from?: Date, to?: Date): Promise<CalendarEvent[]> {
    const raw = await api.get<unknown>(
      `/api/calendar/events${queryString({
        from: from?.toISOString(),
        to: to?.toISOString()
      })}`
    )
    return parseCalendarEventList(raw)
  },

  async createEvent(input: CalendarEventInput): Promise<CalendarEvent> {
    const raw = await api.post<unknown>('/api/calendar/events', input)
    return parseCalendarEvent(isRecord(raw) ? raw.event : raw)
  },

  async updateEvent(id: string, input: CalendarEventInput): Promise<CalendarEvent> {
    const raw = await api.patch<unknown>(
      `/api/calendar/events/${encodeURIComponent(id)}`,
      input
    )
    return parseCalendarEvent(isRecord(raw) ? raw.event : raw)
  },

  async deleteEvent(id: string): Promise<void> {
    await api.remove<void>(`/api/calendar/events/${encodeURIComponent(id)}`)
  }
}

/* -------------------------------------------------------------------------- */
/*  云盘                                                                        */
/* -------------------------------------------------------------------------- */

export const driveApi = {
  async listItems(parentId?: string | null): Promise<DriveListing> {
    const raw = await api.get<unknown>(
      `/api/drive/items${queryString({ parentId: parentId ?? undefined })}`
    )
    return parseDriveListing(raw)
  },

  async createFolder(name: string, parentId?: string | null): Promise<DriveItem> {
    const body: Record<string, unknown> = { name }
    if (parentId !== undefined && parentId !== null && parentId !== '') {
      body.parentId = parentId
    }
    const raw = await api.post<unknown>('/api/drive/folders', body)
    return parseDriveItem(isRecord(raw) ? raw.item : raw)
  },

  async uploadFile(file: File, parentId?: string | null): Promise<DriveItem> {
    const form = new FormData()
    if (parentId !== undefined && parentId !== null && parentId !== '') {
      form.append('parentId', parentId)
    }
    form.append('file', file, file.name)
    const raw = await api.postForm<unknown>('/api/drive/files', form)
    return parseDriveItem(isRecord(raw) ? raw.item : raw)
  },

  async renameItem(id: string, name: string): Promise<DriveItem> {
    const raw = await api.patch<unknown>(`/api/drive/items/${encodeURIComponent(id)}`, {
      name
    })
    return parseDriveItem(isRecord(raw) ? raw.item : raw)
  },

  async moveItem(id: string, parentId: string | null): Promise<DriveItem> {
    const raw = await api.patch<unknown>(`/api/drive/items/${encodeURIComponent(id)}`, {
      parentId
    })
    return parseDriveItem(isRecord(raw) ? raw.item : raw)
  },

  async deleteItem(id: string): Promise<void> {
    await api.remove<void>(`/api/drive/items/${encodeURIComponent(id)}`)
  },

  async listTrash(): Promise<DriveItem[]> {
    const raw = await api.get<unknown>('/api/drive/trash')
    return parseDriveItems(raw)
  },

  async restoreItem(id: string): Promise<DriveItem> {
    const raw = await api.post<unknown>(
      `/api/drive/items/${encodeURIComponent(id)}/restore`
    )
    return parseDriveItem(isRecord(raw) ? raw.item : raw)
  },

  async purgeItem(id: string): Promise<void> {
    await api.remove<void>(`/api/drive/items/${encodeURIComponent(id)}/purge`)
  },

  /** 走浏览器 cookie 下载二进制；非 2xx 时按 `{ error }` 转成 ApiError */
  async downloadItem(id: string): Promise<Blob> {
    const response = await fetch(
      withBase(`/api/drive/items/${encodeURIComponent(id)}/download`),
      { credentials: 'include' }
    )
    if (!response.ok) {
      let message = `下载失败（${response.status}）`
      try {
        const body = (await response.json()) as unknown
        if (isRecord(body) && typeof body.error === 'string' && body.error !== '') {
          message = body.error
        }
      } catch {
        // 响应不是 JSON 就用兜底文案
      }
      throw new ApiError(response.status, message)
    }
    return response.blob()
  }
}
