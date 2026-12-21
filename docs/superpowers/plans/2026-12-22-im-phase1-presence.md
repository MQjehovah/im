# Phase 1-E：在线状态与自定义状态 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用户可设置在线/忙碌/离开/勿扰与自定义状态（文字 + emoji + 自定义有效期），系统基于真实 WebSocket 连接判定在线，在单聊头部、会话列表、通讯录、名片与「我的」展示状态点与文案，并支持设置页编辑。

**Architecture:** 新增 `UserPresence` 表与 `PresenceRepo`；`PresenceRegistry` 在进程内按 userId 统计 WS 连接数；`GET /api/presence` 批量查询（有效状态 = 在线注册表 + 手工状态 + 未过期的自定义状态），`PUT /api/me/presence` 更新并广播 `presence_updated`（本人 + 单聊对端）。前端新增 `stores/presence.ts` 缓存与 30s 轮询兜底、`lib/presence.ts` 纯函数与 `PresenceDot.vue`，在 SettingsView 增加「个人状态」区并在各展示面接入。

**Tech Stack:** Fastify + TypeScript + Prisma/PostgreSQL + Vue 3 + Pinia + Element Plus；Node 内置测试运行器 + Vitest。

**Spec:** `im/docs/superpowers/specs/2026-12-21-im-phase1-experience-upgrade-design.md` §6

## Global Constraints

- 全部代码位于 `im/`；**`im/` 不是 Git 仓库，不执行 git commit**，任务以测试/类型检查通过为完成标准。
- 权限口径：未登录 401；`GET /api/presence` 仅返回公开状态字段；`PUT /api/me/presence` 只能改当前登录用户。
- 在线判定：同一用户多设备以 WS 连接计数，`count > 0` 即在线；没有 WS 连接返回 `online:false, status:'offline'`，绝不伪造在线。
- 手工状态：`online | busy | away | dnd`（默认 online）；自定义状态文字 ≤60 码点（trim 空为 null），emoji ≤16 码点；`customExpiresAt` **只作用于自定义文字/emoji**，过期后仅清空 `customStatus`/`customEmoji` 与 `customExpiresAt`，保留手动 `status`。
- `GET /api/presence?userIds=`：逗号分隔、去重、最多 200 个 id（超过 400「userIds 最多 200 个」）；缺失/非法/未知用户返回离线条目。
- `PUT /api/me/presence`：`ttlSeconds` 允许缺省（不改到期时间）、`null`（自定义状态不过期）、整数 60–2592000（秒，即 1 分钟–30 天），其余 400；自定义字段缺省不改，`null` 或 trim 空清空；`status` 必填合法枚举。
- 注释、日志、UI 文案用中文；标识符与 docstring 用英文；服务端 strict TS；Prisma 与 `apps/server/test/fakes.ts` 同契约；不新增环境变量；迁移时间戳晚于 `20261221100300`。
- 运行命令（在 `E:\workspace_ai` 下）：
  - Schema 变更后：`pnpm --filter @im/server exec prisma generate`
  - 服务端定向：`pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/<file>.test.ts`
  - 服务端全量：`pnpm --filter @im/server test`；类型检查：`pnpm --filter @im/server typecheck`
  - 前端测试：`pnpm --filter @im/web test`；构建：`$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`

## Review Focus

- 多设备与重连：同一用户两个 WS 连接断掉一个仍显示在线；全部断开才离线；握手鉴权失败的 socket 不计入在线；连接异常/总线故障关闭时计数正确归零（不泄漏）。
- 自定义状态过期：过期只清文字/emoji，手动状态 `busy/away/dnd` 保持不变；`ttlSeconds=null` 清除到期时间但保留文字；再次保存新自定义状态时按新 ttl 重新计时。
- 批量查询边界：空 `userIds`、重复 id、未知 id、超过 200 个、带空格、缺失参数都有确定结果；非成员也看不到私密字段（本接口只输出公开字段）。
- 前端状态合成：单聊头部/名片展示「emoji + 自定义文字」或状态中文文案，离线点灰色且不显示在线；机器人/系统账号不伪造在线；轮询/WS 事件不会用旧响应覆盖更新的状态（updatedAt 或请求世代保护）。
- 登出切换账号：presence 缓存清空、轮询停止，不把上一个账号的状态/自身状态带到下一个账号。

---

### Task 1: `UserPresence` 数据表、仓储与 `PresenceRegistry`

