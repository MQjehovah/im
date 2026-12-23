# AI 每日工作台 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 IM 工作台改成「AI 助手置顶 + 每日工作内容」：置顶 AI 助手可直接对话并展示今日简报，下方依次是今日待办、重要事件、会议与日程、今日总结，最后是工具与服务。

**Architecture:** IM 后端新增 `daily` 插件与 `DailyBrief` 缓存表，服务端只读聚合当前用户可见的待办、日程、会议/通话、未读 @、公告与未接来电，经零号员工 Agent 生成结构化分析 JSON；模型不可用时使用规则版简报。Agent 插件新增同步 `POST /api/agent/ask`，由 IM 后端调用上游 `/api/chat/stream` 并聚合最终回答。Vue Web 与 Flutter 工作台共用 `/api/daily/*` 与 `/api/agent/ask`。

**Tech Stack:** Fastify + Prisma + Node test runner + Agent SSE upstream；Vue 3 + Pinia + Vitest；Flutter + Dart；Reuse existing `notes/calendar/drive/agent` plugin patterns.

**Spec:** 本会话 2026-12-23 用户确认方案（AI 助手置顶、每日工作内容后延、工具与服务收到底部）。

## Global Constraints

- 不修改 RAG 与数字中台（Agent 平台）代码；IM 只通过现有 HTTP API 封装调用。
- 只聚合当前登录用户有权限看到的数据，按用户隔离缓存。
- 不编造事实：AI 只负责排序、推荐理由、简报与总结；所有展示条目必须能映射回真实待办/日程/会议/消息/公告/通话 ID。
- AI 不可用或解析失败时自动降级为规则版简报，不让页面白屏。
- 所有新文案使用中文；Python/TS/Flutter 遵循现有代码风格与严格类型检查。

## Review Focus

- Agent 上游超时或返回非 JSON：daily 生成必须降级而不是 500；`/api/agent/ask` 超时应返回清晰中文提示。
- 空数据用户：没有待办/事件/会议时，AI 简报、各分区、总结仍要显示友好空态与下一步引导。
- 无 refresh_token 的旧会话：Agent 调用返回 403，工作台 AI 助手显示重新登录提示，其他本地聚合区块（待办/日程/会议）仍可正常查看。
- 已完成待办不要再次出现在今日待办；当日完成数统计只算当日完成。
- 前端收到非法/缺字段 JSON 时归一化为安全默认值，不崩溃。

---

### Task 1: Agent 流式问答封装与 `/api/agent/ask`

**Files:**
- Create: `apps/server/src/plugins/agent/stream.ts`
- Modify: `apps/server/src/plugins/agent/plugin.ts`
- Test: `apps/server/test/plugins-upstream.test.ts`

**Interfaces:**
- `streamAgentChat(ctx, userId, options: { message: string; sessionId?: string; timeoutMs?: number }): Promise<{ sessionId: string; content: string }>`
- `deleteAgentSession(ctx, userId, sessionId): Promise<void>`
- `POST /api/agent/ask` body `{ message: string, session_id?: string }` → `{ session_id: string, content: string }`

- [ ] 写失败测试：fake upstream `/api/chat/stream` 返回 SSE `token` + `done`，断言 `/api/agent/ask` 返回 `content` 与 `session_id`。
- [ ] 实现 `streamAgentChat`（Bearer token、401 刷新重试一次、SSE 解析、错误转 ChatError）。
- [ ] 注册 `/api/agent/ask` 并跑 `node --import tsx --test test/plugins-upstream.test.ts`。
- [ ] Commit。

### Task 2: DailyBrief 存储（Prisma + migration + fixtures）

**Files:**
- Modify: `apps/server/prisma/schema.prisma`
- Create: `apps/server/prisma/migrations/20261223120000_daily_brief/migration.sql`
- Modify: `apps/server/src/repos/types.ts`, `apps/server/src/repos/prisma.ts`, `apps/server/test/fakes.ts`

**Interfaces:**
- `DailyBriefRepo.findByUserDate(userId, briefDate): Promise<DailyBriefRow | null>`
- `DailyBriefRepo.save(input: { userId; briefDate; payload: unknown }): Promise<DailyBriefRow>`
- `Repos.dailyBriefs`

- [ ] schema 增加 `DailyBrief`（unique `[userId, briefDate]`），写迁移 SQL。
- [ ] 增加类型、Prisma 实现与 fake 实现，`prisma generate` / typecheck 通过。
- [ ] Commit。

### Task 3: Daily 聚合、AI 解析与规则降级（纯函数 + 测试）

