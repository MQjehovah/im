# IM 第二阶段：核心体验升级设计（Phase 1）

日期：2026-12-21

## 1. 目标与范围

本阶段聚焦「日常高频体验 + 管理基座」，包含 6 项：

1. **消息编辑 + 搜索/未读体验升级**（原清单 #2）
2. **通知与免打扰设置中心**（#3）
3. **管理后台 Web 入口**（#5）
4. **群公告增强**（#10）
5. **在线状态与自定义状态**（#12）
6. **通话体验补充**（#20）

已确认的总体安排：
- 15 个功能点分 4 阶段推进；本阶段为 Phase 1。
- 群应用采用「内置插件框架 + 投票/接龙内置插件」，归 Phase 2，本阶段不做。
- Flutter 对齐归 Phase 4；移动端推送先做 App 内本地通知/角标。
- 所有能力复用现有 Fastify + Prisma/PostgreSQL + Vue 3 + Pinia + Element Plus 架构与设计 token。

本阶段不做：AI 助手 2.0、群知识库/RAG、事件中心、文件 2.0、会议增强、群应用/群待办 2.0、大群管理、Flutter 对齐（均在后续阶段）。

---

## 2. 功能一：消息编辑 + 搜索 / 未读体验

### 2.1 消息编辑

- 数据：`Message` 增加 `editedAt DateTime?`（迁移 `add_message_edited_at`）。
- 规则：
  - 仅发送者本人可编辑自己的 `type='text'` 消息；已撤回 400/403 按现有撤回错误口径；超过 5 分钟（`EDIT_WINDOW_MS = 5 * 60 * 1000`，与撤回窗口一致）返回 403「超过 5 分钟无法编辑」；卡片/附件/语音/图片消息不可编辑（400）。
  - 正文校验复用发消息规则：trim 后非空、≤4000 字；允许保留原 `replyTo`/`forwardFrom`/`mentions`；客户端可随 PATCH 传 `mentions`，服务端按会话成员过滤；不传时保留原 mentions。
  - 更新 `content.text` 与 `editedAt = now`，`seq`/`revokedAt`/附件不变；不物理删历史。收藏快照不回溯更新（快照语义不变）。
- API：`PATCH /api/messages/:messageId`（或 `PATCH /api/conversations/:id/messages/:messageId`，采用前者保持 `/api/messages/:messageId/reactions` 风格）body `{ text: string, mentions?: string[] }`。需登录；消息不存在/非成员统一 404「消息不存在」；非本人 403；校验顺序先成员后状态。
- 实时：成功后向会话成员广播 `{ type: 'message_updated', conversationId, message: MessageWithAttachment }`（含 `editedAt`、`reactions`、`attachment`）；`ChatRouteHooks` 新增 `onMessageUpdated`；前端就地替换消息并更新会话列表最后一条摘要。
- 返回/列表：`MessageWithAttachment` 增加 `editedAt?: string | null`；`listMessages`/`sendMessage` 返回；前端 `Message` 类型增加 `editedAt?: string | null`；气泡时间旁显示「已编辑」小标签（已撤回消息不显示）。
- UI：仅自己的、未撤回、5 分钟内、文本消息在悬停操作条与移动端长按菜单显示「编辑」；点击后在输入区上方显示编辑条（样式复用引用条）：原消息预览 + 输入框预填原文 + 「保存 / 取消」；保存调用 store `editMessage(messageId, text)`（重新提取 mentions），成功后退出编辑态；Esc 取消；切换会话/发送新消息时清空编辑态；编辑中禁止同时引用/编辑冲突（打开引用时自动退出编辑）。

### 2.2 搜索升级

- 服务端扩展 `GET /api/search/messages`：
  - 新参数：`conversationId?`（已有 service 支持但路由未透传，本轮透传并校验成员）、`senderId?`、`from?`/`to?`（ISO 时间，闭区间按 createdAt）、`cursor?`（keyset `<ISO>|<id>`，按 `(createdAt DESC, id DESC)` 翻页）、`limit` 默认 20 上限 50。
  - 仓储 `messages.search` 增加 senderId/from/to/before 游标条件，仍以 `ConversationMember` join 为唯一权限边界并排除 hiddenAt 非空与已撤回消息；返回 `{ results, nextCursor }`；保持旧的 `beforeSeq` 兼容（两者同时传时 cursor 优先或明确忽略）。
  - 结果仍返回会话名/类型、发送者、seq、±30 字高亮摘要、附件名、createdAt。
