# IM 阶段一（一）：工程骨架 · SSO 登录 · 组织同步 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交付一个能登录、能看到全公司 316 个同事、能按姓名/工号/部门搜索并点开联系人卡片的最小可用 IM 外壳。

**Architecture:** pnpm monorepo，`apps/server` 是 Fastify + Prisma + PostgreSQL，`apps/web` 是 Vue 3 + Vite。生产环境由 server 直接托管 web 构建产物（同源，无 CORS、无 nginx 依赖）。登录走 SSO 的 OIDC 授权码 + PKCE（公共客户端 `im`），会话落在数据库里的不透明 token + HttpOnly cookie。人员数据由 SSO 的 SCIM 只读接口同步到本地库。

**Tech Stack:** Node 22.14 / pnpm 9 / TypeScript / Fastify 5 / Prisma 6 / PostgreSQL 14 / Vue 3 / Vite 6 / Pinia / Element Plus / Tailwind 4 / jose / zod

**Spec:** `E:\workspace_im\docs\superpowers\specs\2026-12-01-internal-im-design.md`（§6.9 SSO 接入、§6.3 权限、§4/§5 选型）

## Global Constraints

- Node 22.14；pnpm 9；ESM（`"type": "module"`）。服务端用 `tsx` 跑开发与测试，生产用 `tsc` 构建。
- **同源部署**：生产环境 server 同时提供 `/api/*` 与 web 静态文件，不引入 CORS。
- **会话**：数据库里的不透明 token（32 字节随机，base64url），cookie 名 `im_sid`，`HttpOnly`、`SameSite=Lax`、`Path=/`，有效期 12 小时（与 SSO refresh 绝对上限对齐）。不使用 JWT 做会话。
- **工号必须逐字保存，不做 trim**。生产 LDAP 里存在 `" P202504000042"` 这种带前导空格的 `employeeNumber`，而登录签发的 `sub` 也是同一个原始值；任何一侧 trim 都会让"同步来的 id"和"登录来的 sub"对不上，导致同一个人被当成两个。
- **只读目录**：IM 永不写 LDAP / 永不写 SSO。人员数据只能来自 SCIM 同步。
- **管理员**来自登录令牌里的 `roles` claim（SSO 的 `im` 客户端已配置 `dept_role_map: {"平台组": "admin"}`），不在 IM 里维护第二套名单。
- 用户可见文案中文；代码注释中文。
- 任何 `.env`、密钥、真实密码不得进入版本库；`.gitignore` 必须覆盖 `.env`。
- 开发库：`postgresql://im:***@192.168.31.8:5432/im_dev`（已建好，账号 `im` 对库有 CREATE 权限）。

## Review Focus

1. **登录态被绕过**：无 cookie、过期 cookie、伪造 cookie、登出后的旧 cookie，都必须得到 401，不能返回任何用户数据。
2. **OIDC 校验缺项**：`state` 不匹配、`nonce` 不匹配、`aud` 不是 `im`、`iss` 不是 `https://auth.xzrobot.com`、令牌过期——每一种都必须拒绝登录，而不是"看起来成功了"。
3. **工号被规范化**：任何对 `sub` / `userName` 的 `trim()`、`toLowerCase()`、`Number()` 转换都会造成生产环境人员重复或登录后找不到自己。
4. **SCIM 同步把数据删了**：目录里消失的人应被标记停用，不能物理删除（日后消息要引用发送者）；同步失败时不能把全库标记停用。
5. **同源带来的越权**：`/api/admin/sync` 必须校验管理员，非管理员 403；未登录 401，不能靠前端隐藏按钮。

---

## File Structure

| 路径 | 职责 |
|---|---|
| `package.json`、`pnpm-workspace.yaml`、`tsconfig.base.json` | 工作区与共享 TS 配置 |
| `.env.example`、`.gitignore` | 配置模板与忽略规则 |
| `apps/server/src/index.ts` | 进程入口：读配置、建 app、listen、优雅退出 |
| `apps/server/src/app.ts` | `buildApp(deps)`：装配插件与路由，可被测试直接 inject |
| `apps/server/src/config.ts` | 环境变量解析（zod 校验，缺关键项快速失败） |
| `apps/server/src/db.ts` | Prisma client 单例 |
| `apps/server/prisma/schema.prisma` | `User` / `Session` 表 |
| `apps/server/src/repos/types.ts` | `UserRepo` / `SessionRepo` 接口 |
| `apps/server/src/repos/prisma.ts` | 上述接口的 Prisma 实现 |
| `apps/server/src/auth/oidc.ts` | PKCE、授权 URL、换 token、JWKS 验签（纯函数 + 一次网络调用） |
| `apps/server/src/auth/session.ts` | 会话 cookie 读写、会话鉴权钩子 |
| `apps/server/src/auth/routes.ts` | `/api/auth/*` |
| `apps/server/src/directory/scim.ts` | 分页抓取 SCIM 用户 |
| `apps/server/src/directory/map.ts` | SCIM 资源 → 本地行（纯函数） |
| `apps/server/src/directory/sync.ts` | 同步编排（纯逻辑，注入依赖） |
| `apps/server/src/directory/routes.ts` | `/api/users`、`/api/departments`、`/api/admin/sync` |
| `apps/web/**` | Vue 应用：登录门、联系人列表、搜索、登出 |
| `infra/Dockerfile`、`infra/docker-compose.yml` | 生产镜像与编排 |

