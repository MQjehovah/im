# Phase 1-D：群公告增强（历史 / 定时 / 置顶 / 已读确认） Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 群公告支持多条历史、模板、定时发布、置顶切换、已读确认与已读统计；`Conversation.announcement` 继续保存当前置顶已发布公告正文兼容旧客户端，旧 `PATCH /announcement` 保留兼容。

**Architecture:** 新增 `GroupAnnouncement` 与 `GroupAnnouncementRead` 表并回填存量公告；仓储 `AnnouncementRepo` 承担条件发布与已读；业务层 `chat/announcementHistory.ts` 统一处理权限、置顶联动与 `Conversation.announcement` 同步；`app.ts` 用 30s 定时器 + 相关 GET 前 sweep 发布到期公告并广播；前端 GroupDialog 新增「公告」Tab（全员可看已发布历史并确认已读，管理员可管理/查看统计），ChatView 顶部公告条展示当前置顶公告与已读按钮。

**Tech Stack:** Fastify + TypeScript + Prisma/PostgreSQL + Vue 3 + Pinia + Element Plus；Node 内置测试运行器 + Vitest。

**Spec:** `im/docs/superpowers/specs/2026-12-21-im-phase1-experience-upgrade-design.md` §5

## Global Constraints

- 全部代码位于 `im/`；**`im/` 不是 Git 仓库，不执行 git commit**，任务以测试/类型检查通过为完成标准。
- 权限口径：未登录 401；非成员/会话不存在 404「会话不存在」；成员但非 owner/admin 写操作 403「只有群主或管理员可以管理群公告」；公告不存在或不属于该会话 404「公告不存在」。
- 公告内容 trim 后 1–2000 字（公告接口非空；旧 PATCH 空串表示清空置顶）；`publishAt` 使用 ISO 时间，缺失/≤now 立即发布，>now 为 `scheduled`。
- 存量回填（迁移内）：`Conversation.announcement` 非空（trim 后非空）回填为 `status='published'`、`pinned=true`、`authorId=COALESCE("ownerId",'')`、`publishedAt/createdAt/updatedAt=CURRENT_TIMESTAMP`，`id` 确定性唯一字符串。
- 编辑已发布公告正文：同一事务清空该公告全部已读回执；仅改 `publishAt`/`pinned` 不清。
- `Conversation.announcement` 始终等于「当前置顶的已发布公告正文」（多条 pinned 不允许：置顶一条时其它 published 公告 `pinned=false`）；`status='scheduled'` 的 `pinned=true` 只是发布后生效的意愿，不影响当前公告。
- 旧 `PATCH /api/conversations/:id/announcement`：空内容只把当前 pinned published 置 `pinned=false`（保留历史/已读）并把 `Conversation.announcement=null`；非空内容更新当前 pinned published（有正文变化时清空已读回执），无当前 pinned 则新建立即发布 pinned 公告。
- 注释、日志、UI 文案用中文；标识符与 docstring 用英文；服务端 strict TS；Prisma 与 `apps/server/test/fakes.ts` 同契约。
- 无新增环境变量；迁移时间戳晚于 `20261221100300`。
- 运行命令（在 `E:\workspace_ai` 下）：
  - Schema 变更后：`pnpm --filter @im/server exec prisma generate`
  - 服务端定向：`pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/<file>.test.ts`
  - 服务端全量：`pnpm --filter @im/server test`；类型检查：`pnpm --filter @im/server typecheck`
  - 前端测试：`pnpm --filter @im/web test`；构建：`$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`

## Review Focus

- 定时发布并发：到点被定时器和 GET 前 sweep 同时扫描时，同一公告只发布一次、只广播一次，`Conversation.announcement` 不被重复/错乱覆盖。
- 置顶联动：发布/置顶新公告后旧 pinned 公告变 `pinned=false`；取消置顶当前公告后 `Conversation.announcement` 变为 null（不是保留旧正文）；编辑已发布公告正文同步更新当前公告条并清空历史已读。
- 权限与不可见性：普通成员看不到 scheduled/canceled 公告；普通成员不能看已读名单/创建/编辑/取消；非成员一律 404 不泄露公告是否存在。
- 存量数据：迁移回填后老公告在「公告」Tab 可见、可确认已读；迁移可重复安全（使用 `WHERE NOT EXISTS` 或迁移只跑一次）；旧客户端仍能通过 `conversation.announcement` 显示当前置顶公告。
- 定时公告取消后不再被 sweep 发布；重新定时后正确恢复；编辑正文清空已读后成员需重新确认，统计数字实时一致。

---

### Task 1: 数据模型、迁移回填、仓储 `AnnouncementRepo`

**Files:**
- Modify: `im/apps/server/prisma/schema.prisma`
- Create: `im/apps/server/prisma/migrations/20261222090200_add_group_announcement/migration.sql`
- Modify: `im/apps/server/src/repos/types.ts`
- Modify: `im/apps/server/src/repos/prisma.ts`
- Modify: `im/apps/server/test/fakes.ts`
- Test: `im/apps/server/test/group-announcements.test.ts`（本任务先写仓储契约测试）

**Interfaces:**
- Prisma models：

