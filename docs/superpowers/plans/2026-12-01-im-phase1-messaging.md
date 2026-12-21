# IM 阶段一（二）：会话 · 消息 · 实时推送 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让两个人能真的聊起来——建立会话、发文字消息、实时收到、看到未读数和已读位置。

**Architecture:** 在已有 Fastify 服务上加三层：Prisma 的 `Conversation/ConversationMember/Message` 三张表（消息按会话内单调 `seq` 排序）、HTTP 路由（会话列表/历史/发送/已读）、WebSocket 网关（`@fastify/websocket`）。推送走 Redis pub/sub 的**每用户频道**（`im:user:<userId>`），进程内不保存任何会话状态，所以多实例部署不需要重构。前端在同一个 SPA 里加"会话列表 + 聊天窗"，先用 HTTP 拉历史、用 WS 收增量。

**Tech Stack:** 既有栈（Fastify 5 / Prisma 6 / PostgreSQL 14 / Vue 3 / Pinia）+ `@fastify/websocket` + `ioredis` + Redis 7

**Spec:** `E:\workspace_im\docs\superpowers\specs\2026-12-01-internal-im-design.md`（§6.2 数据模型、§6.3 一致性、§6.4 权限、§6.6 推送、§6.7 异步任务）

## Global Constraints

- 消息排序**只用 `seq`**，绝不用时间戳；`seq` 在**每个会话内**单调递增，由服务端在同一事务里分配。
- `seq` 一旦分配**永不改变**；本期不实现编辑与撤回（后续再加 `message_updated` / `revoked_at`）。
- **只有会话成员能读写该会话**；非成员一律 404（不是 403——不要泄露"会话存在"）。
- 客户端生成 `clientMsgId`，服务端按 `(conversationId, senderId, clientMsgId)` 去重：重复发送返回**同一条**消息，不报错。
- 单聊会话用 `directKey`（两个 userId 排序后拼接）保证唯一，创建用"先查后建 + 唯一约束兜底"。
- 工号逐字保存不变；`userId` 用 IM 自己的 uuid，不要拿工号当主键。
- Redis key/频道一律带 `im:` 前缀（该实例与其他应用共用）。
- 中文注释与中文错误文案；不引入除 `@fastify/websocket`、`ioredis` 外的依赖。
- 现有 109 个服务端测试必须继续全通过。

## Review Focus

1. **跨会话越权**：A 拿 B 的 `conversationId` 读历史/发消息，必须 404；`GET /api/conversations` 不能返回自己不参与的会话。
2. **`seq` 竞争**：并发发送同一会话时不能出现重复 `seq` 或跳号；重连后拉取也不能丢消息。
3. **重发幂等**：同一 `clientMsgId` 重复提交只产生一条消息，且返回同一条。
4. **已读回退化**：`lastReadSeq` 只能前进，不能被旧值覆盖。
5. **WS 鉴权**：未登录/伪造 cookie 的连接必须被拒；一个用户只能收到**自己参与的**会话的消息。

---

## File Structure

| 路径 | 职责 |
|---|---|
| `apps/server/prisma/schema.prisma`（改） | 三张新表 |
| `apps/server/src/repos/types.ts`（改） | `ConversationRepo` / `MessageRepo` 接口 |
| `apps/server/src/repos/prisma.ts`（改） | Prisma 实现（含 seq 事务分配） |
| `apps/server/test/fakes.ts`（改） | 同契约的内存实现 |
| `apps/server/src/chat/conversations.ts` | 会话创建/列表/未读（纯业务，注入 repo） |
| `apps/server/src/chat/messages.ts` | 发消息/拉历史/标记已读 |
| `apps/server/src/chat/routes.ts` | HTTP 路由 |
| `apps/server/src/chat/realtime.ts` | WS 连接管理 + Redis 订阅/发布 |
| `apps/server/src/chat/bus.ts` | Redis 客户端与频道命名（可注入） |
| `apps/web/src/views/ChatView.vue` | 聊天界面 |
| `apps/web/src/stores/chat.ts` | 会话与消息状态、WS 客户端 |

---

### Task 1: 数据模型与仓储（含 seq 分配）

