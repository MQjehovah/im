# Phase 1-A：消息编辑 + 搜索 / 未读体验升级 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 支持 5 分钟内编辑本人文本消息；搜索支持会话/发送者/时间筛选、游标翻页与本地历史；大量未读会话打开时从第一条未读开始展示，已读只推进连续区间（发送消息例外）。

**Architecture:** `Message` 增加 `editedAt`；仓储新增条件编辑、`listAfter` 与带筛选/keyset 游标的搜索；业务层校验错误顺序与权限；WS 广播 `message_updated`。前端把未读 frontier 与搜索筛选/历史抽成纯函数库，store 维护 `readFrontierSeq` 与 `unreadMode`，ChatView / MessageSearch 负责交互。

**Tech Stack:** Fastify + TypeScript + Prisma/PostgreSQL + Vue 3 + Pinia + Element Plus；Node 内置测试运行器（`tsx --test`）+ Vitest。

**Spec:** `im/docs/superpowers/specs/2026-12-21-im-phase1-experience-upgrade-design.md` §2

## Global Constraints

- 全部代码位于 `im/`；**`im/` 不是 Git 仓库，不执行 git commit**，每任务以测试/类型检查通过为完成标准。
- 权限口径：未登录 401；非成员/不存在一律 404「会话不存在」或「消息不存在」，不泄露资源存在性；已登录但非本人 403。
- 注释、日志、UI 文案用中文；标识符与 docstring 用英文；服务端 strict TS。
- Prisma 与 `apps/server/test/fakes.ts` 内存实现保持同一契约；新增迁移目录时间戳晚于 `20261221100300`。
- 消息编辑窗口 `EDIT_WINDOW_MS = 5 * 60 * 1000`；仅 `type='text'`、本人、未撤回、已落库消息；收藏快照不回溯更新。
- 未读规则：除「发送消息」视为回到最新并已读外，进入会话/滚动/自动已读都不得跳过未加载的未读；已读只按连续已加载 seq 推进。
- 搜索权限边界仍在仓储 `ConversationMember` join（排除 `hiddenAt != null` 与已撤回）；单聊无名字由业务层补。
- 前端 UI 复用现有企业风 token（`style.css`），触控目标 ≥44px。
- 运行命令（在 `E:\workspace_ai` 下）：
  - Schema 变更后：`pnpm --filter @im/server exec prisma generate`
  - 服务端定向测试：`pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/<file>.test.ts`
  - 服务端全量：`pnpm --filter @im/server test`；类型检查：`pnpm --filter @im/server typecheck`
  - 前端测试：`pnpm --filter @im/web test`；构建：`$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`

## Review Focus

- 编辑与撤回/超时并发：条件更新落空时不能返回成功；已撤回消息不能因编辑重新露出内容。
- 编辑后的摘要与搜索：会话列表最后一条摘要、搜索结果、收藏跳转看到的是更新后的正文，收藏快照保持旧值。
- 大量未读（> 一页）时「回到最新」不把中间未读标成已读；发送消息才允许一次性清空未读。
- 搜索筛选组合与游标：`conversationId`、`senderId`、`from/to` 同时生效；翻页不重复/不遗漏；隐藏会话与非成员会话不泄露。
- 编辑中的草稿与引用互斥：取消编辑恢复原草稿，切会话丢弃编辑态，且不会误把编辑内容当新消息发出。

---

### Task 1: `editedAt` 数据层、条件编辑、`listAfter` 与搜索仓储扩展

**Files:**
- Modify: `im/apps/server/prisma/schema.prisma`（`Message` 增加 `editedAt DateTime?`）
- Create: `im/apps/server/prisma/migrations/20261222090000_add_message_edited_at/migration.sql`
- Modify: `im/apps/server/src/repos/types.ts`
- Modify: `im/apps/server/src/repos/prisma.ts`
- Modify: `im/apps/server/test/fakes.ts`
- Test: `im/apps/server/test/chat-message-edit.test.ts`（本任务先写仓储契约测试）

**Interfaces:**
- `MessageRow` 新增 `editedAt: Date | null`。
- `MessageEditInput { messageId: string; senderId: string; content: unknown; now: Date; windowMs: number }`；`MessageRepo.edit(input: MessageEditInput): Promise<MessageRow | null>`：条件更新 `id + senderId + type='text' + revokedAt IS NULL + createdAt >= now-windowMs`，写入 `content` 与 `editedAt=now`；未命中返回 null。
- `MessageRepo.listAfter(input: { conversationId: string; afterSeq: number; limit: number }): Promise<MessageRow[]>`：返回 `seq > afterSeq` 的升序消息，取最多 limit 条。
- `MessageSearchInput` 新增：`senderId?: string`、`from?: Date`、`to?: Date`、`before?: { createdAt: Date; id: string }`；`beforeSeq` 保留兼容，两者同时传时 `before` 优先。
- 搜索排序改为 `(createdAt DESC, id DESC)`；返回仍为 `MessageSearchRow[]`（业务层据此生成 `nextCursor`）。

