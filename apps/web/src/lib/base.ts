/**
 * 部署基路径（子路径部署）工具。
 *
 * 生产环境挂在 `https://ai.xzrobot.com/im/`：nginx 用
 * `location /im/ { proxy_pass http://127.0.0.1:8095/; }` 把 `/im` 前缀剥掉，
 * 服务端仍然只认 `/api/*`、`/ws`、`/assets/*`。
 * 所以前端**发给浏览器的地址**必须自己带上 `/im`：
 *   - `fetch('/api/auth/me')` → 浏览器会打到 `https://ai.xzrobot.com/api/...`（别的服务）
 *   - 正确写法是 `withBase('/api/auth/me')` → `/im/api/auth/me`
 *
 * 基路径来自 Vite 的 `import.meta.env.BASE_URL`（构建时由 `base` 配置注入）：
 * 本地开发不传 `IM_WEB_BASE`，得到 `/`，所有行为与以前完全一致。
 */

/**
 * 规整成「以 / 开头、以 / 结尾」的基路径。
 * `'/'`、`''`、`'im'`、`'/im'`、`'/im/'` 都能落到可用值，避免构建时手滑少了斜杠。
 */
function normalizeBase(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === '/') return '/'
  const body = trimmed.replace(/^\/+/, '').replace(/\/+$/, '')
  return body === '' ? '/' : `/${body}/`
}

/** 当前构建的基路径：`'/im/'` 或 `'/'`，保证以 `/` 结尾 */
export const BASE: string = normalizeBase(import.meta.env.BASE_URL)

/**
 * 外部绝对地址：`http(s)://`、`blob:`、`data:` 以及协议相对地址 `//cdn/x`。
 * 这些已经是完整地址，不能再拼基路径（拼了就变成 `/im/https://...`）。
 */
const ABSOLUTE_URL = /^[a-z][a-z\d+.-]*:/i

export function isExternalUrl(path: string): boolean {
  return ABSOLUTE_URL.test(path) || path.startsWith('//')
}

/**
 * 给站内路径加上基路径。
 *
 * - `withBase('api/x')` / `withBase('/api/x')` → `'/im/api/x'`
 * - `BASE === '/'` 时 → `'/api/x'`（本地开发零变化）
 * - 已带前缀时幂等：`withBase('/im/api/x')` 仍是 `'/im/api/x'`
 * - 查询串/锚点原样保留：`withBase('api/x?a=1')` → `'/im/api/x?a=1'`
 * - 外部绝对地址原样返回
 *
 * `base` 参数只为单测注入，业务代码不要传。
 */
export function withBase(path: string, base: string = BASE): string {
  if (path === '') return normalizeBase(base)
  if (isExternalUrl(path)) return path

  const prefix = normalizeBase(base)
  // 根路径部署：只补一个开头的斜杠，其余原样（与历史行为一致）
  if (prefix === '/') return path.startsWith('/') ? path : `/${path}`

  const plainPrefix = prefix.slice(0, -1) // '/im'
  if (path === plainPrefix || path === prefix) return prefix
  if (path.startsWith(prefix)) return path

  const rest = path.replace(/^\/+/, '')
  // 不带开头斜杠但已经带前缀（'im/api/x'）也要幂等
  if (rest.startsWith(prefix.slice(1))) return `/${rest}`
  return prefix + rest
}

/**
 * 实时连接地址：当前页面同源 + 基路径 + `ws`。
 *
 * 例：页面在 `https://ai.xzrobot.com/im/` 时得到 `wss://ai.xzrobot.com/im/ws`
 * （nginx 剥掉 `/im` 后服务端收到的仍是 `/ws`，所以服务端无需改动）。
 *
 * `host` / `protocol` / `base` 参数只为单测注入，业务代码不要传。
 */
export function wsUrl(
  host: string = location.host,
  protocol: string = location.protocol,
  base: string = BASE
): string {
  const scheme = protocol === 'https:' ? 'wss' : 'ws'
  return `${scheme}://${host}${withBase('ws', base)}`
}
