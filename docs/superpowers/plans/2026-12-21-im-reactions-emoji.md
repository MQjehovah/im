# IM 消息表情回应 + 表情 Emoji Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 消息支持 Emoji Reaction（添加/取消、聚合计数、实时同步，桌面悬停与移动长按均可操作）；输入框支持分类 Emoji 选择器与最近使用。

**Architecture:** 新增 `MessageReaction` 表与 `ReactionRepo`（Prisma + fake 同契约）；业务服务校验消息可见性/撤回/Emoji 格式与数量上限；`POST /api/messages/:messageId/reactions` 返回最新聚合，经 `ChatRouteHooks.onMessageReactions` 向会话成员广播 `message_reactions`；消息列表附带 `reactions`。Web 端内置静态 Emoji 清单与 `EmojiPicker.vue`，store 管理 `toggleReaction` 与 WS 更新，ChatView 渲染聚合行、悬停/长按入口与输入框选择器。

**Tech Stack:** Fastify + TypeScript + Prisma/PostgreSQL + Vue 3 + Pinia；Node 内置测试运行器 + Vitest。

**Spec:** `im/docs/superpowers/specs/2026-12-21-im-functional-upgrade-design.md` 第 7 节

## Global Constraints

- `im/` 不是 Git 仓库，**不执行 `git commit`**；每个任务以测试/类型检查通过为完成标准。
- Emoji 校验：字符串去首尾空白后非空；不含空白/控制字符；`Array.from(emoji).length <= 16`；UTF-8 字节数 ≤64；单条消息不同 emoji 种类 ≤20、总回应数 ≤200；同一用户对同一消息同一 emoji 唯一（add/remove 幂等）。
- 权限：非成员/消息不存在统一 404「消息不存在」；已撤回消息：add/remove 返回 400「已撤回的消息不能添加表情回应」；列表接口对已撤回消息返回 `reactions: []`。
- 不引入第三方 emoji 依赖；静态 Unicode 清单覆盖 4 类、每类 ≥24 个、快捷回应 6 个；`AppIcon` 已有 `smile` 可直接用。
- UI 企业风 token；Reaction 胶囊紧凑可换行、自己的回应使用 accent 高亮；选择器桌面浮层/移动底部面板或全屏 sheet，点击外部/Esc 关闭；触控目标 ≥36px（尽量 44px）。
- 命令（在 `E:\workspace_ai` 下）：
  - 服务端定向测试：`pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/<file>.test.ts`
  - 服务端全量/类型：`pnpm --filter @im/server test`、`pnpm --filter @im/server typecheck`
  - 前端测试/构建：`pnpm --filter @im/web test`、`$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`

## Review Focus

- **脏数据/历史消息**：消息列表里 `reactions` 缺失或非法形状（非数组、缺 userIds、重复 emoji）时前端 `normalizeMessage` 回退 `[]`，不白屏/不崩；旧客户端不带 reactions 仍正常渲染。
- **撤回瞬间竞态**：消息被撤回后，前端迟到的 `message_reactions` WS 事件或 response 不能把回应显示在撤回占位消息上（渲染层对 `revokedAt !== null` 强制不渲染；服务端 add 拒绝）。
- **Emoji 代理对/多码点/空白/超长**：`👍🏽`、`👨‍👩‍👧‍👦`、`1️⃣` 通过；`''`、`' '`、`'a b'`、换行、>16 码点、>64 字节拒绝；插入输入框时 UTF-16 下标不劈开 emoji。
- **重复点击/多人同 emoji**：同一用户快速连点 add/remove 幂等且不会产生重复行；多人对同一 emoji 聚合计数与 userIds 正确；同一用户可对一条消息回应多个不同 emoji。
- **非成员与不存在消息**：POST 返回 404 且不泄露存在性；WS 广播只发给会话成员（publishToMembers），非成员收不到；限流触发返回 429 且不写库。

---

### Task 1: `MessageReaction` 数据模型、迁移与 ReactionRepo

**Files:**
- Modify: `im/apps/server/prisma/schema.prisma`（新增 `MessageReaction`，`Message` 加 `reactions MessageReaction[]`）
- Create: `im/apps/server/prisma/migrations/20261221100300_message_reactions/migration.sql`
- Modify: `im/apps/server/src/repos/types.ts`
- Modify: `im/apps/server/src/repos/prisma.ts`
- Modify: `im/apps/server/test/fakes.ts`
- Test: `im/apps/server/test/chat-reactions.test.ts`（本任务先写仓储测试）

