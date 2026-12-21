# IM 通话记录与未接来电中心 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 提供通话记录页（全部/未接）、持久化未接来电角标与一键回拨；自动收口过期振铃通话，迁移存量数据不误报历史未接。

**Architecture:** `Call` 增加 `missedSeenAt`；新增 sweeper 将过期 `ringing` 条件更新为 `missed` 并写系统消息/推送；新增 history 与 missed/read 接口；Web 新增 `callHistory` Pinia store、`CallsView.vue`、桌面 rail / 移动底部 tab 的「通话」入口与未接角标，并与现有 `call` store 的轮询/WS 事件联动。

**Tech Stack:** Fastify + TypeScript + Prisma/PostgreSQL + Vue 3 + Pinia + Element Plus；Node 内置测试运行器。

**Spec:** `im/docs/superpowers/specs/2026-12-21-im-functional-upgrade-design.md` 第 5 节

## Global Constraints

- `im/` 不是 Git 仓库，**不执行 `git commit`**；每个任务以测试/类型检查通过为完成标准。
- 权限：未登录 401；只有通话参与者（direct 的主叫/被叫；meeting 的创建者/已登记参与者）可见自己的历史；非参与者获取通话详情仍 404。
- 未接口径：`missed = kind==='direct' && calleeId===me && status in ('missed','cancelled')`；`rejected` 不算未接；主叫视角 cancelled 不算未接。
- 时长口径：direct 需 `acceptedAt && endedAt`；meeting 用 `acceptedAt ?? createdAt` 与 `endedAt`；整秒 `max(0, round(ms/1000))`；无 `endedAt` 为 null。
- 存量回填（迁移 SQL）：
  ```sql
  ALTER TABLE "Call" ADD COLUMN "missedSeenAt" TIMESTAMP(3);
  UPDATE "Call" SET "missedSeenAt" = CURRENT_TIMESTAMP WHERE "status" IN ('missed','cancelled','ended','rejected');
  UPDATE "Call" SET "status" = 'missed', "endedAt" = "createdAt" + interval '60 seconds', "missedSeenAt" = CURRENT_TIMESTAMP WHERE "status" = 'ringing' AND "createdAt" < CURRENT_TIMESTAMP - interval '60 seconds';
  ```
  （不能给现有 ringing 行回填 `missedSeenAt`，否则它们之后转 missed 时不会提醒。）
- UI：企业风 token；桌面 rail 与移动底部 tab 新增「通话」；移动 tab 共 5 项；触控目标 ≥44px；徽标 >99 显示 `99+`。
- 命令（在 `E:\workspace_ai` 下）：
  - 服务端定向测试：`pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/<file>.test.ts`
  - 服务端全量/类型：`pnpm --filter @im/server test`、`pnpm --filter @im/server typecheck`
  - 前端测试/构建：`pnpm --filter @im/web test`、`$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`

## Review Focus

- **过期振铃并发**：sweeper、`acceptCall`、`startDirectCall` 同时处理同一 ringing 通话时，只能有一次 `ringing -> missed` 成功并只写一条系统消息/一次推送。
- **被叫取消 vs 主动拒接**：主叫取消（`cancelled`）对被叫是未接并计入角标；被叫拒接（`rejected`）不计入未接；主叫视角 `cancelled` 不计未接。
- **跨用户隔离**：A 的通话记录/未接计数不能包含与 A 无关的 B/C 的 direct 通话或 A 未参与的 meeting；非参与者访问 `GET /api/calls/:id` 仍 404。
- **游标分页跨毫秒/同毫秒稳定性**：多通通话 createdAt 相同（同一秒批量/测试时钟不变）时按 `(createdAt, id)` 排序翻页不漏不重；非法 cursor 按第一页处理不 400。
- **空数据/缺失用户/已结束会议**：历史中对方用户行缺失时 `peer=null` 不崩；没有任何通话返回 `items: [], nextCursor: null, unseenMissedCount: 0`；进行中会议 durationSeconds=null。

---

### Task 1: `missedSeenAt` 数据模型、迁移回填与 CallRepo 扩展

**Files:**
- Modify: `im/apps/server/prisma/schema.prisma`（`Call.missedSeenAt DateTime?`）
- Create: `im/apps/server/prisma/migrations/20261221100200_call_missed_seen_at/migration.sql`
- Modify: `im/apps/server/src/repos/types.ts`
- Modify: `im/apps/server/src/repos/prisma.ts`
- Modify: `im/apps/server/test/fakes.ts`
- Test: `im/apps/server/test/calls-history.test.ts`（本任务先写仓储/纯函数测试，随后任务复用同一文件）