- [ ] **Step 1: 写失败测试（仓储契约）**

在 `chat-message-edit.test.ts` 用 `createFakeRepos()` 建 A/B/C 与单聊/群聊，写：
- `message edit sets editedAt and preserves seq and other content fields`：发一条带 `replyTo` 的文本消息，调用 `messages.edit({ messageId, senderId: A, content: { ...原content, text: '新正文' }, now, windowMs: 300000 })`，断言 `text==='新正文'`、`editedAt` 等于 now、`seq`/`replyTo` 保留。
- `message edit fails for wrong sender expired window or revoked message`：B 编辑、`now` 超过 `createdAt+window`、已撤回消息均返回 null。
- `listAfter returns ascending messages strictly after seq`：发 5 条后 `listAfter({ afterSeq: 2, limit: 2 })` 返回 seq 3、4；`afterSeq: 0` 返回 1、2。
- `search filters by conversation sender time and keyset cursor`：构造 A/B 不同发送者、不同时间、不同会话的消息；分别断言 `senderId`、`from/to`（闭区间）、`conversationId` 过滤；`limit: 1` 连续用 `before` 翻页拿到不重复的全部命中，顺序为 `(createdAt DESC, id DESC)`；隐藏会话成员的消息不返回、已撤回不返回。

测试名按上面四条原样命名（每条可拆成多个 `test(...)`）。

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/chat-message-edit.test.ts`
Expected: FAIL（`edit is not a function` / 类型错误）。

- [ ] **Step 3: 实现 schema、迁移与仓储**

- `schema.prisma` 的 `Message` 增加 `editedAt DateTime?`；迁移 SQL：`ALTER TABLE "Message" ADD COLUMN "editedAt" TIMESTAMP(3);`。
- `prisma.ts`：
  - `toMessageRow` 带出 `editedAt`。
  - `messages.edit` 用 `updateMany({ where: { id, senderId, type: 'text', revokedAt: null, createdAt: { gte: new Date(now.getTime() - windowMs) } }, data: { content, editedAt: now } })`，`count === 1` 时再 `findUnique` 返回行；否则 null。
  - `messages.listAfter`：`findMany({ where: { conversationId, seq: { gt: afterSeq } }, orderBy: { seq: 'asc' }, take: limit })`。
  - `messages.search` 的 where 增加 `senderId`、`createdAt: { gte: from, lte: to }`、keyset 条件（`OR: [{ createdAt: { lt: before.createdAt } }, { createdAt: before.createdAt, id: { lt: before.id } }]`）；保留 `beforeSeq`；排序 `[{ createdAt: 'desc' }, { id: 'desc' }]`。注意现有 SQL/Prisma 写法（`$queryRaw` 或 Prisma 查询）按当前实现等价扩展，join `ConversationMember` 的 `hiddenAt IS NULL` 条件不能丢。
- `fakes.ts`：`Message` fake 行加 `editedAt: null`；实现 `messages.edit`（同条件）、`messages.listAfter`；扩展 `messages.search` 支持新条件与排序/游标；`toMessageRow` 同步。
- `types.ts` 同步接口定义。

- [ ] **Step 4: 运行定向测试与类型检查**

Run: `pnpm --filter @im/server exec prisma generate`（如工程脚本路径不同，使用 `pnpm --filter @im/server exec prisma generate`）
Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/chat-message-edit.test.ts`
Expected: PASS
Run: `pnpm --filter @im/server typecheck`
Expected: PASS

---

### Task 2: 消息编辑 / afterSeq / 搜索筛选 HTTP 接口与 WS 事件

**Files:**
- Modify: `im/apps/server/src/chat/messages.ts`
- Modify: `im/apps/server/src/chat/search.ts`
- Modify: `im/apps/server/src/chat/routes.ts`
- Modify: `im/apps/server/src/app.ts`
- Test: `im/apps/server/test/chat-message-edit.test.ts`（追加 HTTP 测试）
- Test: `im/apps/server/test/search-messages.test.ts`（追加筛选/游标/权限测试）

**Interfaces:**
- `messages.ts`：
  - `export const EDIT_WINDOW_MS = 5 * 60 * 1000`
  - `export interface EditMessageInput { conversationId?: string; messageId: string; userId: string; text: unknown; mentions?: unknown; now?: Date }`；`export async function editMessage(deps: ChatDeps, p: EditMessageInput): Promise<MessageWithAttachment>`（`conversationId` 可省略：先按 messageId 找消息，再以其 conversationId 判成员）。
  - `ListMessagesInput` 新增 `afterSeq?: number`；`listMessages` 在 `beforeSeq` 缺省且 `afterSeq !== undefined` 时调用 `messages.listAfter`，否则走原 `messages.list`（`beforeSeq` 优先）。