- Web `MessageSearch.vue`：
  - 增加范围切换「全部会话 / 当前会话」（当前会话时传 conversationId）、发送者过滤（当前会话/群成员选择，可从 store 缓存取；无缓存则输入姓名？简化为当前会话成员下拉 + 全局时不做发送者选择，或提供最近联系人；设计：发送者输入框按姓名/工号从通讯录或群成员过滤；默认空）。
  - 时间范围：快捷「不限 / 今天 / 近 7 天 / 近 30 天」。
  - 结果支持「加载更多」（nextCursor），显示是否还有更多；顶部条件 chips 可一键清除。
  - 搜索历史：localStorage `im:search-history`（最多 10 条、去重、可清空），输入聚焦且无关键字时展示最近搜索，点击回填并搜索。
  - 快捷键：`Ctrl/Cmd+K` 打开搜索浮层并聚焦输入（App/ChatView 全局监听，输入框内不误触；Esc 已有）；`Alt+↑/↓` 在会话列表切换相邻会话（可选实现，至少 `Ctrl/Cmd+K` 与搜索内键盘导航）。
  - 点击结果复用现有 `openSearchResult` 跳转、补齐历史、滚动高亮。

### 2.3 未读体验

- 服务端新增 `GET /api/conversations/:id/messages?afterSeq=<seq>&limit=<n>` 升序返回 `seq > afterSeq` 的消息（与现有 `beforeSeq` 互斥；非法参数忽略；成员校验）；仓储 `MessageRepo.listAfter`（Prisma/fake 同契约），含附件/发送者/reactions/editedAt。
- 打开会话逻辑（`stores/chat.ts` + `ChatView.vue`）：
  - `unread > 0` 时计算 `firstUnreadSeq = lastReadSeq + 1`。
  - 若最新一页已包含 `firstUnreadSeq`（`unread <= 一页条数`）→ 保持当前行为：展示最新页并 markRead 到实际可见最大 seq。
  - 若未读数超过一页：改为通过 `afterSeq = lastReadSeq` 加载**第一条未读起的一页**作为初始窗口，展示「N 条未读 · 回到最新」提示；消息区顶部/底部提供「回到最新」按钮（通过普通最新页加载替换窗口或合并）。
  - **已读推进只认连续区间**：客户端维护 `readFrontierSeq`（初始 = `conversation.lastReadSeq`）；仅当从 `readFrontierSeq + 1` 开始的消息已加载且用户查看过（初始页展示即视为已查看；向上/向下加载到连续下一批后推进），才调用 `/read` 推进 `lastReadSeq`；若点「回到最新」跳过中间未读，不得把 `lastReadSeq` 直接推到最新，保留未读提示并显示「还有 X 条未读未读」。
  - 消息列表保留「新消息分隔」与未读定位；打开会话时若从第一条未读开始，滚动到新消息分隔/第一条未读；重新加载/重连沿用 store 现有 gap 逻辑。
  - **发送消息例外**：用户在当前会话回复/发送消息视为明确「回到最新并已读」动作——客户端先切到最新窗口并滚动到底部，再按现有服务端 `sendMessage` 语义把发送者 `lastReadSeq` 推进到新消息 seq（剩余旧未读随之清零，不做 frontier 保留）。除发送外的自动已读/进入会话/滚动都不允许跳过未加载的连续未读区间。
- 列表/未读徽标仍由服务端 `unread = lastSeq - lastReadSeq` 计算，不引入新表。

---

## 3. 功能二：通知与免打扰设置中心

### 3.1 数据与 API

- 新增 `UserNotificationSetting`（Prisma，迁移 `add_user_notification_setting`）：
  - `userId String @id`
  - `desktopEnabled Boolean @default(true)`：桌面/浏览器系统通知
  - `soundEnabled Boolean @default(true)`：消息提示音
  - `mentionOnly Boolean @default(false)`：false=全部新消息提醒，true=仅 @我 与单聊提醒
  - `previewEnabled Boolean @default(true)`：通知正文是否显示消息内容（false 显示「你收到一条新消息」）
  - `dndEnabled Boolean @default(false)`
  - `dndStart String @default("22:00")` / `dndEnd String @default("08:00")`（`HH:mm`，支持跨零点）
  - `dndAllowMentions Boolean @default(true)`：免打扰期间 @我 仍提醒
  - `updatedAt DateTime @updatedAt`
