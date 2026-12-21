import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api, ApiError, type Me } from '../api.ts'

/**
 * 全局会话状态。
 * `load()` 是页面挂载时唯一需要调用的入口：它把 401 收敛成「未登录」，
 * 其余错误才向上抛，避免控制台里出现登录态探测的噪音。
 */
export const useSessionStore = defineStore('session', () => {
  const user = ref<Me | null>(null)
  // 初始就是 true：首帧先画骨架，不能靠 onMounted 恰好在首屏渲染前把 loading 打开
  // （那是运气，不是设计——一旦 load() 改成延后调用就会出现「未登录门」闪一下）
  const loading = ref(true)
  const loggingOut = ref(false)

  /** 探测当前会话；401 视为未登录，不当作异常 */
  async function load(): Promise<void> {
    loading.value = true
    try {
      const me = await api.get<Me | undefined>('/api/auth/me')
      // 200 但不是 JSON（比如代理配错、打到了另一个应用的 HTML 首页）不能当成已登录：
      // 否则界面会拿着 undefined 当 user 渲染直接白屏，而且用户会以为只是没登录
      if (me === undefined) {
        throw new ApiError(500, '服务端返回了非 JSON 响应，请检查 /api 代理')
      }
      user.value = me
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        user.value = null
        return
      }
      throw error
    } finally {
      loading.value = false
    }
  }

  /**
   * 登出：先让服务端销毁会话，再清本地状态。
   * - `loggingOut` 挡住连点造成的重复 POST（按钮上的 loading 是给用户看的同一件事）；
   * - 服务端失败（断网、5xx）也要清 `user`：否则用户点了退出却仍停在通讯录里，等于卡死。
   *   服务端 cookie 若还有效，重新进入会自动登录回来，代价可以接受。
   */
  async function logout(): Promise<void> {
    if (loggingOut.value) {
      return
    }
    loggingOut.value = true
    try {
      await api.post('/api/auth/logout')
    } catch (error) {
      console.warn('登出请求失败，已清空本地会话', error)
    } finally {
      user.value = null
      loggingOut.value = false
    }
  }

  return { user, loading, loggingOut, load, logout }
})
