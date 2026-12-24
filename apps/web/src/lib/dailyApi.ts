import { api } from '../api.ts'
import { parseDailyBrief, type DailyBrief, type DailyChatMessage } from './daily.ts'

/** 工作台 AI 助手会话 id（Market 零号员工会话；清空对话后重新开始） */
let aiConversationId = ''

export function resetAiConversation(): void {
  aiConversationId = ''
}

/** AI 每日工作台接口：GET 命中缓存，POST 强制重新分析；ask 为置顶 AI 助手问答（经市场会话运行时） */
export const dailyApi = {
  async getToday(): Promise<DailyBrief> {
    const raw = await api.get<unknown>('/api/daily/today')
    return parseDailyBrief(raw)
  },

  async refresh(): Promise<DailyBrief> {
    const raw = await api.post<unknown>('/api/daily/refresh')
    return parseDailyBrief(raw)
  },

  async ask(message: string, history: readonly DailyChatMessage[] = []): Promise<string> {
    const raw = await api.post<unknown>('/api/ai/ask', {
      message,
      history: history.slice(-6),
      ...(aiConversationId === '' ? {} : { conversation_id: aiConversationId })
    })
    if (typeof raw === 'object' && raw !== null) {
      const record = raw as { content?: unknown; conversation_id?: unknown }
      if (typeof record.conversation_id === 'string' && record.conversation_id !== '') {
        aiConversationId = record.conversation_id
      }
      if (typeof record.content === 'string') return record.content
    }
    return ''
  }
}