- API（均需登录，仅当前用户）：
  - `GET /api/me/notification-settings` → 返回设置（不存在返回默认值并懒创建或直接返回默认）。
  - `PATCH /api/me/notification-settings` body 任意子集（zod 校验：`HH:mm` 格式、布尔类型等）→ upsert 并返回最新。
- 通知判定纯函数（前端 `lib/notificationPrefs.ts`，单测）：
  - 现有 `shouldNotify({muted, mentioned, selfId, senderId})` 与全局设置合并：自己/系统消息不提醒；单聊未静音按全局策略（全部/仅@与私聊：单聊总是提醒，群聊仅@时提醒）；群聊非@在 `mentionOnly` 下不提醒；会话静音保持原规则（@穿透，除非 DND？DND 下非@全静音，@受 `dndAllowMentions` 控制）。
  - `inDndWindow(now, start, end)`：支持跨午夜（start > end），start === end 视为不生效/关闭窗口；在窗口内按 `dndEnabled && !(mentioned && dndAllowMentions)` 抑制系统通知与提示音。
  - 提示音：前端 WebAudio 合成短提示音（不引入音频资源），仅在 `soundEnabled` 且最终允许通知时播放；播放失败静默。

### 3.2 前端设置中心

- 新增 `views/SettingsView.vue`（或从「我的」/rail 进入的设置页）：
  - 桌面 rail 底部/用户区增加「设置」入口（齿轮图标）；移动端 `MeView` 增加「通知与免打扰」入口进入同一页面（移动端可复用 App view `'settings'`，底部 tab 不新增，默认从「我的」进入返回）。
  - 分区：通知（桌面通知开关 + 当前浏览器权限状态/申请按钮、提示音、通知范围全部/仅@与私聊、消息预览）、免打扰（总开关、开始/结束时间选择、@我穿透）、测试通知按钮（发送一条本地测试通知，验证权限与开关）。
  - 保存即时调用 store `updateNotificationSettings(patch)`（乐观更新 + 失败回滚/提示）；登出清空状态。
- `stores/chat.ts` 集成：登录后加载设置；收到新消息私聊/群聊/被@时按上述纯函数判断是否调用 `notifyDesktop` 与提示音；通知正文按 `previewEnabled` 隐藏；保留会话静音、@穿透等既有行为。
- 桌面端 `notifyDesktop` 已支持点击通知打开会话；浏览器不支持/无权限时静默。`settings` 与桌面端/浏览器共用一份用户偏好（跨端同步）。

---

## 4. 功能三：管理后台 Web 入口

- 视图：新增 `views/AdminView.vue`（仅 `session.user?.isAdmin` 可见）；桌面 rail 增加「管理」入口（仅管理员显示），移动端「我的」增加管理员入口；非管理员不可见且直接调用后端仍 403。
- 后端补充轻量接口（可选但推荐）：
  - `GET /api/admin/overview`（管理员）：返回 `{ activeUsers, bots, apps, lastSyncedAt }`（`users.countActive`、`bots.list`、`apps.list`、`users` 最大 `syncedAt` 或同步记录），供概览卡片。
- 四个 Tab：
  1. **应用**：列表（名称、keyPrefix、启用状态、最近使用时间）；新建（名称 → 显示一次性明文 key + 复制）；改名/启用停用；轮换 key（确认后显示新 key 一次）；删除（二次确认）。复用 `/api/admin/apps`。
  2. **机器人**：列表（名称、模式、webhookUrl、绑定应用、启用状态）；新建 external 机器人（名称、webhookUrl、webhookSecret 可选、可选择已有 App 或自动创建；自动创建时展示一次性 `appKey`）；编辑（名称/webhookSecret/webhookUrl/绑定/启用）；删除；复用 `/api/admin/bots`。
  3. **目录同步**：显示概览（在职用户数、最近同步时间），「立即同步」按钮 + `force` 复选框（强制通过闸门），展示返回的 `total/created/updated/deactivated` 或 409 中文原因；复用 `POST /api/admin/sync`。
  4. **审计日志**：筛选（动作 action、操作者 actorId、起止时间）、分页加载更多（cursor）、表格列（时间、操作者、动作、目标类型/ID、详情摘要、IP）；「导出 CSV」按当前筛选条件逐页拉取（最多 1000 条，UTF-8 BOM，含提示），前端生成下载；复用 `GET /api/admin/audit`。