---

### Task 1: 工作区骨架与 `/healthz`

**Files:**
- Create: `package.json`、`pnpm-workspace.yaml`、`tsconfig.base.json`、`.env.example`
- Create: `apps/server/package.json`、`apps/server/tsconfig.json`
- Create: `apps/server/src/config.ts`、`apps/server/src/app.ts`、`apps/server/src/index.ts`
- Test: `apps/server/test/health.test.ts`

**Interfaces:**
- Produces: `buildApp(opts?: { config?: Config }): FastifyInstance`
- Produces: `loadConfig(env: NodeJS.ProcessEnv): Config`，`Config` 字段：`port: number`、`databaseUrl: string`、`ssoIssuer: string`、`ssoClientId: string`、`ssoRedirectUri: string`、`scimBaseUrl: string`、`scimToken: string`、`cookieSecure: boolean`、`sessionTtlMs: number`
- Produces: `GET /healthz` → `200 {"status":"ok"}`

- [ ] **Step 1: 写失败测试**

```ts
// apps/server/test/health.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'

const config = loadConfig({
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok'
} as NodeJS.ProcessEnv)

test('GET /healthz 返回 ok', async () => {
  const app = buildApp({ config })
  const res = await app.inject({ method: 'GET', url: '/healthz' })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { status: 'ok' })
  await app.close()
})

test('缺少 DATABASE_URL 时快速失败', () => {
  assert.throws(() => loadConfig({} as NodeJS.ProcessEnv), /DATABASE_URL/)
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @im/server test`
Expected: FAIL —— 找不到 `src/app.ts`

- [ ] **Step 3: 实现骨架**

根 `package.json`：`private: true`，`"packageManager": "pnpm@9.15.9"`，scripts `dev`/`build`/`test`/`typecheck` 转发到 workspace。`pnpm-workspace.yaml` 声明 `packages: ['apps/*']`。`tsconfig.base.json`：`module: NodeNext`、`target: ES2023`、`strict: true`、`erasableSyntaxOnly: true`（不用 enum / 参数属性）。

`apps/server/package.json` 依赖：`fastify`、`@fastify/cookie`、`@fastify/static`、`jose`、`zod`、`@prisma/client`、`pino-pretty`(dev)、`prisma`(dev)、`tsx`(dev)、`typescript`(dev)、`@types/node`(dev)。scripts：`dev: tsx watch src/index.ts`、`test: node --import tsx --test "test/**/*.test.ts"`、`build: tsc -p tsconfig.json`、`start: node dist/index.js`、`typecheck: tsc --noEmit`。

`config.ts` 用 zod 解析，缺 `DATABASE_URL` / `SSO_ISSUER` / `SSO_CLIENT_ID` / `SSO_REDIRECT_URI` / `SSO_SCIM_TOKEN` 抛错（错误信息含变量名）。`scimBaseUrl` 默认等于 `ssoIssuer`。`cookieSecure` = `NODE_ENV === 'production'`。`sessionTtlMs` 默认 12 小时。

`app.ts`：`buildApp` 建 Fastify（`logger: { level }`），注册 `/healthz`。