**Interfaces:**
- `CallRow` 增加 `missedSeenAt: Date | null`；`CallRow` 构造处（Prisma `toCallRow`、fake `callRows`）补齐默认 null。
- `CallHistoryCursor = { createdAt: Date; id: string }`
- `CallRepo` 新增：
  ```ts
  listExpiredRinging(cutoff: Date): Promise<CallRow[]>
  markMissedIfRinging(id: string, endedAt: Date): Promise<CallRow | null>
  listHistoryForUser(input: {
    userId: string
    filter?: 'all' | 'missed'
    before?: CallHistoryCursor
    limit: number
  }): Promise<CallRow[]>
  countUnseenMissed(userId: string): Promise<number>
  markMissedSeen(userId: string, now: Date): Promise<number>
  ```

- [ ] **Step 1: 写失败测试（仓储语义）**

在 `im/apps/server/test/calls-history.test.ts` 使用 `createFakeRepos()` + 用户 A/B/C，手工插入 direct/meeting Call 行（或通过 `repos.calls.create`）：
- `listExpiredRinging(cutoff)` 只返回 `ringing && createdAt < cutoff`。
- `markMissedIfRinging` 对 ringing 行返回更新后 `status='missed'`、`endedAt`；对已 missed/active 返回 null（条件更新不可覆盖）。
- `listHistoryForUser`：A 可见自己主叫/被叫的 direct；A 创建或参与（CallParticipant）的 meeting 可见；B/C 之间 direct 与 A 未参与的 meeting 不可见。`filter:'missed'` 只返回 A 作为 callee 的 `missed`/`cancelled`。按 `createdAt DESC, id DESC`；`before` keyset 分页不重不漏（构造同毫秒多行验证 id 次序）。
- `countUnseenMissed(A)` 只统计 A 为 callee、status in ('missed','cancelled')、`missedSeenAt === null`；`markMissedSeen(A, now)` 返回更新数量并只更新这些行；B 的不受影响。
- 新建 Call 行 `missedSeenAt` 默认为 null；已有行可显式设置。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/calls-history.test.ts`
Expected: FAIL（方法不存在/类型错误）。

- [ ] **Step 3: 实现 schema、迁移与两套仓储**

- `schema.prisma` 的 `Call` 增加 `missedSeenAt DateTime?`；迁移文件写 spec/Global Constraints 中的 SQL（使用 `CURRENT_TIMESTAMP`）。
- `types.ts`：`CallRow` 增加 `missedSeenAt: Date | null`；新增 `CallHistoryCursor`；`CallRepo` 增加上述 5 个方法。
- `prisma.ts`：
  - `toCallRow` 映射 `missedSeenAt`；`calls.create` 不显式传（默认 null）。
  - `listExpiredRinging`: `call.findMany({ where:{ status:'ringing', createdAt:{ lt: cutoff } }, orderBy:[{createdAt:'asc'},{id:'asc'}] })`。
  - `markMissedIfRinging`: `updateMany({ where:{ id, status:'ringing' }, data:{ status:'missed', endedAt } })`；`count===0` 返回 null；随后 `findUnique` 返回行。
  - `listHistoryForUser`: 构造 `where`：
    - `filter==='missed'`：`{ kind:'direct', calleeId: userId, status:{ in:['missed','cancelled'] } }`；
    - else：`{ OR: [ { kind:'direct', OR:[{creatorId:userId},{calleeId:userId}] }, { kind:'meeting', OR:[{creatorId:userId},{participants:{ some:{ userId } }}] } ] }`；
    - `before`：嵌套 AND with `OR:[{createdAt:{lt:before.createdAt}}, {createdAt:before.createdAt, id:{lt:before.id}}]`（与现有 keyset 写法一致）；`orderBy:[{createdAt:'desc'},{id:'desc'}]`；`take: limit`。
  - `countUnseenMissed`: `call.count({ where:{ kind:'direct', calleeId:userId, status:{ in:['missed','cancelled'] }, missedSeenAt:null } })`。
  - `markMissedSeen`: `updateMany({ where:{ kind:'direct', calleeId:userId, status:{ in:['missed','cancelled'] }, missedSeenAt:null }, data:{ missedSeenAt: now } })` 返回 `count`。
- `fakes.ts`：`callRows` 创建时补 `missedSeenAt: null`（保留显式传入）；实现 5 个方法，逻辑与 Prisma 等价（注意 meeting 参与者检查 `callParticipantRows`）。

- [ ] **Step 4: 运行定向测试与类型检查**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/calls-history.test.ts`
Expected: PASS
Run: `pnpm --filter @im/server typecheck`
Expected: PASS