- 通用交互：加载骨架/空态/错误重试；删除/停用/轮换需确认；新 key 弹窗复制后关闭；按钮禁用防重复提交；移动端卡片/横向滚动表格不溢出。`admin.ts` 纯函数或组件内；关键 API 组装逻辑写测试覆盖（如 CSV 导出纯函数）。

---

## 5. 功能四：群公告增强

### 5.1 数据模型

- 新增 `GroupAnnouncement`（迁移 `add_group_announcement`）：
  - `id`, `conversationId`, `authorId`, `content String`, `status String @default("published")`（`scheduled | published | canceled`；草稿可选不强制）、`publishAt DateTime?`, `publishedAt DateTime?`, `pinned Boolean @default(true)`, `createdAt`, `updatedAt`；索引 `[conversationId, createdAt]`、`[status, publishAt]`。
- 新增 `GroupAnnouncementRead`：`announcementId`, `userId`, `readAt DateTime @default(now())`，`@@id([announcementId,userId])`。
- 兼容：`Conversation.announcement` 继续保存**当前置顶生效的已发布公告正文**（NULL 表示无置顶公告）；发布/取消/切换置顶时同步更新并广播 `conversation_updated`（既有事件字段 `announcement: string|null` 保持不变），旧客户端不受影响。历史/定时/已读由新表承担。
- **存量回填**：迁移 `add_group_announcement` 中把现有 `Conversation.announcement` 非空（trim 后非空）的会话回填为 `GroupAnnouncement`：`authorId = COALESCE(ownerId, '')`、`content = announcement`、`status='published'`、`pinned=true`、`publishedAt/createdAt/updatedAt = CURRENT_TIMESTAMP`、`id` 用确定性唯一字符串（如 md5(conversationId || announcement) 或 SQL 可用随机函数；仅需唯一）。回填后存量公告也可做已读确认/历史/已读统计。
- **编辑已发布公告与已读回执**：仅修改 `content` 时，在同一事务内删除该公告的 `GroupAnnouncementRead` 记录（成员需对修改后的内容重新确认，已读统计清零）；仅修改 `publishAt`/`pinned` 不清回执。
- **旧 `PATCH /api/conversations/:id/announcement`**：兼容保留。非空内容时更新当前 pinned 已发布公告行（无则新建一条立即发布的 pinned 公告），有内容变更时清空该公告已读回执并同步 `Conversation.announcement`、广播；空内容（trim 后为空）表示清空置顶公告：把当前 pinned 已发布公告置为 `pinned=false`（保留历史与已读记录）、`Conversation.announcement=null` 并广播 `conversation_updated`。

### 5.2 API 与定时发布

- `GET /api/conversations/:id/announcements?limit&cursor`：成员可查已发布/已取消（管理员/owner 额外可查 scheduled）；按 createdAt 倒序 keyset。
- `POST /api/conversations/:id/announcements`：owner/admin；body `{ content: 1..2000 字, publishAt?: ISO, pinned?: boolean }`。
  - `publishAt` 缺失或 ≤ now → 立即发布（创建 published 行、publishedAt=now，若 pinned 更新 Conversation.announcement，广播 `conversation_updated`）。
  - `publishAt > now` → status='scheduled'，不更新当前公告；到点由 sweeper 发布。
  - 若发布时 `pinned=true`，之前其他 pinned 公告置 `pinned=false`（保留历史）。