**Interfaces:**
```ts
export interface ReactionSummary { emoji: string; userIds: string[] }
export interface ReactionRepo {
  add(input: { messageId: string; userId: string; emoji: string }): Promise<void>
  remove(input: { messageId: string; userId: string; emoji: string }): Promise<void>
  listByMessageIds(messageIds: string[]): Promise<Map<string, ReactionSummary[]>>
}
```
`Repos` 增加 `reactions: ReactionRepo`；`MessageWithAttachment`（`src/chat/messages.ts`）增加 `reactions?: ReactionSummary[]`。

- [ ] **Step 1: 写失败测试（仓储语义）**

在 `chat-reactions.test.ts` 用 `createFakeRepos()` / fake：
- `add` 两次同 (messageId,userId,emoji) 幂等（只保留一条）；`remove` 不存在时静默成功。
- 多人多 emoji：`listByMessageIds([m.id])` 返回 `[{emoji:'👍', userIds:[u1,u2]}, {emoji:'🎉', userIds:[u1]}]` 形式；空 ids 返回空 Map；不存在的 message 不出现在 Map。
- 排序稳定：聚合组按最早回应时间升序、组内 userIds 按最早回应时间升序（同时间按 userId 升序）；fake 与 Prisma 实现同口径。
- `MessageReaction` 唯一约束在 fake 也体现；删除消息（如测试删除）不影响其他消息反应。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/chat-reactions.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 schema、迁移与仓储**

- `schema.prisma`：`Message` 增加 `reactions MessageReaction[]`；新增模型（注意 `emoji` 用 `String`，`createdAt` 默认 now，唯一 `@@unique([messageId, userId, emoji])`，索引 `@@index([messageId])`，`message` 关系 `onDelete: Cascade`）。
- 迁移 SQL：
  ```sql
  CREATE TABLE "MessageReaction" (
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "emoji" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MessageReaction_pkey" PRIMARY KEY ("id")
  );
  CREATE UNIQUE INDEX "MessageReaction_messageId_userId_emoji_key" ON "MessageReaction"("messageId","userId","emoji");
  CREATE INDEX "MessageReaction_messageId_idx" ON "MessageReaction"("messageId");
  ALTER TABLE "MessageReaction" ADD CONSTRAINT "MessageReaction_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  ```
- `prisma.ts` 的 `reactions`：
  - `add`: `prisma.messageReaction.create({ data: { messageId, userId, emoji } })`，捕获 Prisma `P2002` 视为成功（或 `upsert` 按复合唯一键；选择 `create` + catch P2002，避免覆盖 createdAt）。
  - `remove`: `deleteMany({ where: { messageId, userId, emoji } })`。
  - `listByMessageIds`: 空数组返回空 Map；一次 `findMany({ where:{messageId:{in: ids}}, orderBy:[{createdAt:'asc'},{id:'asc'}] })` 分组为 `Map<messageId, ReactionSummary[]>`，按首次出现顺序分组，组内 userIds 按记录顺序去重。为 20 种上限不是 DB 约束，由业务层查当前列表判断（见 Task 2）。
- `fakes.ts`：新增 `reactionRows` 数组/Map，实现 add/remove/listByMessageIds，模拟唯一性与排序（记录自增 sequence/createdAt）；返回 `reactions`。

