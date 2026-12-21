# Phase 1-B：通知与免打扰设置中心 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 新增跨端同步的通知偏好（桌面通知、提示音、提醒范围、预览开关、免打扰时段与 @ 穿透），前端设置页可即时修改并测试通知，消息到达时按新规则决定通知与提示音。

**Architecture:** 新增 `UserNotificationSetting` 表与仓储；`GET/PATCH /api/me/notification-settings` 读写当前用户设置（不存在返回默认值）。前端 `lib/notificationPrefs.ts` 纯函数合并全局设置、会话静音与免打扰时段；`stores/chat.ts` 在收到消息时按结果调用桌面通知与 WebAudio 合成提示音；`SettingsView.vue` 作为桌面 rail 与移动端「我的」共用的设置页。

**Tech Stack:** Fastify + TypeScript + Prisma/PostgreSQL + Vue 3 + Pinia + Element Plus；Node 内置测试运行器 + Vitest。

**Spec:** `im/docs/superpowers/specs/2026-12-21-im-phase1-experience-upgrade-design.md` §3

## Global Constraints

- 全部代码位于 `im/`；**`im/` 不是 Git 仓库，不执行 git commit**，任务以测试/类型检查通过为完成标准。
- 权限口径：未登录 401；设置接口只能读写当前登录用户自己的设置，不接受 userId 参数。
- 注释、日志、UI 文案用中文；标识符与 docstring 用英文；服务端 strict TS；Prisma 与 `apps/server/test/fakes.ts` 保持同契约。
- 时间格式 `HH:mm`（00:00–23:59），支持跨零点；`start === end` 视为不生效；@ 穿透可配置。
- 通知规则：自己/系统消息不提醒；会话静音时仅 @ 可穿透（DND 窗口内非 @ 全部抑制，@ 受 `dndAllowMentions` 控制）；`mentionOnly=true` 时群聊仅 @ 提醒、单聊始终提醒。
- 不引入音频资源文件；提示音用 WebAudio 合成，失败静默。不新增环境变量。
- 运行命令（在 `E:\workspace_ai` 下）：
  - Schema 变更后：`pnpm --filter @im/server exec prisma generate`
  - 服务端定向：`pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/<file>.test.ts`
  - 服务端全量：`pnpm --filter @im/server test`；类型检查：`pnpm --filter @im/server typecheck`
  - 前端测试：`pnpm --filter @im/web test`；构建：`$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`

## Review Focus

- 免打扰跨零点（22:00–08:00）：23:59、00:00、07:59 在窗口内，08:00 恰好不在；`start === end` 不误判为全天免打扰。
- 会话静音与全局 `mentionOnly` 叠加：静音群里普通消息不提醒、@ 我仍提醒（DND 未开启/允许穿透时）；`mentionOnly=true` 时单聊普通消息仍提醒。
- 设置写入校验：非法时间（`25:00`、`8:00`）、空 patch、未知字段、错误布尔值都 400；一个用户无法读写另一个用户的设置。
- 预览关闭后通知正文不得泄露消息内容（统一「你收到一条新消息」），且提示音开关关闭时不播放。
- 设置加载失败/登出切换账号：本地设置回退默认值，不把上一个账号的通知偏好留给下一个人。

---

### Task 1: 数据表、仓储与 `/api/me/notification-settings` 接口

**Files:**
- Modify: `im/apps/server/prisma/schema.prisma`
- Create: `im/apps/server/prisma/migrations/20261222090100_add_user_notification_setting/migration.sql`
- Modify: `im/apps/server/src/repos/types.ts`
- Modify: `im/apps/server/src/repos/prisma.ts`
- Modify: `im/apps/server/test/fakes.ts`
- Create: `im/apps/server/src/me/notificationSettings.ts`
- Create: `im/apps/server/src/me/notification.routes.ts`
- Modify: `im/apps/server/src/app.ts`
- Test: `im/apps/server/test/notification-settings.test.ts`

