# IM 群聊 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 能建群、拉人、改名、退群，群内发消息，消息上能看到是谁说的，且群大了不会把推送打爆。

**Architecture:** 复用已有的 `Conversation`（`type='group'`）、`ConversationMember` 与消息体系，新增成员管理接口与群信息展示。**`joinedSeq` 必须真正写入**（入群时记录当时的 `lastSeq`）。扇出按成员数分级：超过 100 人的群不再广播 `read` 事件。

**Spec:** `E:\workspace_im\docs\superpowers\specs\2026-12-01-internal-im-design.md`（§5.15 入群可见历史、§5.18 群规模与未读数、§6.4 权限）

## Global Constraints

- **非成员一律 404**（与现有单聊语义一致，不得因为"群存在"而暴露）。
- **只有 owner / admin 能拉人、踢人、改群名**；member 只能退群。
- 群成员上限 **500**；超过返回 400。
- `joinedSeq` 在入群时写入当时会话的 `lastSeq`；**不用于过滤消息可见性**（新成员能看历史）。
- `read` 事件在成员数 **> 100** 的群里**不广播**（`message` 事件仍广播）。
- 群消息的发送者信息由服务端随消息返回（`sender: { id, name }`），前端不再靠单独请求拼。
- 现有 server 221 + web 71 测试必须继续全通过。

## Review Focus

1. **越权群操作**：member 调改名/拉人/踢人必须 403；非成员调任何一个群接口必须 404（不是 403）。
2. **踢人后的可见性**：被踢的人立刻失去该群的历史与实时推送（不只是列表里消失）。
3. **`joinedSeq` 正确性**：入群时写入的是当时的 `lastSeq`；并发入群不会写入错值。
4. **扇出爆炸**：500 人群发一条消息，publish 次数必须是"在线成员数"级，不能因为 read 事件再翻倍。
5. **群主退出**：owner 退群时不能留下"没有 owner 的群"，也不能静默把群转给第一个人而不告知。

---

## File Structure

| 路径 | 职责 |
|---|---|
| `apps/server/src/repos/types.ts`（改） | 群操作：`createGroup` / `addMembers` / `removeMember` / `renameGroup` / `listMembers` |
| `apps/server/src/repos/prisma.ts`（改） | Prisma 实现（含 `joinedSeq` 写入、并发安全） |
| `apps/server/test/fakes.ts`（改） | 同契约 fake |
| `apps/server/src/chat/groups.ts` | 群业务（权限、上限、owner 转移） |
| `apps/server/src/chat/groups.routes.ts` | HTTP 接口 |
| `apps/server/src/chat/bus.ts`（改） | 扇出分级：`read` 事件按成员数决定是否发布 |
| `apps/web/src/components/GroupDialog.vue` | 建群/群信息/成员管理 |
| `apps/web/src/views/ChatView.vue`（改） | 群消息显示发送者名 |

---

### Task 1: 群数据层（含 `joinedSeq` 真正写入）

**Files:** Modify `apps/server/src/repos/types.ts`、`repos/prisma.ts`、`test/fakes.ts`；Test `apps/server/test/group-repos.test.ts`

**Interfaces:**

```ts
export interface GroupMemberRow { userId: string; role: 'owner' | 'admin' | 'member'; joinedSeq: number }
export interface GroupRepo {
  createGroup(input: { ownerId: string; name: string; memberIds: string[] }): Promise<ConversationRow>   // owner 自动入群为 owner
  addMembers(conversationId: string, userIds: string[]): Promise<{ added: number; skipped: number }>
  removeMember(conversationId: string, userId: string): Promise<boolean>
  renameGroup(conversationId: string, name: string): Promise<void>
  listMembers(conversationId: string): Promise<GroupMemberRow[]>
  roleOf(conversationId: string, userId: string): Promise<'owner' | 'admin' | 'member' | null>
  countMembers(conversationId: string): Promise<number>
  transferOwner(conversationId: string, toUserId: string): Promise<void>
}
```

- [ ] **Step 1: 写失败测试**
  - `createGroup` 后 owner 的 role 是 `owner`，其他成员是 `member`
  - `createGroup` 时每个成员的 `joinedSeq` 等于创建时该会话的 `lastSeq`（新会话为 0）
  - `addMembers` 重复加同一个人的部分计入 `skipped`，不会重复插行
  - `addMembers` 在会话已有消息（`lastSeq=7`）后加入的人，`joinedSeq === 7`
  - `removeMember` 返回是否真的删了一行；删不存在的返回 false
  - `roleOf` 对非成员返回 `null`
  - `transferOwner` 后旧 owner 变 `admin`、新 owner 变 `owner`
- [ ] **Step 2: 跑测试确认失败** → FAIL
- [ ] **Step 3: 实现**
  - `createGroup` 用 `$transaction`：建会话（`type='group'`、`name`、`ownerId`）→ 批量插成员（owner + memberIds 去重、排除 owner 自己）
  - `addMembers` 用 `createMany({ skipDuplicates: true })`，但 `joinedSeq` 必须取**当前** `lastSeq`——先读会话再插，且在事务里读避免竞态
  - `transferOwner` 用两条 `update`（旧 owner → admin，新 owner → owner）放在同一事务
- [ ] **Step 4: 跑测试确认通过** → PASS
- [ ] **Step 5: 提交**

---