- [ ] **Step 4: 运行定向测试与类型检查**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/chat-reactions.test.ts`
Expected: PASS
Run: `pnpm --filter @im/server typecheck`
Expected: PASS

---

### Task 2: Reaction 业务服务、路由、消息列表附带与 WS 事件

**Files:**
- Create: `im/apps/server/src/chat/reactions.ts`
- Modify: `im/apps/server/src/chat/routes.ts`
- Modify: `im/apps/server/src/chat/messages.ts`
- Modify: `im/apps/server/src/app.ts`
- Test: `im/apps/server/test/chat-reactions.test.ts`（追加 HTTP/WS/消息列表测试）

**Interfaces:**
- `reactions.ts` 常量/函数：
  - `MAX_REACTION_EMOJI_CODE_POINTS = 16`、`MAX_REACTION_EMOJI_BYTES = 64`、`MAX_REACTION_KINDS = 20`、`MAX_REACTION_TOTAL = 200`、`REACTION_RATE_LIMIT = { limit: 60, windowMs: 10_000 }`
  - `normalizeReactionEmoji(raw: unknown): string`：校验失败抛 `ChatError`（400，中文文案：空→「表情不能为空」；格式/空白/控制字符→「表情格式不正确」；超长→「表情过长」）。
  - `toggleMessageReaction(repos: Repos, input: { messageId: string; userId: string; emoji: unknown; op: 'add' | 'remove' }): Promise<{ conversationId: string; messageId: string; reactions: ReactionSummary[] }>`
    1. 读取 message；`null` → 404「消息不存在」；
    2. `repos.conversations.isMember(message.conversationId, userId)` 为 false → 404「消息不存在」；
    3. `message.revokedAt !== null` → 400「已撤回的消息不能添加表情回应」；
    4. `emoji = normalizeReactionEmoji(input.emoji)`；`op` 校验（非 add/remove 抛 400）；
    5. `op === 'add'`：先取 `listByMessageIds([messageId])` 当前聚合并校验上限：若该 emoji 不在当前组且组数 >=20 → 400「表情回应过多」；若总回应数 >=200 → 400「表情回应过多」；调用 `repos.reactions.add`；`op === 'remove'` 调用 `repos.reactions.remove`；
    6. 重新 `listByMessageIds([messageId])`，返回该消息的 `reactions`（无则 `[]`）。
- `ChatRouteHooks` 新增：
  `onMessageReactions?: (conversationId: string, messageId: string, reactions: ReactionSummary[]) => void | Promise<void>`
- 新路由 `POST /api/messages/:messageId/reactions`（放在 `registerChatRoutes` 内）：
  - `preHandler: [auth, limitReaction]`；`limitReaction` 在 `deps.rateLimit` 存在时调用 `deps.rateLimit({ key: 'reaction:'+user.id, ...REACTION_RATE_LIMIT })`，超限复用 `sendRateLimited`。
  - body zod：`{ emoji: z.string(), op: z.enum(['add','remove']) }`；畸形 400「请求体有误：emoji 必须是字符串，op 必须是 add 或 remove」；`messageId` 空 → 404「消息不存在」。
  - 调用 `toggleMessageReaction`；成功后调用 `deps.onMessageReactions?.(conversationId, messageId, reactions)`（失败只 `request.log.warn`，不影响响应）；返回 `{ messageId, conversationId, reactions }`。
- `messages.ts` 的 `listMessages`：在现有附件/发送者批量查询旁增加 `const reactions = await deps.reactions.listByMessageIds(rows.map(r => r.id))`（`ChatDeps` 应包含 Repos，已有？`ChatDeps` 类型需包含 reactions；确认 `ChatDeps` 使用 `Pick<Repos,...>` 或完整 `Repos`，相应扩展）；非撤回分支返回 `{ ...row, attachment, sender, reactions: reactions.get(row.id) ?? [] }`；撤回分支返回 `{ ...row, content:{text:''}, sender, reactions: [] }`；`sendMessage` 返回的新消息可加 `reactions: []`（可选但前端 normalize 默认）。`getMessage`（撤回/实际发送返回）如构造 MessageWithAttachment 也加 `reactions: []`（可选）。
- `app.ts` 的 `createBusChatHooks` 增加：
  `onMessageReactions: (conversationId, messageId, reactions) => publish(conversationId, { type: 'message_reactions', conversationId, messageId, reactions })`。

- [ ] **Step 1: 写失败测试（服务/路由/消息列表/WS）**

在 `chat-reactions.test.ts` 建立与 `calls-routes`/`attachments-routes` 类似的 harness（`buildApp` + `createFakeRepos` + `createBusStub`；如 `chat-routes.test.ts` 已有类似 helper 可复用）。覆盖：
- `normalizeReactionEmoji`：接受 `👍`、`👍🏽`、`👨‍👩‍👧‍👦`、`1️⃣`、`❤️`；拒绝 `''`、`'  '`、`'a b'`、`'a\nb'`、超过 16 码点字符串、超过 64 字节字符串；错误为 `ChatError` 400 中文。
- 路由：A/B 在群聊中对消息 m 回应：
  - A add 👍 → 200 `{ messageId, conversationId, reactions:[{emoji:'👍',userIds:[A]}] }`，bus 捕获发给成员的 `{ type:'message_reactions', conversationId, messageId, reactions }`。
  - B add 👍 → `userIds:[A,B]`；A add 🎉 → 两个聚合组；A remove 👍 → 只剩 B；A remove 不存在/重复 remove 幂等 200；A add 同 emoji 重复 add 幂等（userIds 不重复）。
  - 非成员 C 对 m 操作 → 404 `{ error: '消息不存在' }` 且 bus 无事件；不存在的 messageId → 404。
  - 撤回消息：先撤回 m（或直接改 fake revokedAt），add → 400「已撤回的消息不能添加表情回应」；`GET /api/conversations/:id/messages` 中该消息 `reactions: []`。
  - 上限：构造 20 种 emoji 后 add 第 21 种 → 400「表情回应过多」；构造总回应数达到 200 后 add → 400（可用直接向 fake 塞入 200 条或循环 20 种 × 10 用户；注意测试速度，直接操作 fake 数据可接受，优先尝试复用 repo 20 种×多人）。
  - 消息列表返回 reactions：A/B 回应后 `GET /api/conversations/:id/messages` 中该消息带 `reactions` 聚合（空消息 `reactions: []`，撤回消息 `reactions: []`）。
  - 限流：注入 rateLimit 时第 61 次（同一用户 10 秒内）返回 429 且不写库（参考 `ratelimit.test.ts` 构造）；未注入不限流。
  - 现有消息列表/撤回测试如因新增 `reactions: []` 字段而断言严格相等，更新为包含空数组或使用部分断言（明确列出需检查的文件：`chat-messages` 相关测试、`chat-routes.test.ts`、`message-recall.test.ts` 等）。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/chat-reactions.test.ts`
