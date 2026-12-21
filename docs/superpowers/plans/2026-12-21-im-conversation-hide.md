# IM 会话删除（仅列表隐藏）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用户可以从自己的会话列表隐藏单聊/群聊；不影响他人，保留全部历史，收到新消息后会话带完整历史重新出现。

**Architecture:** 在 `ConversationMember` 上增加按用户隔离的 `hiddenAt`（Prisma + 内存 fake 同契约）；隐藏时同时推进已读、清理置顶/标记未读/草稿；消息落库时清空该会话所有成员的 `hiddenAt`；列表与搜索过滤隐藏会话；DELETE 路由通过现有 bus 向当前用户其它设备发 `conversation_hidden` 事件。

**Tech Stack:** Fastify + TypeScript + Prisma/PostgreSQL + Vue 3 + Pinia + Element Plus；Node 内置测试运行器（`tsx --test`）。

**Spec:** `im/docs/superpowers/specs/2026-12-21-im-functional-upgrade-design.md` 第 3 节

## Global Constraints

- 本文档所有代码位于 `im/` 目录；**`im/` 不是 Git 仓库，不执行 `git commit`**，每个任务以测试/类型检查通过为完成标准。
- 权限口径：未登录 401；非成员/不存在一律 404「会话不存在」，不泄露资源存在性。
- 注释、日志、UI 文案用中文；标识符与 docstring 用英文。
- 服务端 strict TypeScript；Prisma 与 `apps/server/test/fakes.ts` 内存实现必须保持同一行为。
- 不物理删除会话/消息/附件，不退出群聊，不影响其他成员。
- 前端 UI 使用现有企业风 token（`style.css`），不引入花哨装饰；触控目标 ≥44px。
- 运行命令（在 `E:\workspace_ai` 下）：
  - 服务端定向测试：`pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/<file>.test.ts`
  - 服务端全量：`pnpm --filter @im/server test`；类型检查：`pnpm --filter @im/server typecheck`
  - 前端测试：`pnpm --filter @im/web test`；构建：`$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`

## Review Focus

- 隐藏后收到**系统消息 / 机器人消息 / 入站消息**时也会取消隐藏（所有消息写入路径都经过 `messages.append` 或 `appendWithAttachment`）。
- 隐藏时**新消息并发落库**：`lastReadSeq` 不能把尚未看到的并发新消息误标为已读（隐藏更新与取号事务/条件更新需避免回退 `lastReadSeq` 高于 `lastSeq`）。
- 非成员 DELETE 与已隐藏重复 DELETE 的返回语义（404 vs 幂等 ok）不能泄露会话存在性。
- 搜索（`GET /api/search/messages`）与收藏跳转不会把隐藏会话旧消息再次暴露在列表中。
- 隐藏当前正打开的会话时，前端要清空 `activeId`/消息缓存/引用条等状态，避免继续向隐藏会话发消息或残留旧会话内容。

---

### Task 1: `hiddenAt` 数据层与消息写入自动取消隐藏

**Files:**
- Modify: `im/apps/server/prisma/schema.prisma`（`ConversationMember` 增加 `hiddenAt DateTime?`）
- Create: `im/apps/server/prisma/migrations/20261221100000_conversation_member_hidden_at/migration.sql`
- Modify: `im/apps/server/src/repos/types.ts`
- Modify: `im/apps/server/src/repos/prisma.ts`
- Modify: `im/apps/server/test/fakes.ts`
- Test: `im/apps/server/test/chat-conversation-hide.test.ts`（本任务先写仓储语义测试）

**Interfaces:**
- `ConversationRepo` 新增：
  - `hideForUser(conversationId: string, userId: string, now: Date): Promise<boolean>`
  - `unhideForUser(conversationId: string, userId: string): Promise<void>`
- `ConversationRow`/`ConversationWithUnread` 结构不变；`hiddenAt` 仅在成员仓储内部使用。
- `MessageRepo.append` / `appendWithAttachment` 仍返回原有结构，但副作用增加：清空该会话所有 `hiddenAt != null` 的成员行。

- [ ] **Step 1: 写失败测试（仓储契约）**