```prisma
model GroupAnnouncement {
  id             String   @id @default(uuid())
  conversationId String
  authorId       String
  content        String
  status         String   @default("published") // scheduled | published | canceled
  publishAt      DateTime?
  publishedAt    DateTime?
  pinned         Boolean  @default(true)
  createdAt      DateTime @default(now())
  updatedAt      DateTime @updatedAt
  reads          GroupAnnouncementRead[]

  @@index([conversationId, createdAt])
  @@index([status, publishAt])
}

model GroupAnnouncementRead {
  announcementId String
  userId         String
  readAt         DateTime @default(now())
  announcement   GroupAnnouncement @relation(fields: [announcementId], references: [id], onDelete: Cascade)

  @@id([announcementId, userId])
}
```

- 迁移 SQL：创建 `"GroupAnnouncement"`、`"GroupAnnouncementRead"`、索引；回填 SQL：
  `INSERT INTO "GroupAnnouncement" ("id","conversationId","authorId","content","status","pinned","publishedAt","createdAt","updatedAt") SELECT md5("id" || ':' || "announcement"), "id", COALESCE("ownerId", ''), "announcement", 'published', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP FROM "Conversation" WHERE "announcement" IS NOT NULL AND btrim("announcement") <> '' ON CONFLICT ("id") DO NOTHING;`
- `types.ts`：
  - `export type AnnouncementStatus = 'scheduled' | 'published' | 'canceled'`
  - `export interface AnnouncementRow { id: string; conversationId: string; authorId: string; content: string; status: AnnouncementStatus; publishAt: Date | null; publishedAt: Date | null; pinned: boolean; createdAt: Date; updatedAt: Date }`
  - `export interface AnnouncementCreateInput { id?: string; conversationId: string; authorId: string; content: string; status: AnnouncementStatus; publishAt: Date | null; publishedAt: Date | null; pinned: boolean }`
  - `export interface AnnouncementUpdateInput { content?: string; status?: AnnouncementStatus; publishAt?: Date | null; publishedAt?: Date | null; pinned?: boolean; clearReads?: boolean }`
  - `export interface AnnouncementListInput { conversationId: string; includeScheduled: boolean; limit: number; before?: { createdAt: Date; id: string } }`
  - `export interface AnnouncementRepo { create(input: AnnouncementCreateInput): Promise<AnnouncementRow>; findById(id: string): Promise<AnnouncementRow | null>; findPinnedPublished(conversationId: string): Promise<AnnouncementRow | null>; update(id: string, patch: AnnouncementUpdateInput): Promise<AnnouncementRow | null>; listForConversation(input: AnnouncementListInput): Promise<AnnouncementRow[]>; unpinPublished(conversationId: string, exceptId?: string): Promise<void>; listDueScheduled(now: Date): Promise<AnnouncementRow[]>; markPublishedIfScheduled(id: string, now: Date): Promise<AnnouncementRow | null>; markRead(announcementId: string, userId: string, at: Date): Promise<void>; listReads(announcementId: string): Promise<Array<{ userId: string; readAt: Date }>>; listReadAnnouncementIds(userId: string, announcementIds: string[]): Promise<Set<string>> }`
  - `Repos` 增加 `announcements: AnnouncementRepo`。
- 仓储行为：
  - `update`：`clearReads: true` 时在同一事务内删除该公告全部 `GroupAnnouncementRead` 再更新（Prisma `$transaction`；fake 同步清空数组）；不存在返回 null。
  - `listForConversation`：`includeScheduled === false` 只返回 `status='published'`（不含 canceled）；true 返回全部状态；按 `(createdAt DESC, id DESC)`，keyset `before` 只返回严格早于的行，最多 limit。
  - `unpinPublished`：把该会话 `status='published' AND pinned=true`（排除 exceptId）更新为 `pinned=false`。
  - `markPublishedIfScheduled`：条件更新 `where id, status='scheduled'` → `status='published', publishedAt=now`；未命中返回 null。
  - `markRead`：幂等（已存在不覆盖 `readAt`）。
  - `findPinnedPublished`：返回该会话 `status='published' AND pinned=true` 最新一条（正常最多一条）。

- [ ] **Step 1: 写失败测试（仓储契约）**

`group-announcements.test.ts` 用 `createFakeRepos()`：
- `announcement create update list and clear reads`：创建 3 条（published pinned / published unpinned / scheduled），`listForConversation({includeScheduled:false})` 不含 scheduled 且按时间倒序；`includeScheduled:true` 含全部；`before` 游标翻页无重复；`update(id,{content:'新',clearReads:true})` 后 `listReads` 为空且正文更新。
- `unpinPublished only unpins published pinned rows except given id`：两条 published pinned（fake 允许构造），`unpinPublished(conv, keepId)` 只保留 keepId 的 pinned。
- `markPublishedIfScheduled is conditional`：scheduled 行被标记成功并写 publishedAt；再次调用返回 null；published/canceled 返回 null。
- `markRead is idempotent`：同一用户重复 markRead 只有一条记录且 readAt 不变；`listReadAnnouncementIds` 只返回属于该用户且已读的 id；`listDueScheduled(now)` 只返回 `status='scheduled' AND publishAt <= now`。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/group-announcements.test.ts`
Expected: FAIL（仓储缺失）。

- [ ] **Step 3: 实现 schema、迁移与仓储**

按 Interfaces 实现 Prisma、迁移与 fake；注意 Prisma `create` 时 `publishAt/publishedAt` 允许 null，`id` 缺省由数据库 `@default(uuid())` 生成（fake 用 `randomUUID()`）。

- [ ] **Step 4: 运行定向测试与类型检查**

Run: `pnpm --filter @im/server exec prisma generate`
Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/group-announcements.test.ts`
Expected: PASS
Run: `pnpm --filter @im/server typecheck`
Expected: PASS