### Task 2: 群业务与权限

**Files:** Create `apps/server/src/chat/groups.ts`；Test `apps/server/test/group-service.test.ts`

**Interfaces:**
- `createGroup(deps, p: { userId; name; memberIds })`：名字去空白后 1–50 字；成员去重、排除自己、**总数（含自己）≤ 500**；不存在的人 → 404
- `addMembers(deps, p: { conversationId; userId; memberIds })`：调用者必须是 owner/admin（否则 403）；非成员（不在群里）→ 404；人数超限 → 400；被加的必须存在（404）
- `removeMember(deps, p: { conversationId; userId; targetId })`：owner/admin 可踢人；不能踢自己（退群走另一个接口）；owner 不能被踢
- `leaveGroup(deps, p: { conversationId; userId })`：非成员 404；**owner 退群时**若还有其他成员 → `transferOwner` 给最早的 admin（没有 admin 则最早的 member），并在返回值里标出 `transferredTo`；最后一个成员退出 → 群标记为 inactive（不物理删除）
- `renameGroup(deps, p: { conversationId; userId; name })`：owner/admin 才能改；名字 1–50 字

- [ ] **Step 1: 写失败测试**（覆盖 Review Focus 1/5 与所有校验分支）
- [ ] **Step 2-4: TDD 循环**
- [ ] **Step 5: 提交**

---

### Task 3: 群 HTTP 接口与消息发送者信息

**Files:** Create `apps/server/src/chat/groups.routes.ts`；Modify `chat/routes.ts`、`chat/messages.ts`、`app.ts`；Test `apps/server/test/group-routes.test.ts`

**Interfaces:**
- `POST /api/conversations/group` `{ name, memberIds }` → `{ conversation }`
- `POST /api/conversations/:id/members` `{ userIds }` → `{ added, skipped }`
- `DELETE /api/conversations/:id/members/:userId` → `{ ok: true }`
- `POST /api/conversations/:id/leave` → `{ ok: true, transferredTo?: string }`
- `PATCH /api/conversations/:id` `{ name }` → `{ conversation }`
- `GET /api/conversations/:id/members` → `{ members: Array<{ id, name, dept, role }> }`
- 消息列表与 WS `message` 事件增加 `sender: { id, name }`（群消息必需，单聊也一并返回，前端按需用）

- [ ] **Step 1: 写失败测试**
  - 未登录 → 401（全部）
  - member 调改名/加人/踢人 → 403
  - 非成员调任意群接口 → 404
  - 建群后 `GET /api/conversations` 里能看到，`type === 'group'`
  - 群消息的 `sender.name` 非空；单聊消息也有
- [ ] **Step 2-4: TDD 循环**
- [ ] **Step 5: 提交**

---

### Task 4: 扇出分级与 `read` 事件抑制

**Files:** Modify `apps/server/src/chat/bus.ts`（或路由里的钩子装配处）；Test `apps/server/test/group-fanout.test.ts`

**Interfaces:**
- `publishToMembers` 增加可选的 `suppressReadForLargeGroups` 逻辑：发 `read` 事件前查 `countMembers`，**> 100 则不发布**；`message` 事件不受影响。

- [ ] **Step 1: 写失败测试**（用假 bus）
  - 3 人群体：A 标已读 → 另外 2 人收到 `read` 事件
  - 150 人群体：A 标已读 → **没人**收到 `read` 事件；但 A 发消息 → 在线成员仍收到 `message`
- [ ] **Step 2-4: TDD 循环**
- [ ] **Step 5: 提交**

---

### Task 5: 前端建群与群消息展示

**Files:** Create `apps/web/src/components/GroupDialog.vue`；Modify `ChatView.vue`、`ConversationList.vue`、`stores/chat.ts`；Test `apps/web/src/lib/groupMembers.test.ts`（纯函数：成员去重/排除自己/上限校验）

- [ ] **Step 1: 写失败测试**（`normalizeMemberIds({ selfId, ids, max })` 的去重、排除自己、超限返回错误）
- [ ] **Step 2-4: TDD 循环**
- [ ] **Step 5: 交互**
  - 顶部加"建群"按钮 → 弹窗输入群名 + 从通讯录勾选成员 → 创建后跳进该群
  - 群会话的标题显示群名与人数；消息气泡上显示发送者名（自己的不显示）
  - 群信息面板：成员列表（带角色标记）、改名、拉人、踢人（仅 owner/admin 可见按钮）、退群
  - 被踢/退群后该会话从列表消失
- [ ] **Step 6: 手动验证**：三个账号建群、拉人、发消息、改名、踢人、退群
- [ ] **Step 7: 提交**

---

### Task 6: 部署与验证

- [ ] **Step 1: 迁移**（生产库 `migrate deploy`）
- [ ] **Step 2: 重建上线**
- [ ] **Step 3: 验证**：三账号群聊实时收发；150 人群看日志确认没有 read 广播；非成员访问群接口 404

---

## 完成标准

- `pnpm -r test`、`pnpm -r typecheck`、`pnpm -r build` 全绿。
- 能建群、拉人、改名、踢人、退群；群消息实时到达且显示发送者。
- member 无法执行管理操作（403）；非成员访问群接口 404。
- 被踢的人立刻收不到该群消息。
- `joinedSeq` 在入群时写入当时的 `lastSeq`（不是 0）。
