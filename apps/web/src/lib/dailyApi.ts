import { api } from '../api.ts'
import { parseDailyBrief, type DailyBrief } from './daily.ts'

/** AI 每日工作台接口：GET 命中缓存，POST 强制重新分析 */
export const dailyApi = {
  async getToday(): Promise<DailyBrief> {
    const raw = await api.get<unknown>('/api/daily/today')
    return parseDailyBrief(raw)
  },

  async refresh(): Promise<DailyBrief> {
    const raw = await api.post<unknown>('/api/daily/refresh')
    return parseDailyBrief(raw)
  }
}
