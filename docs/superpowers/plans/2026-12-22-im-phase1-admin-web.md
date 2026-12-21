# Phase 1-C：管理后台 Web 入口 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为管理员提供 Web 管理后台：概览、应用（App Key）管理、机器人管理、目录同步与审计日志查询/导出；普通用户看不到入口且后端保持 403。

**Architecture:** 后端仅新增轻量 `GET /api/admin/overview`（并在 `UserRepo` 增 `latestSyncedAt`），其余复用现有 `/api/admin/apps`、`/api/admin/bots`、`/api/admin/sync`、`/api/admin/audit`。前端新增 `AdminView.vue` 与四个职责独立的面板组件 `components/admin/Admin*Panel.vue`，CSV 导出/查询串纯函数放 `lib/admin.ts` 并用单测覆盖；入口仅在 `session.user?.isAdmin` 时显示，同时前端做非管理员兜底页。

**Tech Stack:** Fastify + TypeScript + Prisma/PostgreSQL + Vue 3 + Pinia + Element Plus；Node 内置测试运行器 + Vitest。

**Spec:** `im/docs/superpowers/specs/2026-12-21-im-phase1-experience-upgrade-design.md` §4

## Global Constraints

- 全部代码位于 `im/`；**`im/` 不是 Git 仓库，不执行 git commit**，任务以测试/类型检查通过为完成标准。
- 管理员接口：未登录 401；已登录非管理员 403「需要管理员权限」；前端隐藏入口不替代后端鉴权。
- 新 key（应用创建/轮换、机器人自动创建应用）只展示一次；列表永不出现 key 明文或 `keyHash`。
- 所有删除/停用/轮换需二次确认；提交中禁用按钮防重复。
- CSV 导出：UTF-8 BOM；对以 `= + - @` 或制表/回车开头的字段做公式注入中和；最多导出 1000 条。
- 注释、日志、UI 文案用中文；标识符与 docstring 用英文；服务端 strict TS；Prisma 与 `apps/server/test/fakes.ts` 同契约。
- 复用现有企业风 token；移动端表格横向滚动不溢出，弹窗不溢出屏幕。
- 运行命令（在 `E:\workspace_ai` 下）：
  - 服务端定向：`pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/<file>.test.ts`
  - 服务端全量：`pnpm --filter @im/server test`；类型检查：`pnpm --filter @im/server typecheck`
  - 前端测试：`pnpm --filter @im/web test`；构建：`$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`

## Review Focus

- 非管理员直接访问页面或调接口：界面显示无权限空态，所有 `/api/admin/*` 返回 403，不泄露任何应用/机器人/审计数据。
- 一次性密钥：创建应用/轮换 key/创建机器人自动建应用时明文 key 只出现一次，关闭弹窗后无法再次查看，也不落入列表缓存；取消确认不应发起请求。
- CSV 公式注入与转义：消息字段里的 `=cmd|...`、`@SUM(...)`、引号、换行、逗号不会破坏列结构或在 Excel 中执行公式。
- 审计导出一致性：按当前筛选条件连续翻页直到 1000 条或 `nextCursor=null`，不重复/不丢页；中途失败给出提示且不下载半截文件。
- 写操作并发与失败：双击不会重复创建/轮换 key；后端 400/409（同步闸门拒绝）的中文原因原样展示。

---

### Task 1: `/api/admin/overview` 与 `latestSyncedAt`

**Files:**
- Modify: `im/apps/server/src/repos/types.ts`
- Modify: `im/apps/server/src/repos/prisma.ts`
- Modify: `im/apps/server/test/fakes.ts`
- Create: `im/apps/server/src/admin/overview.routes.ts`
- Modify: `im/apps/server/src/app.ts`
- Test: `im/apps/server/test/admin-overview.test.ts`