- `search.ts`：
  - `SearchMessagesInput` 新增 `conversationId?: string`、`senderId?: string`、`from?: Date`、`to?: Date`、`cursor?: string`；`export interface SearchMessagesResult { results: MessageSearchResult[]; nextCursor: string | null }`。
  - `searchMessages` 返回 `SearchMessagesResult`：解析 cursor（`<ISO>|<id>`，非法抛 `ChatError('搜索游标无效', 400)`），行数达到 limit 时 `nextCursor = `${last.createdAt.toISOString()}|${last.id}`` 否则 null；`conversationId` 存在时先 `assertMember`（非成员 404「会话不存在」）；`from > to` 抛 400「时间范围有误：开始时间不能晚于结束时间」。
- `routes.ts`：
  - 新路由 `PATCH /api/messages/:messageId`（`preHandler: auth`）：路由不提前做 body 字段校验（避免非成员拿到 400 探测消息是否存在），仅取 `body = (request.body ?? {})` 中的 `text`/`mentions` 传给 `editMessage`；成员/状态/正文校验顺序全部在业务层（非成员 404、非本人/状态错误 403/400 优先于正文格式校验）；成功调用 `deps.onMessageUpdated?.(message.conversationId, message)`（失败只 warn）；返回 `{ message }`。
  - `GET /api/conversations/:id/messages` 支持 `afterSeq`（非负整数十进制串；与 `beforeSeq` 同时出现时忽略 afterSeq）。
  - `GET /api/search/messages` 透传 `conversationId`、`senderId`、`from`、`to`、`cursor`：`from/to` 用 `new Date(value)` 解析，非法 400「时间参数有误」；`cursor` 原样传 service；响应 `{ results, nextCursor }`；旧响应消费方取 `results` 不受影响。
- `ChatRouteHooks` 新增 `onMessageUpdated?: (conversationId: string, message: MessageWithAttachment) => void | Promise<void>`。
- `app.ts` 的 `createBusChatHooks` 新增：`onMessageUpdated: (conversationId, message) => publish(conversationId, { type: 'message_updated', conversationId, message })`。

- [ ] **Step 1: 写失败 HTTP 测试**

`chat-message-edit.test.ts` 追加（参考 `chat-routes.test.ts` 的 `createHarness` 写法，用 `buildApp` + `createBusStub` 或自定义 `chatHooks`）：
- `PATCH /api/messages/:id` 本人 5 分钟内文本消息 → 200，`message.editedAt` 非空、正文更新、`reactions`/`attachment`/`sender` 字段齐全；随后 `GET /api/conversations/:id/messages` 返回新正文与 `editedAt`。
- 非本人 403「只能编辑自己的消息」；超过 5 分钟 403「超过 5 分钟无法编辑」（用 `now` 注入型 service 测，HTTP 用刚创建/旧时间 fake 行或 service 测试）；附件消息 400「只有文本消息可以编辑」；已撤回 403「消息已撤回」；非成员 404「消息不存在」或「会话不存在」；被撤回后编辑不能成功。
- PATCH 时传 `mentions: [非成员, 成员]` 只保留成员；不传 `mentions` 保留原 mentions。
- hook 收到一次 `onMessageUpdated(conversationId, message)`。
- `GET .../messages?afterSeq=2&limit=2` 返回 seq 3、4 升序；`afterSeq=0` 正常；同时带 `beforeSeq` 时按 beforeSeq 返回。
- `search-messages.test.ts` 追加：
  - 新参数：`conversationId`（当前会话）、`senderId`、`from/to`（ISO）；响应含 `nextCursor`，带 `cursor` 再请求第二页无重复且 `nextCursor` 最终为 null。
  - 非成员传 `conversationId` → 404「会话不存在」；非法 `from`/`cursor` → 400；`from > to` → 400。
  - 旧调用 `GET /api/search/messages?q=xx&limit=10` 仍返回 `{ results, nextCursor }` 且结果正确。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/chat-message-edit.test.ts`
Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/search-messages.test.ts`
Expected: FAIL（路由 404 / 字段缺失）。

- [ ] **Step 3: 实现业务层与路由**

