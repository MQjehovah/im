import { createServer } from 'node:http'

/**
 * 桌面端 OIDC 回环回调服务（RFC 8252 §7.3）。
 *
 * 固定监听 127.0.0.1 上的 8095 端口：SSO 端按精确地址登记回调，
 * 不能用随机端口。只接受 state 匹配的那一条回调，其它路径给一个用途说明页。
 */

export interface LoopbackOptions {
  port: number
  /** 缺省 127.0.0.1：只监听回环，不暴露到局域网 */
  host?: string
  /** 与 SSO 登记的回调路径完全一致，例如 /api/auth/oidc/callback */
  path: string
  /** 本次登录生成的 state，回调必须原样带回 */
  state: string
  timeoutMs: number
}

export interface LoopbackResult {
  /** 实际监听端口（测试传 0 时用于取随机端口） */
  port: number
  /** 收到授权码后 resolve；state 不匹配/SSO 返回错误/超时则 reject */
  code: Promise<string>
  /** 关闭监听并清理定时器；可重复调用 */
  close: () => void
}

function page(title: string, detail: string): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f6f8;color:#1f2329;
       font:14px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}
  main{max-width:460px;padding:32px 36px;border-radius:12px;background:#fff;
       box-shadow:0 8px 30px rgba(15,23,42,.08);text-align:center}
  h1{margin:0 0 10px;font-size:19px} p{margin:0;color:#646a73;font-size:13px}
  .ok{color:#0f9d58}
</style></head>
<body><main><h1 class="${title === '登录成功' ? 'ok' : ''}">${title}</h1><p>${detail}</p></main></body></html>`
}

export function startLoopback(options: LoopbackOptions): Promise<LoopbackResult> {
  const host = options.host ?? '127.0.0.1'

  return new Promise((resolve, reject) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    let resolveCode: (code: string) => void = () => {}
    let rejectCode: (error: Error) => void = () => {}
    const code = new Promise<string>((res, rej) => {
      resolveCode = res
      rejectCode = rej
    })
    // 标记 rejection 已处理：回调可能在调用方 await 之前就失败（测试/快速拒绝场景），
    // 不挂这个空 catch 会触发 unhandledRejection；原 Promise 仍会把错误抛给 await 方。
    void code.catch(() => {})

    const finishOk = (value: string): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolveCode(value)
    }
    const finishError = (error: Error): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      rejectCode(error)
    }

    const server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', `http://${host}`)

      if (url.pathname !== options.path) {
        response
          .writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          .end(
            page(
              'IM 登录回调端口',
              `本地址（127.0.0.1:${options.port}${options.path}）仅用于接收企业 SSO 回调，请回到 IM 桌面客户端重新发起登录。`
            )
          )
        return
      }

      const returnedState = url.searchParams.get('state') ?? ''
      if (returnedState !== options.state) {
        response
          .writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          .end(page('登录校验失败', '状态参数不匹配，请回到 IM 桌面客户端重新发起登录。'))
        finishError(new Error('OIDC state 校验失败'))
        return
      }

      const ssoError = url.searchParams.get('error')
      if (ssoError !== null) {
        response
          .writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          .end(page('登录未完成', '企业 SSO 返回了错误，请回到 IM 桌面客户端重试。'))
        finishError(new Error(`SSO 返回错误：${ssoError}`))
        return
      }

      const codeValue = url.searchParams.get('code') ?? ''
      if (codeValue === '' || codeValue.length > 4096) {
        response
          .writeHead(400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          .end(page('登录未完成', '回调里缺少授权码，请回到 IM 桌面客户端重试。'))
        finishError(new Error('OIDC 回调缺少授权码'))
        return
      }

      response
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        .end(page('登录成功', '请返回 IM 桌面客户端，本页可以直接关闭。'))
      finishOk(codeValue)
    })

    server.once('error', (error: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      if (error.code === 'EADDRINUSE') {
        reject(
          new Error(
            `127.0.0.1:${options.port} 端口被占用，无法接收 SSO 回调。请关闭占用该端口的程序后重试`
          )
        )
        return
      }
      reject(error)
    })

    server.listen(options.port, host, () => {
      timer = setTimeout(() => {
        finishError(
          new Error(`登录超时（${Math.round(options.timeoutMs / 1000)} 秒内没有收到浏览器回调）`)
        )
        server.close()
      }, options.timeoutMs)

      const address = server.address()
      const actualPort =
        typeof address === 'object' && address !== null ? address.port : options.port
      resolve({
        port: actualPort,
        code,
        close: () => {
          if (timer !== undefined) clearTimeout(timer)
          server.close()
        }
      })
    })
  })
}