**Interfaces:**
- `UserRepo` 新增 `latestSyncedAt(): Promise<Date | null>`：所有用户中最大的 `syncedAt`，无用户返回 null。Prisma：`user.aggregate({ _max: { syncedAt: true } })`；fake：遍历 `users` 取最大 `syncedAt`。
- `overview.routes.ts`：
  - `export interface AdminOverview { activeUsers: number; bots: number; apps: number; lastSyncedAt: Date | null }`
  - `export function registerAdminOverviewRoutes(app: FastifyInstance, deps: { repos: Repos }): void`
  - `GET /api/admin/overview`（`preHandler: requireSession(repos)`）：未登录 401；非管理员 403「需要管理员权限」；管理员 200 返回 `AdminOverview`（JSON 中 `lastSyncedAt` 为 ISO 或 null）。计数口径：`activeUsers = users.countActive()`，`bots = (await bots.list()).length`（含停用机器人），`apps = (await apps.list()).length`（含停用应用）。
- `app.ts` 注册 `registerAdminOverviewRoutes(app, { repos: resolvedRepos })`。

- [ ] **Step 1: 写失败测试**

`admin-overview.test.ts`（`createFakeRepos` + `buildApp`；参考 `admin.test.ts` 的配置与管理员构造方式；在 fake 中当前没有直接改 `syncedAt` 的接口时，用已有 `upsertBySsoSub` 后读取用户行的 `syncedAt` 作为期望值）：
- `overview returns active counts and latest syncedAt for admin`：创建 2 个在职用户 + 1 个停用用户 + 1 个机器人 + 2 个应用；管理员 GET → 200，`activeUsers` 等于在职人数（fake 的 `countActive` 口径，机器人为 active 也计入）、`bots: 1`、`apps: 2`、`lastSyncedAt` 为合法 ISO 且等于用户最大 `syncedAt`。
- `overview returns null lastSyncedAt when no users`：空 fake（无管理员时无法访问；可分两个用例：新 fake 直接调用仓储 `latestSyncedAt()` 返回 null + 路由测试用最少用户）。至少断言仓储空集 null 与至少两个用户时取最大。
- `overview rejects non admin and unauthenticated`：普通用户 403「需要管理员权限」；无 cookie 401。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/admin-overview.test.ts`
Expected: FAIL（路由 404 / 方法不存在）。

- [ ] **Step 3: 实现仓储扩展与路由**

- `types.ts`、`prisma.ts`、`fakes.ts` 补 `latestSyncedAt`。
- 新建 `overview.routes.ts`，按现有 `admin/apps.routes.ts` 的 `requireAdmin` 写法实现；数据库错误 500「服务器内部错误，请稍后重试」并 `request.log.error`。
- `app.ts` 注册。

- [ ] **Step 4: 运行测试与类型检查**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/admin-overview.test.ts`
Expected: PASS
Run: `pnpm --filter @im/server typecheck`
Expected: PASS

---

### Task 2: 前端管理纯函数库（CSV、查询串、分页收集）

**Files:**
- Create: `im/apps/web/src/lib/admin.ts`
- Create: `im/apps/web/src/lib/admin.test.ts`

**Interfaces:**
- 类型（与后端响应字段一致，日期为 ISO 字符串）：
  - `AdminApp { id; name; keyPrefix; enabled; createdBy; createdAt; lastUsedAt: string | null }`
  - `AdminBot { id; userId; name; mode: 'external' | 'builtin'; webhookUrl: string | null; webhookSecret: string | null; appId: string | null; enabled; createdAt }`
  - `AdminOverview { activeUsers: number; bots: number; apps: number; lastSyncedAt: string | null }`
  - `AuditLog { id: string; actorId: string; action: string; targetType: string; targetId: string | null; detail: unknown; ip: string; createdAt: string }`
  - `AuditFilters { action: string; actorId: string; from: string; to: string }`（`from`/`to` 为 ISO 串或空串）
  - `SyncResult { total: number; created: number; updated: number; deactivated: number }`