**Files:**
- Modify: `im/apps/server/prisma/schema.prisma`
- Create: `im/apps/server/prisma/migrations/20261222090400_add_user_presence/migration.sql`
- Modify: `im/apps/server/src/repos/types.ts`
- Modify: `im/apps/server/src/repos/prisma.ts`
- Modify: `im/apps/server/test/fakes.ts`
- Create: `im/apps/server/src/chat/presenceRegistry.ts`
- Test: `im/apps/server/test/presence.test.ts`（本任务先写仓储与注册表契约测试）

**Interfaces:**
- Prisma model `UserPresence`：
  `userId String @id`, `status String @default("online")`, `customStatus String?`, `customEmoji String?`, `customExpiresAt DateTime?`, `updatedAt DateTime @updatedAt`。
- 迁移 SQL：创建 `"UserPresence"`（`userId TEXT PRIMARY KEY`, `status TEXT NOT NULL DEFAULT 'online'`, `customStatus TEXT`, `customEmoji TEXT`, `customExpiresAt TIMESTAMP(3)`, `updatedAt TIMESTAMP(3) NOT NULL`）。
- `types.ts`：
  - `export type PresenceManualStatus = 'online' | 'busy' | 'away' | 'dnd'`
  - `export interface PresenceRow { userId: string; status: PresenceManualStatus; customStatus: string | null; customEmoji: string | null; customExpiresAt: Date | null; updatedAt: Date }`
  - `export interface PresenceUpsertInput { status?: PresenceManualStatus; customStatus?: string | null; customEmoji?: string | null; customExpiresAt?: Date | null }`
  - `export interface PresenceRepo { find(userId: string): Promise<PresenceRow | null>; findMany(userIds: string[]): Promise<Map<string, PresenceRow>>; upsert(userId: string, patch: PresenceUpsertInput): Promise<PresenceRow>; clearExpiredCustom(now: Date): Promise<number> }`
  - `Repos` 增加 `presence: PresenceRepo`。
  - `upsert` 语义：`patch` 中 undefined 字段不动；新建行时缺省 `status:'online'`、custom 全 null；返回最新行。`clearExpiredCustom(now)`：`updateMany({ where: { customExpiresAt: { lte: now } }, data: { customStatus: null, customEmoji: null, customExpiresAt: null } })`，返回更新行数（不得改 `status`）；fake 同步。
- `src/chat/presenceRegistry.ts`：
  - `export interface PresenceRegistry { connect(userId: string): void; disconnect(userId: string): void; isOnline(userId: string): boolean; connectionCount(userId: string): number; onlineUserIds(): string[]; clear(): void }`
  - `export function createPresenceRegistry(): PresenceRegistry`：进程内 `Map<string, number>`；`disconnect` 不存在/已为 0 时不产生负数并从 map 删除；`clear` 清空。

- [ ] **Step 1: 写失败测试（仓储与注册表）**

`presence.test.ts` 开头：
- `presence registry counts connections per user`：connect A 两次 → count 2 / isOnline true；disconnect 一次 → 仍 online count 1；再 disconnect → offline count 0；重复 disconnect 不产生负数；B 的在线互不影响；`onlineUserIds()` 只含在线用户；`clear()` 后全部离线。
- `presence repo upsert preserves undefined fields and clears expired only custom fields`：fake `presence.upsert(A, { status:'busy', customStatus:'在开会', customEmoji:'📅', customExpiresAt: future })` → 返回完整行；再 `upsert(A, { status:'away' })` 保留 custom；`upsert` 新用户缺省 status online；`clearExpiredCustom(nowAfterExpiry)` 清空 customStatus/customEmoji/customExpiresAt 但 status 仍 `'away'` 且返回影响数 1；再次调用返回 0。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/presence.test.ts`
Expected: FAIL（仓储/注册表不存在）。

- [ ] **Step 3: 实现 schema、迁移、仓储与注册表**

按 Interfaces 实现；Prisma `upsert` 的 create 分支注意在 `patch` 字段缺省时用默认值（先 `find` 或构造 create data：`status: patch.status ?? 'online'`, `customStatus: patch.customStatus ?? null` 等；update 分支仅包含 `!== undefined` 的字段）。fake 同步。

- [ ] **Step 4: 运行定向测试与类型检查**

Run: `pnpm --filter @im/server exec prisma generate`
Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/presence.test.ts`
Expected: PASS
Run: `pnpm --filter @im/server typecheck`
Expected: PASS

---

### Task 2: 在线注册表接入 WS、presence 路由与广播

**Files:**
- Create: `im/apps/server/src/me/presence.ts`
- Create: `im/apps/server/src/me/presence.routes.ts`
- Modify: `im/apps/server/src/chat/realtime.ts`
- Modify: `im/apps/server/src/app.ts`
- Test: `im/apps/server/test/presence.test.ts`（追加业务/路由/WS 集成测试）