**Files:**
- Modify: `apps/server/prisma/schema.prisma`
- Modify: `apps/server/src/repos/types.ts`、`apps/server/src/repos/prisma.ts`、`apps/server/test/fakes.ts`
- Test: `apps/server/test/chat-repos.test.ts`

**Interfaces:**

```ts
export interface ConversationRow { id: string; type: 'direct' | 'group'; name: string; lastSeq: number; createdAt: Date }
export interface ConversationMemberRow { conversationId: string; userId: string; role: string; joinedSeq: number; lastReadSeq: number }
export interface MessageRow { id: string; conversationId: string; seq: number; senderId: string; type: string; content: unknown; createdAt: Date }

export interface ConversationRepo {
  createDirect(a: string, b: string): Promise<ConversationRow>          // 已存在则返回既有
  findById(id: string): Promise<ConversationRow | null>
  listForUser(userId: string): Promise<Array<ConversationRow & { lastReadSeq: number; unread: number }>>
  isMember(conversationId: string, userId: string): Promise<boolean>
  memberIds(conversationId: string): Promise<string[]>
  markRead(conversationId: string, userId: string, seq: number): Promise<number>   // 返回新的 lastReadSeq（只前进）
}
export interface MessageRepo {
  append(input: { conversationId: string; senderId: string; clientMsgId: string; type: string; content: unknown }): Promise<{ message: MessageRow; duplicate: boolean }>
  list(input: { conversationId: string; beforeSeq?: number; limit: number }): Promise<MessageRow[]>   // 升序返回
  findLast(conversationId: string): Promise<MessageRow | null>
}
```

- [ ] **Step 1: 写失败测试**（`chat-repos.test.ts`，全部用 `createFakeRepos()`）
  - `createDirect` 同一对用户调两次返回**同一个** conversation id（参数顺序颠倒也一样）
  - `append` 三次产生 `seq` 1,2,3
  - `append` 用同一个 `clientMsgId` 再调一次 → `duplicate: true` 且返回**同一条**消息（id 与 seq 不变）
  - 并发 `Promise.all` 发 20 条 → `seq` 恰好是 1..20 无重复（fake 用串行队列保证）
  - `markRead` 传 3 后传 1 → 仍是 3（只前进）
  - `listForUser` 的 `unread = lastSeq - lastReadSeq`
  - `list({beforeSeq, limit})` 返回升序且不含 `beforeSeq` 本身
- [ ] **Step 2: 跑测试确认失败** → FAIL
- [ ] **Step 3: 实现**
  - schema：`Conversation{id,type,name?,ownerId?,lastSeq,directKey?,createdAt}`、`ConversationMember{conversationId,userId,role,joinedSeq,lastReadSeq}`（复合主键）、`Message{id,conversationId,seq,senderId,clientMsgId,type,content Json}`（`@@unique([conversationId, seq])`、`@@unique([conversationId, senderId, clientMsgId])`、`@@index([conversationId, createdAt])`）
  - `prisma.conversation.createDirect`：`directKey = [a,b].sort().join(':')`；`upsert` 语义用 `findUnique` + 捕获 `P2002` 重查
  - `append`：`$transaction` 内 `UPDATE conversations SET last_seq = last_seq + 1 RETURNING last_seq` → `INSERT message`；捕获 `P2002`（唯一键冲突）时按 `(conversationId,senderId,clientMsgId)` 重查并返回 `duplicate: true`
  - 迁移：`prisma migrate dev --name chat`
- [ ] **Step 4: 跑测试确认通过** → PASS
- [ ] **Step 5: 提交**

---

### Task 2: 会话与消息业务（纯逻辑）

**Files:**
- Create: `apps/server/src/chat/conversations.ts`、`apps/server/src/chat/messages.ts`
- Test: `apps/server/test/chat-service.test.ts`

