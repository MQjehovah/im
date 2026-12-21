# IM 功能扩展 · 批次 1：定向沟通与结构化消息

**Goal:** 让群聊"叫得到人"（@）、"说清在回哪句"（引用）、"信息能流动"（转发）、"能装下业务"（卡片消息）。

**Architecture:** 四条功能都落在消息模型上，所以一起做：`content` 扩展 `mentions` / `replyTo` / `forwardFrom` / `card`，`Message.type` 增加 `card`；渲染层统一按 `type` 分发。转发用**内容快照**而不是引用（设计文档 §6.8：跨会话引用会造成权限穿透）。

**Spec:** `E:\workspace_im\docs\superpowers\specs\2026-12-01-internal-im-design.md`（§6.8 转发与群文件、§6.2 content jsonb）

## Global Constraints

- **转发必须复制内容快照**，不能只存原消息 id——被转发到的人原本无权看原消息。
- **@ 只认 userId**，不认文本里的名字；解析在客户端做（输入 `@` 弹成员选择），服务端只存 `mentions: string[]`。
- 引用只存 `{ messageId, seq, senderName, preview }`，`preview` 截断到 60 字；**不留原文全量**，避免二次泄露。
- 卡片消息**本期只渲染、不执行动作**（`actions` 里的按钮显示为禁用态并注明"下一阶段"）。
- 所有新字段都在 `content` jsonb 里，**不加数据库列**（除 `type` 的新枚举值，无需迁移）。
- 现有 server 281 + web 92 测试必须继续全通过。

## Review Focus

1. **转发权限穿透**：A 把私聊内容转发到群，群里的人只能看到快照，不能借 `forwardFrom` 跳到原消息。
2. **引用越权**：引用一条对方看不到的消息时，服务端不能返回原文（只回允许的 preview）。
3. **@ 的未读语义**：被 @ 的会话在列表里必须有独立标识，且不能因为"进过会话"就自动清掉。
4. **卡片注入**：`card.fields` / `card.title` 里的内容必须走转义渲染，不能当 HTML。
5. **搜索边界**：`mentions` 里存的必须是本会话成员，否则等于给人打"假提醒"。

---

## Task 1: 消息 content 扩展与解析

**Files:** Modify `apps/server/src/chat/messages.ts`、`apps/web/src/lib/messageGroup.ts`、`apps/web/src/stores/chat.ts`；Create `apps/web/src/lib/content.ts`；Test 两端各一份

- `content` 允许字段：`text`、`attachmentId`、`mentions?: string[]`、`replyTo?: { messageId; seq; senderName; preview }`、`forwardFrom?: { conversationName; senderName }`、`card?: { title; text?; fields?: Array<{label;value}>; actions?: Array<{label;kind}> }`
- 服务端校验：`mentions` 必须是本会话成员（否则剔除并记日志，不报错——避免客户端一个陈旧列表就让发送失败）；`replyTo.preview` 截断 60 字；`card.fields` 最多 8 条、每条 label ≤ 20 字 value ≤ 200 字
- 纯函数（可测）：`parseMentions(text, members)`、`truncatePreview(text, 60)`、`buildCard(input)`、`isSafeCard(card)`

---

## Task 2: @ 提及（含未读标识与高亮）

**Files:** 服务端 `chat/messages.ts`（存 mentions + 列表返回）；前端 `ChatView.vue`（@ 选择器、渲染高亮）、`ConversationList.vue`（@ 未读标识）、`stores/chat.ts`

- 输入框输入 `@` → 弹出本会话成员选择（键盘上下 + 回车）；选中后插入一个不可分割的 token
- 发送时把 token 转成 `mentions: [userId]`，文本里保留 `@姓名` 供显示
- 消息渲染：被 @ 到的名字用强调色；**自己是其中之一时，整条消息左侧有一条强调色竖线**
- 会话列表：该会话有"我被 @"且未读时，显示 `[有人@我]` 红字前缀（用强调色）并置顶排序优先
- 数据：`GET /api/conversations` 返回 `hasMention: boolean`（当前用户在该会话未读区间内被 @ 过）

---

## Task 3: 引用回复

**Files:** 服务端 `chat/messages.ts`；前端 `ChatView.vue`、`stores/chat.ts`

- 消息悬停操作里加"回复"→ 输入区上方出现引用条（发送者 + 60 字 preview + 关闭）
- 发送时带 `replyTo: { messageId, seq, senderName, preview }`
- 渲染：气泡内顶部一条细左边线 + 小字引用块；点击引用块 → 滚动到原消息并短暂高亮（原消息不在已加载范围内时，先加载该段再跳）
- 服务端：`replyTo.messageId` 必须属于**同一会话**，否则剔除 `replyTo`（不报错）

---

## Task 4: 转发（单条 + 合并）

**Files:** 服务端 `chat/messages.ts`；前端 `ChatView.vue`、`components/ForwardDialog.vue`、`stores/chat.ts`

- 消息悬停加"转发"；多选模式下可"合并转发"
- 弹窗：搜索并勾选目标会话（单聊或群）→ 发送
- **单条转发**：新消息 `content.text` 复制原文，`forwardFrom = { conversationName, senderName }`；渲染时顶部显示"来自 XX 的转发"
- **合并转发**：新消息 `type='card'`，`card = { title: '聊天记录', fields: [每条 {label: 发送者+时间, value: 摘要}] }`（最多 20 条），点击展开看全部快照（本地渲染，不再请求服务端）
- 服务端：转发就是一条普通消息，**不需要新接口**；但 `POST /messages` 需要接受 `forwardFrom` 与合并转发的 `card`

---

## Task 5: 结构化卡片消息

**Files:** 服务端 `chat/messages.ts`（`type='card'` 校验）；前端 `components/CardMessage.vue`、`ChatView.vue`

- 卡片渲染：标题（600 字重）、正文、字段表（label 左、value 右，最多 8 行）、动作按钮（本期 disabled + `title="下一阶段"`）
- 宽度限制与普通气泡一致；长 value 换行
- 发送入口：本期**只提供接口**，不做"写卡片"的 UI（业务系统通过 API 发）。前端能渲染即可
- 提供一个内部测试用的 `POST /api/conversations/:id/messages` 示例 body 写进 README，方便后续接业务系统

---

## 完成标准

- 群里能 @ 到人，被 @ 的人看到高亮与列表标识
- 能引用某条消息回复，点引用能跳回原消息
- 能把消息转发到别的会话（含合并多条），被转发方看不到跳回原消息的入口
- 能渲染卡片消息，字段与动作按钮不撑破气泡
- `pnpm -r test` / `typecheck` / `build` 全绿