- `messages.ts` 实现 `editMessage`：
  1. `findById(messageId)`；不存在 → 404「消息不存在」。
  2. `assertMember(deps, message.conversationId, userId)` → 非成员 404「会话不存在」。
  3. `senderId !== userId` → 403「只能编辑自己的消息」；`message.type !== 'text'` → 400「只有文本消息可以编辑」；`message.revokedAt !== null` → 403「消息已撤回」。
  4. `now = p.now ?? new Date()`；`now - createdAt > EDIT_WINDOW_MS` → 403「超过 5 分钟无法编辑」。
  5. `text` 必须为字符串、`trim() !== ''`、长度 ≤ `MAX_TEXT_LENGTH`，否则 400（复用现有空/超长文案）；`mentions` 若提供必须是字符串数组，否则 400「mentions 必须是字符串数组」。
  6. 组装新 content：保留原 `MessageContent` 的其它字段（`attachmentId`、`replyTo`、`forwardFrom` 等），`text` 用原文（不 trim）；`mentions` 传入时按会话成员 `filterMentions` 过滤后写回（为空则不写该字段）；未传则沿用原 content 中的 mentions。
  7. 调 `messages.edit({ messageId, senderId: userId, content, now, windowMs: EDIT_WINDOW_MS })`；返回 null → 403「超过 5 分钟无法编辑」（并发撤回/超时兜底）。
  8. 返回完整视图：`attachment`（`attachments.listByMessage` 取第一个）、`sender`、`reactions`（`reactions.listByMessageIds([id])`）与 `editedAt`。
- `messages.ts` 的 `listMessages` 支持 `afterSeq`；`routes.ts` 解析 `afterSeq` 用新增的 `parseNonNegativeInt`（`/^\d+$/`，允许 0）。
- `search.ts` 改造返回结构；路由补参数透传与校验。列表、搜索的 `MessageRow` 带出 `editedAt`（`listMessages` 原生 spread 已包含）。
- `app.ts` hook 接线；同时确认 `createBusChatHooks` 仅当 bus 存在时返回，空 bus 时行为不变。

- [ ] **Step 4: 运行测试与类型检查**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/chat-message-edit.test.ts`
Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/search-messages.test.ts`
Expected: PASS
Run: `pnpm --filter @im/server typecheck`
Expected: PASS

---

### Task 3: 前端纯函数库（编辑判定 / 未读 frontier / 搜索筛选与历史）

**Files:**
- Create: `im/apps/web/src/lib/messageEdit.ts`
- Create: `im/apps/web/src/lib/messageEdit.test.ts`
- Create: `im/apps/web/src/lib/unreadWindow.ts`
- Create: `im/apps/web/src/lib/unreadWindow.test.ts`
- Modify: `im/apps/web/src/lib/search.ts`
- Modify: `im/apps/web/src/lib/search.test.ts`

**Interfaces:**
- `messageEdit.ts`:
  - `export const EDIT_WINDOW_MS = 5 * 60 * 1000`
  - `export interface EditableMessageInput { senderId: string; selfId: string; type: string; createdAt: string; revokedAt?: string | null; status?: 'sending' | 'sent' | 'failed'; now: number | Date }`
  - `export function canEditMessage(input: EditableMessageInput): boolean`：本人 + `type==='text'` + 未撤回 + `status` 缺省或 `'sent'` + `now - Date.parse(createdAt) <= EDIT_WINDOW_MS` 且 `>= 0` 或允许时钟偏差？明确：仅判断 `now - created <= EDIT_WINDOW_MS`，未来时间也允许（≤window）。
  - `export function editedLabel(editedAt: string | null | undefined, revokedAt?: string | null): '已编辑' | null`。
- `unreadWindow.ts`:
  - `export type UnreadMode = 'normal' | 'firstUnread' | 'latestSkipped'`
  - `export interface InitialUnreadPlan { mode: 'normal' | 'firstUnread'; afterSeq: number | null }`
  - `export function initialUnreadPlan(input: { unread: number; lastReadSeq: number; pageSize: number }): InitialUnreadPlan`：`unread <= 0` 或 `unread <= pageSize` → `{ mode: 'normal', afterSeq: null }`；否则 `{ mode: 'firstUnread', afterSeq: Math.max(0, Math.floor(lastReadSeq)) }`。
  - `export function advanceFrontier(input: { frontierSeq: number; loadedSeqs: readonly number[] }): number`：从 frontier+1 起只要连续存在于集合中就一直推进。
  - `export function remainingUnread(input: { lastSeq: number; frontierSeq: number }): number`：`Math.max(0, lastSeq - frontierSeq)`。