`index.ts`：`loadConfig(process.env)` → `buildApp` → `listen({ port, host: '0.0.0.0' })`，SIGINT/SIGTERM 优雅关闭。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm --filter @im/server test`
Expected: PASS（2 个用例）

- [ ] **Step 5: 提交**

```bash
git add package.json pnpm-workspace.yaml tsconfig.base.json .env.example apps/server
git commit -m "feat(im): 工作区骨架与健康检查"
```

---

### Task 2: 数据模型、迁移与仓储

**Files:**
- Create: `apps/server/prisma/schema.prisma`、`apps/server/src/db.ts`
- Create: `apps/server/src/repos/types.ts`、`apps/server/src/repos/prisma.ts`
- Create: `apps/server/test/fakes.ts`（内存实现，供后续任务测试复用）
- Test: `apps/server/test/repos.test.ts`

**Interfaces:**
- Produces: `UserRepo` / `SessionRepo` 接口（见下），以及 `createPrismaRepos(prisma: PrismaClient): { users: UserRepo; sessions: SessionRepo }`
- Produces: `createFakeRepos(): { users: UserRepo; sessions: SessionRepo }`（测试用，与真实实现同契约）
- Produces 类型：`UserRow { id: string; ssoSub: string; name: string; dept: string; status: 'active' | 'inactive'; isAdmin: boolean; syncedAt: Date }`

```ts
export interface UpsertUserInput { ssoSub: string; name: string; dept: string; status: 'active' | 'inactive'; isAdmin: boolean }
export interface UserRepo {
  upsertBySsoSub(input: UpsertUserInput): Promise<UserRow>
  findBySsoSub(ssoSub: string): Promise<UserRow | null>
  findById(id: string): Promise<UserRow | null>
  search(q: string, limit: number): Promise<UserRow[]>
  listDepartments(): Promise<Array<{ dept: string; count: number }>>
  markInactiveExcept(activeSsoSubs: string[]): Promise<number>
  count(): Promise<number>
}
export interface SessionRepo {
  create(userId: string, ttlMs: number): Promise<string>   // 返回 base64url token
  find(token: string): Promise<{ userId: string; expiresAt: Date } | null>
  delete(token: string): Promise<void>
  deleteForUser(userId: string): Promise<void>
  deleteExpired(now: Date): Promise<number>
}
```

- [ ] **Step 1: 写失败测试**

```ts
// apps/server/test/repos.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFakeRepos } from './fakes.ts'

test('upsert 以 ssoSub 为唯一键,重复同步不新增用户', async () => {
  const { users } = createFakeRepos()
  await users.upsertBySsoSub({ ssoSub: ' P202504000042', name: '冯佳瑞', dept: '', status: 'active', isAdmin: false })
  await users.upsertBySsoSub({ ssoSub: ' P202504000042', name: '冯佳瑞2', dept: '', status: 'active', isAdmin: false })
  assert.equal(await users.count(), 1)
  assert.equal((await users.findBySsoSub(' P202504000042'))?.name, '冯佳瑞2')
})

test('工号逐字保存,前导空格不被规范化', async () => {
  const { users } = createFakeRepos()
  await users.upsertBySsoSub({ ssoSub: ' P202504000042', name: 'x', dept: '', status: 'active', isAdmin: false })
  assert.equal(await users.findBySsoSub('P202504000042'), null)
  assert.notEqual(await users.findBySsoSub(' P202504000042'), null)
})

test('search 匹配姓名与工号,limit 生效', async () => {
  const { users } = createFakeRepos()
  for (const n of ['张三', '李四', '王五']) await users.upsertBySsoSub({ ssoSub: n, name: n, dept: '平台组', status: 'active', isAdmin: false })
  assert.equal((await users.search('张', 10)).length, 1)
  assert.equal((await users.search('', 2)).length, 2)
})

test('markInactiveExcept 只停用不在列表里的人', async () => {
  const { users } = createFakeRepos()
  await users.upsertBySsoSub({ ssoSub: 'a', name: 'A', dept: '', status: 'active', isAdmin: false })
  await users.upsertBySsoSub({ ssoSub: 'b', name: 'B', dept: '', status: 'active', isAdmin: false })
  assert.equal(await users.markInactiveExcept(['a']), 1)
  assert.equal((await users.findBySsoSub('b'))?.status, 'inactive')
})

