# Phase 1-F：通话体验补充（质量提示 / 桌面来电置顶 / 未接快捷回复） Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 通话中展示网络质量（良好/一般/较差）与重连横幅；桌面端来电时窗口自动置顶/闪烁并在结束/接听/拒接/超时后恢复；未接来电支持一键带预设话术打开会话并预填草稿（不覆盖已有草稿）。

**Architecture:** `CallEngineState` 增加 `quality` 与 `reconnecting`，`livekitEngine` 监听 `ConnectionQualityChanged` 并综合本地/远端质量；`CallOverlay` 展示质量徽标与重连横幅。桌面端通过 preload 白名单 IPC `incomingCall`/`clearIncomingCall` 控制窗口置顶与闪烁，主进程校验入参；App.vue 监听 call store 的 incoming 生命周期调用。CallsView 增加回复按钮与快捷语菜单，ChatView/App 通过 chat store 的 `prefillDraft` 与 `focusComposerNonce` 完成草稿预填与聚焦。

**Tech Stack:** Vue 3 + Pinia + TypeScript + livekit-client + Electron；Vitest、Electron 桌面测试（`tsc` + `node --test`）、服务端无关改动无新迁移。

**Spec:** `im/docs/superpowers/specs/2026-12-21-im-phase1-experience-upgrade-design.md` §7

## Global Constraints

- 全部代码位于 `im/`；**`im/` 不是 Git 仓库，不执行 git commit**，任务以测试/类型检查通过为完成标准。
- 质量映射：`excellent | good | poor | unknown`；仅 `good`/`poor` 在通话界面显式提示；`poor` 时给出「网络较差，可尝试关闭视频或切换网络」提示；重连中显示「网络波动，正在重连…」，恢复后自动消失。
- 桌面端 IPC 白名单成员必须在 `apps/desktop/src/preload.ts` 与 `apps/web/src/types/desktop.d.ts` 一一对应；主进程同样校验入参，渲染进程只传裁剪后的安全值；浏览器端 no-op。
- 来电清理必须覆盖接听、拒接、超时、通话结束/登出（`incoming` 变为 null 时调用 clear），不能留下永久置顶/闪烁窗口。
- 未接快捷回复只在会话已有草稿 trim 为空时预填；已有非空草稿不覆盖，仅打开会话。预填不自动发送，由用户确认发送。
- 注释、日志、UI 文案用中文；标识符与 docstring 用英文；前端 strict TS；复用现有企业风 token；触控目标 ≥44px。
- 运行命令（在 `E:\workspace_ai` 下）：
  - 前端测试：`pnpm --filter @im/web test`；类型检查：`pnpm --filter @im/web typecheck`；构建：`$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`
  - 桌面端：`pnpm --filter @im/desktop test`；类型检查：`pnpm --filter @im/desktop typecheck`；构建：`pnpm --filter @im/desktop build`

## Review Focus

- LiveKit 质量与重连：仅本地已知、仅远端已知、本地 excellent + 远端 poor（应取较差）、全部 unknown、Lost/未知枚举值都不能崩溃或误报；重连中 `reconnecting=true`、恢复后变 false。
- 桌面来电生命周期：incoming 出现 → 窗口恢复/置顶/闪烁；快速连续来电（id 变化）或热更新不重复泄漏 dock bounce id；接听/拒接/超时后清除置顶/闪烁/弹跳；窗口已销毁时 IPC 不抛错。
- IPC 安全：非对象、缺少/非法 mode、超长 callerName、未知字段不能崩溃，页面无法通过该通道执行任意窗口操作；浏览器调用 no-op。
- 快捷回复草稿竞争：打开已有草稿的会话时不能被预设文案覆盖；首次打开/本地草稿加载完成前点击回复也不丢预设；用户切换会话后迟到的草稿加载不能写到新会话。
- 焦点与回归：快捷回复后输入框获得焦点但不自动发送；原有回拨、打开会话、来电弹窗、通话控制功能不受影响。

---

### Task 1: 通话质量/重连状态（引擎 + 纯函数 + store + CallOverlay）