- 常量：`AUDIT_PAGE_LIMIT = 50`、`AUDIT_EXPORT_PAGE_SIZE = 100`、`AUDIT_EXPORT_MAX = 1000`。
- `export function buildAuditQuery(filters: AuditFilters, options: { cursor?: string | null; limit?: number } = {}): string`：只追加非空 `action`/`actorId`/`from`/`to`/`cursor` 与 `limit`（缺省不追加 limit 或使用传入值；实现明确：始终带 `limit`，缺省 `AUDIT_PAGE_LIMIT`），值 `encodeURIComponent`，返回 `q1=v1&q2=v2`（不带 `?`）。
- `export function csvCell(value: unknown): string`：null/undefined → `''`；对象 JSON.stringify；其它 String；若首字符为 `= + - @` 或 `\t` 或 `\r`，前置单引号 `'`；再把内部 `"` 双写并整体包在 `"..."` 中；换行保留在引号内。
- `export function auditLogsToCsv(logs: readonly AuditLog[]): string`：返回以 `\uFEFF` 开头、CRLF 换行的 CSV；表头固定 `时间,操作者,动作,目标类型,目标ID,详情,IP`；每行字段依次 `createdAt, actorId, action, targetType, targetId ?? '', detail === null ? '' : JSON.stringify(detail), ip` 经 `csvCell`。
- `export async function collectAuditPages(fetchPage: (input: { cursor: string | null; limit: number }) => Promise<{ logs: AuditLog[]; nextCursor: string | null }>, filters: AuditFilters, max?: number): Promise<AuditLog[]>`：从 `cursor=null` 起以 `limit=AUDIT_EXPORT_PAGE_SIZE` 逐页收集（收集器本身只负责分页，不重复拼 query；过滤条件由调用方闭包绑定）；直到 `nextCursor === null`、返回日志为空、或达到 `max ?? AUDIT_EXPORT_MAX`；到达上限截断；若 `nextCursor` 与当前相同则中断防死循环。
- `export function auditCsvFileName(now?: Date): string`：`im-audit-YYYYMMDD-HHmm.csv`（本地时间）。

- [ ] **Step 1: 写失败测试**