test('session 过期后查不到,deleteForUser 清空该用户全部会话', async () => {
  const { sessions } = createFakeRepos()
  const t1 = await sessions.create('u1', -1000)
  assert.equal(await sessions.find(t1), null)
  const t2 = await sessions.create('u1', 60_000)
  const t3 = await sessions.create('u1', 60_000)
  assert.notEqual(await sessions.find(t2), null)
  await sessions.deleteForUser('u1')
  assert.equal(await sessions.find(t2), null)
  assert.equal(await sessions.find(t3), null)
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @im/server test`
Expected: FAIL —— 找不到 `./fakes.ts`

- [ ] **Step 3: 实现**

`schema.prisma`：

```prisma
model User {
  id       String   @id @default(uuid())
  ssoSub   String   @unique
  name     String
  dept     String   @default("")
  status   String   @default("active")   // active | inactive
  isAdmin  Boolean  @default(false)
  syncedAt DateTime @default(now())
  createdAt DateTime @default(now())
  sessions Session[]
  @@index([dept])
  @@index([name])
}
model Session {
  token     String   @id            // 存 sha256(token),不存明文
  userId    String
  expiresAt DateTime
  createdAt DateTime @default(now())
  user      User     @relation(fields: [userId], references: [id], onDelete: Cascade)
  @@index([userId])
  @@index([expiresAt])
}
```

`Session.token` 存 **sha256(token) 的 hex**，不存明文——库被读走也不等于会话可用。

`repos/prisma.ts`：`search` 用 `OR: [{ name: { contains: q } }, { ssoSub: { contains: q } }]`，`orderBy: [{ status: 'asc' }, { name: 'asc' }]`；`listDepartments` 用 `groupBy({ by: ['dept'], _count: true, where: { status: 'active' } })`；`markInactiveExcept` 用 `updateMany({ where: { ssoSub: { notIn: subs }, status: 'active' }, data: { status: 'inactive' } })`。

`test/fakes.ts`：两个 Map 实现，语义与上面测试一致（过期判断用 `expiresAt <= now`）。

迁移：`pnpm --filter @im/server exec prisma migrate dev --name init`（用 `.env` 里的 `DATABASE_URL`）。**`.env` 已在仓库外，不要提交。**

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm --filter @im/server test`
Expected: PASS（5 个新增用例）

- [ ] **Step 5: 提交**

```bash
git add apps/server/prisma apps/server/src/db.ts apps/server/src/repos apps/server/test
git commit -m "feat(im): 数据模型、迁移与仓储"
```

---

### Task 3: OIDC 工具（PKCE / 授权 URL / 令牌校验）

**Files:**
- Create: `apps/server/src/auth/oidc.ts`
- Test: `apps/server/test/oidc.test.ts`

**Interfaces:**
- Produces:

```ts
export function createPkce(): { verifier: string; challenge: string }
export function buildAuthorizeUrl(p: { issuer: string; clientId: string; redirectUri: string; state: string; nonce: string; challenge: string }): string
export function createStateNonce(): { state: string; nonce: string }
export async function exchangeCode(p: { issuer: string; clientId: string; redirectUri: string; code: string; verifier: string; fetchImpl?: typeof fetch }): Promise<{ idToken: string; accessToken: string }>
export async function verifyIdToken(p: { idToken: string; issuer: string; clientId: string; nonce: string; jwks: JWTVerifyGetKey }): Promise<{ sub: string; name: string; dept: string; roles: string[] }>
export function createJwks(issuer: string): JWTVerifyGetKey
```

- [ ] **Step 1: 写失败测试**

用例（逐条独立 `test()`）：

- `createPkce()` 的 `challenge === base64url(sha256(verifier))`，且 verifier 长度 ≥ 43。
- `buildAuthorizeUrl` 产出以 `${issuer}/authorize?` 开头，包含 `response_type=code`、`client_id=im`、`code_challenge_method=S256`、`scope=openid profile`，且 `state`/`nonce`/`code_challenge`/`redirect_uri` 都被正确 URL 编码。
- 用 `jose.generateKeyPair('RS256')` 本地造一对密钥、签名一个 `aud=im, iss=<issuer>, nonce=n` 的 id_token，`verifyIdToken` 返回 `sub`/`name`/`dept`/`roles`。
- `verifyIdToken` 在 `nonce` 不符 → 抛错。
- `verifyIdToken` 在 `aud=garbage` → 抛错。
- `verifyIdToken` 在 `iss=garbage` → 抛错。
- `exchangeCode` 用注入的 `fetchImpl` 断言：请求打到 `${issuer}/token`、`content-type` 含 `application/x-www-form-urlencoded`、body 含 `grant_type=authorization_code`、`code`、`code_verifier`、`redirect_uri`、`client_id`，且**不含** `client_secret`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @im/server test`
Expected: FAIL —— 找不到 `src/auth/oidc.ts`

- [ ] **Step 3: 实现**

- `createPkce`：`randomBytes(32)` → base64url verifier；challenge = `sha256(verifier)` → base64url。
- `buildAuthorizeUrl`：用 `URL` + `searchParams` 组装。
- `exchangeCode`：`POST ${issuer}/token`，body 为 urlencoded，**不带 client_secret**（公共客户端）。非 2xx 抛错并带上状态码。
- `verifyIdToken`：`jwtVerify(idToken, jwks, { issuer, audience: clientId, algorithms: ['RS256'] })`，再显式比对 `payload.nonce === nonce`（`jwtVerify` 不校验 nonce）。`roles` 缺失时返回 `[]`。
- `createJwks`：`createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), { cacheMaxAge: 300_000 })`。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm --filter @im/server test`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add apps/server/src/auth/oidc.ts apps/server/test/oidc.test.ts
git commit -m "feat(im): OIDC 授权码与令牌校验"
```

---

### Task 4: 登录路由与会话

**Files:**
- Create: `apps/server/src/auth/session.ts`、`apps/server/src/auth/routes.ts`
- Modify: `apps/server/src/app.ts`（装配 cookie 插件、repos、auth 路由）
- Test: `apps/server/test/auth.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `UserRepo` / `SessionRepo`；Task 3 的 `oidc` 工具
- Produces: `buildApp(opts: { config: Config; repos?: Repos; oidc?: OidcPort })`，其中