---

### Task 2: 通话历史/未接接口、sweeper 与实时收口

**Files:**
- Modify: `im/apps/server/src/calls/service.ts`
- Modify: `im/apps/server/src/calls/routes.ts`
- Modify: `im/apps/server/src/app.ts`（启动 15s sweeper 定时器 + onClose 清理）
- Modify: `im/docs/superpowers/specs/2026-12-21-im-functional-upgrade-design.md` 第 5.3 节存量回填措辞与实现一致（可选微调）
- Test: `im/apps/server/test/calls-history.test.ts`、`im/apps/server/test/calls-routes.test.ts`（回归）

**Interfaces:**
- `service.ts` 导出纯函数/业务函数：
  - `isMissedForMe(call: Pick<CallRow,'kind'|'calleeId'|'status'>, userId: string): boolean`
  - `callDurationSeconds(call: Pick<CallRow,'kind'|'createdAt'|'acceptedAt'|'endedAt'>): number | null`
  - `encodeCallCursor(row: Pick<CallRow,'createdAt'|'id'>): string`；`parseCallCursor(raw: unknown): CallHistoryCursor | undefined`（格式 `<ISO>|<id>`，非法返回 undefined）
  - `sweepExpiredRingingCalls(deps: CallDeps): Promise<number>`：按 Task 1 仓储方法处理，成功转换后 `logCallSystemMessage(deps, missed, 'missed')` 并 `notifyUsers(deps, [missed.creatorId, missed.calleeId].filter(non-empty), { type:'call:ended', call: await toPublicCall(deps, missed) })`；单个失败只 log；返回转换数量。
  - `listCallHistory(deps: CallDeps, user: UserRow, query: { filter?: unknown; limit?: unknown; before?: unknown }): Promise<{ items: CallHistoryItem[]; nextCursor: string | null; unseenMissedCount: number }>`
  - `markMissedCallsSeen(deps: CallDeps, user: UserRow): Promise<{ unseenMissedCount: number }>`
  - `CallHistoryItem` 形状按 spec 5.5（`id, kind, mode, status, title, conversationId, direction, peer:{id,name,dept}|null, creatorId, creatorName, calleeId, calleeName, createdAt, acceptedAt, endedAt, durationSeconds, missed, unseenMissed`，DTO 日期用 ISO 字符串）；批量 `users.findByIds` 补名称，缺失用户返回空/`未知用户` 按 spec：`peer` 缺失用户为 null，`creatorName/calleeName` 缺失回落 `''` 或「未知用户」（与 `toPublicCall` 现有口径一致，选 `''` 保持兼容）。
- 路由：
  - `GET /api/calls/history`（在 `/api/calls/:id` 之前注册）
  - `POST /api/calls/missed/read`（在 `/:id` 之前注册）
  - `GET /api/calls/incoming` 响应增加 `unseenMissedCount: number`
- `app.ts`：将 `callRoutes` 的 deps 提取为局部 `callDeps` 变量（含 `publish`/`publishMessage`），在 `bus !== undefined` 时启动 `setInterval(() => { void sweepExpiredRingingCalls(callDeps).catch(...) }, 15_000)` 并 `.unref()`，`app.addHook('onClose', () => clearInterval(timer))`；测试中未注入 bus 不启动定时器。路由查询前仍调用 sweeper（即使无 bus 也能保证数据准确）。

- [ ] **Step 1: 写失败测试（service 纯函数、路由与 sweeper）**