**Files:**
- Modify: `im/apps/web/src/lib/callEngine.ts`
- Create: `im/apps/web/src/lib/callQuality.ts`
- Create: `im/apps/web/src/lib/callQuality.test.ts`
- Modify: `im/apps/web/src/lib/livekitEngine.ts`
- Modify: `im/apps/web/src/stores/call.ts`
- Modify: `im/apps/web/src/components/CallOverlay.vue`
- Modify: `im/apps/web/src/components/AppIcon.vue`（新增 `signal` 图标）

**Interfaces:**
- `callEngine.ts`：
  - `export type CallQuality = 'excellent' | 'good' | 'poor' | 'unknown'`（也可从 `callQuality.ts` 导出并在 callEngine `import type` / `export type` 重导出；采用：类型定义在 `callQuality.ts`，`callEngine.ts` `import type { CallQuality }` 并 `export type { CallQuality } from './callQuality.ts'`）。
  - `CallEngineState` 新增 `quality: CallQuality`、`reconnecting: boolean`；`createEmptyEngineState()` 返回 `quality: 'unknown', reconnecting: false`；同步修正所有构造/测试夹具（如 `call.test.ts` 使用对象字面量则补字段）。
- `callQuality.ts`：
  - `export type CallQuality = 'excellent' | 'good' | 'poor' | 'unknown'`
  - `export function combineQuality(qualities: readonly CallQuality[]): CallQuality`：忽略 `unknown`；已知集合含 `poor` → `poor`；否则含 `good` → `good`；否则含 `excellent` → `excellent`；全 unknown/空 → `unknown`。
  - `export function qualityText(q: CallQuality): string`（excellent/good → `'良好'`，poor → `'较差'`，unknown → `'未知'`）。
  - `export function qualityHint(q: CallQuality): string`：poor → `'网络较差，可尝试关闭视频或切换网络'`；good/excellent → `'当前通话质量良好'`；unknown → `''`。
  - `export function shouldShowQuality(q: CallQuality): boolean`：`q === 'good' || q === 'poor'`。
- `livekitEngine.ts`：
  - 导入 `ConnectionQuality`（若 livekit-client 导出）与 `CallQuality`；实现 `mapConnectionQuality(value: unknown): CallQuality`：按 LiveKit `ConnectionQuality` 枚举值（`Excellent`/`Good`/`Poor`，其余含 `Unknown`/`Lost`/非法值 → `'unknown'`；具体比较按当前 livekit-client 版本类型实现，若枚举为字符串或数字都需通过实际枚举成员判断，不硬编码数字）。
  - `snapshot()`：`localQuality = mapConnectionQuality(r.localParticipant.connectionQuality)`；远端 `r.remoteParticipants` 每个 `mapConnectionQuality(p.connectionQuality)`；`quality = combineQuality([local, ...remotes])`；`reconnecting = r.state === ConnectionState.Reconnecting`。
  - `ensureRoom()` 增加 `r.on(RoomEvent.ConnectionQualityChanged, onChange)` 监听（回调签名与现有 `onChange` 兼容：包一层 `() => emit()`）。
- `stores/call.ts`：
  - 导出 `quality = computed(() => engineState.value.quality)`、`reconnecting = computed(() => engineState.value.reconnecting)`（并在 store return 中导出）；现有 `onStateChange` 已整份替换 `engineState`，无需额外状态。
- `CallOverlay.vue`：
  - 头部 `.call__heading` 或 `.call__top-actions` 内新增质量徽标：`<span v-if="shouldShowQuality(call.quality)" class="call__quality" :class="'is-' + call.quality" :title="qualityHint(call.quality)" role="status"><AppIcon name="signal" :size="14" /><span>{{ qualityText(call.quality) }}</span></span>`。
  - 在顶部 header 下方/错误条附近新增重连横幅：`<div v-if="call.reconnecting" class="call__reconnect" role="status"><AppIcon name="refresh" :size="15" /><span>网络波动，正在重连…</span></div>`（样式醒目但不遮挡控制栏；恢复后 `v-if` 自动消失）。
  - 导入 `qualityText/qualityHint/shouldShowQuality`；`AppIcon.vue` 增加 `'signal'` 图标（三/四格信号条线性 SVG）。