**Interfaces:**
- Prisma model `UserNotificationSetting`：
  `userId String @id`, `desktopEnabled Boolean @default(true)`, `soundEnabled Boolean @default(true)`, `mentionOnly Boolean @default(false)`, `previewEnabled Boolean @default(true)`, `dndEnabled Boolean @default(false)`, `dndStart String @default("22:00")`, `dndEnd String @default("08:00")`, `dndAllowMentions Boolean @default(true)`, `updatedAt DateTime @updatedAt`。
- 迁移 SQL 创建同名表（列名与 Prisma 字段一致，`userId` 主键，`updatedAt TIMESTAMP(3) NOT NULL`）。
- `types.ts`：
  - `export interface NotificationSettingRow { userId: string; desktopEnabled: boolean; soundEnabled: boolean; mentionOnly: boolean; previewEnabled: boolean; dndEnabled: boolean; dndStart: string; dndEnd: string; dndAllowMentions: boolean; updatedAt: Date }`
  - `export type NotificationSettingPatch = Partial<Omit<NotificationSettingRow, 'userId' | 'updatedAt'>>`
  - `export interface NotificationSettingRepo { get(userId: string): Promise<NotificationSettingRow | null>; upsert(userId: string, patch: NotificationSettingPatch): Promise<NotificationSettingRow> }`
  - `Repos` 增加 `notificationSettings: NotificationSettingRepo`。
- `src/me/notificationSettings.ts`：
  - `export type NotificationSettingsView = Omit<NotificationSettingRow, 'userId' | 'updatedAt'> & { updatedAt: Date | null }`
  - `export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettingsView`（默认值：desktop/sound/preview true，mentionOnly/dnd false，dndStart `'22:00'`，dndEnd `'08:00'`，dndAllowMentions true，updatedAt null）。
  - `export function parseNotificationSettingPatch(body: unknown): NotificationSettingPatch`：zod `.strict()`，所有字段可选，`dndStart/dndEnd` 必须匹配 `/^([01]\d|2[0-3]):[0-5]\d$/`，至少一个字段；不合法抛 `ChatError('请求参数有误：通知设置项不合法', 400)`。
- `src/me/notification.routes.ts`：
  - `export function registerNotificationRoutes(app: FastifyInstance, deps: { repos: Repos }): void`
  - `GET /api/me/notification-settings`（auth）→ `{ settings }`（没有行时返回默认值，不写库）。
  - `PATCH /api/me/notification-settings`（auth）→ 校验后 `repos.notificationSettings.upsert(user.id, patch)` → `{ settings }`（含 ISO `updatedAt`）。
- `app.ts` 中调用 `registerNotificationRoutes(app, { repos: resolvedRepos })`。

- [ ] **Step 1: 写失败测试**