在 `calls-history.test.ts` 增加：
- `isMissedForMe` 真值表：direct callee+missed/cancelled=true；rejected=false；creator+missed/cancelled=false；meeting=false。
- `callDurationSeconds`：direct accepted/ended → 秒数；direct 缺 acceptedAt → null；meeting 仅有 endedAt 时按 `createdAt` 计算；acceptedAt 优先；未结束 → null；负值夹 0。
- 路由测试（复用 `calls-routes.test.ts` harness 或新建）：
  - A 呼叫 B，B 接听并挂断 → `GET /api/calls/history` A 视角 `direction:'outgoing'`、B 视角 `direction:'incoming'`、peer 正确、durationSeconds 正确；未登录 401；无关用户 C 看不到。
  - A 呼叫 B 后 A 取消 → B 的 history 中该行 `missed:true`、`unseenMissed:true`、`status:'cancelled'`；B 的 `unseenMissedCount=1`；A 视角 `missed:false`。
  - A 呼叫 B 后 B 拒绝 → B 的该行 `missed:false`、未接计数不增加；`status:'rejected'`。
  - 振铃超时：创建 ringing 且 `createdAt` 超过 60s（用 `now` 注入或直接改 fake 行的 createdAt），调用 `sweepExpiredRingingCalls`：行变 missed、`endedAt` 非空、只写一条系统消息、向双方推送 `call:ended`、`missedSeenAt` 保持 null；再次调用不重复处理（返回 0 且无新增消息/推送）。
  - `GET /api/calls/incoming` 与 `GET /api/calls/history` 查询前自动收口过期 ringing（测试：只调用 history，不手动 sweeper，行变 missed 且被叫 `unseenMissedCount` 增加）。
  - `POST /api/calls/missed/read` 后 `unseenMissedCount=0`，再次 history `unseenMissed:false` 但 `missed:true`；仅影响当前用户。
  - `filter=missed` 只返回当前用户被叫的 missed/cancelled；`limit=1` 翻页两次拼起来完整且不重；`before=garbage` 返回第一页；非法 `filter=x` 按 all。
  - 会议：创建者与参与者（Join 过）可见，路人不返回；已结束会议 durationSeconds 从 createdAt 计算。
  - `GET /api/calls/:id` 权限回归：非参与者 404。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/calls-history.test.ts`
Expected: FAIL（路由 404/函数不存在）。

- [ ] **Step 3: 实现 service、路由与定时器**

- 按 Interfaces 在 `calls/service.ts` 实现；`listCallHistory` 开头 `await sweepExpiredRingingCalls(deps)`（错误只 log 不阻断）；`limit` 解析：默认 20、最大 50（`parsePositiveInt` 风格，非法按 20）；`filter` 只认 `'missed'` 否则 `'all'`；`before` 用 `parseCallCursor`。
- `nextCursor`：本页返回行数 `=== limit` 时取最后一行 encode，否则 null。
- `missed` 字段使用 `isMissedForMe(row, user.id)`；`unseenMissed = missed && row.missedSeenAt === null`；`direction = kind === 'direct' ? (creatorId === user.id ? 'outgoing' : 'incoming') : null`；`peer`：direct 时取对方用户，找不到 `null`。
- `toPublicCall` 保持不暴露 `missedSeenAt`（现有返回不变）。
- `routes.ts`：注册 `GET /api/calls/history`（**在 `GET /api/calls/:id` 前**）、`POST /api/calls/missed/read`（在 `/:id` 前）；`GET /api/calls/incoming` 在 service `listIncomingCalls` 内或路由中先 sweeper 并返回 `unseenMissedCount`（修改 `listIncomingCalls` 返回类型 `{ calls, unseenMissedCount }`，更新现有调用/测试）。对 `listIncomingCalls` 旧调用方（web `IncomingCallsResponse`）新增字段是兼容的；服务端现有测试若断言 `{calls}` 精确相同需改为包含 `unseenMissedCount: 0`。
- 现有 `startDirectCall` / `acceptCall` 内过期转 missed 的分支可改为调用 `markMissedIfRinging` + `sweepExpiredRingingCalls`/共享 helper，避免与 sweeper 并发重复写系统消息（重要：`acceptCall` 过期分支与 sweeper 都调用 `markMissedIfRinging`，仅成功者写系统消息/推送）。
- `app.ts`：提取 `callDeps`，启动/清理定时器；注意 `buildApp` 在测试多次调用时每个 app close 清理 timer。

- [ ] **Step 4: 运行定向测试与现有 calls 测试**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/calls-history.test.ts test/calls-routes.test.ts test/calls-livekit.test.ts`
Expected: PASS
Run: `pnpm --filter @im/server typecheck`
Expected: PASS

---

### Task 3: 前端通话历史纯函数、callHistory store 与 call store 联动