**Files:**
- Create: `apps/server/src/plugins/daily/types.ts`
- Create: `apps/server/src/plugins/daily/time.ts`
- Create: `apps/server/src/plugins/daily/analyze.ts`
- Create: `apps/server/src/plugins/daily/context.ts`
- Create: `apps/server/src/plugins/daily/plugin.ts`
- Modify: `apps/server/src/plugins/registry.ts`
- Test: `apps/server/test/daily.test.ts`, `apps/server/test/daily-routes.test.ts`

**Interfaces:**
- `shanghaiDayKey(date): string` / `shanghaiDayRange(date): { start: Date; end: Date }`
- `buildRuleBrief(facts, generatedAt): DailyBriefPayload`
- `parseAiInsight(text): DailyAiInsight | null`
- `applyAiInsight(base, insight): DailyBriefPayload`
- `GET /api/daily/today`、`POST /api/daily/refresh`
- `DailyBriefPayload` 字段：`date, timezone, generatedAt, aiStatus, headline, focus, todos, importantEvents, meetings, summary, stats`

- [ ] 纯函数测试：时区日期范围、规则简报、AI JSON 解析（含代码块包裹/坏 JSON）、未知 ID 丢弃、空数据。
- [ ] 写聚合器 `collectDailyFacts`（只读 repos；待办、日程、会议/通话、未读 @、置顶未读公告、未接来电）。
- [ ] 写插件路由：缓存 30 分钟、强制刷新、并发去重、AI 调用失败自动规则降级、Agent 临时 session 清理。
- [ ] 注册 `dailyPlugin`，更新插件列表测试，跑服务端全部测试。
- [ ] Commit。

### Task 4: Web 数据层与 AI 助手组件

**Files:**
- Create: `apps/web/src/lib/daily.ts`
- Create: `apps/web/src/lib/dailyApi.ts`
- Create: `apps/web/src/lib/daily.test.ts`
- Modify: `apps/web/src/lib/workbenchApi.ts`（`agentApi.ask`）
- Create: `apps/web/src/components/workbench/AiAssistantCard.vue`

**Interfaces:**
- `dailyApi.getToday()` / `dailyApi.refresh()`
- `agentApi.ask(message, sessionId?)` → `{ session_id, content }`
- `parseDailyBrief(raw): DailyBrief`

- [ ] 写解析/模型单测并通过。
- [ ] 实现 `AiAssistantCard`：置顶标题、AI 简报、快捷提问、输入框、对话气泡、发送/等待/错误重试、进入完整对话、重新分析。

### Task 5: Web 工作台首页重排 + 工具收到底部

**Files:**
- Modify: `apps/web/src/views/WorkbenchView.vue`

- [ ] 首屏顺序改为：AI 助手置顶 → 今日待办（可勾选、跳转群聊）→ 重要事件（跳转会话/通话）→ 会议与日程（跳转日程/通话）→ 今日总结 → 工具与服务（保留原工具与子页面入口、平台入口）。
- [ ] 保持原 NotesPage/SchedulePage/DrivePage 子页面、会议/日程弹窗、群选择器可用。
- [ ] 类型检查 + Web 测试 + 构建通过；用 mock server 截图确认桌面/移动端布局与交互。
- [ ] Commit。

### Task 6: Flutter 数据层与工作台改版

**Files:**
- Modify: `apps/mobile/lib/core/models.dart` / `api_client.dart`
- Create: `apps/mobile/lib/features/workbench/plugins/daily_plugin.dart`
- Modify: `apps/mobile/lib/features/workbench/workbench_registry.dart`
- Modify: `apps/mobile/test/workbench_plugin_test.dart`, `workbench_models_test.dart`

**Interfaces:**
- `ApiClient.getDailyBrief({bool refresh = false})` / `askAgent(message, {sessionId})`
- 工作台默认插件顺序：`daily`（置顶 AI 助手 + 每日工作内容）→ `quick_tools` → `platform_links`。

- [ ] 模型解析单测（DailyBrief、空字段兜底）。
- [ ] 实现 `DailyWorkbenchPlugin`：AI 助手输入框/快捷问题/对话展示 + 每日内容区块 + 待办勾选/跳转。
- [ ] 调整默认 registry，更新测试，`flutter analyze` 通过。
- [ ] Commit。

### Task 7: 部署与线上验证

- [ ] 应用 `DailyBrief` 迁移（建表 + owner `im_app` + 写 `_prisma_migrations`）。
- [ ] 构建新镜像切换容器，确认 `/api/plugins` 含 `daily`、`/api/daily/today` 未登录 401、已登录可用。
- [ ] 构建并部署 Vue Web `/im/`、Flutter Web `/im/m/`（如可构建）。
- [ ] 验证线上 `/im/`、`/im/m/`、插件列表与健康检查；推送 gitlab。