```ts
export interface OidcPort {
  createPkce(): { verifier: string; challenge: string }
  createStateNonce(): { state: string; nonce: string }
  buildAuthorizeUrl(p: { issuer: string; clientId: string; redirectUri: string; state: string; nonce: string; challenge: string }): string
  exchangeCode(p: { issuer: string; clientId: string; redirectUri: string; code: string; verifier: string }): Promise<{ idToken: string; accessToken: string }>
  verifyIdToken(p: { idToken: string; issuer: string; clientId: string; nonce: string }): Promise<{ sub: string; name: string; dept: string; roles: string[] }>
}
```

- Produces 路由：`GET /api/auth/login`（302）、`GET /api/auth/oidc/callback`（302 + `Set-Cookie: im_sid`）、`GET /api/auth/me`（200/401）、`POST /api/auth/logout`（204）

- [ ] **Step 1: 写失败测试**

用 `buildApp({ config, repos: createFakeRepos(), oidc: fakeOidc })`，`fakeOidc` 在测试内联实现。用例：

- `GET /api/auth/login` → 302，`location` 指向 `https://auth.xzrobot.com/authorize?...`，且带 `set-cookie` 含 `im_oidc=`（暂存 state/nonce/verifier 的短期 cookie，`HttpOnly`）。
- `GET /api/auth/oidc/callback?code=c&state=WRONG` 带正确的 `im_oidc` cookie → 400，且响应里**没有** `im_sid`。
- `GET /api/auth/oidc/callback?code=c&state=<正确>` → 302 到 `/`，`set-cookie` 含 `im_sid=`，且 `im_oidc` 被清除（`Max-Age=0`）。
- 成功回调后，用户库里出现该 `ssoSub`，`isAdmin` 来自 `roles.includes('admin')`。
- `GET /api/auth/me` 不带 cookie → 401。
- `GET /api/auth/me` 带伪造 cookie → 401。
- 正常登录后带 `im_sid` → 200，body 含 `ssoSub`、`name`、`dept`、`isAdmin`，且**不含**任何 token 字段。
- `POST /api/auth/logout` 后再带原 cookie 访问 `/api/auth/me` → 401。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @im/server test`
Expected: FAIL —— 路由不存在（404）

- [ ] **Step 3: 实现**

- `session.ts`：`createSessionCookie(token, { secure, ttlMs })`、`requireSession(repos)` 作为 Fastify 的 `preHandler`（从 cookie 取 token → `sessions.find` → 取 user；失败 `reply.code(401).send({ error: '未登录' })`）。
- `auth/routes.ts`：
  - `login`：`createPkce()` + `createStateNonce()` → 把 `{ state, nonce, verifier, exp: now+10min }` 用 `jose.SignJWT` 签成短期 JWT（密钥来自 `config.sessionSecret`，见下）写进 `im_oidc` cookie（`Path=/api/auth`、`HttpOnly`、`SameSite=Lax`）→ 302 到授权 URL。
  - `callback`：读并验签 `im_oidc`，比对 `state`（不一致 400）；清 cookie；`exchangeCode` → `verifyIdToken`（`nonce` 来自 cookie）→ `users.upsertBySsoSub({ ssoSub: claims.sub, name, dept, status: 'active', isAdmin: roles.includes('admin') })` → `sessions.create(user.id, config.sessionTtlMs)` → 设 `im_sid` → 302 `/`。
  - `me`：`requireSession` → 返回 `{ id, ssoSub, name, dept, status, isAdmin }`。
  - `logout`：`sessions.delete(token)` + 清 cookie + 204。
- `config.ts` 新增 `sessionSecret: string`（环境变量 `SESSION_SECRET`，长度 ≥ 32，否则启动失败）；`.env.example` 同步。
- **同时更新 `apps/server/test/health.test.ts`** 里 `loadConfig` 的入参，补上 `SESSION_SECRET`——否则这个任务做完，Task 1 的两个用例会因为缺少新必填项而失败。
- `app.ts` 注册 `@fastify/cookie`，把 `repos`/`oidc` 收进 options（默认用真实实现），注册 auth 路由。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm --filter @im/server test`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add apps/server/src/auth apps/server/src/app.ts apps/server/src/config.ts .env.example apps/server/test
git commit -m "feat(im): SSO 登录、会话与登出"
```

---

### Task 5: SCIM 同步与人员接口

**Files:**
- Create: `apps/server/src/directory/scim.ts`、`apps/server/src/directory/map.ts`、`apps/server/src/directory/sync.ts`、`apps/server/src/directory/routes.ts`
- Modify: `apps/server/src/app.ts`、`apps/server/src/index.ts`
- Test: `apps/server/test/directory.test.ts`

**Interfaces:**
- Produces:

```ts
export function mapScimResource(r: ScimUserResource): { ssoSub: string; name: string; dept: string; status: 'active' | 'inactive' }
export async function fetchScimUsers(p: { baseUrl: string; token: string; pageSize?: number; fetchImpl?: typeof fetch }): Promise<ScimUserResource[]>
export async function syncDirectory(p: { users: UserRepo; fetchUsers: () => Promise<ScimUserResource[]> }): Promise<{ total: number; created: number; updated: number; deactivated: number }>
```

- Produces 路由：`GET /api/users?q=&limit=` → `{ users: UserRow[] }`；`GET /api/departments` → `{ departments: Array<{ dept: string; count: number }> }`；`POST /api/admin/sync` → 同步结果

- [ ] **Step 1: 写失败测试**

- `mapScimResource` 对 `userName: ' P202504000042'` 返回**原样**的 `ssoSub`（断言严格等于带空格字符串）。
- `mapScimResource` 把 `active: false` 映射成 `status: 'inactive'`；`name.formatted` 缺失时回落到 `displayName` 再回落到 `userName`。
- `mapScimResource` 取 enterprise 扩展里的 `department`，缺失时为 `''`。
- `fetchScimUsers` 用注入的 `fetchImpl` 模拟两页（`totalResults: 3`、`itemsPerPage: 2`），断言返回 3 条且请求带 `Authorization: Bearer <token>`。
- `syncDirectory`：目录含 a,b，库里已有 stale c → 返回 `{ total: 2, deactivated: 1 }`，且 c 变 `inactive`。
- `syncDirectory` 在 `fetchUsers` 抛错时**不**停用任何人（抛出错误，库不变）。
- `GET /api/users?q=张` 未登录 → 401。
- 登录后 `GET /api/users?q=张` → 200，只含匹配用户。
- 普通用户 `POST /api/admin/sync` → 403。
- 管理员 `POST /api/admin/sync` → 200，返回 `{ total: ... }`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @im/server test`
Expected: FAIL —— 找不到 `src/directory/*`