`notification-settings.test.ts`（`buildApp` + `createFakeRepos`，参考 `admin.test.ts` harness）：
- `GET returns defaults for new user without creating row`：新用户 GET → 200，各字段等于默认值，`updatedAt === null`。
- `PATCH persists partial settings and leaves others unchanged`：PATCH `{ desktopEnabled:false, dndEnabled:true, dndStart:'21:30', dndEnd:'07:15', dndAllowMentions:false }` → 200 返回合并后的完整设置；再 GET 返回相同值；另一用户 GET 仍是默认值（跨用户隔离）。
- `PATCH with only one field preserves the rest`：只 PATCH `{ soundEnabled: false }` 不改 `desktopEnabled`。
- `PATCH rejects invalid time empty patch unknown fields and wrong types`：分别 PATCH `{ dndStart:'25:00' }`、`{ dndStart:'8:00' }`、`{}`、`{ foo: true }`、`{ desktopEnabled: 'yes' }` → 均 400。
- `requires login for settings endpoints`：未登录 GET/PATCH → 401。
- 仓储契约：重复 upsert 同一 userId 只有一行且 `updatedAt` 更新。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/notification-settings.test.ts`
Expected: FAIL（路由 404 / 仓储缺失）。

- [ ] **Step 3: 实现 schema、仓储、服务与路由**

- schema + 迁移 SQL；`Repos`/`prisma.ts`/`fakes.ts` 实现 `notificationSettings`（Prisma `findUnique` / `upsert`；fake 用 `Map<string, NotificationSettingRow>`，默认值合并，upsert 写 `new Date()`）。
- `notificationSettings.ts`：zod 校验与默认值常量；补 `toView(row)` 返回 `Omit<row,'userId'>`。
- `notification.routes.ts`：`requireSession` 取 `request.imUser`；GET 时 `row ? toView(row) : DEFAULT_NOTIFICATION_SETTINGS`；PATCH 时 `parseNotificationSettingPatch(request.body)`，`sendChatError` 统一处理 `ChatError`。
- `app.ts` 注册路由（放在 auth/directory 路由注册附近即可）。

- [ ] **Step 4: 运行定向测试与类型检查**

Run: `pnpm --filter @im/server exec prisma generate`
Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/notification-settings.test.ts`
Expected: PASS
Run: `pnpm --filter @im/server typecheck`
Expected: PASS

---

### Task 2: 前端通知判定纯函数与提示音

**Files:**
- Create: `im/apps/web/src/lib/notificationPrefs.ts`
- Create: `im/apps/web/src/lib/notificationPrefs.test.ts`
- Create: `im/apps/web/src/lib/sound.ts`

**Interfaces:**
- `notificationPrefs.ts`：
  - `export interface UserNotificationSettings { desktopEnabled: boolean; soundEnabled: boolean; mentionOnly: boolean; previewEnabled: boolean; dndEnabled: boolean; dndStart: string; dndEnd: string; dndAllowMentions: boolean; updatedAt?: string | null }`
  - `export type NotificationSettingsPatch = Partial<Omit<UserNotificationSettings, 'updatedAt'>>`
  - `export const DEFAULT_NOTIFICATION_SETTINGS: UserNotificationSettings`（与后端默认一致）。
  - `export function normalizeNotificationSettings(raw: Partial<UserNotificationSettings> | null | undefined): UserNotificationSettings`（合并默认值，过滤非布尔/非字符串脏数据，供 store 使用）。
  - `export function inDndWindow(now: Date, start: string, end: string): boolean`：解析 `HH:mm` 为分钟；格式非法或 `start === end` 返回 false；`start < end` 为 `m >= start && m < end`；`start > end` 为 `m >= start || m < end`。
  - `export function shouldNotifyWithSettings(input: { muted: boolean; mentioned: boolean; selfId: string; senderId: string; isDirect: boolean; settings: UserNotificationSettings; now?: Date | number }): boolean`：
    1. `selfId !== '' && senderId === selfId` → false；
    2. `dnd = settings.dndEnabled && inDndWindow(nowDate, settings.dndStart, settings.dndEnd)`：若 `dnd` 且 `!(mentioned && settings.dndAllowMentions)` → false；
    3. `mentioned` → true；
    4. `muted` → false；
    5. `settings.mentionOnly` → `isDirect`；
    6. 否则 true。
  - `export function shouldShowDesktop(settings: UserNotificationSettings): boolean`（`desktopEnabled`）。
  - `export function shouldPlaySound(notify: boolean, settings: UserNotificationSettings): boolean`（`notify && settings.soundEnabled`）。
  - `export function notificationBody(input: { senderName: string; text: string; previewEnabled: boolean }): string`：`previewEnabled === false` → `'你收到一条新消息'`；否则 `senderName.trim() === '' ? text : `${senderName.trim()}：${text}``。