Expected: FAIL（路由不存在/字段缺失）。

- [ ] **Step 3: 实现服务、路由、hooks 与消息列表**

按 Interfaces 实现。注意 `ChatDeps` 定义在 `chat/conversations.ts`：确认类型包含 `reactions`（若为 `Pick<Repos, ...>` 需加入 `'reactions'`）；所有 `ChatDeps` 构造处（`messages.ts`/测试）随类型检查修正。`app.ts` 的 `chatHooks` 若使用 `opts.chatHooks` 注入则测试 harness 可捕获事件（`createBusChatHooks` 连接 bus；测试直接用 bus stub 即可）。
- 广播只走 `publishToMembers`（`createBusChatHooks` 的 `publish` 已按成员发送），不单独发给非成员。

- [ ] **Step 4: 运行定向测试、相关回归与类型检查**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/chat-reactions.test.ts test/chat-routes.test.ts test/message-recall.test.ts`
Expected: PASS
Run: `pnpm --filter @im/server typecheck`
Expected: PASS

---

### Task 3: Web Emoji 工具库与 `EmojiPicker.vue`

**Files:**
- Create: `im/apps/web/src/lib/emoji.ts`
- Create: `im/apps/web/src/lib/emoji.test.ts`
- Create: `im/apps/web/src/components/EmojiPicker.vue`

**Interfaces:**
```ts
export interface EmojiItem { emoji: string; label: string }
export interface EmojiCategory { id: string; label: string; items: EmojiItem[] }
export const EMOJI_QUICK_REACTIONS: readonly string[] // ['👍','❤️','😂','😮','😢','🙏']
export const EMOJI_CATEGORIES: readonly EmojiCategory[] // 至少 4 类：常用/表情/手势/符号，每类 ≥24 项
export const RECENT_EMOJI_STORAGE_KEY = 'im:recent-emojis'
export const MAX_RECENT_EMOJIS = 16
export function insertEmojiAtSelection(text: string, emoji: string, selectionStart: number, selectionEnd: number): { text: string; caret: number }
export function readRecentEmojis(storage?: Pick<Storage,'getItem'> | null): string[]
export function rememberEmoji(emoji: string, storage?: Pick<Storage,'getItem'|'setItem'> | null): string[]
export function filterEmoji(query: string, categoryId?: string): EmojiItem[] // 按中文 label 或 emoji 包含过滤；空查询返回对应分类或全部
```
- `insertEmojiAtSelection`：用 UTF-16 下标 clamp 到 `[0, text.length]`，`start > end` 交换；返回 `text.slice(0,start)+emoji+text.slice(end)` 与 `caret = start + emoji.length`（`emoji.length` 为 UTF-16 长度）。
- `readRecentEmojis`：localStorage 不可用/JSON 损坏/非数组时返回 `[]`；过滤非字符串/空串/重复，最多 16 个。`rememberEmoji`：把 emoji 置顶去重、截断 16、写回；写失败吞掉并返回新列表。
- `EmojiPicker.vue`：
  - Props `{ title?: string }`（默认「表情」），emits `select(emoji: string)`、`close(): void`。
  - 内部状态 `activeCategory`（初始 'recent' 或第一个分类；如无最近则 '常用'? 分类含「常用」可直接默认第一类；最近使用有记录时在顶部显示「最近使用」行）、`query` 可选（可做简单搜索输入，非必需；若实现放在顶部 input，按 `filterEmoji` 过滤）。
  - 结构：面板 `role="dialog"`/`aria-label`，header 标题+关闭按钮（`aria-label="关闭表情选择"`），分类 tabs（button，`aria-pressed`/active class），网格 `button.emoji-btn`（`:aria-label="item.label" :title="item.label"`），移动端宽高不超过视口且内部滚动；`@click.stop` 防止父级关闭；`onMounted` 注册 document `pointerdown` 外部关闭 + `keydown` Escape 关闭，`onBeforeUnmount` 移除。
  - 点击 emoji 时调用 `rememberEmoji(emoji)` 并 `emit('select', emoji)`（由父级决定是否关闭）。
  - 样式使用 `style.css` token（`--im-bg-surface`、border、radius、shadow、accent-soft 等）；网格列 `repeat(8, 1fr)` 桌面、移动端 7-8 列且按钮 ≥36px；不做花哨装饰。

- [ ] **Step 1: 写 `emoji.test.ts` 失败测试**

覆盖：
- `EMOJI_QUICK_REACTIONS` 长度 6 且包含 `'👍'`；`EMOJI_CATEGORIES` 至少 4 类且每类 `items.length >= 24`，所有项非空 emoji/label；分类 id 唯一。
- `insertEmojiAtSelection('hello world','😀',5,5)` → `{text:'hello😀 world', caret:7}`（emoji 代理对 length 2）；替换选区 `('abc','👍',1,2)` → `{text:'a👍c', caret:3}`；越界 start/end clamp、start>end 交换不抛错。
- `readRecentEmojis` 空/损坏 JSON/非数组返回 []; 去重截断 16；`rememberEmoji` 置顶并去重、只保留最近 16。
- `filterEmoji('笑')` 返回含「笑」label 的项；`filterEmoji('', categoryId)` 返回该分类 items。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/web exec vitest run src/lib/emoji.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `emoji.ts` 与 `EmojiPicker.vue`**

按 Interfaces 实现；Emoji 清单可用常见 Unicode 字符（如 😀😃😄😁😆😅😂🤣😊😇🙂🙃😉😌😍🥰😘😗😙😚😋😛😝😜🤪🤨🧐🤓😎🥳😏😒😞😔😟😕🙁☹️😣😖😫😩🥺😢😭😤😠😡🤬🤯😳🥵🥶😱😨😰😥😓🤗🤔🤭🤫🤥😶😐😑😬🙄😯😦😧😮😲🥱😴🤤😪😵🤐🥴🤢🤮🤧😷🤒🤕 等；手势如 👍👎👌✌️🤞🤟🤘🤙👈👉👆👇☝️👋🤚🖐️✋🖖👏🙌🤲🤝🙏✍️💪🦾🖕等；符号如 ✅❌❗❓‼️⁉️💯🔥✨⭐🌟💡📌📍🔔📢🎉🎊❤️🧡💛💚💙💜🖤🤍🤎💔💕💞💓💗💖💘💝等）。不要硬编码超出必要；确保合法 UTF-8/JS 字符串。

- [ ] **Step 4: 运行前端单测与类型检查**

Run: `pnpm --filter @im/web exec vitest run src/lib/emoji.test.ts`
Expected: PASS
Run: `pnpm --filter @im/web typecheck`
Expected: PASS

---

### Task 4: 前端 Reaction 类型、store、ChatView 交互与输入框 Emoji

**Files:**
- Modify: `im/apps/web/src/lib/messageGroup.ts`（`Message` 类型增加 `reactions?: MessageReaction[]`，导出 `MessageReaction`）
- Modify: `im/apps/web/src/stores/chat.ts`（`normalizeMessage`、`toggleReaction`、WS `message_reactions`、`isSelf` 等）
- Modify: `im/apps/web/src/views/ChatView.vue`
- Test: `im/apps/web/src/lib/messageGroup.test.ts` 或新增 `im/apps/web/src/stores/` 纯函数测试（如抽取 `reaction.ts` helper + test）；构建验证

**Interfaces:**
- `lib/messageGroup.ts`:
  ```ts
  export interface MessageReaction { emoji: string; userIds: string[] }
  // Message 增加: reactions?: MessageReaction[]
  ```
- `stores/chat.ts`：
  - `normalizeMessage` 补齐 `reactions`：仅保留 `emoji` 为非空字符串且 `userIds` 为字符串数组的项；缺失/非法回退 `[]`。
  - `async function toggleReaction(messageId: string, emoji: string): Promise<void>`：找到消息（当前 activeId 的 `messagesByConversation` 中按 id 找；找不到直接 return）；判断 `mine = msg.reactions?.find(r => r.emoji === emoji)?.userIds.includes(currentUserId()) ?? false`；`op = mine ? 'remove' : 'add'`；`api.post<{ messageId; conversationId; reactions: MessageReaction[] }>('/api/messages/'+encodeURIComponent(messageId)+'/reactions', { emoji, op })`；成功后把返回的 reactions 写回对应消息（注意响应 conversationId 可能不是 activeId，如果 message 位于缓存中对应会话）；失败 `handleError(err, '表情回应失败，请重试')` 并抛出/吞掉（UI 不崩）。可选防重复点击（`pendingReactionKeys = new Set<string>()` 存 `${messageId}:${emoji}`；导出或内部用于禁用状态；如实现需导出 `isReactionPending`）。
  - WS `RawRealtimeEvent` 增加 `reactions?: MessageReaction[]`；`handleRealtimePayload` 处理 `event.type === 'message_reactions'` 且 `typeof conversationId === 'string' && typeof messageId === 'string' && Array.isArray(reactions)`：在 `messagesByConversation[conversationId]` 找到 message 并写回 `reactions`（同时若 `activeId` 对应；不触发未读/排序）；忽略脏数据。
  - Exports：`toggleReaction`、`isReactionPending`（若有）。
- `ChatView.vue`：
  - **输入框 Emoji 选择器**：
    - 新增 `const emojiPicker = ref<null | 'composer' | { messageId: string; x: number; y: number }>(null)`（或拆分 `composerEmojiOpen`、`reactionPicker`）。
    - composer 区域：在 `composer__actions` 或输入区上方增加 Emoji 图标按钮（`<button type="button" class="im-icon-btn" title="插入表情" aria-label="插入表情" @click="openComposerEmoji">` + `<AppIcon name="smile" :size="18" />`）；位置符合现有布局（比如在输入区左下/工具栏，与语音/文件按钮并列；查现有模板 `composer` 区域，不要破坏移动端底部输入区）。
    - 打开前保存 textarea 当前选区 `composerSelection = { start, end }`；渲染 `<EmojiPicker v-if="composerEmojiOpen" title="插入表情" @select="insertComposerEmoji" @close="closeEmojiPicker" />`（定位在 composer 上方，桌面 absolute 卡片；移动端底部/全屏样式；需要父容器 `position: relative`）。
    - `insertComposerEmoji(emoji)`：用 `insertEmojiAtSelection(draft, emoji, selection.start, selection.end)` 更新 `draft`/绑定值（`composer` ref 名以实际为准；确保触发草稿输入同步 `onDraftInput` 或等价持久化）并在 `nextTick` 将 textarea `setSelectionRange(result.caret, result.caret)` + focus；关闭选择器（或可选择保持打开；按设计点击即插入并关闭，若连续插入体验差也可保留打开但需不丢选区——实现选择：**点击插入后保持选择器打开但更新 selection 到 caret 后**? 设计文档说「建议点击后关闭」；为简洁按关闭实现）。
    - 如果打开选择器导致 textarea blur，使用保存的选区；不插入时 Esc/外部点击关闭并恢复/不改变文本。
  - **消息 Reaction 渲染**：
    - 在每条消息气泡区域（`msg-bubble` / 气泡外适合位置；参考现有已读回执/msg-actions 结构）添加聚合行：仅 `item.message.revokedAt == null && (item.message.reactions?.length ?? 0) > 0`：
      ```vue
      <div class="msg-reactions">
        <button v-for="reaction in item.message.reactions" :key="reaction.emoji" type="button" class="msg-reaction" :class="{ 'is-mine': reaction.userIds.includes(selfId) }" :title="reactionTitle(reaction)" :aria-label="..." :aria-pressed="reaction.userIds.includes(selfId)" @click="reactTo(item.message, reaction.emoji)">
          <span class="msg-reaction__emoji">{{ reaction.emoji }}</span>
          <span class="msg-reaction__count im-num">{{ reaction.userIds.length }}</span>
        </button>
      </div>
      ```
      `selfId` 从 store/session 取（`currentUserId` 或 `useSessionStore().user?.id`，按现有 ChatView 可用变量）；`reactionTitle` 可用成员姓名（chat.groupMembers[activeId] 查 userIds 名字，单聊 fallback userIds 数量）或简单「emoji N 人」；不暴露未知；找不到名字用 `N 人`。
    - 悬停操作条 `.msg-actions`（现有 msgs v-if 条件在发送成功/非多选时显示）增加按钮：`title="添加表情回应" aria-label="添加表情回应"` 图标 `smile`；点击 `openReactionPicker(item.message, $event)`（点击位置/按钮 rect 定位浮层；放在 `msg-actions` 末位）；仅未撤回且已 sent 的消息显示（现有 v-if 已过滤 revoked? `.msg-actions` 在 `item.message.revokedAt == null`? 查现有模板；确保撤回消息不显示回应入口）。
    - Reaction 选择浮层（`reactionPicker`）：小型浮层含快捷表情行（6 个 `EMOJI_QUICK_REACTIONS` 按钮，已回应用 accent 高亮）+「更多表情」按钮切换显示完整 `<EmojiPicker>`（或直接一个 `EmojiPicker` 含快捷行；选一个最简单的结构：使用 `EmojiPicker` 面板，内部顶部显示快捷回应行，`EmojiPicker` props 可加 `quick?: boolean` 默认 true? 为复用简单，可在 `EmojiPicker.vue` 增加可选 prop `showQuick?: boolean`（默认 true）并 emit `select`；在 ChatView 的 reaction 浮层中渲染 `<EmojiPicker title="表情回应" @select="chooseReaction" @close="closeReactionPicker" />`；点击 emoji 调 `chat.toggleReaction(messageId, emoji)` 并关闭浮层。为了快捷回应仍可见，`EmojiPicker` 内顶部固定显示 `EMOJI_QUICK_REACTIONS` 行即可。这同时服务输入框；输入框也显示快捷行没问题。简化：`EmojiPicker` 总是显示快捷回应行 + 最近 + 分类；无需额外 prop。）
    - 长按菜单（移动端 `msg-menu`/long-press sheet 现有模板接近 line 2450）：在菜单内增加快捷表情行（使用 `EMOJI_QUICK_REACTIONS`，按钮 `@click.stop="reactFromMenu(emoji)"`），点击调用 `chat.toggleReaction(message.id, emoji)` 并关闭菜单；可能需 `menu` 状态结构支持；该行位于「回复/转发/收藏/复制/撤回」按钮上方。如果已有 bottom sheet 结构，用 `v-if="message.revokedAt == null"` 包裹。
  - **Escape/层级**：在现有 `onLightboxKeydown`/全局 Esc 处理中，若选择器打开优先关闭选择器；点击外部关闭由 `EmojiPicker` 自带监听处理。关闭/切换会话时重置选择器状态（`watch(() => chat.activeId, ...)` 或 `closeOverlays` 统一）。
  - **样式**：
    - `.msg-reactions`：`display:flex; flex-wrap:wrap; gap:4px; margin-top:4px;` 与消息对齐（自己消息靠右/对方靠左；放在气泡下方对应容器内，按现有 DOM 结构 flex 对齐）。
    - `.msg-reaction`：`display:inline-flex; align-items:center; gap:3px; padding:1px 7px; border:1px solid var(--im-border); border-radius:999px; background:var(--im-bg-surface); color:var(--im-text-secondary); font-size:12px; line-height:20px; cursor:pointer;` hover 边框/背景；`.is-mine { border-color: var(--im-accent-border); background: var(--im-accent-soft); color: var(--im-accent); }`；`focus-visible` 可见焦点；移动端按钮 min-height 28? 触控目标在长按菜单中 ≥36。
    - 选择器浮层定位：`.composer` 容器 `position: relative`；`.emoji-popover` 绝对定位 bottom 100%/left 0（桌面），移动端可用 fixed 底部 sheet（媒体查询）；确保不遮挡输入框。
- 测试：在 `lib/emoji.test.ts` 已覆盖工具；可新增 `lib/reaction.test.ts` 或 `messageGroup.test.ts` 测试 normalize 逻辑（若 normalizeMessage 在 store 内部不可直接导入，可抽纯函数 `normalizeReactions(raw: unknown): MessageReaction[]` 到 `lib/reaction.ts` 并测试：过滤非法/补齐空数组；store 调用它）。计划指定：新增 `lib/reaction.ts` 导出 `normalizeReactions`、`toggleReactionOp(reactions, emoji, selfId): 'add'|'remove'`、`isMyReaction(reactions, emoji, selfId)` 并单测；store/ChatView 使用这些纯函数。

- [ ] **Step 1: 写失败测试**

新增 `im/apps/web/src/lib/reaction.ts` + `reaction.test.ts`（或直接放 `lib/emoji`? 单独更清晰）：
- `normalizeReactions(undefined)` → `[]`；`['bad', {emoji:'👍',userIds:['u1']}, {emoji:'',userIds:[]}, {emoji:'🎉',userIds:'bad'}]` → `[{emoji:'👍',userIds:['u1']}]`；userIds 中非字符串被过滤。
- `isMyReaction([{emoji:'👍',userIds:['u1','u2']}], '👍', 'u2') === true`；不存在/false。
- `toggleReactionOp` 返回 `remove`/`add`。
Run 确认 FAIL。

- [ ] **Step 2: 实现类型、纯函数、store 与 WS**

按 Interfaces 实现 `lib/reaction.ts`、`messageGroup.ts`、`stores/chat.ts`（normalizeMessage 使用 normalizeReactions；toggleReaction；WS 事件处理；导出）。
注意 `RawRealtimeEvent` 类型新增 `reactions?: MessageReaction[]`；`handleRealtimePayload` 中 `message_reactions` 事件要校验 `Array.isArray(event.reactions)` 并用 `normalizeReactions`。

- [ ] **Step 3: 实现 ChatView UI（composer picker + reactions 聚合 + 悬停/长按入口）**

按 Interfaces 实现；注意不要破坏现已模板中的 `openLightbox` / `recordViewer` / `msg-menu` 逻辑；将选择器状态整合进现有 `onLightboxKeydown` Esc 顺序（若选择器打开优先关闭）。
- 查找 `composer` 实际 ref/变量名（如 `draft`、`composerRef`/`textareaRef`）并与之对齐；插入后继续调用现有 `onDraftInput()` 使草稿保存/字数统计同步。
- 选择器组件 `EmojiPicker.vue` 点击外部监听用 capture 或 `pointerdown` 检查 `closest('.emoji-picker')` 并排除触发按钮（trigger button 可加 `data-emoji-trigger` 或检查 `event.target` 不在组件根内；点开按钮后立刻的 pointerdown 发生在打开前，不冲突；若点击同一触发按钮想 toggle，由父级处理或关闭即可）。

- [ ] **Step 4: 运行测试与构建验证**

Run: `pnpm --filter @im/web exec vitest run src/lib/emoji.test.ts src/lib/reaction.test.ts`
Expected: PASS
Run: `pnpm --filter @im/web test`
Expected: 全部通过
Run: `$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`
Expected: PASS
人工/联调验证：
- 桌面 hover 消息 → 点击表情按钮 → 选 emoji → 气泡下方出现 `emoji 1` 胶囊且高亮；另一账号实时看到计数变 2；点击胶囊取消/添加；刷新后保留。
- 移动端长按消息弹出面板顶部快捷表情，点击后关闭并更新；已撤回消息不显示回应行/入口。
- 输入框 Emoji 按钮 → 选择器分类/最近使用 → 点击表情插入到光标处（替换选中文本正确），草稿保存并刷新恢复；Esc/点击外部关闭；不出现横向溢出。

---

## 自检记录

- Spec 覆盖：7.1 目标（Task 3-4）、7.2 模型与校验（Task 1-2）、7.3 仓储与消息形状（Task 1-2）、7.4 HTTP/WS/限流（Task 2）、7.5 前端 Emoji/Reaction/移动端（Task 3-4）、7.6 测试（各 Task）均覆盖。
- 类型一致性：`ReactionSummary` ↔ `ReactionRepo` ↔ `toggleMessageReaction` 返回类型 ↔ 前端 `MessageReaction` 一致；`ChatRouteHooks.onMessageReactions` 与 app.ts/测试 hook 一致；`EmojiPicker` props/emits 与 ChatView 使用一致；`emoji.ts`/`reaction.ts` 函数名在测试与调用处一致。
- Review Focus 对应测试：脏数据 normalize（Task 4）、撤回竞态（Task 2 服务端 + Task 4 渲染条件）、Emoji 多码点/空白/超长（Task 2/3/4 测试）、幂等/多人/多 emoji（Task 1/2/4）、非成员 404/广播隔离/限流（Task 2）均有覆盖。