---

### Task 2: 公告业务层（CRUD / 已读 / 兼容旧 PATCH / sweeper）

**Files:**
- Create: `im/apps/server/src/chat/announcementHistory.ts`
- Modify: `im/apps/server/src/chat/announcements.ts`
- Test: `im/apps/server/test/group-announcement-service.test.ts`

**Interfaces:**
- `announcementHistory.ts`：
  - `export type AnnouncementDeps = Pick<Repos, 'groups' | 'conversations' | 'announcements'>`
  - `export const ANNOUNCEMENT_PAGE_LIMIT = 20`；`export const ANNOUNCEMENT_MAX_PAGE_LIMIT = 50`
  - `export interface AnnouncementView extends AnnouncementRow { read: boolean }`
  - `export interface AnnouncementCurrent { id: string; content: string; publishedAt: Date | null; read: boolean }`
  - `export interface AnnouncementListResult { announcements: AnnouncementView[]; nextCursor: string | null; current: AnnouncementCurrent | null }`
  - `export async function listAnnouncements(deps, input: { conversationId; userId; limit?: number; cursor?: string | null }): Promise<AnnouncementListResult>`：`groups.roleOf` 为 null → 404「会话不存在」；`includeScheduled = role !== 'member'`；limit 缺省 20 夹到 1..50；cursor 格式 `<ISO>|<id>`，非法 400「cursor 参数无效」；结果计算每条 `read`（`listReadAnnouncementIds`）；`current` 取 `findPinnedPublished`，`read` 由已读集合判断（当前公告可能不在本页也要正确返回）；`nextCursor` 在行数等于 limit 时为最后一条 `${createdAt.toISOString()}|${id}`，否则 null。
  - `export interface CreateAnnouncementInput { conversationId; userId; content: unknown; publishAt?: unknown; pinned?: boolean; now?: Date }`
  - `export interface AnnouncementMutationResult { announcement: AnnouncementRow; conversationAnnouncement: string | null; conversationChanged: boolean }`
  - `export async function createAnnouncement(deps, input): Promise<AnnouncementMutationResult>`：
    - 权限：role null → 404「会话不存在」；member → 403「只有群主或管理员可以管理群公告」。
    - content 用 `normalizeAnnouncement`，null（空串）→ 400「公告内容不能为空」；超 2000 字 400。
    - `publishAt`：undefined/null → 立即发布；否则必须是可解析时间字符串（数字或非法日期 400「定时发布时间无效」）；`date > now` → 创建 `status='scheduled', publishAt=date, publishedAt=null, pinned: input.pinned ?? true`，不改会话、`conversationChanged=false`；否则立即发布：`status='published', publishAt=date ?? null, publishedAt=now, pinned: input.pinned ?? true`；若 `pinned=true` 先 `unpinPublished(convId)` 再 create 并 `groups.setAnnouncement(convId, content)`；若 `pinned=false` 不改会话公告（返回当前 `conversation.announcement`）；`conversationChanged` 仅当 pinned=true 时 true。返回最新会话公告文本（`conversations.findById`）。
  - `export async function updateAnnouncement(deps, input: { conversationId; announcementId; userId; content?: unknown; publishAt?: unknown; pinned?: boolean; cancel?: boolean; now?: Date }): Promise<AnnouncementMutationResult>`：
    - 权限先判（同 create）；再 `announcements.findById(announcementId)`，不存在或 `conversationId` 不匹配 → 404「公告不存在」。
    - `cancel === true`：仅 `status==='scheduled'` 允许 → 更新 `status='canceled'`；否则 400「只有定时公告可以取消」。
    - `content !== undefined`：normalize 非空（空 400 同上）；若与旧正文不同：更新 `content`，若该公告是 `published` 且为当前置顶（`conversations.findById(convId)?.announcement` 对应此公告，或 `findPinnedPublished` id 等于它）：需要同步 `groups.setAnnouncement(convId, content)`；若 `status==='published'` 且有变化 → `clearReads: true`（同一次 update 调用传入）。
    - `publishAt !== undefined`：解析时间（null 或非法 → 400「定时发布时间无效」）；`status==='published'` → 400「已发布公告不能修改定时时间」；若时间 `> now`：更新 `status='scheduled', publishAt=date, publishedAt=null`（若由 canceled 重新定时也恢复 scheduled）；若时间 `<= now`：按发布处理：更新 `status='published', publishAt=date, publishedAt=now`，若 `pinned`（取输入与当前值最终值）为 true → `unpinPublished(convId, id)` 并 `groups.setAnnouncement(convId, finalContent)`。
    - `pinned !== undefined`：更新 pinned；若最终状态为 `published`：`pinned=true` → `unpinPublished(convId, id)` + `groups.setAnnouncement(convId, finalContent)`；`pinned=false` 且该公告原为当前置顶 → 重新查 `findPinnedPublished(convId)`（已置 false 后）取正文或 null，`groups.setAnnouncement(convId, nextContent)`。若状态为 scheduled/canceled 只更新 pinned 标记，不改会话公告。其它已 published 公告若与当前会话公告不一致，按「被置顶的那条」为准。
    - 最终返回 `{ announcement: 最新行, conversationAnnouncement: 最新会话公告文本, conversationChanged: 布尔(会话公告文本前后是否变化) }`。实现时建议先取 `beforeText = conversation.announcement`，完成全部变更后再取 `afterText`，用二者比较得出 `conversationChanged`，只在该字段为 true 时由路由广播。
  - `export async function markAnnouncementRead(deps, input: { conversationId; announcementId; userId; now?: Date }): Promise<{ ok: true; readAt: Date }>`：先 `assertMember`（非成员 404「会话不存在」）；公告不存在/不属于该会话 → 404「公告不存在」；`status !== 'published'` → 400「只有已发布的公告可以确认已读」；`announcements.markRead(id, userId, now ?? new Date())`；返回 `{ ok: true, readAt }`（重复调用返回本次或首次时间均可，测试断言幂等状态即可，规定返回 `now`）。
  - `export async function getAnnouncementReads(deps, input: { conversationId; announcementId; userId }): Promise<{ readCount; totalMembers; readUserIds: string[]; unreadUserIds: string[] }>`：先 `groups.roleOf` 判权限（null 404「会话不存在」；member 403「只有群主或管理员可以查看公告已读情况」）；公告不存在/不属于会话 404「公告不存在」；`totalMembers = groups.countMembers(convId)`；`members = groups.listMembers(convId)`；`reads = announcements.listReads(id)`；`readUserIds` 为 reads 中仍在群里的用户（保持 reads 顺序或成员顺序，测试按集合断言）；`unreadUserIds = members 中不在 read 集合的 userId`；`readCount = readUserIds.length`。
  - `export async function sweepScheduledAnnouncements(input: { repos: Repos; hooks?: { onConversationUpdated?: (conversationId: string, announcement: string | null) => void | Promise<void> }; now?: Date }): Promise<AnnouncementRow[]>`：`listDueScheduled(now)`；逐条 `markPublishedIfScheduled(id, now)`，null 跳过；若发布行 `pinned === true`：`unpinPublished(convId, row.id)`、`groups.setAnnouncement(convId, row.content)`、`await hooks?.onConversationUpdated?.(convId, row.content)`（回调失败只捕获/忽略或由调用方日志，函数内部 catch 后继续下一条）；若 `pinned === false` 只标记发布不广播；返回实际发布的行数组。备注：`markPublishedIfScheduled` 未写入 `publishAt` 保持原值即可。
