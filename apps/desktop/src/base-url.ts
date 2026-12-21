/**
 * 地址规整与站内 API 拼接（纯函数，不 import electron，方便单测）。
 *
 * 生产部署是 `https://ai.xzrobot.com/im/`：nginx 把 `/im` 前缀剥掉再转发，
 * 所以桌面端访问服务端时**必须自己带上 `/im`**，否则会打到同域下的别的服务。
 */

/**
 * 只接受 http/https，解析失败或别的协议退回 null（调用方再退默认地址）。
 *
 * 返回的 base **一定以 `/` 结尾**，且保留子路径：`https://ai.xzrobot.com/im`
 * 会补成 `https://ai.xzrobot.com/im/`，这样 `apiUrl` 直接拼接不会少斜杠。
 */
export function normalizeAppUrl(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === '') return null
  try {
    const url = new URL(raw.trim())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    const normalized = url.toString()
    return normalized.endsWith('/') ? normalized : `${normalized}/`
  } catch {
    return null
  }
}

/**
 * 拼接站内 API 地址。
 *
 * 不能用 `new URL('/api/x', base)`：绝对路径会丢掉 base 里的 `/im`，
 * 得到 `https://ai.xzrobot.com/api/x`（打到别的服务）。这里改成字符串拼接，
 * 入参带不带前导斜杠都行（`api/x` 与 `/api/x` 等价）。
 *
 * 例：base = `https://ai.xzrobot.com/im/`
 *     apiUrl(base, 'api/auth/desktop-exchange')
 *     → `https://ai.xzrobot.com/im/api/auth/desktop-exchange`
 */
export function apiUrl(base: string, path: string): string {
  const normalizedBase = base.endsWith('/') ? base : `${base}/`
  return normalizedBase + path.replace(/^\/+/, '')
}