- `PATCH /api/conversations/:id/announcements/:announcementId`：owner/admin；可修改 content / publishAt / pinned；已发布公告修改内容同步更新 Conversation.announcement 并广播；取消定时（status=canceled）不广播当前公告；重新定时按规则处理。
- `POST /api/conversations/:id/announcements/:announcementId/read`：成员标记已读（幂等；若当前最新置顶公告是另一条，是否允许标记历史公告已读：仅允许对已发布公告标记，UI 主要对当前置顶公告展示）。
- `GET /api/conversations/:id/announcements/:announcementId/reads`：owner/admin 获取已读/未读统计及成员名单（`{ readCount, totalMembers, readUserIds, unreadUserIds }`，成员姓名可按需批量补；不暴露给普通成员）。
- 既有 `PATCH /api/conversations/:id/announcement` 保留兼容：内部创建/更新一条立即发布且 pinned 的公告并同步 `Conversation.announcement`（供旧前端/测试使用）。
- 定时发布：新增 `sweepScheduledAnnouncements(deps)`（查询 `status='scheduled' AND publishAt <= now`，条件更新为 published，设置 publishedAt、pinned 生效、更新 Conversation.announcement、广播 `conversation_updated` 与可选 `announcement_published`）；在 `app.ts` 定时器（每 30s，与呼叫 sweeper 类似，`.unref()` + onClose 清理）和 `GET /api/conversations` / announcements 查询前执行，测试可注入 now。

### 5.3 前端交互

- 顶部公告条：显示当前置顶公告（`conversation.announcement` 非空）；未读/未确认的当前用户看到「已读确认」按钮（点击 `POST .../read`，更新本行）；已读显示「已读」小标；点击展开完整公告与历史入口（管理员/owner 显示「管理公告」）。
- **群信息「公告」Tab（所有成员可见）**：GroupDialog 增加「公告」Tab（成员 / 群文件 / 群待办 / 公告），列出所有已发布公告（含未置顶/历史，按发布时间倒序；置顶项带标记）与当前用户的已读状态；每条已发布公告提供「已读确认」按钮（未读时高亮），未读公告数量可作为 Tab 角标。这样 `pinned=false` 或历史公告不会对普通成员不可见。管理员/owner 在该 Tab 额外看到定时中/已取消公告、新建/编辑/定时/置顶/取消操作与每条公告的已读统计/未读名单。
- 群信息面板 / 公告管理对话框（owner/admin）：
  - 编辑内容 + 字数计数；内置模板下拉（会议通知、值班安排、节假日提醒、制度更新等，插入后仍可编辑）；定时发布（datetime-local，可清空立即发布）；是否置顶；发布/保存/取消定时。
  - 当前公告「已读统计」：已读/未读人数与未读成员名单（点击刷新）；历史公告列表（含定时中/已发布/已取消状态、时间）。
- 定时公告到点通过 WS `conversation_updated` 自动刷新顶部公告；当前用户未读状态通过新接口 `GET announcements` 或列表元数据获取（响应用户是否已读当前 pinned 公告，例如 `announcementRead: boolean` 随会话列表返回或公告接口返回 latest 状态；设计选择：`GET /api/conversations/:id/announcements?limit=1` 返回 `current` 与 `read` 状态，ChatView 打开会话时加载一次，避免列表接口膨胀）。

---

## 6. 功能五：在线状态与自定义状态

### 6.1 在线状态

- 在线判定：服务端基于当前 WebSocket 连接（现有 `realtime.ts` 连接生命周期）；同一用户多设备以连接计数维护 `online = count > 0`；WS 连接建立/关闭时更新内存注册表；不考虑多实例部署（当前单实例；注释说明未来多实例改 Redis）。
- 手动状态（Prisma `UserPresence`，迁移 `add_user_presence`）：
  - `userId @id`, `status String @default("online")`（`online | busy | away | dnd`），`customStatus String?`（≤60 字，trim 空为 null），`customEmoji String?`（可选，≤16 码点），`customExpiresAt DateTime?`（**仅自定义状态文字/emoji 的有效期**；过期后只清空 `customStatus`/`customEmoji` 并把 `customExpiresAt` 置 null，保留手动 `status` 如 busy/away/dnd 不变，由读取时判断/定时清理），`updatedAt`。
  - 有效状态 = 用户不在线时返回 `{ online:false, status:'offline', customStatus: 过期则 null }`（客户端显示离线灰点）；在线时使用手动 status（默认 online）。