- 修改 `announcements.ts` 的 `setGroupAnnouncement`（旧 PATCH 服务）：`AnnouncementDeps` 扩展为 `Pick<Repos, 'groups' | 'conversations' | 'announcements'>`（保持兼容旧测试传 fake 全套 repos）：
  - role 判 404/403 不变；`normalizeAnnouncement(text)`；
  - `text === null`：`const pinnedRow = await deps.announcements.findPinnedPublished(convId)`；若存在则 `announcements.update(pinnedRow.id, { pinned: false })`（不改 status/已读）；`groups.setAnnouncement(convId, null)`；返回 `{ conversationId, announcement: null, conversation }`；
  - `text !== null`：`pinnedRow = findPinnedPublished`；若存在：若 `pinnedRow.content !== text` → `update(pinnedRow.id, { content: text, clearReads: true })`；另确保没有别的 published pinned（`unpinPublished(convId, pinnedRow.id)` 可省但安全）；若不存在：`announcements.create({ conversationId, authorId: userId, content: text, status:'published', publishAt: new Date(), publishedAt: new Date(), pinned: true })` 并 `unpinPublished(convId, created.id)`；`groups.setAnnouncement(convId, text)`；返回 `{ conversationId, announcement: text, conversation }`。

- [ ] **Step 1: 写失败测试**