**Interfaces:**
- `src/me/presence.ts`：
  - `export type PresenceStatus = PresenceManualStatus | 'offline'`
  - `export interface EffectivePresence { online: boolean; status: PresenceStatus; customStatus: string | null; customEmoji: string | null; updatedAt: Date | null }`
  - `export function effectivePresence(row: PresenceRow | null, online: boolean, now: Date): EffectivePresence`：自定义是否有效 = `row !== null && (row.customExpiresAt === null || row.customExpiresAt.getTime() > now.getTime())`；`customStatus/customEmoji = 有效 ? row.customStatus/customEmoji : null`；`status = online ? (row?.status ?? 'online') : 'offline'`；`online` 原样；`updatedAt = row?.updatedAt ?? null`。
  - `export function parsePresenceUserIds(raw: unknown): string[]`：raw 必须为字符串（否则 `[]`）；按 `,` 分割、trim、过滤空串、去重、保持首次出现顺序；非字符串元素忽略。
  - `export interface ParsedPresenceUpdate { patch: { status: PresenceManualStatus; customStatus?: string | null; customEmoji?: string | null; customExpiresAt?: Date | null }; status: PresenceManualStatus }`
  - `export function parsePresenceUpdate(body: unknown, now: Date): ParsedPresenceUpdate`：zod 校验 `status` 必填枚举；`customStatus?: string | null`、`customEmoji?: string | null`、`ttlSeconds?: number | null`；所有非法抛 `ChatError('请求参数有误：...', 400)`。规则：
    - `customStatus` 为 string 时 trim，按 `Array.from` 长度 >60 → 400「自定义状态不能超过 60 字」；空串 → null。
    - `customEmoji` 为 string 时 trim，>16 码点 → 400「状态表情不能超过 16 个字符」；空串 → null。
    - `ttlSeconds`：undefined → 不设置 `customExpiresAt`；null → `customExpiresAt: null`；number 必须为整数且 60 ≤ v ≤ 2592000，否则 400「有效期参数不合法」；合法 → `new Date(now.getTime() + v * 1000)`。
    - 若 `customStatus` 或 `customEmoji` 传入且最终两者都为 null（传入为 null/空串，未传入的按「保持」处理——只有两者最终都为 null 时）→ 强制 `customExpiresAt: null`（清除有效期，避免残留）；若只传 `ttlSeconds` 且没有自定义字段也不强制清空（由调用方现有 custom 决定；路由层可在读取现有行后判断，见下）。
- `src/me/presence.routes.ts`：
  - `export interface PresenceRouteDeps { repos: Repos; presence: PresenceRegistry; onPresenceUpdated?: (userId: string, presence: EffectivePresence) => void | Promise<void> }`
  - `export function registerPresenceRoutes(app: FastifyInstance, deps: PresenceRouteDeps): void`
  - `GET /api/presence`（auth）：`raw = (request.query as { userIds?: unknown }).userIds`；`ids = parsePresenceUserIds(raw)`；`ids.length > 200` → 400 `{ error: 'userIds 最多 200 个' }`；`ids.length === 0` → `{ presences: {} }`；`now = new Date()`；`await repos.presence.clearExpiredCustom(now)`；`rows = await repos.presence.findMany(ids)`；为每个 id 构造 `effectivePresence(rows.get(id) ?? null, presence.isOnline(id), now)`；返回 `{ presences: Record<string, EffectivePresence> }`（每个请求的 id 都有键，含未知用户离线条目）。
  - `PUT /api/me/presence`（auth）：`parsed = parsePresenceUpdate(request.body, now)`；读取现有行 `existing = await repos.presence.find(user.id)`；如果 `parsed.patch` 未显式提供 `customExpiresAt`（即 ttlSeconds undefined 且不是清空自定义的情况）且 `parsed.patch.customStatus === null` 且 `parsed.patch.customEmoji === null` → 设置 `customExpiresAt: null`；否则若现有自定义已过期且本次没有传 ttlSeconds → 也清空 customExpiresAt 可省。调用 `repos.presence.upsert(user.id, patch)`；构造 `effective = effectivePresence(row, presence.isOnline(user.id), now)`；`await Promise.resolve(deps.onPresenceUpdated?.(user.id, effective)).catch(() => undefined)`（广播失败不影响响应）；返回 `{ presence: { userId, status: row.status, customStatus: row.customStatus, customEmoji: row.customEmoji, customExpiresAt: row.customExpiresAt, updatedAt: row.updatedAt } }`（手动状态原始行，日期序列化为 ISO）。
    - 关于 `ttlSeconds` 与自定义清空交互的明确实现：`parsePresenceUpdate` 返回 `patch` 时：若 `status` 之外，`customStatus`/`customEmoji` 只有在 body 中出现才进 patch；`customExpiresAt` 只有在 `ttlSeconds` 出现时进 patch。路由对最终 `customStatus`/`customEmoji` 都为 null（显式清空）时补 `customExpiresAt: null`；若 `ttlSeconds` 被显式传入（含 null）则以 parse 结果为准。测试覆盖。
