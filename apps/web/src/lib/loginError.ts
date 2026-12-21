/**
 * 登录回调失败时，服务端会 302 回 `/?login_error=<短码>`。
 * 短码只描述失败类别（不含令牌、不含上游细节），中文文案统一在这里，避免散落在组件里。
 */
export const LOGIN_ERROR_MESSAGES: Record<string, string> = {
  timeout: '登录已超时，请重新登录',
  state_invalid: '登录状态校验失败（可能同时开了多个登录页），请重新登录',
  code_missing: '登录未完成（没有拿到授权码），请重新登录',
  token_exchange_failed: 'SSO 暂时不可用，请稍后重试',
  token_invalid: '登录凭证无效，请重新登录'
}

/** 不认识的短码（前后端版本不一致等）也要有文案，不能把用户堵在白页 */
export const LOGIN_ERROR_FALLBACK = '登录未完成，请重新登录'

/** 把 URL 上的 `login_error` 短码翻译成文案；没有短码时返回空串（不显示提示卡） */
export function describeLoginError(code: string | null | undefined): string {
  if (code === null || code === undefined || code === '') return ''
  return LOGIN_ERROR_MESSAGES[code] ?? LOGIN_ERROR_FALLBACK
}

/**
 * 从 `location.search` 里去掉 `login_error`，其余参数原样保留。
 * 提示卡显示后要把 query 清掉：否则用户一刷新就被同一条错误反复拦住。
 */
export function withoutLoginError(search: string): string {
  const params = new URLSearchParams(search)
  params.delete('login_error')
  const rest = params.toString()
  return rest === '' ? '' : `?${rest}`
}