`group-announcement-service.test.ts` 用 fake repos 直接调用业务函数（注入固定 `now`）：
- `createAnnouncement publishes immediately and unpins previous pinned`：先创建旧公告 pinned，再创建新公告 → 旧行 pinned=false、新行 published/pinned、`Conversation.announcement` 等于新正文、返回 `conversationChanged=true`。
- `createAnnouncement schedules future and does not change current announcement`：`publishAt = now + 1h` → status scheduled、pinned 保存、Conversation.announcement 不变、conversationChanged=false；非成员 404 / 普通成员 403 / 空内容 400 / 超 2000 字 400 / 非法时间 400。
- `sweep publishes due scheduled once and unpins previous`：到期 scheduled pinned 公告被 sweep → 变 published、旧 pinned 取消、Conversation.announcement 更新、hook 收到 `(convId, content)`；再次 sweep 返回空且不重复广播；未到期不动；scheduled pinned=false 发布后不更新会话公告也不广播。
- `updateAnnouncement edits content clears reads and syncs current announcement`：当前 pinned 公告已有已读用户 → update content → 已读表清空、Conversation.announcement 同步新正文、`conversationChanged=true`；再次 update 相同内容不清已读（视为无变化）。
- `updateAnnouncement toggles pin handles unpin and cancel`：取消置顶当前公告 → Conversation.announcement 变 null；置顶历史 published 公告 → 会话公告变为该正文且其它 pinned 取消；取消 scheduled → status canceled 且 sweep 不再发布；scheduled 改 publishAt 到过去 → 立即发布并生效；已发布公告改 publishAt → 400；取消已发布 → 400；普通成员 update → 403。
- `markAnnouncementRead and getAnnouncementReads enforce status and role`：成员对 published 确认已读成功且重复幂等；scheduled 公告确认已读 400；非成员 404；已读统计返回 readCount/totalMembers/readUserIds/unreadUserIds 正确；普通成员查看统计 403；公告不属于会话 404。
- `listAnnouncements hides scheduled from members and returns current read state`：成员列表只含 published（不含 scheduled/canceled）；管理员列表含全部；`current` 为 pinned published 且 `read` 随确认变化；limit/cursor 翻页正常，非法 cursor 400。
- `legacy setGroupAnnouncement updates current row clears reads and empty unpins`：旧 PATCH 非空首次创建 pinned published 行；再次改为新文本更新同一行并清已读；传空串后 pinned=false、Conversation.announcement=null、历史行保留；旧 PATCH 返回形状保持 `{ conversationId, announcement, conversation }`。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/group-announcement-service.test.ts`
Expected: FAIL（模块/函数不存在）。

- [ ] **Step 3: 实现业务层与旧接口改造**

按 Interfaces 实现 `announcementHistory.ts` 并改造 `announcements.ts`；注意权限判断顺序（先成员/角色，再公告存在），所有 `ChatError` 文案与全局约束一致。

- [ ] **Step 4: 运行定向测试与原有治理测试**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/group-announcement-service.test.ts`
Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/group-governance.test.ts`
Expected: PASS（旧治理测试如与新语义冲突，按新语义更新测试期望并保持旧路由响应形状不变）
Run: `pnpm --filter @im/server typecheck`
Expected: PASS

---

### Task 3: 公告 HTTP 路由、sweeper 定时器与 WS 广播

**Files:**
- Modify: `im/apps/server/src/chat/governance.routes.ts`
- Modify: `im/apps/server/src/app.ts`
- Test: `im/apps/server/test/group-announcement-routes.test.ts`

**Interfaces / 路由（全部 `preHandler: auth`）：**
- `GET /api/conversations/:id/announcements?limit=&cursor=` → `listAnnouncements` 返回 `{ announcements, nextCursor, current }`。
- `POST /api/conversations/:id/announcements`：body zod `{ content: z.string(), publishAt: z.string().datetime({ offset: true }).optional(), pinned: z.boolean().optional() }`（`publishAt` 也允许仅日期? 统一要求 ISO datetime 带时区/可解析；若 zod 太严可手工 `typeof string` + service 校验）；校验失败 400「请求参数有误」；service `createAnnouncement`；若 `conversationChanged` → `deps.onConversationUpdated?.(id, conversationAnnouncement)`（失败只 warn）；201 或 200 返回 `{ announcement, current: conversationAnnouncement }`（约定 200，保持项目风格统一）。
- `PATCH /api/conversations/:id/announcements/:announcementId`：body zod 所有字段可选（`content?: string`, `publishAt?: string`, `pinned?: boolean`, `cancel?: boolean`），至少一个字段否则 400「请求参数有误：至少需要一个字段」；调用 `updateAnnouncement`；`conversationChanged` 时广播 `onConversationUpdated`；返回 `{ announcement, current: conversationAnnouncement }`。
- `POST /api/conversations/:id/announcements/:announcementId/read` → `markAnnouncementRead` 返回 `{ ok: true, readAt }`。
- `GET /api/conversations/:id/announcements/:announcementId/reads` → `getAnnouncementReads` 返回统计对象。
- 保留 `PATCH /api/conversations/:id/announcement`：调用改造后的 `setGroupAnnouncement`，成功后仍 `onConversationUpdated(id, result.announcement)`。
- 注意空 `:id`/`:announcementId` 路径参数返回 404 对应文案；`sendChatError` 统一转 `ChatError`。
- `app.ts` 接线：
  - 取出 `const governanceHooks = createBusGovernanceHooks(resolvedRepos, bus)`，传给 `registerGovernanceRoutes(app, { repos: resolvedRepos, ...governanceHooks })`。
  - 创建串行化 sweep：`let announceSweep: Promise<void> | null = null`；`const sweepAnnouncements = (): Promise<void> => { if (announceSweep !== null) return announceSweep; announceSweep = sweepScheduledAnnouncements({ repos: resolvedRepos, hooks: governanceHooks }).then(() => undefined).catch((err) => app.log.warn({ err }, '定时群公告发布失败')).finally(() => { announceSweep = null }); return announceSweep }`（注意 finally 置空要在返回的 promise 完成前；若并发调用复用同一 promise 即可）。
  - `app.addHook('preHandler', async (request) => { if (request.method !== 'GET') return; const path = request.url.split('?', 1)[0] ?? ''; if (path === '/api/conversations' || /^\/api\/conversations\/[^/]+\/announcements$/.test(path)) { await sweepAnnouncements() } })`（unauthenticated GET 也 sweep 无害；确保在登录校验前执行即可）。
  - 定时器：`const announcementTimer = setInterval(() => { void sweepAnnouncements() }, 30_000); announcementTimer.unref(); app.addHook('onClose', async () => { clearInterval(announcementTimer) })`。
  - 导入 `sweepScheduledAnnouncements`。

- [ ] **Step 1: 写失败 HTTP 测试**

`group-announcement-routes.test.ts`（`buildApp` + `createFakeRepos` + `createBusStub`，参考 `group-governance.test.ts` / `chat-conversation-hide.test.ts`）：
- 管理员 POST 立即发布 → 200 `{ announcement: { status:'published', pinned:true }, current: '正文' }`；`bus` 抓到发给群成员的 `{ type:'conversation_updated', conversationId, announcement:'正文' }`；成员 GET 列表看到该公告且 `read:false`、`current.read:false`；POST `.../read` → 200 后再 GET `read:true`、`current.read:true`。
- 管理员 POST `publishAt` 未来时间 → 200 status scheduled，`bus` 无 `conversation_updated`；成员 GET 列表不含该公告；管理员 GET 含；`PATCH { cancel: true }` 后管理员列表 status canceled。
- 模拟定时到点：直接调用 `sweepScheduledAnnouncements`（业务测试已覆盖）之外，HTTP 测试可用 fake 写入一条 `publishAt` 过去的 scheduled 并 GET `/api/conversations` 触发 preHandler sweep → 随后的 GET announcements 显示已发布、current 更新，bus 收到 `conversation_updated`。scheduled 行可通过 POST 时注入 `publishAt` 过去时间不可行（过去会立即发布），因此改为通过 `repos.announcements.create` 直接插入过去时间 scheduled 行，再请求 GET `/api/conversations` 触发 sweep。
- 权限：非成员 GET/POST/PATCH/read/reads 均 404；普通成员 POST/PATCH 403；普通成员 GET `.../reads` 403；管理员读取统计 200 且字段齐全。
- PATCH 内容 → 已读清空（再次 GET read:false），bus 收到新正文；PATCH `{ pinned:false }` → current 变 null，bus 收到 announcement:null。
- 旧 `PATCH /api/conversations/:id/announcement` 回归：非空发布并广播，空串清空并广播 null，返回 shape 含 `conversation`。
- 参数校验：POST 空 content 400；PATCH 空 body 400；非法 cursor 400。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/group-announcement-routes.test.ts`
Expected: FAIL（新路由 404）。