- API（需登录）：
  - `GET /api/presence?userIds=id1,id2...`：批量查询（最多 200 个 id，去重；非法/缺失返回 offline）；返回 `{ presences: Record<userId, { online: boolean; status: 'online'|'busy'|'away'|'dnd'|'offline'; customStatus: string|null; customEmoji: string|null; updatedAt: string|null }> }`。
  - `PUT /api/me/presence` body `{ status: 'online'|'busy'|'away'|'dnd', customStatus?: string|null, customEmoji?: string|null, ttlSeconds?: number|null }`：校验状态/长度/ttl（如 1h/4h/8h/24h/7d/不过期），upsert 并返回最新；`ttlSeconds` 只写 `customExpiresAt`，作用于自定义状态文字/emoji，不影响 `status` 字段。
  - 在线状态变化实时推送：`GET /api/presence` 轮询兜底（会话列表/联系人/当前会话成员每 30s 或焦点恢复时刷新）+ WS `presence_updated` 事件：当某用户在线状态或手动状态变化时，向**当前在线且正在查看的用户**推送？为控制复杂度，设计：前端在会话列表/通讯录/聊天区通过批量 `GET /api/presence` 获取并每 30s 轮询；WS `presence_updated` 在用户本人状态更新或连接变化时仅通过现有 bus 发布给该用户的直接会话对端 + 当前打开的群成员（由前端 `presence_watch` 可选实现）；最低保证：自己状态修改立即生效，打开会话/刷新后 30s 内显示最新状态。
  - 实现简化：`realtime.ts` 暴露 `isOnline`/连接事件回调，presence 路由/服务读取；前端 store `loadPresence(userIds)` 合并缓存。够用且不引入大规模广播。
- 前端展示：
  - 头像右下角在线状态点（绿 online / 红 busy / 黄 away / 紫/蓝 dnd / 灰离线；仅单聊/通讯录/名片/聊天头部显示；群头像不显示）。
  - 聊天头部：对方姓名旁状态点 + 自定义状态文字（在线/忙碌/离开/勿扰 + emoji + 自定义文字，超长省略，title 全量）；通讯录成员行/名片、UserCard 也显示。
  - 设置个人状态：桌面设置页/移动「我的」入口：状态选择（在线/忙碌/离开/勿扰）+ 自定义状态文字 + 可选 emoji + **自定义状态有效期**（1 小时/4 小时/今天/7 天/不限/清除，仅作用于自定义文字/emoji，不改状态选择）；保存调用 store；本人头像/名称区域同步显示自定义状态。
  - 自动离线不伪造：无 WS 连接显示离线；页面切后台仍可在线（WS 连接未断），由手动「离开」或 DND 表达。

---

## 7. 功能六：通话体验补充

- **通话质量指示**：
  - 扩展 `CallEngineState` 与 `livekitEngine`：监听 `RoomEvent.ConnectionQualityChanged` / `Room.connectionQuality`（本地与远端取较低/综合质量），映射 `excellent | good | poor | unknown`；监听 `RoomEvent.Reconnecting` / `Reconnected` 维护 `reconnecting: boolean`。
  - `CallOverlay` 顶部状态显示信号格图标 + 文案（良好/一般/较差，仅 poor/good 时显式提示，unknown 不显示）；重连中显示横幅「网络波动，正在重连…」，恢复后自动消失。
  - 提供网络建议提示（poor 时 title/提示「网络较差，可尝试关闭视频或切换网络」）。
- **桌面端来电全屏提醒**：
  - Electron preload/主进程新增白名单 IPC：`imDesktop.incomingCall({ callerName, mode })` / `imDesktop.clearIncomingCall()`；主进程收到 `incomingCall` 时：若窗口隐藏/最小化则 `show/restore/focus`，`win.setAlwaysOnTop(true, 'floating')` 并在 Windows 调用 `win.flashFrame(true)`（macOS bounce）；`clearIncomingCall` 取消置顶/flash；来电结束/接听/拒接/超时后渲染进程调用 clear。
  - 浏览器/PWA 下 no-op；保留 `IncomingCallDialog` 与提示音。桌面端来电即使窗口隐藏在托盘也能弹到最前。
- **未接来电快捷回复**：
  - `CallsView` 未接（或所有 1 对 1）记录行增加「回复」按钮（消息气泡图标），点击后打开对应会话并预填草稿（默认「刚在忙，没接到电话，稍后联系你。」），聚焦输入框由用户确认发送；不影响已有回拨按钮。
  - 支持预设快捷语（默认 3 条：稍后回你 / 马上回电 / 现在不方便，晚点联系）在按钮旁小菜单选择，选后打开会话并填入草稿；移动端同样可用。
  - App/ChatView 打开会话带草稿：`CallsView` emit `openChat(conversationId, draftText?)`，`App.openChat` 打开会话后调用 `chat.updateDraft(conversationId, draftText)` 并聚焦输入区（可通过现有 `chat.updateDraft` + 事件/nextTick；确保不覆盖已有非空草稿时提示或直接覆盖？设计：若已有草稿则不覆盖并只打开会话，避免丢失用户输入）。

