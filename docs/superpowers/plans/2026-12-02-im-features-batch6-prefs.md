# IM 能力扩展 · 批次 6：会话管理（置顶 / 免打扰 / 标注）

**Goal:** 让会话列表从"按时间排的一列"变成"我自己整理过的"。这是钉钉/微信里使用频率最高的一类操作。

**Architecture:** 偏好存在 `ConversationMember` 上（每人每会话一份），不新建表——它已经是"用户 × 会话"的关系，天然是放偏好的地方。

## Global Constraints

- 偏好是**每用户每会话**独立，不能影响同群其他人。
- 所有改为 `PATCH`，幂等。
- 排序规则固定为：**置顶优先 → 有 @ 我的 → 未读 → 最近消息时间**。这条要写进注释，否则以后没人说得清顺序为什么是这样。
- 现有 server 364 / web 190 测试必须继续通过。

## 数据

`ConversationMember` 增加三列（迁移 `member_prefs`）：
```
pinnedAt   DateTime?   // 置顶时间，null = 未置顶（用时间而不是 bool，便于多置顶排序）
mutedUntil DateTime?   // 免打扰截止时间，null = 不静音；用极大值表示"永久"
markedAt   DateTime?   // 手动"标记未读"，null = 无标记
```

## 接口

- `PATCH /api/conversations/:id/prefs` `{ pinned?: boolean, muted?: 'off'|'1h'|'8h'|'forever', markUnread?: boolean }`
  - 只改传了的字段（部分更新）
  - `pinned: true` → `pinnedAt = now`（重复调用不变，幂等）；`false` → null
  - `muted` 映射：`off` → null；`1h`/`8h` → `now + 时长`；`forever` → `now + 100 年`
  - `markUnread: true` → `markedAt = now`；任何人发消息或自己进会话后清空
- `GET /api/conversations` 每条增加 `pinned: boolean`、`mutedUntil: string | null`、`muted: boolean`（按当前时间算）

## 行为

- **排序**：`pinnedAt` 非空的排最前（按 `pinnedAt` 倒序），其余按现有规则（hasMention → unread>0 → lastMessage 时间）
- **免打扰**：`muted` 为 true 的会话，未读徽标改为**静默样式**（灰点而非数字），且不触发任何提醒/高亮；@ 提及仍然要穿透（设计常识：静音不该屏蔽直接点名）
- **标记未读**：`markedAt` 非空时该会话显示为未读（即使 `unread === 0`），进会话后清除
- **前端交互**：会话行悬停/右键菜单 → `置顶` / `免打扰（1 小时 / 8 小时 / 直到我关闭）` / `标记未读` / `移出列表`（本期"移出列表"不做，只占位说明下一阶段）

## 测试

服务端：
- 部分更新只改传了的字段
- `pinned: true` 两次 → `pinnedAt` 不变（幂等）
- `muted` 三种映射正确；`muted` 计算按当前时间
- 排序：置顶在前、多个置顶按置顶时间倒序
- **一个用户的偏好不影响同群其他成员**（最容易写错的一条）

前端（纯函数）：
- `sortConversations(list)` → 固定顺序（置顶 → @ → 未读 → 时间）
- `muteLabel(mutedUntil, now)` → `'免打扰 1 小时'` / `'已静音'` / `null`
- `shouldNotify({ muted, mentioned, selfId, senderId })` → 被 @ 时即使静音也返回 true；自己发的不提醒

## 不做

- "移出列表"（需要单独的隐藏表）
- 消息级别的免打扰
