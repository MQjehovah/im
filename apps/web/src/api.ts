/**
 * 服务端接口的薄封装。
 * 只做三件事：带 cookie、解析 JSON、把非 2xx 统一转成 ApiError。
 * 业务语义（比如 401 等于未登录）留给调用方，避免这里替上层做决定。
 * 路径统一在这里过一次 `withBase`：调用方继续写 `/api/...`（服务端视角），
 * 子路径部署时自动变成 `/im/api/...`，本地根路径部署不变。
 */

import { withBase } from './lib/base.ts'

/** `/api/auth/me` 返回的当前用户公开字段，与后端字段白名单一一对应 */
export interface Me {
  id: string
  ssoSub: string
  name: string
  dept: string
  status: string
  /** human | bot；`/api/auth/me` 不返回，`/api/users` 返回后用于显示 AI 标记 */
  type?: string
  isAdmin: boolean
}

/** 非 2xx 响应：带 HTTP 状态码与后端给出的中文提示 */
export class ApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

/** 204 或空响应体返回 undefined；非 JSON 也不抛，交给调用方按 undefined 处理 */
async function readBody(response: Response): Promise<unknown> {
  const text = await response.text()
  if (text === '') {
    return undefined
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** 从 `{ error: string }` 里取提示，取不到就用状态码拼一句兜底文案 */
function errorMessage(body: unknown, status: number): string {
  if (typeof body === 'object' && body !== null) {
    const error = (body as { error?: unknown }).error
    if (typeof error === 'string' && error !== '') {
      return error
    }
  }
  return `请求失败（${status}）`
}

async function request<T>(path: string, init: RequestInit): Promise<T> {
  // credentials 放前面，允许个别调用点覆盖（目前没有，但别把默认值写死）
  // 所有接口（含 multipart 上传）都从这一个出口走，因此只需在这里加一次基路径
  const response = await fetch(withBase(path), { credentials: 'include', ...init })
  const body = await readBody(response)
  if (!response.ok) {
    throw new ApiError(response.status, errorMessage(body, response.status))
  }
  return body as T
}

export const api = {
  get<T>(path: string): Promise<T> {
    return request<T>(path, { method: 'GET' })
  },
  post<T>(path: string, body?: unknown): Promise<T> {
    return request<T>(path, {
      method: 'POST',
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    })
  },
  /** PATCH：目前只用于改群名，语义与 post 相同 */
  patch<T>(path: string, body?: unknown): Promise<T> {
    return request<T>(path, {
      method: 'PATCH',
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    })
  },
  /** PUT：草稿等「整份覆盖」的写入；与 post 一样带 cookie 并统一转 ApiError */
  put<T>(path: string, body?: unknown): Promise<T> {
    return request<T>(path, {
      method: 'PUT',
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    })
  },
  /** DELETE：不叫 `delete`，避免和关键字混淆；同样带 cookie 并统一转 ApiError */
  remove<T>(path: string): Promise<T> {
    return request<T>(path, { method: 'DELETE' })
  },
  /**
   * multipart 上传。
   * 不能走 `post(json)`：`FormData` 必须让浏览器自己补 boundary，
   * 手写 `content-type: multipart/form-data` 会漏掉 boundary 导致服务端解析失败。
   * 其余（带 cookie、非 2xx 转 ApiError）与 JSON 请求完全一致。
   */
  postForm<T>(path: string, form: FormData): Promise<T> {
    return request<T>(path, { method: 'POST', body: form })
  }
}