- [ ] **Step 3: 实现路由与 app.ts sweeper**

按 Interfaces 实现；注意路由注册顺序（`/announcements/:announcementId/read` 与 `/announcements/:announcementId/reads` 均为独立静态后缀，Fastify 可正确匹配；`/announcement` 单数与 `/announcements` 复数无冲突）。

- [ ] **Step 4: 运行测试与类型检查**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/group-announcement-routes.test.ts`
Run: `pnpm --filter @im/server test`
Expected: PASS（如旧治理测试因广播/行为变化失败，按设计新语义修正期望，不删除回归断言）
Run: `pnpm --filter @im/server typecheck`
Expected: PASS

---

### Task 4: 前端公告纯函数库与 store 集成

**Files:**
- Create: `im/apps/web/src/lib/announcements.ts`
- Create: `im/apps/web/src/lib/announcements.test.ts`
- Modify: `im/apps/web/src/stores/chat.ts`

**Interfaces:**
- `lib/announcements.ts`：
  - `export type AnnouncementStatus = 'scheduled' | 'published' | 'canceled'`
  - `export interface GroupAnnouncement { id: string; conversationId: string; authorId: string; content: string; status: AnnouncementStatus; publishAt: string | null; publishedAt: string | null; pinned: boolean; createdAt: string; updatedAt: string; read: boolean }`
  - `export interface AnnouncementCurrentState { id: string; content: string; publishedAt: string | null; read: boolean }`
  - `export interface AnnouncementReadStats { readCount: number; totalMembers: number; readUserIds: string[]; unreadUserIds: string[] }`
  - `export const ANNOUNCEMENT_TEMPLATES: ReadonlyArray<{ id: string; label: string; content: string }>`：4 条中文模板（会议通知、值班安排、节假日提醒、制度更新），每条 content 10–60 字。
  - `export function announcementStatusLabel(status: AnnouncementStatus): string`（定时发布中 / 已发布 / 已取消）。
  - `export function canManageAnnouncements(role: string | null | undefined): boolean`（`'owner' | 'admin'`）。
  - `export function localInputToIso(value: string): string | null`：空串 → null；`new Date(value)` 非法 → null；否则 `toISOString()`。
  - `export function isoToLocalInput(iso: string | null | undefined): string`：无效/空返回 `''`；否则格式化为本地 `YYYY-MM-DDTHH:mm`（补零）。
  - `export function announcementAuthorLabel(authorId: string, members: ReadonlyArray<{ id: string; name: string }>): string`：命中返回姓名，否则 `'群管理员'`。
- `stores/chat.ts`：
  - 状态：`announcements = ref<Record<string, GroupAnnouncement[]>>({})`、`announcementsNextCursor = ref<Record<string, string | null>>({})`、`announcementCurrent = ref<Record<string, AnnouncementCurrentState | null>>({})`、`announcementsLoading = ref<Record<string, boolean>>({})`。
  - 方法（并在 `return` 导出）：
    - `loadAnnouncements(conversationId: string, options?: { more?: boolean }): Promise<void>`：`more` 时用 `announcementsNextCursor[conversationId]` 追加去重（按 id）；否则重载首页并替换缓存；GET `/api/conversations/${id}/announcements?limit=20`（more 时带 `&cursor=`）；更新 `announcements`、`announcementsNextCursor`、`announcementCurrent`；失败 `handleError(err,'加载群公告失败，请稍后重试')`；防止同一会话并发重复请求（简单 in-flight Map 可选）。
    - `createAnnouncement(conversationId: string, input: { content: string; publishAt?: string | null; pinned?: boolean }): Promise<boolean>`：POST；成功后 `loadAnnouncements(conversationId)` 并返回 true；失败 handleError 返回 false。
    - `updateAnnouncement(conversationId: string, announcementId: string, patch: { content?: string; publishAt?: string | null; pinned?: boolean; cancel?: boolean }): Promise<boolean>`：PATCH；成功后刷新列表；错误透传 handleError 返回 false。
    - `markAnnouncementRead(conversationId: string, announcementId: string): Promise<void>`：POST `.../read`；成功后把缓存中该公告 `read=true`，若 `announcementCurrent[id]?.id === announcementId` 置 `read=true`；失败 handleError。
    - `loadAnnouncementReads(conversationId: string, announcementId: string): Promise<AnnouncementReadStats | null>`：GET `.../reads`；失败 handleError 返回 null（成功直接返回，不缓存）。
  - `handleRealtimePayload` 的 `conversation_updated`：现有逻辑更新 `conversation.announcement` 后，若事件带 `announcement` 字段（string|null）且 `activeId.value === conversationId` 或 `announcements.value[conversationId] !== undefined`，调用 `void loadAnnouncements(conversationId)`（刷新公告缓存与当前已读态）；避免在 `conversation` 摘要事件时误触发（仅当 announcement 字段存在）。
  - `reset()` 清空上述 4 个状态。

- [ ] **Step 1: 写失败测试**

`announcements.test.ts`：
- `templates are non empty unique and within max length`（4 条，id 唯一，content trim 非空且 ≤2000）。
- `status labels and manage role helper`（三种状态中文文案；owner/admin true，member/null false）。
- `local datetime conversion round trips and rejects invalid`：`localInputToIso('2026-12-22T09:30')` 为合法 ISO 且 `isoToLocalInput` 转换回原串；空串→null；`'not-a-date'`→null；`isoToLocalInput(null)`→`''`。
- `author label falls back to admin`：命中成员姓名；未命中返回「群管理员」。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/web test -- announcements`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 lib 与 store**

