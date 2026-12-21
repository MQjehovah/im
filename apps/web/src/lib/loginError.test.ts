import { test, expect } from 'vitest'
import {
  LOGIN_ERROR_FALLBACK,
  LOGIN_ERROR_MESSAGES,
  describeLoginError,
  withoutLoginError
} from './loginError.ts'

test('已知短码翻译成中文文案', () => {
  for (const [code, text] of Object.entries(LOGIN_ERROR_MESSAGES)) {
    expect(describeLoginError(code)).toBe(text)
  }
  expect(describeLoginError('state_invalid')).toContain('登录状态校验失败')
  expect(describeLoginError('token_exchange_failed')).toContain('SSO')
})

test('未知短码用兜底文案，不把用户堵在白页', () => {
  expect(describeLoginError('something_new')).toBe(LOGIN_ERROR_FALLBACK)
})

test('没有 login_error 时返回空串（不显示提示卡）', () => {
  expect(describeLoginError(null)).toBe('')
  expect(describeLoginError(undefined)).toBe('')
  expect(describeLoginError('')).toBe('')
})

test('抹掉 login_error 时保留其它参数', () => {
  expect(withoutLoginError('?login_error=timeout')).toBe('')
  expect(withoutLoginError('?login_error=timeout&from=mail')).toBe('?from=mail')
  expect(withoutLoginError('?from=mail&login_error=timeout&page=2')).toBe('?from=mail&page=2')
  // 只有 login_error 时返回空串，调用方拼出来就是干净的 `/`
  expect(withoutLoginError('')).toBe('')
  expect(withoutLoginError('?from=mail')).toBe('?from=mail')
})