**Interfaces:**
- `listConversations(deps, userId): Promise<ConversationSummary[]>`（含 `peer?: { id, name, dept }`，按 `lastActivity` 降序）
- `openDirect(deps, userId, peerId): Promise<ConversationRow>`（peer 不存在 → 抛 `ChatError('用户不存在', 404)`；peerId === userId → 400）
- `sendMessage(deps, p: { conversationId; userId; clientMsgId; type: 'text'; text: string })`：校验成员（非成员 `ChatError(...,404)`）、文本非空且 ≤ 4000 字、`append` 后返回 `{ message, duplicate }`
- `listMessages(deps, p: { conversationId; userId; beforeSeq?; limit })`：非成员 404；`limit` 默认 30、上限 100
- `markRead(deps, p: { conversationId; userId; seq })`：非成员 404；`seq` 超过 `lastSeq` 时夹到 `lastSeq`
- `ChatError` 带 `status`，供路由映射

- [ ] **Step 1: 写失败测试**（用 fake repos）
  - 非成员调用 `sendMessage` / `listMessages` / `markRead` → `ChatError.status === 404`
  - 空文本 / 全空白 / 4001 字 → 400
  - `openDirect(自己)` → 400；`openDirect(不存在的人)` → 404
  - `markRead` 传 999 → 夹到 `lastSeq`
  - `listConversations` 只含自己参与的，且按最近消息时间降序
- [ ] **Step 2-4: TDD 循环**
- [ ] **Step 5: 提交**

---

### Task 3: HTTP 路由

**Files:**
- Create: `apps/server/src/chat/routes.ts`；Modify `apps/server/src/app.ts`
- Test: `apps/server/test/chat-routes.test.ts`

**Interfaces（全部挂 `requireSession`）:**
- `GET /api/conversations` → `{ conversations: ConversationSummary[] }`
- `POST /api/conversations/direct` `{ userId }` → `{ conversation }`
- `GET /api/conversations/:id/messages?beforeSeq=&limit=` → `{ messages: MessageRow[] }`
- `POST /api/conversations/:id/messages` `{ clientMsgId, text }` → `{ message, duplicate }`
- `POST /api/conversations/:id/read` `{ seq }` → `{ lastReadSeq }`

路由注册函数签名为 `registerChatRoutes(app, { repos, onMessage?, onRead? })`：`onMessage(conversationId, message)` 与 `onRead(conversationId, userId, lastReadSeq)` 在写库成功后调用，Task 4 用它接实时推送；本期缺省为空实现，测试用替身断言"被调用了几次、参数对不对"。

- [ ] **Step 1: 写失败测试**
  - 未登录 → 401（五个都是）
  - A 建了与 B 的会话后，A 能发能读；**C 读同一个 conversationId → 404**（不是 403）
  - 发送返回的 `message.seq` 递增；重复 `clientMsgId` → `duplicate: true` 且 id 相同
  - `beforeSeq` 分页：发 5 条，`beforeSeq=4&limit=2` → 返回 seq 2,3
  - 请求体非法（缺 `clientMsgId` / `text` 非字符串）→ 400
- [ ] **Step 2-4: TDD 循环**
- [ ] **Step 5: 提交**

---

### Task 4: Redis 总线与 WS 网关

**Files:**
- Create: `apps/server/src/chat/bus.ts`、`apps/server/src/chat/realtime.ts`
- Modify: `apps/server/src/app.ts`、`apps/server/src/config.ts`（`redisUrl`、`redisPrefix`）
- Test: `apps/server/test/chat-realtime.test.ts`

**Interfaces:**
- `createBus({ url, prefix }): Bus`，`Bus` 具备 `publish(userId, payload)`、`subscribe(userId, handler): () => void`、`close()`
- `publishToMembers(deps, conversationId, payload)`：查成员 → 逐个 `bus.publish`
- `registerRealtime(app, { repos, bus, verifySession })`：`GET /ws` 升级；连接时用 `im_sid` cookie 验会话（复用 `requireSession` 的查找逻辑），失败直接关闭（`1008`）
- 连接后订阅该用户频道；同一用户多标签页各自订阅
- 服务端事件：`{ type: 'message', message, conversationId }`、`{ type: 'read', conversationId, userId, lastReadSeq }`
- 发送消息的 HTTP 路由在成功后 `publishToMembers`（Task 3 的路由里注入一个 `onMessage` 回调，便于测试替身）