**Files:**
- Create: `im/apps/web/src/lib/callHistory.ts`
- Create: `im/apps/web/src/lib/callHistory.test.ts`
- Create: `im/apps/web/src/stores/callHistory.ts`
- Modify: `im/apps/web/src/stores/call.ts`
- Modify: `im/apps/web/src/App.vue`（登出/登录时 reset/初始化可在此或 Task 4 一起）

**Interfaces:**
- `lib/callHistory.ts`：
  ```ts
  export type CallHistoryFilter = 'all' | 'missed'
  export interface CallHistoryItem {
    id: string; kind: 'direct' | 'meeting'; mode: 'voice' | 'video'
    status: string; title: string; conversationId: string | null
    direction: 'outgoing' | 'incoming' | null
    peer: { id: string; name: string; dept: string } | null
    creatorId: string; creatorName: string; calleeId: string | null; calleeName: string | null
    createdAt: string; acceptedAt: string | null; endedAt: string | null
    durationSeconds: number | null; missed: boolean; unseenMissed: boolean
  }
  export function formatCallDurationSeconds(seconds: number | null): string // 'mm:ss' / 'h:mm:ss'，null → ''
  export function callHistoryTitle(item: CallHistoryItem): string // direct: peer?.name || '未知用户'；meeting: title || '会议'
  export function callHistoryStatusText(item: CallHistoryItem, selfId: string): string
  export function isMissedItem(item: CallHistoryItem): boolean
  ```
  `callHistoryStatusText` 规则：
  - direct：`missed` → '未接来电'；`status==='cancelled'` → direction outgoing ? '已取消' : '未接来电'（若 missed 已覆盖则 '未接来电'）；`rejected` → direction outgoing ? '对方已拒绝' : '已拒绝'；`ended` → durationSeconds !== null ? `通话时长 ${formatCallDurationSeconds(durationSeconds)}` : '已结束'；`active` → '通话中'；`ringing` → '呼叫中'；缺省 '已结束'。
  - meeting：`status==='active'` → '会议进行中'；`ended` → durationSeconds !== null ? `会议时长 ${formatCallDurationSeconds(durationSeconds)}` : '会议已结束'；`cancelled` → '会议已取消'；缺省 '已结束'；前缀可加「语音/视频会议」由调用方/标题处理（这里返回状态文案即可，`callHistoryModeLabel(mode)` 可另导出）。
- `stores/callHistory.ts`（Pinia `defineStore('callHistory', ...)`）：
  - state：`items: CallHistoryItem[]`、`nextCursor: string | null`、`filter: CallHistoryFilter`、`loading`、`loadingMore`、`loaded`、`error`、`unseenMissedCount: number`；
  - actions：
    - `load(options?: { reset?: boolean }): Promise<void>`：`reset !== false` 时清空 items/nextCursor 并 `loading=true`，请求 `api.get<{items;nextCursor;unseenMissedCount}>(\`/api/calls/history?limit=20&filter=\${filter}\`)`；成功后写入 items、nextCursor、unseenMissedCount、loaded=true、error=''；失败设置 `error` 中文提示（ApiError.message 或「加载通话记录失败，请稍后重试」）。
    - `loadMore(): Promise<void>`：无 nextCursor 或 loadingMore 时 return；请求带 `before=encodeURIComponent(nextCursor)`，追加时按 id 去重。
    - `setFilter(filter)`：值相同可不重载；设置后 `load({ reset: true })`。
    - `refreshUnseen(): Promise<void>`：请求 `/api/calls/incoming`，取 `unseenMissedCount` 写入；失败静默；若响应含 calls 不做来电弹窗（由 call store 负责）。
    - `markSeen(): Promise<void>`：若 `unseenMissedCount === 0 && items.every(i => !i.unseenMissed)` 可直接 return；否则 `api.post('/api/calls/missed/read')` 成功置 `unseenMissedCount=0` 并把 items 中 `unseenMissed=false`；失败静默（保留角标）。
    - `reloadIfLoaded(): Promise<void>`：`loaded` 时调用 `load({ reset: true })`。
    - `reset(): void`：恢复初始状态。
- `stores/call.ts`：
  - `IncomingCallsResponse` 增加 `unseenMissedCount?: number`；`syncIncoming` 成功后若字段为 number 写入 `useCallHistoryStore().unseenMissedCount`（import store；避免循环依赖：callHistory 不 import call）。
  - `handleRealtimeEvent`：
    - `call:ended`：现有逻辑处理后，若 `data.kind==='direct' && data.calleeId === self && data.status === 'missed'` → `void history.refreshUnseen(); void history.reloadIfLoaded()`；
    - `call:cancelled`：若 `data.kind==='direct' && data.calleeId === self`（主叫取消，被叫视为未接）→ 同样刷新；若自己主叫则无未接变化。
    - `call:invited` 等保持现状。
  - 现有 `reset()` 中或 App 登出时调用 callHistory.reset（可在 App.vue 的 session.user === null 分支一起调用）。