---

## 8. 数据迁移与配置汇总

1. `add_message_edited_at`：`Message.editedAt DateTime?`
2. `add_user_notification_setting`：`UserNotificationSetting` 表
3. `add_group_announcement`：`GroupAnnouncement` + `GroupAnnouncementRead` 表及索引
4. `add_user_presence`：`UserPresence` 表

无新增必需环境变量；所有功能默认开启/有默认值。`im` 不是 Git 仓库，按现有方式同步源码、构建 `im-app` 镜像并执行 `prisma migrate deploy`；部署前备份数据库与源码。

## 9. 验收与测试

- 服务端：
  - 消息编辑：5 分钟内本人文本可改、超时/非本人/附件卡片/已撤回拒绝；WS `message_updated`；搜索/列表返回 editedAt 与更新后正文。
  - 搜索：筛选/分页/权限边界（非成员/hidden 排除/撤回排除）/日期与发送者条件；`afterSeq` 升序查询与权限。
  - 通知设置：GET 默认值、PATCH 校验与持久化、非法时间/长度 400、跨用户隔离。
  - 管理后台：`/api/admin/overview` 管理员 200/非管理员 403；现有 admin APIs 回归。
  - 公告：发布/定时/修改/取消/置顶切换、sweeper 到点发布、已读确认与统计权限、旧 PATCH 兼容。
  - 在线状态：batch 查询、PUT 状态/自定义状态/ttl 校验、WS 连接上下线影响 online、过期自定义状态不返回。
  - 通话：quality/reconnecting 状态映射纯函数测试；桌面 IPC 参数校验；快捷回复草稿逻辑纯函数测试。
- Web：
  - 纯函数单测：`notificationPrefs`（全局策略/免打扰跨零点/预览）、`search` 查询条件/历史、未读 frontier 计算、admin CSV 导出、presence 状态映射、call quick reply 预设。
  - 组件/构建：`vue-tsc --noEmit`、`IM_WEB_BASE=/im/ pnpm --filter @im/web build`、全部 Vitest 通过。
  - 人工/联调：消息编辑与已编辑标签；搜索筛选/历史/快捷键；大量未读会话打开不丢未读；设置中心跨端同步；管理员四个 Tab；公告定时与已读名单；在线状态/自定义状态展示；桌面来电置顶提醒与未接快捷回复。

## 10. 设计决定（实现者按此执行）

- 消息编辑窗口 5 分钟、仅文本、仅本人；收藏快照不随编辑更新。
- 搜索采用 keyset cursor 分页，新增筛选参数；搜索历史存 localStorage。
- 大量未读时默认从第一条未读页开始展示，已读只推进连续区间，不用一次 `/read` 吞掉未加载未读；但用户主动发送消息视作明确回到最新并已读，沿用服务端发送推进 `lastReadSeq` 的语义。
- 通知偏好落服务端 `UserNotificationSetting` 跨端同步；全局免打扰跨零点规则明确，@穿透可配置。
- 管理后台复用现有 `/api/admin/*`，仅新增 `/api/admin/overview` 概览；所有写操作二次确认。
- 公告以 `GroupAnnouncement` 存历史/定时/已读，`Conversation.announcement` 继续保存当前置顶公告正文以兼容旧客户端；迁移把存量公告回填为 published+pinned（authorId=ownerId/空串）；编辑正文清空已读回执；旧 PATCH 空内容只取消置顶并清空当前公告而不删历史；所有成员在 GroupDialog「公告」Tab 可看已发布历史并确认已读，定时发布由 sweeper 每 30s + 查询前兜底收口。
- 在线状态：WS 连接计数 + DB 手动状态/自定义状态；`customExpiresAt` 过期仅清自定义文字/emoji，不清手动状态；前端批量查询 + 30s 轮询兜底；离线不伪造在线。
- 通话质量与重连状态由 LiveKit 引擎事件暴露；桌面来电通过 IPC 置顶+闪烁；未接快捷回复只在会话无草稿时预填草稿。