- `realtime.ts`：
  - `registerRealtime` 参数类型扩展：`p: { repos: Repos; bus: Bus; heartbeatMs?: number; publicOrigin?: string | null; presence?: PresenceRegistry }`。
  - 在 handler 闭包中增加 `let trackedUserId: string | undefined`；在鉴权成功且 `socket.readyState === WS_OPEN` 之后、订阅 bus 之前：`if (p.presence !== undefined) { p.presence.connect(auth.user.id); trackedUserId = auth.user.id }`；`cleanup` 中在删除连接/清定时器之后：`if (trackedUserId !== undefined) { p.presence?.disconnect(trackedUserId); trackedUserId = undefined }`，并确保 cleanup 自身幂等（已有 `cleaned` 守卫）。总线不可用主动 `connection.close(...)` 也会触发 close → cleanup，不得重复 disconnect。
- `app.ts`：
  - `const presence = createPresenceRegistry()`；`registerRealtime(app, { repos: resolvedRepos, bus, publicOrigin: config.publicOrigin, presence, ...opts.realtime })`。
  - `registerPresenceRoutes(app, { repos: resolvedRepos, presence, ...(bus === undefined ? {} : { onPresenceUpdated: async (userId, payload) => { const list = await resolvedRepos.conversations.listForUser(userId); const targets = new Set<string>([userId]); for (const conv of list) { if (conv.type === 'direct' && conv.peerId !== null) targets.add(conv.peerId) } for (const target of targets) await bus.publish(target, { type: 'presence_updated', userId, presence: payload }) } }) })`（broadcast 失败在路由层吞掉/日志由 bus 自身 onError 处理；只推本人 + 单聊对端）。
  - 注意 `PresenceRegistry` 实例需在 `registerRealtime` 与 `registerPresenceRoutes` 共用同一个。

- [ ] **Step 1: 写失败测试（业务/路由/WS）**