- `callQuality.test.ts`：
  - `combineQuality picks worst known quality and ignores unknown`：`['unknown','excellent','good'] → 'good'`；`['good','poor'] → 'poor'`；`['excellent'] → 'excellent'`；`[]`/`['unknown'] → 'unknown'`。
  - `quality text and hint`：labels；poor hint 包含关闭视频/切换网络；unknown hint 为空；`shouldShowQuality('good'/'poor') true`，`excellent/unknown` false。

- [ ] **Step 1: 写失败测试**

创建 `callQuality.test.ts` 写上述用例；运行确认失败（模块不存在）。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/web test -- callQuality`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现类型、纯函数、引擎、store 与界面**

按 Interfaces 实现；核对 `livekit-client` 中 `Participant.connectionQuality`、`RoomEvent.ConnectionQualityChanged`、`ConnectionQuality` 的导出与枚举成员（读 `node_modules/livekit-client` 类型或 `pnpm --filter @im/web typecheck` 验证）。若 `RoomEvent.ConnectionQualityChanged` 回调类型不接受无参函数，包一层箭头函数并重新 `emit()`。

- [ ] **Step 4: 运行测试、类型检查与构建**

Run: `pnpm --filter @im/web test -- callQuality`
Run: `pnpm --filter @im/web test`
Run: `$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`
Expected: PASS（现有 `call.test.ts` 若因 `CallEngineState` 新字段报类型错误，补齐夹具）

---

### Task 2: 桌面端来电全屏提醒（IPC 校验 + 窗口置顶/闪烁 + 渲染接线）

**Files:**
- Create: `im/apps/desktop/src/incoming-call.ts`
- Create: `im/apps/desktop/test/incoming-call.test.mjs`
- Modify: `im/apps/desktop/src/preload.ts`
- Modify: `im/apps/desktop/src/main.ts`
- Modify: `im/apps/web/src/types/desktop.d.ts`
- Modify: `im/apps/web/src/lib/desktop.ts`
- Modify: `im/apps/web/src/App.vue`

**Interfaces:**
- `apps/desktop/src/incoming-call.ts`（CommonJS 编译目标）：
  - `export type IncomingCallMode = 'voice' | 'video'`
  - `export interface IncomingCallInfo { callerName: string; mode: IncomingCallMode }`
  - `export function sanitizeIncomingCallInput(input: unknown): IncomingCallInfo | null`：非对象/null/数组 → null；`mode` 必须是 `'voice'` 或 `'video'`，否则 null；`callerName` 必须是字符串，trim 后为空用 `'对方'`，按字符/长度截断不超过 60（`slice(0, 60)` 即可）；忽略未知字段。
- `preload.ts`：
  - 导入 `sanitizeIncomingCallInput`；`api` 增加：
    - `incomingCall(payload: unknown): void { const safe = sanitizeIncomingCallInput(payload); if (safe !== null) ipcRenderer.send('im:incoming-call', safe) }`
    - `clearIncomingCall(): void { ipcRenderer.send('im:clear-incoming-call') }`
- `desktop.d.ts`：
  - `interface ImDesktopIncomingCall { callerName: string; mode: 'voice' | 'video' }`
  - `ImDesktopApi` 增加 `incomingCall(payload: ImDesktopIncomingCall): void`（可写 `payload: unknown` 与 preload 对齐；明确用 `ImDesktopIncomingCall` 并说明主进程会再校验）、`clearIncomingCall(): void`。
- `main.ts`：
  - 导入 `sanitizeIncomingCallInput`；模块级 `let incomingBounceId: number | null = null`（macOS dock bounce id）。
  - 新增函数 `showIncomingCallAlert(): void`：`showWindow()`（已有函数，负责恢复/显示/聚焦，若不可用则按现有 `showWindow` 实现确认）；`if (mainWindow !== null && !mainWindow.isDestroyed()) { mainWindow.setAlwaysOnTop(true, 'floating'); mainWindow.flashFrame(true); if (process.platform === 'darwin' && app.dock !== undefined) incomingBounceId = app.dock.bounce('critical') }`，先清除旧 bounce 避免重复泄漏（若 `incomingBounceId !== null` 先 cancel）。
  - 新增函数 `clearIncomingCallAlert(): void`：`if (mainWindow !== null && !mainWindow.isDestroyed()) { mainWindow.setAlwaysOnTop(false); mainWindow.flashFrame(false) }`；macOS 取消 bounce（`app.dock?.cancelBounce(id)`）并置 null。
  - `setupIpc()` 增加：
    - `ipcMain.on('im:incoming-call', (_event, payload: unknown) => { const safe = sanitizeIncomingCallInput(payload); if (safe === null) return; showIncomingCallAlert(); })`（safe 当前仅用于校验，界面由渲染进程展示；可保留用于日志/未来扩展）。
    - `ipcMain.on('im:clear-incoming-call', () => { clearIncomingCallAlert(); })`。
  - 窗口关闭/应用退出（`window-all-closed`/`before-quit` 或 `quitApp`）时调用 `clearIncomingCallAlert()`（若此处 mainWindow 已 null 也能取消 dock bounce）。
- `web/src/lib/desktop.ts`：
  - `export interface IncomingCallPayload { callerName: string; mode: 'voice' | 'video' }`
  - `export function notifyIncomingCall(payload: IncomingCallPayload): void`：校验对象、mode 仅 `'voice'|'video'`、callerName trim 截断 60 空回落 `'对方'`；`bridge()?.incomingCall(safe)`（浏览器无 bridge 直接 no-op）。
  - `export function clearIncomingCall(): void`：`bridge()?.clearIncomingCall()`（no-op 安全）。
- `App.vue`：
  - 引入 `notifyIncomingCall, clearIncomingCall`；监听 `() => call.incoming`：
    - `watch(() => call.incoming, (incoming) => { if (incoming !== null) { notifyIncomingCall({ callerName: incoming.creatorName?.trim() || '对方', mode: incoming.mode === 'voice' ? 'voice' : 'video' }) } else { clearIncomingCall() } }, { immediate: true })`；记录当前通知的 `incoming.id` 可选（连续来电 id 变化时重新置顶）。
    - 登出/会话失效 `session.user === null` 时 `clearIncomingCall()`；`onBeforeUnmount(() => clearIncomingCall())`。
  - 注意需要从 `vue` 导入 `onBeforeUnmount`（若尚未导入）。
- 桌面测试 `incoming-call.test.mjs`（参考 `base-url.test.mjs` 的 require 方式，先 `pnpm build` 生成 `dist/incoming-call.js`）：
  - `sanitizeIncomingCallInput accepts voice and video calls and trims name`：`{ callerName:' 张三 ', mode:'voice' }` → `{ callerName:'张三', mode:'voice' }`；video 同理。
  - `defaults empty name and truncates long name`：`{ callerName:'   ', mode:'video' }` → `'对方'`；61 字符名截断到 60。
  - `rejects malformed payloads`：`null`、`'x'`、`[]`、`{}`、`{ callerName:'a', mode:'audio' }`、`{ callerName: 123, mode:'voice' }` 均 null。
  - 额外断言 preload 暴露的 API 键？可在测试中读取 `dist/preload.js` 文本包含 `incomingCall`/`clearIncomingCall` 与 IPC 频道名（避免引入 electron 运行时）；至少覆盖 sanitize 逻辑。

- [ ] **Step 1: 写失败桌面测试**

创建 `incoming-call.test.mjs`；运行 `pnpm --filter @im/desktop test` 确认失败（模块不存在/构建失败）。

- [ ] **Step 2: 实现桌面端与渲染接线**

按 Interfaces 实现 `incoming-call.ts`、`preload.ts`、`main.ts`、`desktop.d.ts`、`lib/desktop.ts`、`App.vue`。注意 `main.ts` 使用 CommonJS `import` 编译一致性（沿用现有文件风格）。

- [ ] **Step 3: 运行桌面测试、类型检查与前端构建**

Run: `pnpm --filter @im/desktop test`
Expected: PASS（构建 + 测试）
Run: `pnpm --filter @im/desktop typecheck`
Expected: PASS
Run: `pnpm --filter @im/web typecheck`
Run: `$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`
Expected: PASS

---

### Task 3: 未接快捷回复（纯函数 + CallsView 按钮/预设菜单 + App/ChatView 草稿与聚焦）

**Files:**
- Create: `im/apps/web/src/lib/callQuickReply.ts`
- Create: `im/apps/web/src/lib/callQuickReply.test.ts`
- Modify: `im/apps/web/src/views/CallsView.vue`
- Modify: `im/apps/web/src/App.vue`
- Modify: `im/apps/web/src/views/ChatView.vue`
- 依赖：`im/apps/web/src/stores/chat.ts` 已在计划 A Task 4 实现 `prefillDraft`、`focusComposerNonce`、`requestComposerFocus`（若执行顺序不同，先按计划 A Task 4 的签名补齐）

**Interfaces:**
- `lib/callQuickReply.ts`：
  - `export interface QuickReplyPreset { id: string; label: string; text: string }`
  - `export const QUICK_REPLIES: readonly QuickReplyPreset[]`（3 条）：
    1. `{ id:'later', label:'稍后回你', text:'刚在忙，没接到电话，稍后联系你。' }`
    2. `{ id:'callback', label:'马上回电', text:'看到了，马上给你回电。' }`
    3. `{ id:'busy', label:'现在不方便', text:'现在不方便接电话，晚点联系你。' }`
  - `export function defaultQuickReplyText(): string`（返回第一条 text）。
  - `export function canQuickReply(item: { kind: string; conversationId: string | null }): boolean`：`item.kind === 'direct' && typeof item.conversationId === 'string' && item.conversationId !== ''`。
  - `export function pickDraftForChat(input: { existingDraft: string; presetText: string }): { apply: boolean; text: string }`：`existingDraft.trim() !== ''` → `{ apply:false, text: existingDraft }`；否则 `{ apply:true, text: presetText }`。
- `CallsView.vue`：
  - `defineEmits<{ openChat: [conversationId: string, draftText?: string] }>()`。
  - 每行单聊（`item.kind === 'direct' && item.conversationId !== null`）的操作区：保留回拨按钮，新增「回复」按钮（`AppIcon name="reply"`，`title="回复"`，`aria-label="回复"`，`.call-row__reply`，触控目标 ≥44px，`@click.stop="reply(item, defaultQuickReplyText())"`）与快捷语菜单触发按钮（`AppIcon name="chevron-down"`，`aria-label="选择快捷回复"`，`@click.stop="toggleQuickMenu(item.id)"`）；菜单展开时显示 `QUICK_REPLIES` 列表按钮（label 文案），点击 `reply(item, preset.text)` 并关闭菜单；菜单点击外部关闭（在 `onMounted` 加 document click 监听，`onBeforeUnmount` 移除；`@click.stop` 阻止行点击）。仅当 `canQuickReply(item)` 时显示回复相关按钮。
  - `function reply(item: CallHistoryItem, text: string): void { if (!canQuickReply(item) || item.conversationId === null) return; quickMenuId.value = null; emit('openChat', item.conversationId, text) }`。
  - 回调按钮/回复按钮的点击都 `@click.stop` 避免触发行 `openRow`；布局在窄屏不溢出（操作区可收缩或换行）。
- `App.vue`：
  - `openChat(conversationId: string, draftText?: string): Promise<void>`：`view.value = 'chat'; await chat.openConversation(conversationId); if (typeof draftText === 'string' && draftText.trim() !== '') { const applied = await chat.prefillDraft(conversationId, draftText); if (applied) chat.requestComposerFocus() }`（若打开会话后 activeId 已变化/失败，`prefillDraft` 返回 false 不写入）。
  - 模板 `<CallsView ... @open-chat="openChat" />` 已支持多参数（其它 `@open-chat` 单参调用兼容）。
- `ChatView.vue`：
  - 监听聚焦信号：`watch(() => chat.focusComposerNonce, () => { void nextTick(() => { const el = composerTextarea(); if (el === null) return; el.focus(); el.setSelectionRange(el.value.length, el.value.length) }) })`；确保在编辑态/引用不冲突（快捷回复来自通话页打开会话，此时编辑态已随切会话清空）。
  - `prefillDraft` 由 store 更新 `draft`（draft 与 store 双向同步：ChatView 现有 `draft` ref 由 store 的草稿加载/切换逻辑同步；确认 `chat.updateDraft` 写入 store drafts 后 ChatView 的 `draft` 同步路径，若 ChatView 只在会话切换时读取 `chat.draftOf`，需在 focus/watch 时执行 `draft.value = chat.draftOf(chat.activeId)` 或复用现有同步 watch，确保预填文本显示在输入框）。实现时检查 ChatView 中 `draft` 与 `chat.drafts` 的现有 watch/初始化逻辑并接入（例如 watch `() => chat.focusComposerNonce` 时同步 `draft.value = chat.draftOf(chat.activeId)` 再聚焦）。
- `callQuickReply.test.ts`：
  - `quick replies include three presets with non empty text`：长度 3、label/text trim 非空。
  - `default quick reply is first preset text`。
  - `canQuickReply only allows direct calls with conversation`：direct + id → true；meeting → false；direct + null → false；direct + '' → false。
  - `pickDraftForChat preserves existing draft and fills only when empty`：已有 `'  我的草稿 '` → apply false 且 text 原样；空串/全空白 → apply true text 等于预设。

- [ ] **Step 1: 写失败测试**

创建 `callQuickReply.test.ts` 写上述用例；运行确认失败。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/web test -- callQuickReply`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现纯函数、CallsView 菜单与草稿接线**