- [ ] **Step 3: 实现**

- `map.ts`：**绝不 trim** `userName`；`department` 取 `r[SCIM_ENTERPRISE_SCHEMA].department ?? ''`。
- `scim.ts`：循环 `startIndex += count` 直到取满 `totalResults`；`count` 默认 500；非 2xx 抛错；`fetchImpl` 可注入。
- `sync.ts`：先 `fetchUsers()`（失败直接抛，不做任何写操作），再逐条 `upsertBySsoSub`，统计 created/updated（用 `findBySsoSub` 判断是否已存在），最后 `markInactiveExcept(activeSubs)`。
- `routes.ts`：三个路由都挂 `requireSession`；`/api/admin/sync` 额外校验 `user.isAdmin`，否则 403 `{ error: '需要管理员权限' }`。
- `index.ts`：启动后异步执行一次同步（失败只记日志、不影响启动），并 `setInterval(24h)`。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm --filter @im/server test`
Expected: PASS

- [ ] **Step 5: 真实数据验证（一次性，不写成测试）**

用 `.env` 里的真实配置跑一次同步，确认库里出现 316 个用户、且 `" P202504000042"` 原样保存：

```bash
pnpm --filter @im/server exec tsx scripts/sync-once.ts
```

（`scripts/sync-once.ts` 由本步骤创建：`loadConfig(process.env)` → `createPrismaRepos` → `syncDirectory` → 打印统计后退出。）

- [ ] **Step 6: 提交**

```bash
git add apps/server/src/directory apps/server/src/app.ts apps/server/src/index.ts apps/server/scripts apps/server/test
git commit -m "feat(im): SCIM 目录同步与人员检索接口"
```

---

### Task 6: Web 骨架与登录门

**Files:**
- Create: `apps/web/package.json`、`apps/web/vite.config.ts`、`apps/web/index.html`、`apps/web/tsconfig.json`
- Create: `apps/web/src/main.ts`、`apps/web/src/App.vue`、`apps/web/src/api.ts`、`apps/web/src/stores/session.ts`、`apps/web/src/views/LoginView.vue`
- Test: `apps/web/src/api.test.ts`

**Interfaces:**
- Produces: `api.get<T>(path)` / `api.post<T>(path, body?)`，统一 `credentials: 'include'`，非 2xx 抛 `ApiError(status, message)`
- Produces: `useSessionStore()`，字段 `user: Me | null`、`loading: boolean`，动作 `load()`、`logout()`

- [ ] **Step 1: 写失败测试**

```ts
// apps/web/src/api.test.ts   (vitest)
import { test, expect, vi } from 'vitest'
import { api, ApiError } from './api.ts'