`presence.test.ts` 追加（`buildApp` + `createFakeRepos` + `createBusStub`；WS 集成参考 `chat-realtime.test.ts` 的 `app.listen({ port: 0 })` + `ws` 客户端带 Cookie 方式）：
- `GET /api/presence returns offline entries for unknown and missing rows`：登录用户 GET `?userIds=unknown,<A>` → 200；`presences.unknown` 为 `{ online:false, status:'offline', customStatus:null, customEmoji:null, updatedAt:null }`；A 无 WS 且无行 → 同样 offline；未登录 → 401。
- `GET /api/presence validates batch size and dedupes ids`：\>200 个 id → 400 `{ error:'userIds 最多 200 个' }`；重复 id/空白正常返回单个键；空缺失 `userIds` → `{ presences:{} }`。
- `PUT /api/me/presence validates and persists manual and custom status`：PUT `{ status:'busy', customStatus:' 在开会 ', customEmoji:'📅', ttlSeconds:3600 }` → 200，`presence.status==='busy'`、custom trimmed、`customExpiresAt` 非空；随后 GET（无 WS）→ `online:false, status:'offline'` 但 `customStatus:'在开会'`、`customEmoji:'📅'` 仍在；再 PUT `{ status:'away' }` → custom 保留；再 PUT `{ status:'dnd', customStatus:null, customEmoji:null }` → custom 清空且 `customExpiresAt:null`；PUT `{ status:'online', customStatus:'x', ttlSeconds:null }` → `customExpiresAt:null` 且 custom 保留。
- `PUT /api/me/presence rejects invalid input`：非法 status、`customStatus` 61 个字符、`customEmoji` 17 个字符、`ttlSeconds: 30`、`ttlSeconds: 1.5`、未知字段（如 base 未开启 strict 则至少校验已知非法值）→ 400；未登录 401。
- `expired custom status is cleared without resetting manual status`：先 PUT `{ status:'busy', customStatus:'外出', ttlSeconds:60 }`，再直接通过 fake `repos.presence.upsert(user.id, { customExpiresAt: new Date(Date.now() - 1000) })` 过期，然后 GET → `customStatus:null, customEmoji:null`；再通过 WS 在线时 GET → `status:'busy'` 保持不变；DB 行 `customExpiresAt` 为 null（`clearExpiredCustom` 生效）。
- `WS connections drive online state and disconnect cleans up`：启动 app（bus stub + 真实 listen），A 登录 cookie 连一条 `/ws`；GET presence A → `online:true`；再连第二条（多设备）→ online；关闭一条并等待 close 传播后 GET → 仍 `online:true`；关闭最后一条 → 最终 `online:false, status:'offline'`。用轮询等待（短 sleep 循环）避免竞态，测试结束 finally `terminate()` sockets 并 `app.close()`。
- `PUT broadcasts presence_updated to self and direct peers`：通过 `app.decorate` 或注入方式难以直接断言 bus；使用 `createBusStub` 并检查其发布记录（若 stub 未暴露记录，可在测试中构造可记录 publish 的自定义 bus / 或在 `buildApp` 传自定义 `bus` 对象包装 `createBusStub` 记录 `(userId, payload)`）。断言 A PUT 后 `bus` 向 A 与 A 的单聊对端 B 各发一次 `{ type:'presence_updated', userId:A, presence: { status:'busy', ... } }`，不发给无关用户 C；广播抛错时 PUT 仍 200。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/presence.test.ts`
Expected: FAIL（路由 404 / 在线状态始终 offline）。

- [ ] **Step 3: 实现 presence 服务、路由、realtime 钩子与 app 接线**

按 Interfaces 实现；注意 `realtime.ts` 的 `presence.connect` 只在鉴权通过后调用；连接在建连期间关闭（`socket.readyState !== WS_OPEN` 提前 return）不能计数；`cleanup` 中 `trackedUserId` 保证只 disconnect 一次。`app.ts` 保持 `registerRealtime` 仅在 `bus !== undefined` 时调用（无 bus 无 WS，presence 全离线）。

- [ ] **Step 4: 运行定向测试与类型检查**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/presence.test.ts`
Run: `pnpm --filter @im/server typecheck`
Expected: PASS
Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/chat-realtime.test.ts`
Expected: PASS（确保 WS 原有行为不回归）

---

### Task 3: 前端 presence 纯函数、store 与轮询/WS 事件

**Files:**
- Create: `im/apps/web/src/lib/presence.ts`
- Create: `im/apps/web/src/lib/presence.test.ts`
- Create: `im/apps/web/src/stores/presence.ts`
- Modify: `im/apps/web/src/stores/chat.ts`（WS `presence_updated` 分发）
- Modify: `im/apps/web/src/App.vue`（登录后启动/停止轮询与重置）

**Interfaces:**
- `lib/presence.ts`：
  - `export type PresenceStatus = 'online' | 'busy' | 'away' | 'dnd' | 'offline'`
  - `export interface PresenceEntry { online: boolean; status: PresenceStatus; customStatus: string | null; customEmoji: string | null; updatedAt: string | null }`
  - `export const OFFLINE_PRESENCE: PresenceEntry = { online: false, status: 'offline', customStatus: null, customEmoji: null, updatedAt: null }`
  - `export const PRESENCE_OPTIONS: ReadonlyArray<{ value: Exclude<PresenceStatus, 'offline'>; label: string }>`：`online 在线、busy 忙碌、away 离开、dnd 勿扰`。
  - `export function isPresenceEntry(value: unknown): value is PresenceEntry`（字段类型校验，`status` 在其中之一；供 chat store 校验 WS 事件）。
  - `export function presenceLabel(status: PresenceStatus): string`（在线/忙碌/离开/勿扰/离线）。
  - `export function presenceSummary(entry: PresenceEntry): string`：若 `customStatus` 非空 → `customEmoji ? `${customEmoji} ${customStatus}` : customStatus`；否则 `presenceLabel(entry.status)`；`online` 为 false 且无自定义文字（或自定义过期由服务端清空）时返回「离线」+ 仍显示 custom 若服务端保留（规则：有 custom 就展示 emoji+文字，否则 label；offline 无 custom → 离线）。
  - `export function presenceSummaryTitle(entry: PresenceEntry): string`（完整 title：`presenceLabel(entry.status)` + custom 文本）。
  - `export type PresenceExpiry = 'never' | '1h' | '4h' | '8h' | 'today' | '7d' | 'clear'`
  - `export function expiryToTtlSeconds(expiry: PresenceExpiry, now: Date): number | null`：`never`/`clear` → null；`1h` 3600；`4h` 14400；`8h` 28800；`7d` 604800；`today` → 到本地次日 00:00 的秒数（向上/向下取整明确：`Math.max(60, Math.floor((nextMidnight - now)/1000))`，已在 23:59:30 时最少 60 秒）。测试用固定本地时间断言。
- `stores/presence.ts`：
  - `entries = ref<Record<string, PresenceEntry>>({})`；`watchedIds = new Set<string>()`（非响应式即可）。
  - `entryOf(userId: string): PresenceEntry`（未缓存返回 `OFFLINE_PRESENCE`）。
  - `async function loadPresence(userIds: readonly string[]): Promise<void>`：把 id 加入 watchedIds，去重取最多 200 个，调用 `api.get<{ presences: Record<string, PresenceEntry> }>(`/api/presence?userIds=${encodeURIComponent(ids.join(','))}`)`；合并结果时避免用更旧数据覆盖更新数据：对每个返回条目，若现有条目 `updatedAt` 非空且新条目 `updatedAt` 非空且新 `updatedAt` 更早则跳过（相等或任一方为空则覆盖）；保留其它用户缓存。请求失败静默（不弹全局错误，轮询兜底）；并发请求用世代号或队列简单处理。空 ids 直接返回。
  - `function watchUsers(userIds: readonly string[]): void`：把新 id 加入 watchedIds，若有新增则 `void loadPresence(newIds)`（首次展示即拉取）；组件可重复调用。
  - `async function refreshWatched(): Promise<void>`：对 `watchedIds` 前 200 个调用 `loadPresence`（若为空不请求）。
  - `async function updatePresence(input: { status: Exclude<PresenceStatus,'offline'>; customStatus?: string | null; customEmoji?: string | null; ttlSeconds?: number | null }): Promise<boolean>`：`PUT /api/me/presence`；失败 `handleError`（就近错误由调用方/页面展示；可复用 `console.warn` + 返回 false；实现统一返回 boolean，由设置页展示中文错误，具体文案「保存个人状态失败，请稍后重试」通过组件本地 error 或 store 导出 `lastError` ref）；成功后用 `useSessionStore().user?.id` 调 `loadPresence([selfId])` 并返回 true。
  - `function applyEvent(userId: string, entry: PresenceEntry): void`：写入缓存（若已有更新的 `updatedAt` 则忽略更旧事件）。
  - `function reset(): void`：清空 entries/watchedIds。
- `stores/chat.ts`：`RawRealtimeEvent` 增加 `presence?: unknown`；`handleRealtimePayload` 在 `call:` 分支后或事件分支中增加：`if (event.type === 'presence_updated' && typeof event.userId === 'string' && isPresenceEntry(event.presence)) { usePresenceStore().applyEvent(event.userId, event.presence); return }`（导入 `isPresenceEntry` 与 `usePresenceStore`；注意避免循环依赖——presence store 若引用 session store 而非 chat store 则无环）。
- `App.vue`：
  - `const presence = usePresenceStore()`。
  - 登录 watcher：`user === null` 分支加 `presence.reset()`（并清轮询定时器）；`user !== null` 分支启动 30s 轮询：`presenceTimer`（`window.setInterval(() => void presence.refreshWatched(), 30_000)`），先 `presence.refreshWatched()`；`onBeforeUnmount` 清定时器。
  - 监听窗口 `focus` 与 `document visibilitychange`（可见时）调用 `presence.refreshWatched()`；`onBeforeUnmount` 移除监听。
  - 若已有基于 `chat.realtimeState === 'connected'` 的 watcher，可在重连后调用 `presence.refreshWatched()`。

- [ ] **Step 1: 写失败测试**

`presence.test.ts`：
- `presence labels and summaries`：各状态中文文案；有 customStatus + emoji → `'📅 在开会'`；只有 customStatus → 文本；只有 emoji 无文字（customStatus null）→ 回退 label；离线无 custom → `'离线'`。
- `isPresenceEntry validates shape`：合法对象 true；缺少/非法 status、非布尔 online、未知字符串字段类型 false。
- `expiryToTtlSeconds returns fixed and end of day values`：`1h/4h/8h/7d` 固定秒；`never`/`clear` null；`now = new Date(2026, 11, 22, 23, 30, 0)` 对 `today` 返回 1800；`now = new Date(2026, 11, 22, 23, 59, 30)` 对 `today` 返回 60；跨月/跨年午夜（`new Date(2026, 11, 31, 23, 0, 0)` → 3600）。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/web test -- presence`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 lib、store 与 App/chat 接线**