- [ ] **Step 1: 写 `lib/callHistory.test.ts` 失败测试**

覆盖：
- `formatCallDurationSeconds(0)==='00:00'`、`59==='00:59'`、`61==='01:01'`、`3661==='1:01:01'`、`null===''`。
- `callHistoryTitle` 对 peer 缺失返回 '未知用户'；meeting 空 title 返回 '会议'。
- `callHistoryStatusText` 覆盖 direct missed/cancelled outgoing/incoming/rejected/ended/ringing；meeting active/ended/cancelled；`isMissedItem` 仅看 `item.missed`。
Run 确认 FAIL。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/web exec vitest run src/lib/callHistory.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 lib、store 与 call store 联动**

按 Interfaces 实现；注意 `stores/call.ts` 在函数内部调用 `useCallHistoryStore()`（避免模块顶层循环初始化），`callHistory` 不 import `call`。`stores/chat.ts` 已按 `startsWith('call:')` 转发 call store，无需改。

- [ ] **Step 4: 运行前端测试与类型检查**

Run: `pnpm --filter @im/web exec vitest run src/lib/callHistory.test.ts`
Expected: PASS
Run: `pnpm --filter @im/web typecheck`
Expected: PASS

---

### Task 4: 通话页、导航入口与未接角标 UI

**Files:**
- Create: `im/apps/web/src/views/CallsView.vue`
- Modify: `im/apps/web/src/App.vue`
- Modify: `im/apps/web/src/components/AppIcon.vue`（若缺少 `phone` 图标则补充；已有则复用）
- Test: 构建 + 人工/现有测试回归

**Interfaces:**
- `CallsView.vue` props：无；emits：`open-chat: [conversationId: string]`（点击 direct 记录打开会话，App 切回消息页并 `chat.openConversation`）。
- `App.vue`：`view` 联合类型增加 `'calls'`；桌面 rail 添加入口；移动 tabbar 添加「通话」入口（顺序：消息、通讯录、通话、收藏、我的）；`<CallsView v-else-if="view === 'calls'" @open-chat="openChat" />`；登出时 `callHistory.reset()`。

- [ ] **Step 1: 实现 `CallsView.vue`**

- 结构：
  - `<main class="calls">` → header：标题「通话」+ 刷新按钮（`AppIcon name="refresh"`，禁用态）；tabs 按钮「全部 / 未接」（含未接数量或仅标签，active 样式）；列表区 `im-scroll`。
  - `onMounted`：`callHistory.load({ reset: true }).then(() => callHistory.markSeen())`；tabs 切换 `callHistory.setFilter(next)` 后同样在加载完成时 `markSeen()`（可在 `applyFilter` 中 await load then markSeen）。
  - 错误态：error 非空显示文案 + 重试按钮；loading 首屏显示 `SkeletonList variant="conversation" :rows="6"`；空态使用 `AppEmptyArt`（如无合适 variant 用现有 `variant="messages"`/`conversations`，标题「还没有通话记录」/未接筛选下「没有未接来电」，说明文字中文）。
  - 列表行：
    - `<li v-for="item in callHistory.items" :key="item.id" class="call-row" :class="{ 'is-missed': item.missed }">`
    - 左侧图标/头像：direct 用对方首字（复用 `avatar.ts` 的 tone 或 `initial`，背景色轻量）；meeting 用 `AppIcon name="video"` 或 `users`；叠加 mode/status 小图标或文字；可简化：圆形浅底 + `AppIcon name="phone"/"video"`。
    - 中部：标题 `callHistoryTitle(item)` + 副标题 `callHistoryStatusText(item, selfId)` + 时间（`formatMessageTime(item.createdAt)`），未接用 danger 色，unseen 加小圆点。
    - 右侧：
      - direct 且 `item.conversationId` 不为 null：回拨按钮 `<button type="button" class="call-row__callback" :title="item.mode === 'voice' ? '回拨语音通话' : '回拨视频通话'" :aria-label="..." @click.stop="callback(item)">`，图标 `phone`/`video`，点击调用 `useCallStore().startDirectCall(item.conversationId, item.mode)`（核对 `startDirectCall` 签名：`(conversationId: string, mode: 'voice'|'video')` 已存在）；失败由 call store `ElMessage.error` 提示。
      - meeting 无回拨按钮（可显示「会议」标签/时间）。
    - 行点击（direct 且 conversationId 非 null）：`emit('open-chat', item.conversationId)`；meeting 行点击无操作。
  - 「加载更多」：`callHistory.nextCursor !== null` 时底部按钮，loadingMore 禁用，点击 `loadMore()`。
  - 滚动加载可不做自动无限滚动，按钮足够。
  - 自取 `selfId = computed(() => useSessionStore().user?.id ?? '')` 用于状态文案。
  - 移动端：样式适配 375px，不横向溢出；行内边距/按钮 ≥44px 触控。