`admin.test.ts`：
- `buildAuditQuery encodes filters and omits empty values`：`{ action:'admin.sync', actorId:'', from:'', to:'' }` + `{ cursor: 'a|b', limit: 20 }` → 含 `action=admin.sync`、`cursor=a%7Cb`、`limit=20`，不含 `actorId`/`from`/`to`；中文 action 正确编码；缺省 limit 为 50。
- `csvCell neutralizes formula injection and escapes quotes`：`'=HYPERLINK("http://x")'` → 以 `"'=HYPERLINK(""http://x"")"` 形式包裹；`'+1'`、`'-2'`、`'@SUM(A1)'` 均前置 `'`；普通 `'张三'` 包引号且不加 `'`；`null` → `""`。
- `auditLogsToCsv starts with BOM and contains header and rows`：输出首字符 `\uFEFF`；表头正确；含逗号/换行/双引号的详情行仍为合法引号字段；`detail` 对象被 JSON 序列化并中和以 `=` 开头的字符串值？——按 `csvCell` 规则对整格字符串处理。
- `collectAuditPages paginates until cursor ends or max reached`：mock `fetchPage` 3 页（每页 2 条，第 3 页 nextCursor null）收集 6 条；`max=3` 时只返回 3 条且只请求必要页数；`nextCursor` 重复时终止不无限循环。
- `auditCsvFileName formats timestamp`：固定 `new Date(2026, 11, 22, 9, 5)` → `im-audit-20261222-0905.csv`。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/web test -- admin`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `lib/admin.ts`**

按 Interfaces 实现纯函数；不依赖 Vue/Pinia/DOM（文件名函数仅用 Date）。

- [ ] **Step 4: 运行测试**

Run: `pnpm --filter @im/web test -- admin`
Expected: PASS

---

### Task 3: AdminView 骨架 + 应用管理 + 机器人管理面板

**Files:**
- Create: `im/apps/web/src/views/AdminView.vue`
- Create: `im/apps/web/src/components/admin/AdminAppsPanel.vue`
- Create: `im/apps/web/src/components/admin/AdminBotsPanel.vue`
- Modify: `im/apps/web/src/components/AppIcon.vue`（新增 `shield` 图标）
- Test: 依赖 Task 2 纯函数测试 + 构建/typecheck；交互人工核对

**Interfaces / 行为：**
- `AdminView.vue`：
  - `defineEmits<{ back: [] }>()`；header：返回按钮 + 标题「管理后台」+ 副标题。
  - 若 `session.user?.isAdmin !== true`：显示无权限空态「需要管理员权限」+ 返回按钮，不发起任何 `/api/admin/*` 请求（直接 return 前挂载守卫）。
  - 概览区：挂载时 `GET /api/admin/overview` 渲染 4 个指标卡（在职用户 `activeUsers`、机器人 `bots`、应用 `apps`、最近同步 `lastSyncedAt ? formatMessageTime(lastSyncedAt) : '从未同步'`）；提供子组件刷新回调 `refreshOverview()`，加载失败显示重试。
  - 四个 Tab 按钮：应用 / 机器人 / 目录同步 / 审计日志（`activeTab` 默认 `'apps'`）；移动端 Tab 横向滚动；切换保留各面板状态或重新挂载均可（用 `v-if` 按当前 tab 渲染对应面板；概览始终显示）。
  - 模板：`<AdminAppsPanel v-if="activeTab==='apps'" :apps="apps" @changed="..." />` 还是各面板自行加载？**决定：各面板自行加载并维护自己的数据**，AdminView 只传 `@changed="refreshOverview"`；这样面板职责独立、无需父级同步列表。
- `AdminAppsPanel.vue`：
  - 挂载 `GET /api/admin/apps` → `apps: AdminApp[]`；表格列：名称、keyPrefix、状态（启用/停用 tag）、最近使用（`lastUsedAt` 为空显示「从未使用」）、创建时间、操作（改名/启用停用/轮换密钥/删除）。
  - 新建：表单/对话框输入名称（1–40 字，前端校验非空，提交禁用重复）→ `POST /api/admin/apps` body `{ name }` → 响应 `{ app, key }`，弹出一次性密钥对话框：展示 `key` 明文 + 复制按钮 + 警示「关闭后无法再次查看」，关闭后刷新列表并 `emit('changed')`。若用户关闭前取消？创建已发生；关闭弹窗即从状态清除 key。
  - 改名：`PATCH /api/admin/apps/:id { name }`（前端非空 ≤40）；启用/停用：`PATCH { enabled: !enabled }`；轮换：`ElMessageBox.confirm('轮换后旧密钥立即失效...')` 确认后 `PATCH { rotateKey: true }` → 响应含新 `key`（以 admin 路由返回为准：`{ app, key }`），用同一一次性密钥对话框展示；删除：确认后 `DELETE /api/admin/apps/:id`（软删停用）并刷新。
  - 错误就近显示 `errorMessage`（`ApiError.message` 或兜底「操作失败，请稍后重试」）；加载中骨架/空态「还没有应用」；操作按钮 loading/禁用防重复。
- `AdminBotsPanel.vue`：
  - 挂载并行 `GET /api/admin/bots`（取 `{ bots }`）与 `GET /api/admin/apps`（取 `{ apps }` 供绑定下拉，仅展示启用应用）。
  - 表格列：名称、模式（external 显示「外部智能体」；builtin 显示「内置（已下线）」）、webhookUrl（空显示「—」）、绑定应用（按 appId 匹配名称或显示 appId 前缀）、启用状态、操作（编辑/启用停用/删除）。
  - 新建对话框：名称、模式固定 `external`（或下拉但提交 `mode:'external'`；内置已下线不提供 UI）、webhookUrl（必填，http/https）、webhookSecret（可选，≤长度由后端校验）、绑定应用（下拉：不绑定（自动创建新应用）/ 已有应用）。提交 `POST /api/admin/bots` body `{ name, mode:'external', webhookUrl, ...(webhookSecret 非空 ? { webhookSecret } : {}), ...(appId ? { appId } : {}) }`；响应 `{ bot, app, appKey? }`：若存在 `appKey` 用一次性密钥对话框展示（提示已自动创建同名应用），否则普通成功提示；刷新列表与 apps 下拉并 `emit('changed')`。
  - 编辑对话框：名称、webhookUrl、webhookSecret（留空表示不修改，提供「清除」勾选提交 `null`）、绑定应用（可选已有/清除 `null`）、启用开关；提交 `PATCH /api/admin/bots/:id`，只发送变更过的字段（确保至少一个字段，否则禁用保存）；清除 webhookSecret 发 `null`。启用/停用可直接 `PATCH { enabled }`；删除确认后 `DELETE /api/admin/bots/:id` 并刷新（提示机器人历史消息仍保留）。
  - 错误处理/空态/loading 同应用面板。
- `AppIcon.vue` 增加 `'shield'`（盾牌线性路径）。

- [ ] **Step 1: 实现 AppIcon、AdminView、AdminAppsPanel、AdminBotsPanel**

按 Interfaces 实现；一次性密钥展示抽为面板内共用的小弹窗或 `components/admin/AdminSecretDialog.vue`（若抽取：props `{ title: string; secret: string }`，emit `close`，展示/复制；测试不强制）。界面文案中文、按钮禁用防连点。

- [ ] **Step 2: 类型检查与构建**

Run: `pnpm --filter @im/web typecheck`
Expected: PASS（AdminView 尚未被 App 引用也可编译；如 noUnusedLocals 报错则先完成 Task 5 导航或在本任务内完成引用）

---

### Task 4: 目录同步面板 + 审计日志面板（分页/筛选/导出）

**Files:**
- Create: `im/apps/web/src/components/admin/AdminSyncPanel.vue`
- Create: `im/apps/web/src/components/admin/AdminAuditPanel.vue`

**Interfaces / 行为：**
- `AdminSyncPanel.vue`：
  - 显示概览信息（可在面板内再拉 `/api/admin/overview` 或接收父级 props；决定：面板挂载自己 `GET /api/admin/overview` 显示在职人数与最近同步时间，并提供刷新）。
  - `force` 复选框（文案「忽略安全闸门强制同步」+ 说明「仅在确认上游目录无误时使用」）；「立即同步」按钮：确认框（含 `force` 状态提示；force=true 时用 warning 文案强调风险）→ `POST /api/admin/sync` body `{ force }`；提交中禁用。
  - 成功：展示 `total / created / updated / deactivated` 统计卡与成功提示，并 `emit('changed')` 刷新父级概览；
  - 409：原样展示后端 `error` 中文原因（闸门拒绝），不当作网络错误；其他错误显示 `ApiError.message` 或兜底「同步失败，请稍后重试」。
- `AdminAuditPanel.vue`：
  - 筛选表单：动作（文本，精确匹配）、操作者 ID（文本）、开始时间/结束时间（`<input type="datetime-local">`，转 ISO 时用 `new Date(value).toISOString()`；空串不传）；「查询」按钮应用筛选并重置分页；「重置」清空筛选。
  - 加载：`GET /api/admin/audit?${buildAuditQuery(filters, { cursor, limit: AUDIT_PAGE_LIMIT })}` → `{ logs, nextCursor }`；表格列：时间（`formatMessageTime`）、操作者（actorId）、动作、目标（`targetType` + `targetId ?? ''`）、详情摘要（`detail` JSON 字符串截断 80 字，title 全量）、IP；移动端横向滚动。
  - 「加载更多」按钮仅在 `nextCursor !== null` 且非导出中显示；追加日志；加载失败显示错误与重试（重试当前查询/加载更多）。
  - 「导出 CSV」：导出中禁用；按当前已应用的筛选构造 `fetchPage = ({ cursor, limit }) => api.get(`/api/admin/audit?${buildAuditQuery(filters, { cursor, limit })}`)`；`collectAuditPages(fetchPage, filters, AUDIT_EXPORT_MAX)`；若返回条数达到 1000 提示「已导出前 1000 条，可缩小时间范围后分段导出」；`auditLogsToCsv(logs)` 生成 `Blob([csv], { type: 'text/csv;charset=utf-8' })`，用 `URL.createObjectURL` + 临时 `<a download={auditCsvFileName()}>` 触发下载并释放 URL；空结果也可导出仅表头（或提示「没有可导出的日志」——决定：空结果提示并不下载）；导出失败显示 `errorMessage`，不下载半截文件。
  - 展示加载骨架/空态「没有符合条件的审计日志」。
  - 注意 `datetime-local` 值转 ISO 时若非法（`Number.isNaN(Date.parse(...))`）在点击查询/导出时提示「时间格式不正确」并不发请求；`from > to` 前端也提示（后端亦会 400）。

- [ ] **Step 1: 实现两个面板**

按 Interfaces 实现；复用 `lib/admin.ts` 的类型与函数，不重复实现 CSV/查询串逻辑。

- [ ] **Step 2: 类型检查与构建**

Run: `pnpm --filter @im/web typecheck`
Expected: PASS

---

### Task 5: App 导航接入管理后台与移动端入口

**Files:**
- Modify: `im/apps/web/src/App.vue`
- Modify: `im/apps/web/src/views/MeView.vue`

**Interfaces / 行为：**
- `App.vue`：
  - 引入 `AdminView`、`AppIcon` 已有；`view` 联合类型增加 `'admin'`。
  - 桌面 rail：`v-if="session.user?.isAdmin"` 的导航项「管理」（`AppIcon name="shield"`，`aria-current`/active 样式与其它 rail 项一致），点击 `view='admin'`；非管理员不渲染 DOM。
  - 模板：`<AdminView v-else-if="view === 'admin'" @back="onAdminBack" />`；`onAdminBack()`：`mobile.value ? view.value = 'me' : view.value = 'chat'`。
  - 手机底部 tab 在 `view === 'admin'` 时隐藏（与 `settings` 一样由页面内返回），以及 `view==='settings'` 隐藏（计划 B 已处理，若未实现按计划 B 规则合并）。
  - 登录 watcher：登出时若当前 `view` 是 `'admin'`/`'settings'` 回到 `'chat'`（或依赖登录门覆盖，登出 user=null 显示 LoginView，重新登录后 view 需重置：在 `watch(() => session.user)` 的 `null` 分支加 `view.value='chat'`）。
- `MeView.vue`：
  - 保留计划 B 的 `openSettings`；新增 `openAdmin` emit；仅当 `session.user?.isAdmin` 显示「管理后台」入口按钮（`AppIcon name="shield"`），点击 `emit('openAdmin')`；App 模板绑定 `@open-admin="view = 'admin'"`。
  - 非管理员看不到管理入口。

- [ ] **Step 1: 接入导航与移动端入口**

按 Interfaces 修改 `App.vue` 与 `MeView.vue`；保持计划 B 的设置入口与返回逻辑不被覆盖。

- [ ] **Step 2: 测试与构建验证**

Run: `pnpm --filter @im/web test`
Expected: 全部通过（含 `admin.test.ts`）
Run: `$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`
Expected: 通过
人工核对（本地或代码走查）：
- 管理员桌面 rail 看到「管理」，可切换四 Tab：新建应用显示一次 key；新建机器人可选自动创建应用并显示 appKey；同步被 409 拒绝时显示后端中文原因；审计按动作筛选、加载更多、导出 CSV 可在 Excel 打开且公式被中和。
- 普通用户看不到任何管理入口；直接访问 `/admin` 无此路由，调用 `/api/admin/overview` 返回 403。
- 手机端从「我的」进入管理后台，四个 Tab 与表格横向滚动正常，返回回到「我的」。

---

## 自检记录（写计划时填写）

- Spec 覆盖：§4 后端 overview（Task 1）、四个 Tab（Task 3/4：应用、机器人、目录同步、审计日志）、通用交互与入口（Task 3/5）、测试（Task 1/2 + 构建/人工核对）均有任务。
- 类型一致性：`AdminOverview` 后端字段 `activeUsers/bots/apps/lastSyncedAt` 与前端 `lib/admin.ts` 一致；`buildAuditQuery`/`AUDIT_PAGE_LIMIT`/`collectAuditPages`/`auditLogsToCsv`/`auditCsvFileName` 在面板中按 Task 2 签名使用；`AuditLog` 字段与后端 `AuditLogRow` JSON 序列化一致。
- Review Focus 对应测试：非管理员 403（Task 1 测试 + Task 5 前端守卫）；一次性密钥（Task 3 实现规则 + 人工核对）；CSV 注入/转义/分页（Task 2 单测）；导出失败不下载（Task 4 实现规则 + 人工核对）；双击/409（Task 3/4 禁用提交与错误原样展示）。