按 Interfaces 实现；确认 `PresenceStore` 不反向 import `chat` store（可 import `session`/`api`/`lib`）。

- [ ] **Step 4: 运行测试与类型检查**

Run: `pnpm --filter @im/web test -- presence`
Run: `pnpm --filter @im/web typecheck`
Expected: PASS

---

### Task 4: 展示面接入（PresenceDot、会话列表、聊天头部、通讯录/名片、我的）

**Files:**
- Create: `im/apps/web/src/components/PresenceDot.vue`
- Modify: `im/apps/web/src/components/ConversationList.vue`
- Modify: `im/apps/web/src/views/ChatView.vue`
- Modify: `im/apps/web/src/components/UserList.vue`
- Modify: `im/apps/web/src/components/UserCard.vue`
- Modify: `im/apps/web/src/views/MeView.vue`

**Interfaces / 行为：**
- `PresenceDot.vue`：props `{ status: PresenceStatus; size?: number }`（默认 10）；渲染 `<span class="presence-dot" :class="`presence-dot--${status}`" :title="presenceLabel(status)" aria-hidden="true" />`；CSS 颜色：online 绿、busy 红、away 黄、dnd 紫/蓝、offline 灰（用现有 token 或明确颜色变量）；带外圈描边以在头像上清晰；`<style scoped>`。
- `ConversationList.vue`：
  - 引入 `usePresenceStore`、`PresenceDot`；对当前列表中的单聊会话（`type==='direct' && peer?.id`）调用 `presence.watchUsers(peerIds)`（watch `conversations` 计算出的 peer id 列表，deep 不需要）；渲染会话头像容器 `.conv__avatar` 时在其 wrapper 内加 `<PresenceDot v-if="conv.type==='direct' && conv.peer" :status="presence.entryOf(conv.peer.id).status" class="conv__presence" />`（绝对定位右下角，头像容器 `position: relative`；不影响群头像与未读徽标布局）。