按 Interfaces 实现；注意 `RawRealtimeEvent` 已有 `announcement?: string | null` 字段，可直接使用。

- [ ] **Step 4: 运行测试与类型检查**

Run: `pnpm --filter @im/web test -- announcements`
Run: `pnpm --filter @im/web typecheck`
Expected: PASS

---

### Task 5: ChatView 公告条已读与 GroupDialog「公告」Tab

**Files:**
- Modify: `im/apps/web/src/views/ChatView.vue`
- Modify: `im/apps/web/src/components/GroupDialog.vue`
- Modify: `im/apps/web/src/App.vue`（如打开群公告需要初始 Tab 参数传递；优先在 GroupDialog 内部通过 prop 实现）

**Interfaces / 行为：**
- ChatView：
  - 打开群会话时（`openConversation` 成功或 activeConversation 变为 group 且无缓存）调用 `void chat.loadAnnouncements(id)`；群公告条数据源仍为 `activeConversation.announcement`（当前置顶公告正文）；当 `chat.announcementCurrent[id]` 存在且其 `id` 与当前公告对应时，显示已读状态：未读显示「已读确认」按钮（点击 `@click.stop` 调 `chat.markAnnouncementRead(id, current.id)`），已读显示「已读」小标。
  - 公告条右侧/展开区域增加「全部公告」按钮（群聊），点击打开 `GroupDialog` 并定位到「公告」Tab（`openGroupAnnouncements()`：`groupDialog.value = { mode:'info', conversationId: id, tab: 'announcements' }`）。
  - 公告条仍点击展开全文，`activeAnnouncement` 为空时不渲染；定时公告到点后通过 WS 刷新 `conversation.announcement` 与公告缓存。