test('非 2xx 抛出 ApiError 并带上状态码', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: '未登录' }), { status: 401 })))
  await expect(api.get('/api/auth/me')).rejects.toBeInstanceOf(ApiError)
  await expect(api.get('/api/auth/me')).rejects.toMatchObject({ status: 401 })
})

test('请求默认带上 credentials: include', async () => {
  const spy = vi.fn(async () => new Response('{}', { status: 200 }))
  vi.stubGlobal('fetch', spy)
  await api.get('/api/auth/me')
  expect(spy.mock.calls[0][1]).toMatchObject({ credentials: 'include' })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @im/web test`
Expected: FAIL —— 找不到 `./api.ts`

- [ ] **Step 3: 实现**

- `vite.config.ts`：`server.proxy = { '/api': 'http://127.0.0.1:8095' }`；`plugins: [vue(), tailwindcss()]`；`build.outDir = 'dist'`。
- `apps/web/package.json`：`name: "@im/web"`，依赖 `vue`、`pinia`、`element-plus`；devDeps `vite`、`@vitejs/plugin-vue`、`tailwindcss@4`、`@tailwindcss/vite`、`vitest`、`typescript`、`jsdom`、`@vue/test-utils`。scripts 含 `test: vitest run`。
- `apps/web/src/style.css`：`@import "tailwindcss";`，在 `main.ts` 里引入。
- `api.ts`：薄封装，解析 `error` 字段。
- `stores/session.ts`：`load()` 调 `/api/auth/me`，401 视为未登录（不抛到控制台）。
- `App.vue`：挂载时 `load()`；`loading` 显示骨架；未登录显示 `LoginView`；已登录显示占位（联系人页在 Task 7）。
- `LoginView.vue`：一个按钮，`window.location.href = '/api/auth/login'`。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm --filter @im/web test`
Expected: PASS

- [ ] **Step 5: 手动验证**

`pnpm --filter @im/server dev` + `pnpm --filter @im/web dev`，浏览器打开 `http://127.0.0.1:5173`，点登录 → 跳 SSO → 回调 → 看到自己的名字与部门。

- [ ] **Step 6: 提交**

```bash
git add apps/web
git commit -m "feat(im): Web 骨架与 SSO 登录门"
```

---

### Task 7: 联系人界面

**Files:**
- Create: `apps/web/src/views/ContactsView.vue`、`apps/web/src/components/UserList.vue`、`apps/web/src/components/UserCard.vue`、`apps/web/src/lib/filter.ts`
- Modify: `apps/web/src/App.vue`
- Test: `apps/web/src/lib/filter.test.ts`

**Interfaces:**
- Produces: `filterUsers(users: UserSummary[], q: string): UserSummary[]`（本地即时过滤，供输入框用；服务端搜索另走 `/api/users?q=`）
- Consumes: `GET /api/users`、`GET /api/departments`

- [ ] **Step 1: 写失败测试**

- `filterUsers` 大小写不敏感匹配姓名与工号。
- 空 `q` 返回原数组（同一引用或等长）。
- `q` 前导空格被忽略（`' 张 '` 能匹配 `张三`）。

- [ ] **Step 2: 跑测试确认失败** → FAIL

- [ ] **Step 3: 实现**

- 左栏：部门列表（含人数）+ 成员列表（头像用名字首字，工号、部门）。
- 顶部：搜索框（300ms 防抖，走 `/api/users?q=`）、当前用户名、登出按钮。
- 右栏：选中成员卡片；「发消息」按钮置灰，`title="下一阶段提供"`。
- 空状态：搜索无结果时显示"没有匹配的同事"。

- [ ] **Step 4: 跑测试确认通过** → PASS

- [ ] **Step 5: 手动验证**

登录后能看到 316 人；搜索"张"、"P2025" 都能命中；点部门能筛选；刷新页面仍保持登录。

- [ ] **Step 6: 提交**

```bash
git add apps/web
git commit -m "feat(im): 联系人列表、搜索与成员卡片"
```

---

### Task 8: 生产构建与部署

**Files:**
- Create: `infra/Dockerfile`、`infra/docker-compose.yml`、`infra/README.md`
- Modify: `apps/server/src/app.ts`（生产环境注册 `@fastify/static` 托管 `apps/web/dist`，SPA 回退到 `index.html`）

**Interfaces:**
- Produces: 单容器，监听 8095，同时提供 `/api/*` 与静态前端。

- [ ] **Step 1: 实现静态托管**

`NODE_ENV=production` 时：`app.register(fastifyStatic, { root: <web dist>, wildcard: false })` + `app.setNotFoundHandler` 对非 `/api/*` 返回 `index.html`（200），对 `/api/*` 返回 404 JSON。补一个测试：生产模式下 `GET /` 返回 200 且 `content-type` 含 `text/html`；`GET /api/nope` 返回 404 JSON。

- [ ] **Step 2: 写 Dockerfile**

多阶段：`node:24-alpine` 装 pnpm → `pnpm install --frozen-lockfile` → `pnpm -r build` → 运行阶段只带 `apps/server/dist`、`node_modules`（prod）、`apps/web/dist`。跑 `prisma generate`。`USER node`，`EXPOSE 8095`，`HEALTHCHECK` 打 `/healthz`。

- [ ] **Step 3: 写 compose**

```yaml
services:
  im:
    build: { context: .., dockerfile: infra/Dockerfile }
    restart: unless-stopped
    ports: ['8095:8095']
    environment:
      NODE_ENV: production
      PORT: 8095
      DATABASE_URL: ${DATABASE_URL}
      SSO_ISSUER: https://auth.xzrobot.com
      SSO_CLIENT_ID: im
      SSO_REDIRECT_URI: http://192.168.31.45:8095/api/auth/oidc/callback
      SSO_SCIM_BASE: https://auth.xzrobot.com
      SSO_SCIM_TOKEN: ${SSO_SCIM_TOKEN}
      SESSION_SECRET: ${SESSION_SECRET}
      SESSION_COOKIE_SECURE: 'false'
```

- [ ] **Step 4: 在 SSO 侧登记生产回调地址**

`im` 客户端当前只登记了 `https://im.xzrobot.com/...` 与 `http://127.0.0.1:8095/...`。需要在 `192.168.31.45:/home/xzrobot/apps/sso/clients.json` 的 `im.redirect_uris` 追加 `http://192.168.31.45:8095/api/auth/oidc/callback`，重建镜像并替换容器（步骤与上一次部署相同，可回滚）。

- [ ] **Step 5: 部署并验证**

在 `192.168.31.45` 上：在开发服务器 `192.168.31.8` 上**新建一个独立的 `im` 生产库**（与 `im_dev` 分开，账号同名 `im` 但密码不同），跑迁移、`docker compose up -d`，然后：

- `curl http://192.168.31.45:8095/healthz` → 200
- 浏览器打开 `http://192.168.31.45:8095` → 登录 → 看到 316 人 → 搜索可用 → 刷新仍登录

- [ ] **Step 6: 提交**

```bash
git add infra apps/server/src/app.ts apps/server/test
git commit -m "feat(im): 生产构建与部署编排"
```

---

## 完成标准

- `pnpm -r test`、`pnpm -r typecheck` 全绿。
- 从 `http://192.168.31.45:8095` 能用公司账号登录，看到全公司同事，搜索姓名/工号/部门可用。
- 未登录访问任何 `/api/*` 均为 401；非管理员调用 `/api/admin/sync` 为 403。
- 库里 316 个用户，`" P202504000042"` 这类带空格的工号原样保存。
- 登出后再访问 `/api/auth/me` 为 401。