- `ChatView.vue`：
  - 单聊头部：`activeConversation.type === 'direct' && activeConversation.peer` 时 watch peer.id → `presence.watchUsers([peerId])`；标题旁显示 `<PresenceDot :status="peerPresence.status" :size="9" />`；副标题优先顺序：正在输入 (`activeTypingText`) > 单聊状态文案 `presenceSummary(peerPresence)`（带 `:title="presenceSummaryTitle(peerPresence)"`，超长 `.im-truncate`）> 原 `activeSubtitle`（如单聊部门/群人数）；错误/重连提示保持；`activeConversation` 切换时更新订阅。
  - 确保不破坏群聊头部（群聊不显示在线点/自定义状态）。
- `UserList.vue`：
  - 引入 `usePresenceStore`、`PresenceDot`；watch `props.users` → `presence.watchUsers(users.filter(u => u.type !== 'bot').map(u => u.id))`；每个用户头像容器加 `position: relative`，对非 bot 用户渲染 `<PresenceDot :status="presence.entryOf(user.id).status" class="users__presence" />`。
- `UserCard.vue`：
  - 引入 `usePresenceStore`、`PresenceDot`、`presenceSummary`；watch `props.user?.id`：非 bot 用户 `presence.watchUsers([id])`；名片头像右下角加状态点；「状态」行展示 `在职/已停用` 旁补充在线状态文案 `presenceSummary(entry)`（非 bot；bot 不显示或显示「AI 机器人」）；保留原在职状态点逻辑或替换为在线状态点（保留在职状态字段，另起一行或同格展示：实现取「状态」行显示在职/停用 + 当非 bot 时紧跟 `PresenceDot + presenceSummary`）。
- `MeView.vue`：
  - 引入 `usePresenceStore`、`PresenceDot`、`presenceSummary`；`selfId = computed(() => session.user?.id ?? '')`；watch selfId → `presence.watchUsers([selfId])`；账号卡片中显示本人头像状态点（若 selfId 非空）与当前状态文案（`presenceSummary(presence.entryOf(selfId))`，title 全量）；保留计划 B 的「偏好与设置」入口与计划 C 的「管理后台」入口。

- [ ] **Step 1: 实现 PresenceDot 与各展示面接入**

按 Interfaces 修改；注意各组件已有 avatar CSS（`.conv__avatar`、`.users__avatar`、`.card__avatar`、`.me__avatar`）需加相对定位容器，避免 dot 被 overflow:hidden 裁剪（必要时 dot 放容器外层）。

- [ ] **Step 2: 测试、typecheck 与构建**

Run: `pnpm --filter @im/web test`
Expected: 全部通过
Run: `$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`
Expected: 通过
人工核对（本地或代码走查）：
- 单聊打开时对方在线显示绿点；对方在设置页改为「忙碌 + 📅 在开会」后 30 秒内/收到 `presence_updated` 后头部显示红点与「📅 在开会」；对方关闭全部标签页后显示灰点与「离线」。
- 通讯录行/名片、会话列表单聊头像、我的页面均展示状态；群头像不显示；机器人不显示伪造在线。
- 确认旧缓存不会被更旧的更新覆盖（手动模拟慢响应）。

---

### Task 5: 设置页「个人状态」区

