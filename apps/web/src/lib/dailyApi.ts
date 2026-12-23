import { api } from '../api.ts'
import { parseDailyBrief, type DailyBrief, type DailyChatMessage } from './daily.ts'

/** AI 每日工作台接口：GET 命中缓存，POST 强制重新分析；ask 为置顶 AI 助手问答 */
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
    const raw = await api.post<unknown>('/api/daily/ask', {
      message,
      history: history.slice(-6)
    })
    if (typeof raw === 'object' && raw !== null) {
      const content = (raw as { content?: unknown }).content
      if (typeof content === 'string') return content
    }
    return ''
  }
}
