import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { createFakeRepos } from './fakes.ts'

// 测试不连数据库：仓储一律用内存 fake。
// 显式声明 test 模式：生产模式会要求 WEB_DIST_DIR 下存在前端产物，单测不该依赖 vite build
const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
} as NodeJS.ProcessEnv)

/** 一份能通过校验的最小环境变量；用例只覆盖自己关心的那一项 */
function baseEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
    SSO_ISSUER: 'https://auth.xzrobot.com',
    SSO_CLIENT_ID: 'im',
    SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
    SSO_SCIM_TOKEN: 'tok',
    SESSION_SECRET: 's'.repeat(48),
    ...overrides
  }
}

test('GET /healthz 返回 ok', async () => {
  const app = buildApp({ config, repos: createFakeRepos() })
  try {
    const res = await app.inject({ method: 'GET', url: '/healthz' })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.json(), { status: 'ok' })
  } finally {
    await app.close()
  }
})

test('缺少 DATABASE_URL 时快速失败', () => {
  assert.throws(() => loadConfig({} as NodeJS.ProcessEnv), /DATABASE_URL/)
})

test('SSO_SCIM_BASE 为空串时回退到 SSO_ISSUER', () => {
  const cfg = loadConfig({
    DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
    SSO_ISSUER: 'https://auth.xzrobot.com',
    SSO_CLIENT_ID: 'im',
    SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
    SSO_SCIM_TOKEN: 'tok',
    SSO_SCIM_BASE: '',
    SESSION_SECRET: 's'.repeat(48)
  } as NodeJS.ProcessEnv)
  assert.equal(cfg.scimBaseUrl, 'https://auth.xzrobot.com')
})

test('env 键名带 UTF-8 BOM 时仍能识别 NODE_ENV', () => {
  // Windows 下用记事本保存的 .env 常带 BOM，Node 的 --env-file 会把 BOM 留在变量名里
  const cfg = loadConfig({
    '\uFEFFNODE_ENV': 'development',
    DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
    SSO_ISSUER: 'https://auth.xzrobot.com',
    SSO_CLIENT_ID: 'im',
    SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
    SSO_SCIM_TOKEN: 'tok',
    SESSION_SECRET: 's'.repeat(48)
  } as NodeJS.ProcessEnv)
  assert.equal(cfg.nodeEnv, 'development')
  assert.equal(cfg.cookieSecure, false)
})

test('缺少 SESSION_SECRET 时快速失败', () => {
  assert.throws(() => loadConfig(baseEnv({ SESSION_SECRET: undefined })), /SESSION_SECRET/)
})

test('SESSION_SECRET 短于 32 个字符时快速失败', () => {
  assert.throws(
    () => loadConfig(baseEnv({ SESSION_SECRET: 'too-short' })),
    /SESSION_SECRET/
  )
})

test('未设置 SESSION_COOKIE_SECURE 时按 NODE_ENV 推导 cookieSecure', () => {
  assert.equal(loadConfig(baseEnv({ NODE_ENV: 'production' })).cookieSecure, true)
  assert.equal(loadConfig(baseEnv({ NODE_ENV: 'development' })).cookieSecure, false)
  assert.equal(loadConfig(baseEnv({ NODE_ENV: 'test' })).cookieSecure, false)
})

test('SESSION_COOKIE_SECURE 显式覆盖 NODE_ENV 推导（大小写不敏感）', () => {
  // 明文 HTTP 部署（NODE_ENV=production + http://…）必须能关掉 Secure，否则浏览器不回传 cookie
  assert.equal(
    loadConfig(baseEnv({ NODE_ENV: 'production', SESSION_COOKIE_SECURE: 'false' })).cookieSecure,
    false
  )
  assert.equal(
    loadConfig(baseEnv({ NODE_ENV: 'production', SESSION_COOKIE_SECURE: 'FALSE' })).cookieSecure,
    false
  )
  // 反过来也允许在非 production 下显式打开（例如本地用 HTTPS 反代）
  assert.equal(
    loadConfig(baseEnv({ NODE_ENV: 'test', SESSION_COOKIE_SECURE: 'True' })).cookieSecure,
    true
  )
})

test('SESSION_COOKIE_SECURE 非法值时快速失败并报变量名', () => {
  for (const value of ['yes', '1', 'on', 'no']) {
    assert.throws(
      () => loadConfig(baseEnv({ SESSION_COOKIE_SECURE: value })),
      /SESSION_COOKIE_SECURE/
    )
  }
})

test('IM_ADMIN_SUBS 缺省/空串时为空数组（白名单不启用）', () => {
  assert.deepEqual(loadConfig(baseEnv()).adminSubs, [])
  assert.deepEqual(loadConfig(baseEnv({ IM_ADMIN_SUBS: '' })).adminSubs, [])
  assert.deepEqual(loadConfig(baseEnv({ IM_ADMIN_SUBS: ' , ,' })).adminSubs, [])
})

test('IM_ADMIN_SUBS 按逗号拆分、逐项 trim 并丢弃空项', () => {
  // trim 只作用于配置字符串本身；匹配时工号逐字比较
  assert.deepEqual(
    loadConfig(baseEnv({ IM_ADMIN_SUBS: ' 202202100024 , 202201000001,,' })).adminSubs,
    ['202202100024', '202201000001']
  )
  assert.deepEqual(loadConfig(baseEnv({ IM_ADMIN_SUBS: '202202100024' })).adminSubs, [
    '202202100024'
  ])
})