**Files:**
- Modify: `im/apps/web/src/views/SettingsView.vue`
- Test: 依赖 `presence.test.ts` 纯函数测试 + 构建/typecheck + 人工核对

**Interfaces / 行为：**
- SettingsView 新增卡片分区「个人状态」（位于通知/免打扰之后）：
  - 当前状态预览行：`PresenceDot` + `presenceSummary(entry)`（`presence.entryOf(selfId)`，title 全量）+ 说明「在线状态根据客户端连接自动判断；忙碌/离开/勿扰为手动设置」。
  - 表单：
    - 状态选择：`PRESENCE_OPTIONS` 四个选项（单选按钮组或 `ElSelect`），`formStatus` 默认取当前手工状态（`entry.status === 'offline' ? 'online' : entry.status`）。
    - 自定义表情：文本输入 `maxlength=16`（placeholder「可选，如 📅」）。
    - 自定义状态文字：输入框 `maxlength=60` + 字数计数（`formCustomStatus.length / 60`），placeholder「如：在开会 / 出差中」。
    - 有效期选择：`never 不过期`、`1h 1 小时`、`4h 4 小时`、`8h 8 小时`、`today 今天`、`7d 7 天`、`clear 清除自定义状态`；默认 `never`。
    - 「保存状态」按钮（提交中禁用）；保存逻辑：
      - `expiry === 'clear'` → `presence.updatePresence({ status: formStatus, customStatus: null, customEmoji: null, ttlSeconds: null })`；
      - 否则 `presence.updatePresence({ status: formStatus, customStatus: formCustomStatus.trim() === '' ? null : formCustomStatus.trim(), customEmoji: formCustomEmoji.trim() === '' ? null : formCustomEmoji.trim(), ttlSeconds: expiryToTtlSeconds(expiry, new Date()) })`；
      - 成功后显示「状态已更新」，并同步本地表单为当前 entry；失败显示「保存个人状态失败，请稍后重试」（若 store 暴露 lastError 也可用其文案）。
    - 轮询/WS 更新时仅当用户未修改表单（或保存成功后）同步初始表单；简单实现：挂载时 `presence.watchUsers([selfId])` 并 `loadPresence([selfId])`，`watch(() => presence.entryOf(selfId), ...)` 在 `dirty === false` 时回填表单，表单 input 触发 `dirty=true`，保存成功或切换分区重置 `dirty=false`。
  - 有效期选择为 `clear` 时隐藏/禁用自定义输入并提示「保存后将清除自定义文字与表情，保留手动状态选择」。
  - 移动端布局纵向堆叠、触控目标 ≥44px。

- [ ] **Step 1: 实现个人状态表单与保存交互**

按 Interfaces 修改 `SettingsView.vue`；复用计划 B 的页面结构与卡片样式、计划 E 的 store/lib；保持通知与免打扰部分行为不变。

- [ ] **Step 2: 测试与构建验证**

Run: `pnpm --filter @im/web test`
Expected: 全部通过
Run: `$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`
Expected: 通过
人工核对（本地或代码走查）：
- 在设置页选择「忙碌」、填「📅 在开会」、有效期「1 小时」保存 → 本人「我的」页与设置预览立即显示；有效期内到期后自定义文字消失但状态仍为「忙碌」（可由 fake 过期/接口验证模拟）。
- 选择「清除自定义状态」保存 → 文字/emoji 清空，手动状态保留；选择「不过期」保存后 `customExpiresAt` 为 null。
- 30 秒轮询与 WS `presence_updated` 均能更新他人展示状态；登出后轮询停止、再次登录不同账号不残留旧状态。

---

## 自检记录（写计划时填写）

- Spec 覆盖：§6.1 在线判定/手动状态/API/WS/前端展示（Task 1/2/3/4/5）、自定义状态有效期规则（Task 1/2/3/4/5）均覆盖。
- 类型一致性：`PresenceManualStatus/PresenceRow/PresenceRepo` 在 types/prisma/fake 一致；`PresenceRegistry` 在 registry/realtime/app 一致；`EffectivePresence` 在 presence service、路由、bus payload、web `PresenceEntry`（字段名 `online/status/customStatus/customEmoji/updatedAt`）一致；`presence_updated` 事件结构 `{ type, userId, presence }` 在 app.ts 与 chat store 一致。
- Review Focus 对应测试：多设备/断开清理（Task 2 WS 集成测试 + 注册表测试）；过期仅清自定义（Task 1 仓储测试 + Task 2 过期测试 + 前端纯函数/人工核对）；批量查询边界（Task 2 路由测试）；前端状态合成/防旧覆盖（Task 3 纯函数测试 + store 合并规则 + Task 4 人工核对）；登出清理（Task 3 App reset + 人工核对）。