在 `im/apps/server/test/chat-conversation-hide.test.ts` 用 `createFakeRepos()` 建立用户 A/B、单聊与群聊，写测试：
- `hideForUser(conv.id, A.id, now)` 返回 true 且 `prefs(conv.id, A.id)` 不再出现在 `listForUser(A.id)`，但仍在 `listForUser(B.id)`；重复隐藏仍返回 true。
- 隐藏后 A 的成员行 `lastReadSeq === conversation.lastSeq`、`pinnedAt === null`、`markedAt === null`。
- 隐藏后调用 `messages.append({ conversationId, senderId: B.id, ... })` / 通过路由发消息后，A 的 `listForUser` 重新包含该会话且历史消息完整。
- 非成员调用 `hideForUser` 返回 false。
- 隐藏后 `messages.search({ userId: A.id, q: '...' })` 不返回该会话消息；取消隐藏/新消息后恢复可见。

测试名：`conversation hide hides row for owner only and advances read state`、`new message clears hiddenAt for all hidden members`、`hidden conversation messages are excluded from search`。

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/chat-conversation-hide.test.ts`
Expected: FAIL（`hideForUser is not a function` 或类型错误）。

- [ ] **Step 3: 实现 Prisma schema、迁移与仓储**

- `schema.prisma` 的 `ConversationMember` 增加 `hiddenAt DateTime?`；迁移 SQL：`ALTER TABLE "ConversationMember" ADD COLUMN "hiddenAt" TIMESTAMP(3);`。
- `ConversationRepo`/`ConversationRow` 相关类型更新；`prisma.ts`：
  - `hideForUser` 在事务里读取会话 `lastSeq`，`updateMany({ where: { conversationId, userId }, data: { hiddenAt: now, markedAt: null, pinnedAt: null, lastReadSeq: conversation.lastSeq } })`（并发安全：使用 `lastReadSeq: { lt: conversation.lastSeq }` 或事务内读取当前成员/会话；确保不把 `lastReadSeq` 改为小于旧值）。
  - `unhideForUser`：`updateMany({ where: { conversationId, userId, hiddenAt: { not: null } }, data: { hiddenAt: null } })`。
  - `listForUser` 的 `conversationMember.findMany({ where: { userId, hiddenAt: null }, ... })`。
  - `append` 与 `appendWithAttachment` 在写消息的同一事务中增加 `conversationMember.updateMany({ where: { conversationId, hiddenAt: { not: null } }, data: { hiddenAt: null } })`。
  - `messages.search` 的 SQL/Prisma join 条件增加成员 `hiddenAt IS NULL`（对照现有 `ConversationMember` join 位置修改）。
- `fakes.ts` 同步：`prefsRows`/`memberRows` 增加 `hiddenAt` 字段；`listForUser` 过滤；`hideForUser`/`unhideForUser` 实现；fake 的 `messages.append` / `appendWithAttachment` / `search` 同步清空/过滤隐藏状态；`fakes.ts` 返回对象加入新方法。

- [ ] **Step 4: 运行定向测试与类型检查**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/chat-conversation-hide.test.ts`
Expected: PASS
Run: `pnpm --filter @im/server typecheck`
Expected: PASS

---

### Task 2: HTTP 删除接口、直聊取消隐藏与实时事件

**Files:**
- Modify: `im/apps/server/src/chat/routes.ts`
- Modify: `im/apps/server/src/chat/conversations.ts`
- Modify: `im/apps/server/src/app.ts`
- Modify: `im/apps/server/src/repos/types.ts` / `prisma.ts` / `test/fakes.ts`（如需要补充 `drafts.remove` 已在现有契约中）
- Test: `im/apps/server/test/chat-conversation-hide.test.ts`（追加路由测试）

**Interfaces:**
- `ChatRouteHooks` 新增：
  `onConversationHidden?: (conversationId: string, userId: string) => void | Promise<void>`
- 新路由：`DELETE /api/conversations/:id` → `{ ok: true }`（幂等；非成员 404）。
- `POST /api/conversations/direct` 成功时对当前用户 `unhideForUser`。
- `createBusChatHooks` 新增：`onConversationHidden: (conversationId, userId) => bus.publish(userId, { type: 'conversation_hidden', conversationId })`。

