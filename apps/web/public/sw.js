/**
 * 最小离线壳 Service Worker。
 *
 * 原则：聊天数据必须实时，绝不缓存 `/api/*` 与 `/ws`（缓存了会显示旧消息，比白屏更误导）。
 * 只对同源的页面与静态资源做「网络优先、失败回落缓存」：
 * - install：尽力预缓存当前部署根（index.html）；
 * - fetch：成功的 GET 响应顺手写进缓存，下次断网时回落到缓存；
 *   导航请求断网且没有缓存时，回落到部署根（离线壳）。
 *
 * 文件放在 public/ 根目录，子路径部署时浏览器访问 `/im/sw.js`、scope 为 `/im/`。
 */
const CACHE = 'im-shell-v2'
/** 部署根：根路径是 `/`，子路径是 `/im/`（由 sw.js 自己的地址推导） */
const SCOPE = new URL('./', self.location).href

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE)
      // 预缓存失败（首次安装就断网）不能挡住 SW 激活：运行时缓存还会补上
      try {
        await cache.add(new Request(SCOPE, { cache: 'reload' }))
      } catch {
        // 忽略：离线壳在下次联网时再补
      }
      await self.skipWaiting()
    })()
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys()
      await Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))
      await self.clients.claim()
    })()
  )
})

/** 实时接口与长连接：直接放行，不读写缓存 */
function isRealtimeRequest(url) {
  return /(^|\/)(api|ws)(\/|$)/.test(url.pathname)
}

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (isRealtimeRequest(url)) return

  event.respondWith(
    (async () => {
      try {
        const response = await fetch(request)
        // 只缓存成功的基本响应（跳过 opaque / 206 等）
        if (response.ok && response.type === 'basic') {
          const cache = await caches.open(CACHE)
          cache.put(request, response.clone()).catch(() => {})
        }
        return response
      } catch {
        const cached = await caches.match(request)
        if (cached) return cached
        if (request.mode === 'navigate') {
          const shell = await caches.match(SCOPE)
          if (shell) return shell
        }
        throw new Error('offline and not cached')
      }
    })()
  )
})