- `sound.ts`：
  - `export function playMessageSound(): void`：惰性创建 `AudioContext`（兼容 `webkitAudioContext` 类型断言），`resume()` 后创建 Oscillator（880Hz，0.08s）+ GainNode 淡出，`start/stop`；任何异常静默忽略；SSR/无 AudioContext 时 no-op。

- [ ] **Step 1: 写失败测试**

`notificationPrefs.test.ts`：
- `inDndWindow handles cross midnight and equal endpoints`：`now` 用本地 `new Date(2026, 11, 21, 23, 30)` 对 `22:00–08:00` 为 true；07:59 true；08:00 false；22:00 true；21:59 false；`08:00–08:00` 任意时间 false；`09:00–18:00` 12:00 true、18:00 false；非法 `'25:00'` false。
- `shouldNotifyWithSettings respects self system mute mention and mentionOnly`：自己 false；静音群普通 false、@ true；未静音群普通 true；`mentionOnly=true` 群普通 false、群 @ true、单聊普通 true。
- `DND suppresses non mentions and respects mention passthrough`：DND 窗口内普通消息 false（即使未静音）；`dndAllowMentions=true` 且 mentioned → true；`dndAllowMentions=false` 且 mentioned → false；DND 窗口外 @ 与普通按原规则；`dndEnabled=false` 时窗口无效。
- `notificationBody masks preview when disabled`：preview false → `'你收到一条新消息'`；preview true + sender `'张三'` + text `'你好'` → `'张三：你好'`；sender 空 → `'你好'`。
- `shouldPlaySound requires notify and enabled`：`shouldPlaySound(true, {soundEnabled:true}) true`；`false` 或 `soundEnabled:false` false。
- `normalizeNotificationSettings merges defaults and drops bad values`：`{ desktopEnabled:false, dndStart: 123 }` → `desktopEnabled false`，`dndStart '22:00'`。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/web test -- notificationPrefs`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现两个 lib 文件**

按 Interfaces 实现；`sound.ts` 不写单测（依赖浏览器音频对象），但需 `vue-tsc` 通过。

- [ ] **Step 4: 运行测试**

Run: `pnpm --filter @im/web test -- notificationPrefs`
Expected: PASS

---

### Task 3: store 接入通知设置与消息提醒判定

**Files:**
- Modify: `im/apps/web/src/stores/chat.ts`
- Modify: `im/apps/web/src/App.vue`
- Modify: `im/apps/web/src/lib/desktop.ts`（增加权限查询/申请辅助）

**Interfaces:**
- `stores/chat.ts`：
  - 状态 `notificationSettings = ref<UserNotificationSettings>({ ...DEFAULT_NOTIFICATION_SETTINGS })`。
  - `loadNotificationSettings(): Promise<void>`：`GET /api/me/notification-settings` → `normalizeNotificationSettings(result.settings)`；失败不改默认值且不弹全局错误（`console.warn` 即可，避免登录后网络抖动吓用户）。
  - `updateNotificationSettings(patch: NotificationSettingsPatch): Promise<boolean>`：先保存 `previous`，乐观 `notificationSettings.value = normalizeNotificationSettings({ ...previous, ...patch })`；`PATCH` 成功用服务端 `settings` 替换；失败回滚 `previous` 并 `handleError(err, '保存通知设置失败，请稍后重试')`，返回 false。
  - `reset()` 重置 `notificationSettings` 为默认值。
  - `applyIncomingMessage` 的提醒分支替换：计算 `mentioned`、`isDirect = conversation.type === 'direct'`、`now = new Date()`；`const notify = shouldNotifyWithSettings({ muted: conversation.muted, mentioned, selfId: currentUserId(), senderId: message.senderId, isDirect, settings: notificationSettings.value, now })`；当 `notify` 且 `shouldShowDesktop(settings)` → `notifyDesktop({ title: conversation.name, body: notificationBody({ senderName, text: preview, previewEnabled: settings.previewEnabled }), conversationId })`；当 `shouldPlaySound(notify, settings)` → `playMessageSound()`；系统消息仍不提醒。保留 `activeId !== conversationId` 条件（正在看的会话不弹通知/不响铃）与未读/mention 标记逻辑。
  - `return` 导出：`notificationSettings`、`loadNotificationSettings`、`updateNotificationSettings`。
- `App.vue`：登录态 watcher 中 `user !== null` 时调用 `void chat.loadNotificationSettings()`（与现有 `connectRealtime()` 并列）；`chat.reset()` 已负责登出清理。
- `desktop.ts`：
  - `export type DesktopPermission = 'granted' | 'denied' | 'default' | 'unsupported' | 'desktop'`
  - `export function desktopNotificationPermission(): DesktopPermission`：Electron（bridge 存在）返回 `'desktop'`；无 `Notification` 或非安全上下文返回 `'unsupported'`；否则返回 `Notification.permission` 对应的 `'granted'|'denied'|'default'`。
  - `export function requestDesktopNotificationPermission(): Promise<DesktopPermission>`：Electron 直接返回 `'desktop'`；unsupported 返回 `'unsupported'`；`Notification.permission === 'default'` 时调用 `Notification.requestPermission()` 返回结果（异常/未知返回 `'default'`）；已 granted/denied 直接返回当前值。

- [ ] **Step 1: 实现 store 与 App 接线**

按 Interfaces 修改；检查 `import { shouldNotify } from '../lib/conversationPrefs.ts'` 不再使用则移除（`shouldNotify` 原函数保留在 conversationPrefs 供旧测试）。

- [ ] **Step 2: 类型检查与前端全量测试**

Run: `pnpm --filter @im/web typecheck`
Expected: PASS
Run: `pnpm --filter @im/web test`
Expected: 全部通过

---

### Task 4: 设置页、导航入口与测试通知

**Files:**
- Create: `im/apps/web/src/views/SettingsView.vue`
- Modify: `im/apps/web/src/App.vue`
- Modify: `im/apps/web/src/views/MeView.vue`
- Modify: `im/apps/web/src/components/AppIcon.vue`（新增 `settings` 图标）

**Interfaces / 行为：**
- `AppIcon.vue`：`IconName` 增加 `'settings'`，模板增加齿轮/滑杆风格线性 SVG（与现有 1.5 线宽一致）。
- `App.vue`：
  - `view` 联合类型增加 `'settings'`（以及后续计划扩展的 `'admin'`）。
  - 桌面 rail 底部用户区（`rail__foot`）增加「设置」图标按钮（`aria-label="设置"`，title「设置」），点击 `view='settings'`；仅桌面 rail 显示（移动端由 MeView 进入）。
  - 模板新增 `<SettingsView v-else-if="view === 'settings'" @back="onSettingsBack" />`；`onSettingsBack()`：`mobile.value ? view.value = 'me' : view.value = 'chat'`。
  - 手机底部导航：当 `view === 'settings'` 时保持显示底栏（或隐藏并依赖页内返回按钮；实现取隐藏更聚焦：调整 `v-if="mobile && !(view === 'chat' && chatPane === 'chat') && view !== 'settings'"`）。
  - 登录 watcher 清空时无额外处理。
- `MeView.vue`：
  - `defineEmits<{ openSettings: [] }>()`。
  - 在账号卡片下新增「偏好与设置」入口按钮（「通知与免打扰」），点击 `emit('openSettings')`；App 模板 `<MeView @open-settings="view = 'settings'" />`。
- `SettingsView.vue`：
  - 顶部 header：返回按钮（`emit('back')`，图标 `chevron-left`）+ 标题「设置」。
  - 内容区（`im-scroll`，卡片分区，沿用 `--im-*` token，宽度自适应移动端）：
    1. **通知**：
       - 「桌面通知」开关（绑定 `desktopEnabled`）与权限状态文案：根据 `desktopNotificationPermission()` 显示「已授权 / 未授权 / 已拒绝 / 桌面端原生通知 / 当前环境不支持」；当处于 `default` 显示「开启通知权限」按钮调用 `requestDesktopNotificationPermission()` 并刷新状态；每次切换都调用 `save({ desktopEnabled: next })`。
       - 「消息提示音」开关（`soundEnabled`）。
       - 「提醒范围」单选/下拉：`全部新消息`（mentionOnly=false）/`仅 @ 我与单聊`（mentionOnly=true）。
       - 「通知显示消息预览」开关（`previewEnabled`），关闭时说明文案「通知中只显示『你收到一条新消息』」。
    2. **免打扰**：
       - 「免打扰时段」总开关（`dndEnabled`）。
       - 开始/结束时间：`<input type="time">` 绑定 `dndStart`/`dndEnd`（格式天然 HH:mm）；修改后 `save({ dndStart })`/`save({ dndEnd })`；说明「支持跨零点，例如 22:00 至次日 08:00；开始与结束相同表示不生效」。
       - 「免打扰期间 @ 我仍提醒」开关（`dndAllowMentions`）。
    3. **测试**：按钮「发送测试通知」→ 调 `notifyDesktop({ title: '零号员工 IM', body: '这是一条测试通知' })` 并 `playMessageSound()`；若桌面通知开关关闭或权限不可用则给出提示文案（不调用）。
  - 脚本：`const chat = useChatStore()`；`onMounted(() => { void chat.loadNotificationSettings(); refreshPermission(); })`；`save(patch)` 调 `await chat.updateNotificationSettings(patch)`，失败时本地状态已由 store 回滚（开关绑定到 store 的 `notificationSettings`，不要另建副本，直接 `:model-value` + `@change` 触发 save 以避免双向不同步）；用 `saving` 标志防重复但允许各控件独立（简单 `pending` 计数或整页禁用短暂）。
  - 错误提示：读取 store 的 `error` 或在页面内显示最近一次保存失败文案（store 的 `handleError` 已设置全局 `error`，设置页显示一条就近错误条 + 重试/消失即可）。
  - 移动端触控目标 ≥44px。

- [ ] **Step 1: 实现 AppIcon 图标、SettingsView 与导航入口**

按 Interfaces 实现；样式复用 `MeView`/`CallsView` 的卡片、开关可用 Element Plus `ElSwitch`、`ElSelect`/`ElRadioGroup`、`ElButton`（引入后全局样式已存在）。

- [ ] **Step 2: 测试与构建验证**

Run: `pnpm --filter @im/web test`
Expected: 全部通过
Run: `$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`
Expected: 通过
人工核对（本地或代码走查）：
- 桌面 rail 出现「设置」，手机「我的」出现「通知与免打扰」；进入后修改任一开关立即 PATCH，刷新页面保持；退出登录重新登录重置为服务端值。
- 免打扰 22:00–08:00 开启时，23:00 其他人发群消息不弹通知不响铃，@ 我时按 `dndAllowMentions` 决定；关闭预览后通知正文不含消息内容。

---

## 自检记录（写计划时填写）

- Spec 覆盖：§3.1 数据与 API（Task 1）、通知判定纯函数（Task 2）、§3.2 设置中心与 store 集成（Task 3/4）、测试（各 Task）均覆盖。
- 类型一致性：`NotificationSettingRow/Patch/Repo` 在 types/prisma/fake/routes 一致；web `UserNotificationSettings`/`NotificationSettingsPatch`/`DEFAULT_NOTIFICATION_SETTINGS` 在 lib、store、SettingsView 一致；接口响应统一 `{ settings }`。
- Review Focus 对应测试：跨零点/相等端点与规则叠加在 `notificationPrefs.test.ts`；校验与跨用户隔离在 `notification-settings.test.ts`；预览隐藏与提示音条件在纯函数测试；登出回退在 store `reset()` + 人工核对。