- GroupDialog.vue：
  - `InfoTab` 增加 `'announcements'`；props（或现有 `groupDialog.tab` 传递方式）支持初始定位到公告 Tab：若 `dialog.tab === 'announcements'` 打开时 `tab.value = 'announcements'` 并加载公告。
  - 公告 Tab 按钮：`公告` + 未读角标（已发布且 `read === false` 的数量，0 不显示）；切换时调用 `chat.loadAnnouncements(conversationId)`。
  - 公告 Tab 内容：
    - 通用成员可见：按列表顺序展示已发布公告（含置顶标记、发布时间、正文（保留换行 `white-space: pre-wrap`）、作者、当前用户已读状态与「已读确认」按钮）；空态「暂无公告」；「加载更多」当 `nextCursor !== null`。
    - 管理员/owner（`canManageAnnouncements(role)`）额外可见：
      - 顶部「发布公告」表单/按钮打开编辑区：textarea 内容（maxlength 2000 + 字数计数）、模板下拉（选择后填入/覆盖内容，仍可编辑）、定时发布 `datetime-local`（可空=立即发布）、「置顶为当前公告」复选框（默认勾选）、提交按钮「发布」/「保存」调用 store；前端校验内容 trim 非空、≤2000 字、定时时间合法；成功后清空表单并刷新。
      - 每条公告（含定时中/已取消）操作按钮：已发布 →「编辑」（读取当前值进入编辑区，可改正文与置顶）、「置顶/取消置顶」；定时中 →「编辑」（可改正文、发布时间、置顶）、「取消定时」（确认后调用 `updateAnnouncement(..., { cancel: true })`）；已取消 →「重新定时/立即发布」通过编辑表单设置 `publishAt`（空=立即发布）。
      - 已发布公告每条提供「已读统计」展开按钮：调用 `chat.loadAnnouncementReads`，展示「已读 x / 共 y 人」与未读成员姓名列表（用 store `groupMembers` 或本地 `members` 映射，取不到显示 userId 短前缀；提供刷新按钮）；编辑正文后清空已读，展开的统计需重新加载（点击刷新）。
      - 保留旧公告编辑入口？移除 GroupDialog 原有顶部简易公告编辑区（已被公告 Tab 取代），但 ChatView 顶部公告条保留展示；旧 `PATCH /announcement` 仅后端兼容保留。若现有 `todos`/`files` Tab 交互受影响，复用 `switchTab` 逻辑并加载对应数据。
    - 发布/编辑/取消失败显示就近错误文案；提交中禁用按钮。
  - 成员姓名解析：`members` 已加载（现有 GroupDialog 逻辑）；若未加载可在公告 Tab 切换时 `chat.loadGroupMembers(conversationId)` 保障作者/未读名单显示。
  - 样式沿用 `.tabs`、`.dialog__label`、卡片 token；移动端不溢出，按钮触控 ≥44px。

- [ ] **Step 1: 实现 ChatView 公告条已读/全部公告入口**

按 Interfaces 修改；注意公告条是 `<button>` 容器，内部再放按钮会产生嵌套按钮非法 HTML——把外层公告条改为 `<div role="button" tabindex="0">` 或把「已读确认」「全部公告」放在公告条内的非按钮结构并用 `@click.stop`，确保键盘可访问、不产生嵌套 `<button>`。

- [ ] **Step 2: 实现 GroupDialog 公告 Tab**

按 Interfaces 实现；复用 `lib/announcements.ts` 的模板/状态/时间转换/角色函数；保持群成员/群文件/群待办功能不回归。

- [ ] **Step 3: 测试与构建验证**

Run: `pnpm --filter @im/web test`
Expected: 全部通过
Run: `$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`
Expected: 通过
人工核对（本地或代码走查）：
- 普通成员在群信息「公告」Tab 能看到历史已发布公告并确认已读；未读角标随确认减少；看不到定时/取消公告，也看不到已读名单。
- 管理员发布置顶公告 → 顶部公告条出现并广播到成员；发布定时公告 → 到点后自动出现；编辑正文 → 已读统计清零；取消置顶 → 顶部公告条消失但历史仍可读；旧数据回填公告可见可确认。
- 顶部公告条不再有嵌套 button，键盘/点击均可用。

---

## 自检记录（写计划时填写）

- Spec 覆盖：§5.1 数据模型与回填（Task 1）、§5.2 API 与定时发布（Task 2/3）、§5.3 前端顶部公告条/GroupDialog 公告 Tab/已读统计/模板/定时（Task 4/5）均覆盖；旧 PATCH 兼容在 Task 2/3。
- 类型一致性：`AnnouncementRow/AnnouncementRepo` 在 types/prisma/fake 一致；`AnnouncementDeps` 从 announcements/announcementHistory 到 governance 路由一致；`AnnouncementMutationResult` 在 create/update 使用一致；前端 `GroupAnnouncement`/`AnnouncementCurrentState`/`AnnouncementReadStats` 与路由响应字段一致（`{ announcements, nextCursor, current }`、`{ announcement, current }`、`{ ok, readAt }`、统计对象）。
- Review Focus 对应测试：定时并发幂等由 `markPublishedIfScheduled` + sweep 测试；置顶联动/取消置顶清空当前公告在 service 测试；权限/普通成员不可见 scheduled 在 list/update/reads 测试与路由测试；迁移回填 SQL 与旧 PATCH 在 Task 1/2 测试（迁移 SQL 部署时人工/DB 验证）；取消/重新定时在 update service 测试；已读清空在 service 测试。