- `search.ts` 追加：
  - `export type SearchScope = 'all' | 'current'`；`export type SearchTimeRange = 'all' | 'today' | '7d' | '30d'`
  - `export interface SearchFilters { q: string; limit: number; scope: SearchScope; conversationId?: string | null; senderId?: string | null; range: SearchTimeRange; cursor?: string | null; now?: number | Date }`
  - `export function timeRangeToQuery(range: SearchTimeRange, now?: number | Date): { from?: string; to?: string }`：`all` 返回 `{}`；`today` 从本地当日 00:00 到 now；`7d`/`30d` 从 `now - 7/30 天` 到 now（ISO 串）。
  - `export function buildSearchQuery(filters: SearchFilters): string`：返回 `?q=...&limit=...` 形式（不带前导 `/api/...`），只追加非空 `conversationId`（仅 scope==='current' 时）、`senderId`、`from`、`to`、`cursor`，全部 `encodeURIComponent`。
  - `export const SEARCH_HISTORY_KEY = 'im:search-history'`；`export const SEARCH_HISTORY_MAX = 10`
  - `export function pushSearchHistory(list: readonly string[], q: string, max?: number): string[]`（trim、去重移到最前、截断 max，空串忽略）。
  - `export function parseSearchHistory(raw: string | null): string[]`（非法/非数组/非字符串过滤）。

- [ ] **Step 1: 写失败测试**

- `messageEdit.test.ts`：`canEditMessage allows own recent sent text message`；`rejects other sender attachment type revoked expired or unsent message`；`editedLabel hidden when revoked`。
- `unreadWindow.test.ts`：
  - `initialUnreadPlan returns latest when unread fits one page`（unread 5 / lastReadSeq 10 / pageSize 30 → normal）；
  - `initialUnreadPlan starts at first unread when unread exceeds page`（unread 31 / lastReadSeq 10 / pageSize 30 → firstUnread afterSeq 10；unread 30 → normal；lastReadSeq 0 / unread 40 → afterSeq 0）；
  - `advanceFrontier only crosses contiguous loaded seqs`（frontier 10，loaded [11,12,14,15] → 12；[11,12,13] → 13；[] → 10；重复/乱序不影响）；
  - `remainingUnread never negative`。