按 Interfaces 实现；注意 CallsView 中 `item.kind === 'direct' && item.conversationId !== null` 的模板 v-if 可复用；监听器清理；App.vue `openChat` 签名修改后检查所有调用点（ContactsView/FavoritesView/CallsView）类型兼容。

- [ ] **Step 4: 测试、类型检查与构建**

Run: `pnpm --filter @im/web test -- callQuickReply`
Run: `pnpm --filter @im/web test`
Run: `pnpm --filter @im/web typecheck`
Run: `$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`
Expected: PASS
人工核对（本地或代码走查）：
- 通话页未接行出现「回复」与下拉快捷语；点击默认回复 → 切到对应单聊、输入框出现预设话术且聚焦、不自动发送；已有草稿的会话点回复只打开会话且草稿保持不变。
- 会议行不显示回复按钮；回拨按钮仍正常；行点击打开会话不受按钮影响。

---

## 自检记录（写计划时填写）

- Spec 覆盖：§7 质量指示与重连（Task 1）、桌面来电全屏提醒（Task 2）、未接快捷回复（Task 3）均有任务；隐私/清理生命周期在 Task 2/3 明确。
- 类型一致性：`CallQuality`/`CallEngineState.quality/reconnecting` 在 callQuality、callEngine、livekitEngine、call store、CallOverlay 一致；`IncomingCallPayload/Info` 在 desktop 主进程/preload/web d.ts/lib 一致；`openChat` 第二参数在 CallsView emit 与 App `openChat` 一致；`prefillDraft`/`focusComposerNonce`/`requestComposerFocus` 签名与计划 A Task 4 一致。
- Review Focus 对应测试：质量合成/文案在 `callQuality.test.ts`（LiveKit 引擎映射由 typecheck/人工核对）；IPC 入参在 `incoming-call.test.mjs`；窗口清理/快速来电由实现规则 + 人工核对；草稿竞争在 `callQuickReply.test.ts` 与 store `prefillDraft` 规则 + 人工核对；焦点/回归由 Web 全量测试/构建 + 人工核对。
