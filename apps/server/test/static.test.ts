import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { createFakeRepos } from './fakes.ts'

/**
 * 生产模式静态托管：单容器里同一端口既提供 /api/* 又提供前端产物。
 * 这里用临时目录伪造一份 vite build 结果，验证三条不能退让的约定：
 * 1. `/` 与前端深链回 index.html（SPA 回退）
 * 2. 不存在的 `/api/*` 回 404 JSON，绝不回 HTML
 * 3. 已注册的接口（如 /api/auth/me）自己的 401 不会被回退吞成 200
 */

/** 用一份最小 dist 目录跑构建；调用方负责删除 */
function createWebDist(): string {
  const dir = mkdtempSync(join(tmpdir(), 'im-web-dist-'))
  writeFileSync(
    join(dir, 'index.html'),
    '<!doctype html><html><head><title>IM</title></head><body><div id="app">dist-marker</div></body></html>',
    'utf8'
  )
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, 'assets', 'app.js'), 'console.log("im")\n', 'utf8')
  return dir
}

/** 生产环境的配置；WEB_DIST_DIR 指向临时 dist 目录 */
function productionConfig(webDistDir: string) {
  return loadConfig({
    NODE_ENV: 'production',
    WEB_DIST_DIR: webDistDir,
    DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
    SSO_ISSUER: 'https://auth.xzrobot.com',
    SSO_CLIENT_ID: 'im',
    SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
    SSO_SCIM_TOKEN: 'tok',
    SESSION_SECRET: 's'.repeat(48)
  } as NodeJS.ProcessEnv)
}

const webDist = createWebDist()
// 保证不依赖外部路径：无论用例成功失败都清掉临时目录
after(() => {
  rmSync(webDist, { recursive: true, force: true })
})

test('生产模式 GET / 返回 200 与 HTML（index.html）', async () => {
  const app = buildApp({ config: productionConfig(webDist), repos: createFakeRepos() })
  try {
    const res = await app.inject({ method: 'GET', url: '/' })
    assert.equal(res.statusCode, 200)
    assert.match(res.headers['content-type'] ?? '', /text\/html/)
    assert.match(res.body, /dist-marker/)
  } finally {
    await app.close()
  }
})

test('生产模式前端深链回退到 index.html（非 /api/*）', async () => {
  const app = buildApp({ config: productionConfig(webDist), repos: createFakeRepos() })
  try {
    for (const url of ['/contacts', '/contacts/123?tab=profile']) {
      const res = await app.inject({ method: 'GET', url })
      assert.equal(res.statusCode, 200, url)
      assert.match(res.headers['content-type'] ?? '', /text\/html/, url)
      assert.match(res.body, /dist-marker/, url)
    }
  } finally {
    await app.close()
  }
})

test('生产模式静态资源可取到真实文件', async () => {
  const app = buildApp({ config: productionConfig(webDist), repos: createFakeRepos() })
  try {
    const res = await app.inject({ method: 'GET', url: '/assets/app.js' })
    assert.equal(res.statusCode, 200)
    assert.match(res.headers['content-type'] ?? '', /javascript/)
    assert.match(res.body, /console\.log/)
  } finally {
    await app.close()
  }
})

test('生产模式非 GET/HEAD 的页面路径回 404 JSON，不回 HTML', async () => {
  // SPA 回退只该对页面导航（GET/HEAD）生效：错发到页面路径的 POST 不能被当成「页面正常」
  const app = buildApp({ config: productionConfig(webDist), repos: createFakeRepos() })
  try {
    for (const method of ['POST', 'PUT', 'DELETE'] as const) {
      const res = await app.inject({ method, url: '/contacts' })
      assert.equal(res.statusCode, 404, method)
      assert.match(res.headers['content-type'] ?? '', /application\/json/, method)
      assert.deepEqual(res.json(), { error: '页面不存在' }, method)
    }
  } finally {
    await app.close()
  }
})

test('生产模式不存在的 /api/* 回 404 JSON，不回 SPA', async () => {
  const app = buildApp({ config: productionConfig(webDist), repos: createFakeRepos() })
  try {
    for (const [method, url] of [
      ['GET', '/api/nope'],
      ['GET', '/api'],
      ['POST', '/api/nope']
    ] as const) {
      const res = await app.inject({ method, url })
      assert.equal(res.statusCode, 404, `${method} ${url}`)
      assert.match(res.headers['content-type'] ?? '', /application\/json/, `${method} ${url}`)
      assert.deepEqual(res.json(), { error: '接口不存在' }, `${method} ${url}`)
    }
  } finally {
    await app.close()
  }
})

test('生产模式 /api/auth/me 无 cookie 仍为 401，不被 SPA 回退吞成 200', async () => {
  const app = buildApp({ config: productionConfig(webDist), repos: createFakeRepos() })
  try {
    const res = await app.inject({ method: 'GET', url: '/api/auth/me' })
    assert.equal(res.statusCode, 401)
    assert.match(res.headers['content-type'] ?? '', /application\/json/)
    assert.deepEqual(res.json(), { error: '未登录' })
  } finally {
    await app.close()
  }
})

test('生产模式 dist 目录缺少 index.html 时启动即失败（不静默半边可用）', () => {
  const empty = mkdtempSync(join(tmpdir(), 'im-web-dist-empty-'))
  try {
    assert.throws(
      () => buildApp({ config: productionConfig(empty), repos: createFakeRepos() }),
      /index\.html/
    )
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }
})

test('WEB_DIST_DIR 缺省时按 ./apps/web/dist 解析', () => {
  const cfg = loadConfig({
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
    SSO_ISSUER: 'https://auth.xzrobot.com',
    SSO_CLIENT_ID: 'im',
    SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
    SSO_SCIM_TOKEN: 'tok',
    SESSION_SECRET: 's'.repeat(48)
  } as NodeJS.ProcessEnv)
  assert.equal(cfg.webDistDir, './apps/web/dist')
})