- [ ] **Step 1: 写失败测试**（真起 `app.listen(0)` + `ws` 客户端，不 mock 网络）
  - 无 cookie 连 `/ws` → 连接被关闭（1008），且不收到任何事件
  - A 与 B 都在线，A 通过 HTTP 发消息 → B 的 socket 收到 `type: 'message'` 且 `message.seq` 正确
  - C（非成员）在线 → **收不到**这条消息
  - A 标记已读 → B 收到 `type: 'read'`
  - 断开后 `bus` 的订阅被清理（用替身 bus 断言 unsubscribe 被调用）
- [ ] **Step 2-4: TDD 循环**
- [ ] **Step 5: 提交**

---

### Task 5: 前端会话列表与聊天窗（先 HTTP，不接 WS）

**Files:**
- Create: `apps/web/src/views/ChatView.vue`、`apps/web/src/components/ConversationList.vue`、`apps/web/src/stores/chat.ts`、`apps/web/src/lib/messageGroup.ts`
- Modify: `apps/web/src/App.vue`、`apps/web/src/views/ContactsView.vue`（「发消息」启用）
- Test: `apps/web/src/lib/messageGroup.test.ts`

**Interfaces:**
- `groupMessages(messages: Message[]): Array<{ senderId, items: Message[] }>`（连续同人合并，供气泡分组）
- `useChatStore()`：`conversations`、`activeId`、`messages`、`loadConversations()`、`openConversation(id)`、`send(text)`、`markRead()`

- [ ] **Step 1: 写失败测试**（`groupMessages`：同人连续合并、跨人切分、空数组）
- [ ] **Step 2-4: TDD 循环**
- [ ] **Step 5: 手动验证**：两个浏览器（不同账号）互发文字，刷新后历史还在；未读数正确
- [ ] **Step 6: 提交**

---

### Task 6: 接上 WS（实时收发 + 断线重连）

**Files:**
- Modify: `apps/web/src/stores/chat.ts`、`apps/web/src/views/ChatView.vue`
- Test: `apps/web/src/lib/reconnect.test.ts`

**Interfaces:**
- `createReconnecter({ connect, onBackoff }): { start(), stop() }`，退避 1s/2s/4s… 上限 30s，`stop()` 后不再重连
- `useChatStore()` 新增 `connectRealtime()`：`new WebSocket(`${wsProto}//${location.host}/ws`)`；`onmessage` 按 `type` 分发；断线后重连并**重新拉一次会话列表**（两段式补拉）

- [ ] **Step 1: 写失败测试**（`createReconnecter` 的退避序列、`stop()` 幂等、最大间隔）
- [ ] **Step 2-4: TDD 循环**
- [ ] **Step 5: 手动验证**：两个浏览器实时收到对方消息（不刷新）；关掉一个再开，历史补齐；断网 10 秒后恢复能重连
- [ ] **Step 6: 提交**

---

### Task 7: 部署与验证

**Files:** 无新增，仅改 `infra/docker-compose.yml`（补 `REDIS_URL`）与 `infra/README.md`

- [ ] **Step 1: compose 加 Redis**

```yaml
      REDIS_URL: ${REDIS_URL}
      REDIS_PREFIX: im:
```

- [ ] **Step 2: 迁移生产库**：`DATABASE_URL=<prod> prisma migrate deploy`
- [ ] **Step 3: 重建并上线**：`cd infra && docker compose --env-file ../.env.prod up -d --build`
- [ ] **Step 4: 验证**（写进报告）
  - `GET /api/conversations` 未登录 401
  - 两个真实账号登录、互发消息、对方不刷新即收到
  - 刷新页面历史仍在；未读数正确
  - `docker logs` 无重复 `seq` 或事务报错
- [ ] **Step 5: 提交**

---

## 完成标准

- `pnpm -r test`、`pnpm -r typecheck`、`pnpm -r build` 全绿。
- 两个真实账号能实时互发文字消息；刷新后历史完整；未读数正确。
- 非成员读他人会话返回 404；未登录访问任何聊天接口 401。
- 同一 `clientMsgId` 重发不产生第二条消息。