- [ ] **Step 1: 写失败测试（HTTP + bus 事件）**

在 `chat-conversation-hide.test.ts` 建立 `buildApp` + `createBusStub()` 的 harness（参考 `calls-routes.test.ts` 的 `createHarness` 写法）：
- 用户 A 登录后 `DELETE /api/conversations/:id` 返回 200 `{ ok: true }`；随后 `GET /api/conversations` 不含该会话，用户 B 仍包含。
- 重复 DELETE 返回 200；用户 C（非成员）DELETE 返回 404 `{ error: '会话不存在' }`。
- 请求成功后 `bus` 抓到发给 A 的 `{ type: 'conversation_hidden', conversationId }`（不是发给 B）。
- 隐藏单聊后 A 再 `POST /api/conversations/direct { userId: B.id }` 返回原会话；之后 `GET /api/conversations` 又包含它且历史消息完整（`GET /api/conversations/:id/messages` 返回旧消息）。
- 隐藏群聊后 B 在群里发消息（`POST .../messages`），A 的 `GET /api/conversations` 重新出现该群。
- 隐藏时服务器草稿被删除：先 `PUT /api/conversations/:id/draft`，隐藏后 `GET .../draft` 返回 `{ text: '', updatedAt: null }`。
- `GET /api/search/messages` 不返回隐藏会话命中。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/chat-conversation-hide.test.ts`
Expected: FAIL（DELETE 路由 404/未实现）。

- [ ] **Step 3: 实现路由与 hook**

- `routes.ts` 注册 DELETE（放在 conversations 路由组内，`preHandler: auth`）：
  - `id` 为空 → 404 `CONVERSATION_NOT_FOUND`。
  - 先 `assertMember(deps.repos, id, user.id)`（非成员 404）。
  - `const hidden = await deps.repos.conversations.hideForUser(id, user.id, new Date())`；false → 404。
  - `await deps.repos.drafts.remove(user.id, id).catch(() => {})`（失败仅日志/忽略，不影响隐藏）。
  - `await deps.onConversationHidden?.(id, user.id)`（失败只 `request.log.warn`，不影响响应）。
  - 可选审计 `recordAudit(..., action:'conversation.hide', targetType:'conversation', targetId:id, detail:{}, ip)`；写失败忽略。
  - 返回 `{ ok: true }`。
- `conversations.ts` 的 `openDirect`：`createDirect` 后调用 `deps.conversations.unhideForUser(conversation.id, userId)`，返回 `{ ...conversation }` 或直接返回原行（列表刷新会带出最新状态）。
- `app.ts` 的 `createBusChatHooks` 加上 `onConversationHidden`；`createBusChatHooks` 在 `bus===undefined` 时返回 `{}`（现有行为），测试 harness 注入 bus stub 即可覆盖。
- 注意 `POST /api/conversations/direct` 若已有会话且 A 隐藏，`openDirect` 取消隐藏（仅 A）。

- [ ] **Step 4: 运行定向测试与类型检查**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/chat-conversation-hide.test.ts`
Expected: PASS
Run: `pnpm --filter @im/server typecheck`
Expected: PASS

---

### Task 3: 前端会话隐藏、WS 事件与菜单 UI

**Files:**
- Modify: `im/apps/web/src/stores/chat.ts`
- Modify: `im/apps/web/src/components/ConversationList.vue`
- Test: `im/apps/web/src/lib/conversationHide.test.ts`（可选，若抽取纯函数）或依赖服务端测试 + 构建/人工验证

**Interfaces:**
- `useChatStore()` 新增 `hideConversation(id: string): Promise<void>`；调用 `api.remove<{ ok: true }>(\`/api/conversations/\${encodeURIComponent(id)}\`)`（`api.remove` 已存在，与取消收藏相同）。
- 新增 WS 事件处理：`RawRealtimeEvent` 支持 `conversation_hidden`；`conversation_hidden` 调用 `forgetConversation(conversationId)` 从列表移除并清理当前会话（不设置「你已不在群聊中」提示，或设置空态即可）。
- `applyIncomingMessage` 对陌生会话已有 `void loadConversations()` 兜底（第 2045-2049 行），隐藏会话收到新消息会通过它重新出现，无需额外改。