- [ ] **Step 2: 实现 App.vue 导航与角标**

- `const callHistory = useCallHistoryStore()`；在 `watch(() => session.user, user => { if (user === null) { callHistory.reset(); ... } else { void callHistory.refreshUnseen() ... } })` 现有登出分支中加 reset，登录分支可调 `refreshUnseen`（`syncIncoming` 也会更新，二者任选其一；确保登录后角标立即出现）。
- 桌面 rail 在消息按钮后添加：
  ```vue
  <button type="button" class="rail__item" :class="{ 'is-active': view === 'calls' }" :aria-current="view === 'calls' ? 'page' : undefined" title="通话" @click="view = 'calls'">
    <span class="rail__icon-wrap"><AppIcon name="phone" :size="20" /><span v-if="callHistory.unseenMissedCount > 0" class="rail__badge im-num">{{ callHistory.unseenMissedCount > 99 ? '99+' : callHistory.unseenMissedCount }}</span></span>
    <span class="rail__label">通话</span>
  </button>
  ```
  注意保持原有 `.rail__item` 样式（icon-wrap 设为相对定位）；徽标使用 danger 背景白字/圆角，位于图标右上角。
- 移动 tabbar 在通讯录后添加「通话」按钮，同样带角标（可复用 `.tabbar__badge` 样式，绝对定位在图标容器右上角）；5 项布局 `flex: 1` 每项约 75px 在 375px 下可容纳。
- `view` watcher：切到 `calls` 时无需特殊处理；`app--mobile` 下离开聊天视图时 tabbar 显示，符合现有逻辑。
- 确保 `AppIcon` 有 `phone` 图标；若已有 `phone`/`video` 直接用，否则按现有 SVG 风格加 `phone` 路径并加入图标映射。
- 样式：angular 企业风；badge 最小宽 16px、字号 10px、行高 16px、红底（`#dc2626` 或现有 danger token）白字，`pointer-events: none`。

- [ ] **Step 3: 前端测试与构建验证**

Run: `pnpm --filter @im/web test`
Expected: 全部通过。
Run: `$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`
Expected: PASS。
人工验证（生产或本地双账号）：
- 桌面左侧出现「通话」；移动底部 5 个 tab 顺序正确。
- A 呼叫 B，B 不接（A 取消或等待 60s 超时）→ B 的通话入口出现未接角标；B 打开通话页「全部」看到未接记录（危险色/未接状态），角标清零；切「未接」只显示未接。
- 点击回拨按原 mode 发起呼叫；点击 direct 记录行打开对应单聊；会议记录可见且不显示回拨。

---

## 自检记录

- Spec 覆盖：5.1 目标（Task 2-4）、5.2 sweeper/未接口径（Task 1-2）、5.3 模型/迁移回填（Task 1）、5.4 仓储（Task 1）、5.5 HTTP（Task 2）、5.6 前端（Task 3-4）、5.7 测试（各 Task）均覆盖。
- 类型一致性：`CallRepo` 五方法与 Prisma/fake 一致；`CallHistoryItem` 字段与 service 输出、web 类型、CallsView 使用一致；`callHistory` store 动作名 `load/loadMore/setFilter/refreshUnseen/markSeen/reloadIfLoaded/reset` 与调用处一致。
- Review Focus 对应测试：并发过期收口（Task 1/2）、取消 vs 拒绝（Task 2）、跨用户隔离（Task 1/2）、游标分页同毫秒（Task 1/2）、空数据/缺失用户/会议时长（Task 1/2/3）均有测试或用例。