- `search.test.ts` 追加：`buildSearchQuery includes filters only when present`（当前会话才带 conversationId；全局忽略 conversationId；senderId/from/to/cursor 编码）；`timeRangeToQuery returns expected bounds`（固定 `now`，today 起止、7d/30d 起止、all 空）；`pushSearchHistory dedupes trims and caps at 10`；`parseSearchHistory tolerates malformed input`。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/web test -- messageEdit unreadWindow search`
Expected: FAIL（模块/导出不存在）。

- [ ] **Step 3: 实现纯函数**

按 Interfaces 实现三个文件；不引入新依赖；注释中文。

- [ ] **Step 4: 运行测试**

Run: `pnpm --filter @im/web test -- messageEdit unreadWindow search`
Expected: PASS

---

### Task 4: Web store 集成（编辑、WS `message_updated`、未读 frontier 与窗口切换）

**Files:**
- Modify: `im/apps/web/src/lib/messageGroup.ts`（`Message` 增加 `editedAt?: string | null`；`normalizeMessage` 若在 store 内则同步保留该字段）
- Modify: `im/apps/web/src/stores/chat.ts`
- Modify: `im/apps/server/test/chat-message-edit.test.ts` 不涉及前端；前端由类型检查与构建验证

**Interfaces:**
- `Message` 增加 `editedAt?: string | null`。
- `RawRealtimeEvent` 已有 `message?: Message`；`handleRealtimePayload` 增加 `message_updated`：用 `isMessage(event.message)` 校验后调用 `applyMessageUpdated(event.conversationId, event.message)`。
- store 新增状态/计算/方法（并在 `return` 中导出）：
  - `readFrontierSeq: Ref<number>`（当前打开会话的连续已读 frontier）；`unreadMode: Ref<UnreadMode>`；`unreadRemaining: ComputedRef<number>`（基于 activeConversation.lastSeq - readFrontierSeq，无 activeId 时为 0）。
  - `editMessage(messageId: string, text: string, mentions?: string[]): Promise<boolean>`：`PATCH /api/messages/:id` body `{ text, ...(mentions ? { mentions } : {}) }`；成功后就地替换缓存消息（保留本地字段），若该消息是会话最后一条则更新 `lastMessage.text` 为截断摘要；失败 `handleError(err, '编辑消息失败，请稍后重试')` 返回 false。
  - `prefillDraft(id: string, text: string): Promise<boolean>`（本阶段顺带实现，供通话快捷回复复用：等 `loadDraft(id)` 完成后，仅当本地草稿 trim 为空才 `updateDraft(id, text)` 并返回 true，否则返回 false）；`focusComposerNonce: Ref<number>` 与 `requestComposerFocus(): void`。
- `runOpenConversation(id)` 改造：
  - `const conv = findConversation(id)`；`plan = initialUnreadPlan({ unread: conv?.unread ?? 0, lastReadSeq: conv?.lastReadSeq ?? 0, pageSize: MESSAGE_PAGE_SIZE })`。
  - `plan.mode === 'firstUnread'`：`GET /api/conversations/:id/messages?afterSeq=${plan.afterSeq}&limit=${MESSAGE_PAGE_SIZE}`；合并进缓存；`readFrontierSeq.value = plan.afterSeq ?? 0`；`unreadMode.value = 'firstUnread'`；`await markRead()`。
  - 否则：保留现有最新页请求；`readFrontierSeq.value = conv?.lastReadSeq ?? 0`；`unreadMode.value = 'normal'`；`await markRead()`。
- `markRead()` 改造：用 `advanceFrontier({ frontierSeq: readFrontierSeq.value, loadedSeqs: 本会话 status==='sent' 的 seqs })` 得到目标；仅当目标 `> conversation.lastReadSeq` 才 POST `/read { seq: 目标 }`；成功后更新 `lastReadSeq`/`unread`/`hasMention`/`markedAt`、`readFrontierSeq.value = max(readFrontierSeq, lastReadSeq 返回值)`；若 `unreadMode==='firstUnread'` 且 `lastReadSeq >= lastSeq` 则切回 `'normal'`。后台标签页不推进逻辑保留。
- 新方法：
  - `loadNewerUnread(): Promise<void>`：仅 `unreadMode==='firstUnread'` 有效；取当前已加载最大 sent seq，`GET messages?afterSeq=${max}&limit=...`；合并后调用 `markRead()`（连续推进）。
  - `returnToLatest(): Promise<void>`：拉最新一页（`fetchHistory(id, null)` 语义但不依赖当前窗口合并即可），合并后若 `readFrontierSeq >= lastSeq` 设 `normal` 否则设 `'latestSkipped'`；调用 `markRead()`（因中间有缺口，frontier 不会跳过，只有 frontier+1 已加载才会推进）。
  - `returnToFirstUnread(): Promise<void>`：若 `readFrontierSeq >= lastSeq` 直接置 `normal` 并 return；`GET messages?afterSeq=${readFrontierSeq}&limit=...` 合并，`unreadMode='firstUnread'`，`await markRead()`。
- `send()`/`deliver()`：
  - `send()` 开始时若 `unreadMode.value !== 'normal'` 先 `await returnToLatest()`（让用户发出消息前回到最新窗口）；发送成功（服务端已推进发送者 lastReadSeq 到新消息 seq）后同步 `conversation.lastReadSeq = Math.max(lastReadSeq, message.seq)`、`unread = max(0, lastSeq - lastReadSeq)`、`readFrontierSeq.value = conversation.lastReadSeq`、`unreadMode.value = 'normal'`；`touchConversation` 中对发送者自身消息同步同样处理。
- `applyMessageUpdated(conversationId, incoming)`：用 `normalizeMessage({...incoming, status:'sent'})` 替换缓存中 id 相同消息（不存在则忽略/或直接忽略）；若会话 `lastMessage?.seq === message.seq` 更新 `lastMessage.text` 为 `truncatePreview(contentText(message.content), 60)`（非文本占位保持原逻辑可复用 `lastMessageOf`）；不改变未读/顺序。
- `applyPeerRead` 自己分支（`userId === currentUserId()` 多端已读）：除现有 lastReadSeq/unread 更新外，同步 `readFrontierSeq.value = Math.max(readFrontierSeq.value, next.lastReadSeq)`（不超过会话 lastSeq）；若 `unreadMode==='firstUnread'` 且已读到头（`lastReadSeq >= lastSeq`）切回 `'normal'`。
- `handleRealtimePayload` 处理 `message_updated`；`reset()` 重置 `readFrontierSeq=0`、`unreadMode='normal'`、`focusComposerNonce=0`。
- `prefillDraft` 实现时注意 `loadDraft` 并发：直接 `await loadDraft(id)`（现有函数返回 Promise<void>），若请求期间切换会话则返回 false。

- [ ] **Step 1: 先补类型与 store 接口声明（可编译的空实现/最小实现）**

按 Interfaces 修改 `messageGroup.ts` 与 `stores/chat.ts`，先让 `pnpm --filter @im/web typecheck` 通过（新方法可先返回占位值，不改现有行为）。

- [ ] **Step 2: 实现 store 语义并逐段检查**

按上面规则实现 `markRead`/打开会话/窗口切换/编辑/WS 更新/发送重置；重点自查：
- 打开 `unread > pageSize` 的会话只请求 `afterSeq` 页，随后 `/read` 只推进到已加载窗口末尾。
- `returnToLatest` 后不调用会吞掉未读的 `/read`；`unreadRemaining` 仍等于 `lastSeq - readFrontierSeq`。
- `send()` 成功后 `unreadMode='normal'` 且 `unread` 清零。
- 编辑成功后缓存与摘要更新，收藏接口未被调用。

- [ ] **Step 3: 类型检查与构建**

Run: `pnpm --filter @im/web typecheck`
Expected: PASS
Run: `pnpm --filter @im/web test`
Expected: 现有全部通过

---

### Task 5: ChatView 编辑/未读条与 MessageSearch 筛选/历史/快捷键

**Files:**
- Modify: `im/apps/web/src/views/ChatView.vue`
- Modify: `im/apps/web/src/components/MessageSearch.vue`
- Modify: `im/apps/web/src/App.vue`（如需把消息搜索快捷键留在 ChatView 则在 ChatView 内实现；不改 App）

**Interfaces / 行为：**
- ChatView 编辑态：
  - `editing = ref<{ messageId: string; savedDraft: string } | null>(null)`；`isEditableMessage(message)` 调 `canEditMessage({ senderId: message.senderId, selfId: currentUserId.value, type: message.type, createdAt: message.createdAt, revokedAt: message.revokedAt, status: message.status, now: Date.now() })`。
  - `startEdit(message)`：若不可编辑返回；取消引用（`chat.clearReply()`）；关闭 emoji 选择器与 mention 选择器；保存 `draft.value` 到 `savedDraft`；`editing.value = { messageId, savedDraft }`；`draft.value = contentText(message.content)`；`nextTick` 聚焦并把光标放到末尾。
  - `cancelEdit()`：`draft.value = editing.savedDraft`；`editing=null`；`nextTick` 聚焦。
  - `saveEdit()`：文本 trim 为空则提示「消息内容不能为空」并返回；从 `draft.value` 计算 mentions（复用 `draftMentions(conversationId, text)`）；调用 `chat.editMessage(editing.messageId, draft.value, mentions)`；成功则 `editing=null`、`draft=''`、mentionPicker=null；失败保持编辑态。
  - `submit()`：若 `editing !== null` 则只走 `saveEdit()`，不发送新消息、不处理粘贴；编辑态下 `canSend` 只要求文本非空。
  - 切换 activeId（watch）时 `editing.value = null`（不把旧草稿写回新会话）；`onComposerKeydown` 的 Esc 优先取消编辑（stopPropagation），再处理引用条；打开引用 `startReply` 时若在编辑先 `cancelEdit()`（或禁止同时进入：打开引用自动退出编辑并恢复草稿）。
  - 编辑条 UI（紧贴引用条上方/同位置，复用 `reply-bar` 样式风格）：显示「正在编辑消息」+ 原消息预览（截断）+「保存」「取消」按钮；编辑时发送按钮文案改「保存」，图片/文件/语音/表情按钮禁用或隐藏（避免附件混入编辑）。
  - 消息操作条（桌面 hover 操作区与移动端长按菜单）在「回复」附近增加 `v-if="isEditableMessage(message)"` 的「编辑」按钮/菜单项调用 `startEdit(message)`；已编辑标签：消息时间旁渲染 `<span v-if="editedLabel(message.editedAt, message.revokedAt) !== null" class="msg__edited">已编辑</span>`（已撤回不显示）。
- ChatView 未读交互：
  - 消息区顶部（公告条下方）显示未读条：当 `chat.unreadMode === 'firstUnread'` 显示「还有 {{ chat.unreadRemaining }} 条未读」+「回到最新」（调用 `chat.returnToLatest()`）；当 `chat.unreadMode === 'latestSkipped'` 显示「还有 {{ chat.unreadRemaining }} 条未读」+「回到未读起点」（`chat.returnToFirstUnread()`）+「回到最新」（可省，已处于最新）。
  - 首条未读模式下，若已加载最大 seq 小于会话 lastSeq，在消息列表底部显示「加载后续未读」按钮调用 `chat.loadNewerUnread()`。
  - 打开会话后若进入 `firstUnread` 模式，滚动到「以下是新消息」分隔线（复用现有 divider 定位逻辑；分隔线不存在时滚到顶部/第一条未读）；`unreadMode`/`activeId` 改变时重置 `announcementExpanded` 等。
  - 确保现有 divider 计算使用 `conversation.lastReadSeq`，在 frontier 未推进时不会错误消失。
- MessageSearch.vue：
  - 从 ChatView 以 `ref` 引用（`defineExpose({ focus })` 暴露聚焦输入框）；新增 props 可选 `conversationId?: string | null`（也可内部读 `useChatStore().activeId` 与 activeConversation 类型）。
  - 状态：`scope: 'all' | 'current'`（默认 all；当前无 active 会话或非群/单聊仍可选当前会话）、`senderId: string`、`senderQuery: string`（全局范围下输入姓名/工号搜索联系人：防抖 300ms 调 `GET /api/users?q=&limit=10`，展示下拉结果可选，选中显示 chip 可清除；当前群范围下改为从 `chat.groupMembers[conversationId]` 加载成员后下拉选择，单聊当前范围隐藏发送者过滤）、`range: 'all' | 'today' | '7d' | '30d'`、`hits`、`nextCursor: string | null`、`loadingMore`、历史 `history: string[]`。
  - 搜索请求改走 `buildSearchQuery({ q, limit: SEARCH_RESULT_LIMIT, scope, conversationId, senderId, range, cursor, now: Date.now() })`；`run(raw, { append })`：新搜索重置 hits/cursor；`loadMore()` 用 `nextCursor` 追加；响应 `{ results, nextCursor }`。
  - 搜索历史：挂载时 `parseSearchHistory(localStorage.getItem(SEARCH_HISTORY_KEY))`；输入聚焦且 `query.trim()===''` 时展示历史列表（点击回填并触发搜索；提供「清空」按钮移除 localStorage 键并清空列表）；每次首次页成功搜索后 `pushSearchHistory` 并写回 localStorage（try/catch 忽略存储不可用）。
  - 筛选 UI：范围切换按钮组（全部会话 / 当前会话）；时间快捷 chips（不限/今天/近 7 天/近 30 天）；发送者选择（见上）；当前生效条件 chips 可单独清除或「清除全部」；结果底部「加载更多」按钮（`nextCursor !== null`）。
  - 历史/筛选变化会触发新一轮搜索（按当前 query 是否 ready）；键盘 Esc 关闭保留；结果列表支持键盘导航：输入框 `ArrowDown`/`ArrowUp` 移动高亮项（`activeIndex`，循环/夹紧），`Enter` 打开当前高亮结果（高亮行加 `is-active` 样式并保持可见），切换结果/查询时重置 `activeIndex` 为 -1。
- ChatView 全局快捷键：`onMounted` 注册 `keydown` 监听、`onBeforeUnmount` 移除：当 `(event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k'` 且事件 target 不是 input/textarea/select/`isContentEditable`（避免输入框内误触）时 `preventDefault()`：若搜索未打开则 `searchOpen.value = true` 并在 `nextTick` 聚焦，否则调用 `searchRef.focus()`。已有搜索打开时点击会话列表放大镜逻辑不变。

- [ ] **Step 1: 实现 ChatView 编辑态与未读条**

按上面接好 store 方法（Task 4 已导出）、操作条/长按菜单、已编辑标签、未读条与快捷键；保持现有选择模式/转发/导出/表情/引用功能不回归。

- [ ] **Step 2: 实现 MessageSearch 筛选/历史/分页/联系人过滤**

替换固定 query 请求为 `buildSearchQuery`；接入历史与筛选控件；注意请求世代号 `requestSeq` 继续用于丢弃迟到响应，`loadMore` 也必须校验世代号。

- [ ] **Step 3: 测试与构建验证**

Run: `pnpm --filter @im/web test`
Expected: 全部通过（含新增 messageEdit/unreadWindow/search 测试）
Run: `$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`
Expected: `vue-tsc --noEmit && vite build` 通过
人工核对（本地起 server+web 或代码走查）：
- 自己 5 分钟内文本消息出现「编辑」，保存后显示「已编辑」，对方通过 WS 即时更新；切会话/取消编辑草稿行为正确。
- `unread=35` 的会话打开从第一条未读开始，只标已读一页；点「回到最新」后未读条仍显示剩余数；发送一条消息后未读清空。
- 搜索可按当前会话/发送者/时间筛选、加载更多、刷新页面仍保留最近 10 条历史，`Ctrl/Cmd+K` 在聊天区聚焦搜索、在输入框内不抢键。

---

## 自检记录（写计划时填写）

- Spec 覆盖：§2.1 消息编辑（Task 1/2/4/5）、§2.2 搜索升级（Task 1/2/3/5）、§2.3 未读体验（Task 1/2/3/4/5）均有任务；发送消息例外写入 Task 4 store 规则。
- 类型一致性：`MessageRow.editedAt`、`MessageRepo.edit/listAfter`、`MessageSearchInput` 新字段在 types/prisma/fake/service 一致；`onMessageUpdated` 在 ChatRouteHooks 与 app.ts 一致；web `canEditMessage`/`initialUnreadPlan`/`advanceFrontier`/`buildSearchQuery` 在 lib、store、组件引用一致。
- Review Focus 对应测试：编辑并发/状态由 Task 1 条件更新 + Task 2 顺序测试；摘要/搜索由 Task 1/2/4；未读 frontier 由 Task 3 纯函数 + Task 4 行为；搜索组合与游标由 Task 1/2/3；编辑与引用/草稿互斥由 Task 5 实现与人工核对。