- [ ] **Step 1: 实现 web store**

- 在 `stores/chat.ts` 找到 `forgetConversation` / `handleConversationRemoved` 附近，新增：
  - `handleConversationHidden(conversationId)`：调用 `forgetConversation(conversationId)`；若 `activeId.value === conversationId` 清空当前会话状态（参考 `handleConversationRemoved` 不设置群提示，设置 `systemNotice.value = ''` 或保持现有空态）；清理本地草稿状态（`draftOf` 对应本地缓存/存储若有，调用现有草稿清理函数或删除 localStorage key）。
  - `hideConversation(id)`：`await api.remove('/api/conversations/' + encodeURIComponent(id))`；成功后 `handleConversationHidden(id)`；错误 `handleError(err, '删除会话失败，请稍后重试')` 并抛出/吞掉以保持 UI 不误删。
- `handleRealtimePayload`：在 `conversation_removed` 附近加 `if (event.type === 'conversation_hidden' && typeof event.conversationId === 'string') { handleConversationHidden(event.conversationId); return }`。
- 在 store return 对象导出 `hideConversation`。

- [ ] **Step 2: 实现 ConversationList 菜单与确认**

- `ConversationList.vue` 引入 `ElMessageBox`（`import { ElMessageBox } from 'element-plus'`）。
- 在会话菜单（`.conv__menu`）的「标记未读」之后增加分隔线与危险按钮：
  ```vue
  <div class="conv__menu-sep" />
  <button type="button" class="conv__menu-item conv__menu-item--danger" @click="requestHide(conversation)">
    删除会话
  </button>
  ```
- 新增 `async function requestHide(conversation: Conversation): Promise<void>`：
  - 先关闭菜单（置 `menu.value = null`）；
  - `await ElMessageBox.confirm('仅从你的会话列表移除，不影响对方和群成员；聊天记录会保留，收到新消息时会话会重新出现。', '删除会话', { confirmButtonText: '删除', cancelButtonText: '取消', type: 'warning' })`；捕获取消异常直接 return；
  - 确认后调用 `chat.hideConversation(conversation.id)`；失败提示已由 store 处理。
- 菜单项添加 `.conv__menu-item--danger { color: var(--im-danger); }`（沿用现有菜单样式 token），移动端长按菜单同一份 DOM 自动复用；确认框 Element Plus 全局样式已有。
- 注意桌面 hover「…」菜单和移动端长按菜单共用 `menu` 状态，`requestHide` 通用。

- [ ] **Step 3: 前端测试与构建验证**

Run: `pnpm --filter @im/web test`
Expected: 现有全部通过（261+）。
Run: `$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`
Expected: `vue-tsc && vite build` 通过，dist 资源路径带 `/im/`。
人工验证（本地起 server+web 或按现有验证脚本）：
- 桌面右键「删除会话」→ 确认 → 会话从列表消失；另一账号仍能看到并发送消息；当前账号刷新后列表出现该会话且历史完整。
- 移动端长按弹出菜单同样出现「删除会话」，确认框文案正确；当前正打开会话被隐藏后返回空态。

---

## 自检记录（写计划时填写）

- Spec 覆盖：3.1 行为口径（Task 1-3）、3.2 数据模型（Task 1）、3.3 仓储（Task 1）、3.4 HTTP（Task 2）、3.5 前端（Task 3）、3.6 测试（各 Task）均有对应任务。
- 类型一致性：`hideForUser`/`unhideForUser` 在 `ConversationRepo`、Prisma、fake、路由调用处签名一致；`onConversationHidden` 在 `ChatRouteHooks` 与 `app.ts` 一致。
- Review Focus 对应测试：系统/机器人/入站消息清隐藏由 `append`/`appendWithAttachment` 统一实现并测试 fake 路径；并发 `lastReadSeq` 要求事务/不小于旧值；404 幂等、搜索过滤、前端清空状态在 Task 1-3 测试/验证中覆盖。
