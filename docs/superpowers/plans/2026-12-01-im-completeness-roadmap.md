# IM 阶段一功能差距分析与下一批路线图

日期：2026-12-01
评估基线：`HEAD = 84f7934`（`feat(im): 群聊界面与成员管理`）
工作区快照：**2026-12-01 19:10:35**（含并行执行流**未提交**的"消息撤回"端到端实现）

> **并发变更提醒**：评估期间（19:05–19:10）另一个执行流已经把"撤回"从数据层做到前端：`schema.prisma`、`repos/{types,prisma}.ts`、`chat/{messages,routes,attachments}.ts`、`app.ts`、`web/src/{stores/chat.ts,views/ChatView.vue,lib/messageGroup.ts,lib/recall.ts}`、两个新测试文件、一个新迁移，全部**未提交**。截至 19:10：`pnpm -r test` 绿，但 `pnpm -r typecheck` 因新测试文件报错而红（见附录 D）。本文把撤回记为"已收口、待合并"，**不计入 blocker**；合并前请重跑门禁。

> **口径**：不看计划文档的自述，只认代码。路由必须在 `app.ts` / `*.routes.ts` 找到注册；字段必须在 `schema.prisma` + `migration.sql` 找到；UI 必须在 `apps/web/src` 找到入口。缺失项用"在 `apps/server/src`、`apps/web/src`、`prisma`、`infra` 内 grep 无命中"表述（已排除 `node_modules`）。

---

## 1. 一句话结论

**聊天主干通了，但离"团队真能日常用"还差一整层。**

- **能用**：登录、找人、单聊、群聊、发文字/图片/文件/语音、实时推送、断线重连补拉、未读数字、附件权限隔离、5 分钟内撤回（未提交）。
- **不能用**：设计文档 §6.8 列出的 11 项"不是 nice-to-have"的体验里，**只有"未读红点与数字"真正可用**；"已读位置"只做到服务端记账、UI 不展示回执；其余 9 项（@、搜索、置顶/免打扰、引用、转发、群文件、通知、正在输入、链接预览）**全部为 0**。
- **不能推全公司**：§8 要求的 TLS、限流、审计、备份**四项全空**；§11 的验收项"1GB 文件不中断""AI 在群里被 @ 能回答"**没有实现路径**。
- **量级**：**11 条 blocker**、6 个批次、30 个任务。做完批次 0–2 = 20–50 人试点可用；做完批次 3–5 = 全公司可推。

---

## 2. Blocker 清单

> 判定标准：缺了会造成"找不到人或找不到话 / 通知不到 / 消息不可挽回 / 安全合规事故 / 阶段一验收不通过"。

### 2.0 评估期间已收口（不再计入 blocker）

**消息撤回**（§6.3）：服务端与前端均已实现（未提交）。
证据：`Message.revokedAt`（`schema.prisma:88`）、迁移 `20261201110514_message_recall`、`MessageRepo.revoke()`（`repos/types.ts:214-225`）、条件更新（`repos/prisma.ts:596-618`）、5 分钟窗口与归属校验（`chat/messages.ts:15, 287-321`）、路由（`chat/routes.ts:246`）、`message_revoked` 推送（`app.ts` 未提交 diff）、撤回后禁止下载附件（`chat/attachments.ts:255-256`）、前端就地替换与失败回滚（`web/src/stores/chat.ts` 的 `applyRevoked` / `recall`）、UI（`web/src/views/ChatView.vue` 未提交 diff）、测试 `test/message-recall.test.ts` + `web/src/lib/recall.test.ts`。
**剩余动作**：修 `typecheck`、合并、回归（见批次 0.1）。**编辑**仍是缺口，见 I1。

### 2.1 日常使用阻断

#### B1 @ 提醒（§6.8）

- **设计原文**：§6.8「已读位置、正在输入、**@ 提醒**、未读红点与数字……这些不是"nice to have"。缺了它们，团队第一周就会切回钉钉。」
- **现状**：完全没做。
  - 消息内容被写死成 `content: { text: string }`（`apps/web/src/lib/messageGroup.ts:41`；服务端只写 `{ text }`），没有 `mentions` / `mentionAll`。
  - 输入框没有成员选择器；正文按纯文本插值渲染（`ChatView.vue:549`），没有解析与高亮。
  - 会话列表没有"有人@我"标记；未读没有 @ 优先级。
  - grep `mention|mentions` 在业务代码无命中。
- **影响**：blocker。500 人群里无法定向叫人，群聊只能"广播+刷屏"。
- **涉及文件**：`chat/messages.ts`、`chat/routes.ts`、`web/src/lib/messageGroup.ts`、`web/src/views/ChatView.vue`、`web/src/components/ConversationList.vue`。

#### B2 消息搜索（§5.19、§5.7、§6.8）

- **设计原文**：§5.19「搜索是"我参与的会话"范围内的全局搜索，界面上明示"只搜得到你有权查看的内容"」；§5.7「中文检索用 pg_bigm 扩展；装不上就退化为 pg_trgm + ILIKE」。
- **现状**：只有**人员**搜索。
  - 唯一搜索接口 `GET /api/users?q=`（`directory/routes.ts:48-72`），底层是 `User.name/ssoSub` 的 ILIKE（`repos/prisma.ts:230-250`）。
  - 没有消息搜索路由（`app.ts:288-297` 注册的 6 组路由里没有）；`app.ts` 无 `/sync`、无搜索。
  - 迁移里没有任何 `pg_bigm` / `pg_trgm` / GIN 索引，只有 `Message_conversationId_createdAt_idx`。
  - 全仓 grep `search` 在服务端只命中人员搜索（`repos/types.ts:45`、`directory/routes.ts:59`）。
- **影响**：blocker。"上周关于 X 的结论是什么"做不到，团队会回去翻钉钉；也是 §7 AI 检索与 §11 验收（"可点击引用的原消息"）的前置。
- **涉及文件**：新迁移（扩展 + `content` GIN）、`chat/search.ts`（新）、`chat/routes.ts`、`web/src/views/ChatView.vue`。
- **风险**：`CREATE EXTENSION pg_bigm` 需要超级用户；生产 `im_app` 角色大概率没有权限，部署前必须先验证，否则只能降级 `pg_trgm + ILIKE`。

#### B3 通知链路（§6.6、§6.8）

- **设计原文**：§6.6「阶段一：Electron 常驻托盘进程，窗口关闭后仍能收到通知并唤起；Web 端只做页面内通知。」§6.8 把"本地通知"列为硬指标。
- **现状**：**三层全空**。
  - Web 页面内：无 `Notification` API、无 `document.title` 未读角标、无声音提示（`apps/web/src` grep `Notification|document.title` 无命中）。
  - 浏览器标签页：切到后台只剩会话列表红点（`ConversationList.vue:96-102`），标题不变。
  - Electron：仓库没有桌面端工程（`apps/` 下只有 `server`、`web`），根/子 `package.json` 无 `electron` 依赖。
- **影响**：blocker。IM 是后台常驻工具；没有通知就必须一直盯着页面，第一天就会被判定"不如钉钉"。
- **涉及文件**：`web/src/stores/chat.ts`（未读聚合）、`web/src/App.vue`（标题/角标）、新增 `apps/desktop`、`infra/README.md`（分发说明）。
- **边界**：Web Push / Service Worker / APNs 属阶段二（§5.20），本批不做。

#### B4 转发（单条 + 合并）与引用回复（§6.8）

- **设计原文**：§6.8「**消息转发（单条 + 合并转发）**」；实现要点「转发用内容快照，不用消息引用……合并转发生成一条 `forward_bundle` 类型消息」；同节列"引用回复"。
- **现状**：完全没做。
  - `MessageType` 只有 `text|image|file|voice`（`chat/messages.ts:22`），无 `forward_bundle`。
  - 无 `forwarded_from`、无 `reply_to`、无引用快照；`content` 仍只有 `text`。
  - grep `forward|reply_to|quote` 在业务代码无命中。
- **影响**：blocker（按设计文档自己的标准：§6.8"缺了它们，团队第一周就会切回钉钉"）。没有转发只能截图。
- **涉及文件**：`chat/messages.ts`（快照构造/校验）、`chat/routes.ts`、`web/src/views/ChatView.vue`、`web/src/components/ConversationList.vue`（转发选会话）。
- **注意**：必须做**内容快照**；跨会话引用会造成权限穿透（设计已明确）。

#### B5 群成员 / 会话变更的实时同步 + 系统消息（§6.2、§6.3、§6.4）

- **设计原文**：§6.2「`user_events` 是每个用户的增量事件流（`message_new` / `message_updated` / `message_revoked` / `read` / `member_changed` / `conversation_new`），保留 30 天」；§6.3「先 `GET /sync?after=<cursor>` 拿增量事件流……再对受影响的会话拉消息体」。
- **现状**：缺"信任相关"的那一半。
  - 没有 `user_events` 表，没有 `GET /sync`（全仓 grep `user_events|/sync` 无命中）。
  - WS 事件 HEAD 只有 `message` / `read`（`realtime.ts:74-77`、`app.ts:114-123`）；工作区新增 `message_revoked`，仍**没有** `member_changed` / `conversation_new`。
  - 拉人/踢人/改名/建群都不发事件：`groups.routes.ts:52-59` 的 6 个路由只有 HTTP 响应；`ChatRouteHooks`（`chat/routes.ts:86`）只有 message/read/revoked。
  - 没有 `type='system'` 消息（`MessageType` 不含 `system`），时间线里没有"XX 加入/退出/群名改为 YY"。
  - 结果：A 把 B 拉进群，B 不刷新永远看不到；A 被踢后界面还留着会话，直到发消息 404；改名同理。
- **影响**：blocker。成员列表与时间线对不上，用户会认为系统"丢人/丢消息"。
- **涉及文件**：`schema.prisma`（`user_events` 或等价的 per-user 事件游标）、`chat/{groups,groups.routes,realtime,bus}.ts`、`app.ts`、`web/src/stores/chat.ts`。

### 2.2 安全与合规阻断（§8）

#### B6 审计日志（§6.4、§8、§11）

- **设计原文**：§6.4「`audit_logs` 记录：群成员变更、文件导出/下载、bot 入群、管理员操作」；§11「有可用的审计日志，能回答'谁在什么时候下载了哪个文件'」。
- **现状**：**零**。
  - 没有 `AuditLog` 模型/迁移/写入点/查询接口。
  - 附件下载（`chat/attachments.routes.ts:244-316`）只做鉴权与流转，不记日志（只有失败时 `request.log`）。
  - 群成员变更（`chat/groups.ts:115-224`）不写审计；`/api/admin/sync`（`directory/routes.ts:85-118`）不写审计。
  - grep `audit` 在业务代码无命中。
- **影响**：blocker（合规/信任）。§8 的"全量审计 + 导出留痕"是空的，§11 验收直接失败。
- **涉及文件**：`schema.prisma` + 迁移、`repos/{types,prisma}.ts`、`chat/{attachments.routes,groups,groups.routes}.ts`、`directory/routes.ts`、新 `admin/audit.routes.ts`。

#### B7 传输层 TLS（§8）

- **设计原文**：§8「所有传输强制 TLS；文件下载用短期签名 URL。」
- **现状**：
  - `infra/docker-compose.yml:12-14` 直接把 `8095:8095` 暴露到宿主机，没有 Caddy / 反代 / 证书；`infra/README.md:149` 的验收命令是 `http://192.168.31.45:8095`。
  - 因为明文 HTTP，compose 显式设 `SESSION_COOKIE_SECURE: 'false'`（`docker-compose.yml:27`）。
  - 结果：**会话 cookie（`im_sid`）与全部聊天内容在局域网明文传输**；同网段抓包即可冒充会话。
- **影响**：blocker。内网不是安全边界；推全公司前必须上 TLS。
- **涉及文件**：`infra/docker-compose.yml`、新增 `infra/Caddyfile`、`infra/README.md`、`.env.prod` 示例、`config.ts`（`PUBLIC_ORIGIN` 同步改成 https 域名，否则 WS Origin 校验会拒绝）。

#### B8 限流（§8）

- **设计原文**：§8「限流：登录、发消息、上传分别限流（Redis 计数）。」
- **现状**：完全没有。
  - `apps/server/package.json` 无 `@fastify/rate-limit` 或任何限流依赖；`app.ts` 未注册相关插件。
  - `/api/auth/login`（`auth/routes.ts:86-107`）无频率限制；发消息无频率限制；`POST /api/attachments`（`attachments.routes.ts:144-242`）无频率限制，只限制单文件 50MB 与 part 数。
  - grep `rateLimit|rate-limit|429` 无命中。
- **影响**：blocker（上线前）。登录可被刷；单账号可无限发消息/传 50MB 文件，把 Postgres/MinIO/带宽打满。
- **涉及文件**：`apps/server/package.json`、`app.ts`、`chat/{routes,attachments.routes}.ts`、`auth/routes.ts`、`config.ts`。

#### B9 备份与恢复（§8、§11）

- **设计原文**：§8「备份：每日 `pg_dump` + MinIO 版本化；恢复演练要真实做过一次。」
- **现状**：
  - 仓库内没有备份脚本/定时任务（`infra/` grep `pg_dump|backup|备份` 只命中设计文档本身；`infra/README.md` 无备份章节）。
  - `docker-compose.yml` 只有 `im` 一个服务，Postgres/MinIO 是外部机器（`infra/README.md:4`），其备份策略不在仓库里、无法审计。
  - 没有 MinIO 版本化配置。
- **影响**：blocker（数据丢失不可接受）。误删/迁移失败时没有可执行的恢复路径。
- **涉及文件**：`infra/`（backup 脚本 + 定时）、`infra/README.md`（恢复步骤 + 演练记录）。

### 2.3 阶段一验收阻断（不影响日常聊天，但 §11 过不了）

#### B10 AI 最小闭环（§7、§11 第 4 条）

- **设计原文**：§7「阶段一的 AI 不是全量分析，而是**验证'AI 是系统成员'这件事成立**」；§11「AI 在群里被 @ 后，能回答'上周关于 X 的结论是什么'，并给出可点击引用的原消息。」
- **现状**：**完全没开始**。
  - `User` 没有 `type`（human|bot）字段（`schema.prisma:14-27`），无法创建 bot。
  - 没有会话摘要表、没有 `message_embeddings`、没有 LLM 网关配置（`config.ts:58-133` 无任何 AI/LLM 环境变量）。
  - 没有流式消息（`content` 无 `streaming` 状态，`realtime.ts` 无 delta 事件）。
  - grep `bot|llm|openai|embedding|summary` 在业务代码无命中。
- **影响**：阶段一验收 blocker（不是日常聊天 blocker）。按 §11 字面标准，当前**不能验收通过**。
- **涉及文件**：`schema.prisma`（`users.type`、`conversation_summaries`、`message_embeddings`）、`config.ts`、新 `ai/`、`chat/realtime.ts`、`web/src/views/ChatView.vue`。

#### B11 1GB 文件断点续传（§5.12、§6.5、§11 第 3 条）

- **设计原文**：§5.12「文件上传用 S3 multipart 断点续传，单文件上限 2GB……8MB 分片、失败只重传单分片、合并后校验」；§11「1GB 文件上传不中断、不撑爆服务端内存。」
- **现状**：实现与设计**相反**。
  - 单文件硬上限 **50MB**（`chat/attachments.ts:15`），图片 20MB、语音 10MB。
  - 上传是"一次 multipart 打到 Node → 落临时盘 → 整流传 MinIO"（`attachments.routes.ts:153-241`、`storage/s3.ts:75-79`）；没有分片会话、没有 `uploads` 表、没有断点续传、没有预签名直传。
  - 附件计划文档把 50MB 写成硬约束，属于**计划对设计的主动偏离**，需要需求方明确：改设计还是改实现。
- **影响**：阶段一验收 blocker（§11 明确 1GB）。日常体验上，50MB 会挡住视频、安装包、设计稿。
- **涉及文件**：`schema.prisma`（`uploads`）、新 `storage/multipart.ts`、`chat/attachments*.ts`、`config.ts`、`web/src/stores/chat.ts`（分片重试 UI）。

---

## 3. Important 清单（影响体验，但可以先上）

### I1 消息编辑（`message_updated`）（§5.14）

- **设计原文**：§5.14「消息在两种情况下可以更新：发送者在窗口内编辑文本、bot 流式输出的内容。引入 `message_updated` 事件；`seq` 只在插入时分配，之后永不改变。」
- **现状**：完全没做。`MessageType` 只有四种（`chat/messages.ts:22`）；无 `editedAt` 字段；HEAD 的 WS 事件只有 `message`/`read`（`realtime.ts:74-77`），工作区新增 `message_revoked` 但没有 `message_updated`；无编辑路由、无 UI。
- **影响**：important。人类编辑是便利功能（撤回已覆盖最坏情况），但 **`message_updated` 协议是 §7 bot 流式回答的硬前置**，不能等到做 AI 时才补。

### 其他 Important（I2–I15）

| # | 事项 | 设计依据 | 现状与证据 | 影响 |
|---|---|---|---|---|
| I2 | **已读回执展示** | §6.8「已读位置」 | 服务端有 `lastReadSeq` 与 `read` 事件，前端只存不显示：`stores/chat.ts:249` 的 `peerReadSeq` 注释「本期只记在状态里，界面暂不展示」；`ChatView.vue` 未引用它。群聊更彻底：`GroupMemberProfile` 不含 `lastReadSeq`（`chat/groups.ts:251-256`），没有接口能查"谁读了这条"。 | 单聊看不到"已读/未读"，群聊无法确认是否触达。 |
| I3 | **置顶 / 免打扰** | §6.8 | `Conversation` 无 `pinned` / `muted`（`schema.prisma:42-60`），无接口、无 UI；grep `pinned|mute` 无命中。 | 会话多了无法治理；免打扰缺失会让通知问题更痛。 |
| I4 | **群文件列表 + 收藏** | §6.8 实现要点 | 没有按会话列附件的接口（附件路由只有 `POST /api/attachments`、`GET /api/attachments/:id`，`attachments.routes.ts:127-135`）；`Attachment` 无 `conversationId`，只能经 `Message` join；无 `file_favorites` 表、无 UI。 | 群里发过的文件找不回来。 |
| I5 | **表情包** | §4 能力清单、§6.2 `sticker_packs`/`stickers` | 两张表都不存在；`MessageType` 无 `sticker`；无接口、无 UI；grep `sticker` 无命中。 | 表达力缺口，不影响事务沟通。 |
| I6 | **群管理员授权 + 群公告** | §6.4「群角色 owner/admin/member。成员管理、群公告需要 admin 以上」 | `admin` **无法被主动任命**：`groups.routes.ts:52-59` 没有改角色接口；`addMembers` 一律写 `member`（`repos/prisma.ts:440-448`）；只有 `transferOwner` 会把旧 owner 降为 admin（`repos/prisma.ts:501-508`）。`Conversation` 无公告字段。 | 除群主外没有可任命的管理者；公告只能群发。 |
| I7 | **停用用户在其会话里的提示** | §6.9「离职处理」 | 本人登录会被拦（`auth/session.ts:167-180`，WS 30s 内心跳断开 `realtime.ts:172-188`），但**别人看不到**：`ConversationPeer` 只有 `id/name/dept`（`chat/conversations.ts:17-21`），会话接口不返回对方 `status`；`ChatView.vue:439` 头部无停用标记；`sendMessage` 不校验对方状态。 | 给离职同事发消息等回复，浪费时间和信任。 |
| I8 | **会话列表"最后一条消息"仍两侧 N+1** | §6.3、§6.2 未读聚合 | 服务端逐会话 `findLast`，单聊再 `memberIds` + `findById`（`chat/conversations.ts:55-79`）；前端再逐会话 `GET ...?limit=1`（`stores/chat.ts:359-400`，并发 4），群再加一次成员列表（`stores/chat.ts:434-456`）。`listForUser` 无分页（`repos/prisma.ts:349-365`）。 | 会话越多首屏越慢；50 人以上明显。应由 `GET /api/conversations` 直接返回 `lastMessage` 与 `memberCount`。 |
| I9 | **重连补拉不完整** | §6.3 两段式、§11「断网 10 分钟后历史完整补齐」 | 没有 `/sync` 游标；重连只做"全量会话列表 + 当前会话最多 3 页"（`stores/chat.ts:119` 的 `MAX_BACKFILL_PAGES=3`）。10 分钟内活跃群 >90 条时，缺口只能手动点"加载更多"（`ChatView.vue:501`）。 | 高峰期断网/休眠回来会缺一段，用户不一定知道要点。 |
| I10 | **未读语义：打开即整段已读** | §6.2「`last_read_seq` 表示已读位置」 | `markRead` 取"已加载消息的最大 seq"（`stores/chat.ts:595-621`）。打开 100 条未读只加载最新 30 条，`lastReadSeq` 直接跳到 100、红点清零，前 70 条从未看到（仍显示"还有 70 条未加载"）。 | 红点数字会"骗人"；重要消息可能被跳过。需要"跳到第一条未读"或按可视区域推进。 |
| I11 | **会话静默刷新缺失** | §6.9 第 3 条「12 小时……后台静默刷新」 | 只有 12h 固定 TTL（`config.ts:186-187`、`auth/session.ts:44-59`）；`auth/routes.ts` 只有 login/callback/me/logout，无 refresh；任何 401 直接 `user=null` 回登录门（`stores/chat.ts:326-332`），`reset()` 清空草稿与在途附件（`stores/chat.ts:1362`）。 | 连续使用超过 12 小时或第二天打开必被踢回登录门；正在打的字会丢。 |
| I12 | **图片缩略图 / 异步队列** | §6.5（`sharp` + 队列）、§6.7 BullMQ | 无 `sharp`、无 BullMQ、无 worker 入口；`index.ts:132-142` 只有两个 `setInterval`（目录同步、孤儿附件清理）。图片按 1600px 原图直接进气泡（`MessageAttachment.vue:71-77`）。 | 弱网/多图时卡；也没有"会话摘要/索引写入"的落点，AI 阶段会被卡。 |
| I13 | **附件 Range 支持** | §6.5、§11 1GB 不中断 | 下载响应只设 `Content-Type/Length/Disposition/nosniff/Cache-Control`（`attachments.routes.ts:307-315`），无 `Accept-Ranges`、不处理 `Range`、不返回 206；grep `Range` 在服务端无命中。 | 语音不能可靠拖动；大文件断点下载/续传无从谈起。 |
| I14 | **集成测试被跳过 / 无 CI** | §3「代码全部由 AI 编写」 | `chat-repos.integration.test.ts` 在未设 `TEST_DATABASE_URL` 时整文件 SKIP；仓库无 `.github`/CI；`pnpm -r typecheck` 只靠本地人工跑。 | SQL 层（seq 事务、撤回条件更新、迁移）没有自动验证；本次就出现"测试绿但 typecheck 红"（附录 D）。 |
| I15 | **500 人群消息扇出** | §5.18（只限制了 read） | 每条消息 `memberIds` 查库后逐成员 publish（`chat/bus.ts:448-470`）：500 人群 = 每条 500 次 Redis publish；10 条/分钟 = 5000 publish/分钟。 | 大群拖慢实时链路；阶段二加机器前需按群订阅或批量 publish。 |

---

## 4. Nice-to-have

| # | 事项 | 说明 / 证据 |
|---|---|---|
| N1 | **正在输入** | §6.8 列出；无 typing 事件、无 UI（grep `typing` 无命中）。可先只在单聊/小群做。 |
| N2 | **在线状态（presence）** | §6.6 要求"用户 × 设备、带 TTL"；完全没有（grep `presence` 无命中）。 |
| N3 | **头像** | §6.2 `users.avatar` / `conversations.avatar` 均无字段；前端用姓名首字（`ConversationList.vue:33-35`）。 |
| N4 | **管理端 UI** | 只有 `POST /api/admin/sync`（`directory/routes.ts:85-118`），无页面入口，管理员只能 curl。 |
| N5 | **Session 过期清理** | `deleteExpired` 已实现（`repos/prisma.ts:309-312`）但**从未被调用**（全仓仅定义与 fake）；`Session` 表无限增长。 |
| N6 | **消息 id 用 ULID** | §6.2 写"客户端消息 id 用 ULID"；实现是 `uuid()`（`schema.prisma:78`）。排序只认 `seq`，无功能影响。 |
| N7 | **链接预览** | §6.8 明确"可延后"，当前无。 |
| N8 | **代码规范 / 文档入口** | 无 eslint/prettier 配置（只有零散 `eslint-disable`）；仓库根无 README。 |
| N9 | **消息归档 / 保留策略** | §10 明确"待定"；无归档/清理/导出。属需求未定。 |
| N10 | **签名下载 URL** | §6.5/§8 要求"带签名时效的 URL"；当前是 API 代理流（`attachments.routes.ts:262-315`），鉴权更严但占服务端带宽。做 2GB 时必须改成预签名直连。 |

---

## 5. 阶段二 / 三的边界（明确不在当前范围）

以下内容**不要排进阶段一**，也不要用它们解释阶段一的缺口：

- **音视频**：LiveKit/SFU、1 对 1 与群通话、屏幕共享 —— §9 阶段二。
- **Flutter 手机端、Web Push（Service Worker + VAPID）、APNs/FCM** —— §5.20、§9 阶段二。
- **消息表按月分区** —— §6.2 明说"为阶段二留的口子"，§9 阶段二。**"没有分区"不算阶段一差距**；阶段一只需保留 `(conversation_id, created_at)` 索引（已有）。
- **搜索迁移到 Meilisearch/OpenSearch** —— §9 阶段二。阶段一只需要 `pg_bigm`（或 `pg_trgm` 降级）。
- **全量索引管道**（Office/PDF 解析、OCR、embedding 入 pgvector）—— §9 阶段三。
- **主动分析 / 每日简报 / 多步智能体 / 定时任务** —— §9 阶段三。
- **AI 全量分析**：不属于阶段一；但 **AI 最小闭环属于阶段一**（§7 标题即"阶段一就落地最小闭环"，§11 有验收项），不要混为一谈。
- **与 OA/ERP/财务集成、E2EE、多租户、对外开放、钉钉历史迁移** —— §2.2 明确不做。

---

## 6. 建议的批次划分

> 约束：每批 3–5 个任务；每批能独立上线；按依赖排序。批次 0–2 做完 = 20–50 人试点可用；批次 3–5 做完 = 全公司可推。

### 批次 0：收口 + 上线安全（无前置依赖）

| # | 任务 | 完成判据 |
|---|---|---|
| 0.1 | **合并撤回**（工作区已在做）：修 `typecheck` 报错（`test/message-recall.test.ts:180,184`）、跑全量门禁、回归 5 分钟边界/多端/撤回后附件 404/刷新历史仍显示已撤回 | 双端可撤回；对方实时看到"已撤回"；撤回后附件下载 404；`typecheck + test` 绿 |
| 0.2 | **审计日志骨架**：`AuditLog` 表 + 4 类写点（群成员变更、附件下载、bot 入群、管理员操作/同步）+ 最小查询接口 | 能回答"谁在什么时候下载了哪个文件" |
| 0.3 | **网关加固**：Caddy 反代 + 自动 TLS + 关闭 8095 直连 + `SESSION_COOKIE_SECURE=true` + `PUBLIC_ORIGIN=https://...`；同时上 Redis 限流（登录/发消息/上传三档） | 全站 https；`Set-Cookie` 带 Secure；三类接口能触发 429；WS 仍能连 |
| 0.4 | **备份 + 恢复演练**：`pg_dump` 日备 + MinIO 版本化 + 一次真实恢复到空库的演练记录 | 演练文档 + 恢复后抽查 10 条消息与 1 个附件可读 |
| 0.5 | **CI 闸门**：typecheck + 全量 test + 一个 `TEST_DATABASE_URL` 的集成库（把跳过的 Prisma 集成测试真正跑起来） | 推送必须绿；集成测试不再 SKIP |

> 0.3 / 0.4 可与 0.1 并行（互不依赖）。

### 批次 1：定向沟通与可见性（依赖 0.1 的事件协议）

| # | 任务 | 完成判据 |
|---|---|---|
| 1.1 | **编辑 + `message_updated`**：`editedAt`、编辑窗口、WS 事件、前端原位替换（为 bot 流式复用同一协议） | 编辑后双方实时更新；历史刷新一致；`seq` 不变 |
| 1.2 | **@ 提醒**：`content.mentions`、成员选择器、消息内高亮、会话列表"有人@我"、未读 @ 优先 | 群里 @ 某人，对方列表出现 @ 标记，点进去能看到高亮 |
| 1.3 | **系统消息 + `member_changed` / `conversation_new`**：入群/退群/踢人/改名写 `type='system'` 并广播；被加入者实时看到新群；被踢者实时移除 | A/B/C 三端 1 秒内看到成员与群名变化；时间线有系统提示 |
| 1.4 | **通知**：页面内 `Notification` + 未读总数角标（`document.title`）+ 声音开关 + 当前会话/后台判断 | 后台标签页收到消息有系统通知；标题显示总未读；点通知跳到会话 |
| 1.5 | **停用用户提示**：会话接口返回 peer `status`；头部显示"已停用"；禁止给停用账号发消息并给明确文案 | 给离职同事发消息被拦住，提示"对方账号已停用" |

### 批次 2：检索与列表性能（可与批次 1 并行）

| # | 任务 | 完成判据 |
|---|---|---|
| 2.1 | **消息搜索后端**：`pg_bigm`（不可用则 `pg_trgm`）迁移 + `content` GIN + `GET /api/messages/search`，SQL join `ConversationMember` 做 ACL | 只能搜到自己参与的会话；非成员会话 0 结果；1 万条种子数据 P95 < 300ms |
| 2.2 | **消息搜索前端**：顶部搜索框、结果列表（会话/发送者/时间/高亮片段）、点击跳到原消息并定位 | 搜"上周结论"能定位到原消息上下文 |
| 2.3 | **会话列表服务端聚合**：`GET /api/conversations` 直接返回 `lastMessage` 与 `memberCount`；删掉逐条 `findLast/findPeer` 与前端 `loadPreviews` 的 N+1 | 首屏只有 1 个请求；50 个会话 < 200ms |
| 2.4 | **会话分页 + 未读修正**：cursor 分页；打开会话先定位第一条未读，`markRead` 按"真正看到的最后一条"推进 | 100 条未读不会被一键清零；会话列表可翻页 |
| 2.5 | **已读回执**：单聊气泡"已读/未读"；群聊"X 人已读"（成员接口带 `lastReadSeq` 或新增已读详情接口） | 能看到对方/群成员已读进度 |

### 批次 3：协作动作与群治理（依赖 1.3 的系统消息与审计）

| # | 任务 | 完成判据 |
|---|---|---|
| 3.1 | **转发（单条 + 合并）**：内容快照 + `forwarded_from`；合并生成 `forward_bundle`（快照数组）+ 转发选会话弹窗 | 跨会话转发不泄露原会话权限；合并转发渲染为卡片 |
| 3.2 | **引用回复**：`reply_to` 快照（发送者 + 文本摘要），气泡内引用块，点击跳到原消息 | 引用不依赖原消息权限；原消息撤回后显示"原消息已撤回" |
| 3.3 | **置顶 / 免打扰**：`ConversationMember.pinned/muted`（或新表）+ 列表排序 + 免打扰不弹通知但仍计未读 | 刷新后保持；免打扰只静音不丢消息 |
| 3.4 | **群管理员 + 群公告**：`PATCH /members/:id/role`（仅 owner 可授 admin）+ `Conversation.announcement` + 公告条/编辑入口 + 审计 | 可设 2 个管理员；公告全群可见；操作进审计 |
| 3.5 | **群文件列表 + 收藏**：按 `conversationId` 聚合附件（join Message）+ `(conversationId, createdAt)` 索引 + `file_favorites` + "群文件/我的收藏"面板 | 能找到历史文件并收藏；收藏跨会话可查 |

### 批次 4：客户端与附件规模化（依赖 1.4 的通知抽象）

| # | 任务 | 完成判据 |
|---|---|---|
| 4.1 | **Electron 桌面端（最小）**：加载 Web 构建产物、托盘常驻、关窗继续收 WS、点击通知唤起窗口、开机自启 | 关窗后仍能收消息并弹通知；点通知打开对应会话 |
| 4.2 | **会话静默刷新**：`POST /api/auth/refresh`（滑动续期，绝对上限对齐 SSO）；401 前主动续期；续期失败才回登录 | 连续使用 12h 不被踢；刷新页面仍在会话里；草稿不丢 |
| 4.3 | **附件 Range**：`Accept-Ranges: bytes` + `Range` 解析 + 206 + `Content-Range`；语音 seek 验证 | `curl -H 'Range: bytes=0-1023'` 返回 206；音频可拖动 |
| 4.4 | **2GB 断点续传**：`uploads` 表 + 8MB 分片 + 预签名直传 MinIO + 合并校验 + 刷新后续传（需先和需求方确认推翻 50MB） | 1GB 文件中断后只重传失败分片；服务端内存平稳 |
| 4.5 | **缩略图 + worker**：BullMQ + 独立 worker 入口（同镜像）+ `sharp` 生成缩略图 + 列表用小图/点开原图；预留摘要/索引队列位 | 20 张图首屏流量下降一个数量级；worker 可单独重启 |

### 批次 5：AI 最小闭环（依赖 1.1 编辑协议、1.2 @、2.1 搜索、4.5 worker）

| # | 任务 | 完成判据 |
|---|---|---|
| 5.1 | **bot 身份**：`users.type`、bot 创建/头像/可被拉群/可私聊；bot 不进普通通讯录列表 | 能创建 bot 并拉进群 |
| 5.2 | **LLM 网关**：OpenAI 兼容、自建/外部可切换、token/延迟记录、密钥进环境变量 | 配置切换不改代码；有成本日志 |
| 5.3 | **会话摘要**：`conversation_summaries` + 静默 10 分钟/累计 50 条触发（走 4.5 队列）+ 增量更新 | 聊 60 条后摘要更新一次，不逐条重算 |
| 5.4 | **流式回答**：插入即分配 `seq`、`content.status=streaming`、`message_updated` delta、结束落最终文本；前端原位替换 | 回答排在提问之后，逐字出现，不跳序 |
| 5.5 | **群内 @ 回答 + 引用**：@bot 触发；上下文 = 最近 N 条 + 摘要 + `search_messages` 工具（ACL）；回答带可点击原消息引用 | 能回答"上周关于 X 的结论是什么"并点回原消息（§11 第 4 条） |

---

## 附录 A：§6.8 体验清单逐项对照

| §6.8 要求 | 状态 | 证据 |
|---|---|---|
| 已读位置 | **部分**：服务端记账 + `read` 事件；UI 不回显 | `stores/chat.ts:249`、`ChatView.vue` 无 `peerReadSeq` |
| 正在输入 | 无 | grep `typing` 无命中 |
| @ 提醒 | 无 | `content` 只有 `text`（`messageGroup.ts:41`） |
| 未读红点与数字 | **有（仅会话列表）**；无全局/标题角标；打开会话即清零整段 | `ConversationList.vue:96-102`、`chat.ts:595-621` |
| 消息搜索 | 无 | 只有 `/api/users`（`directory/routes.ts:48-72`） |
| 置顶与免打扰 | 无 | `schema.prisma:42-60` 无字段 |
| 引用回复 | 无 | 无 `reply_to` |
| 转发（单条 + 合并） | 无 | 无 `forwarded_from` / `forward_bundle` |
| 群文件列表与收藏 | 无 | 无按会话列附件接口、无 `file_favorites` |
| 链接预览 | 无（设计允许延后） | — |
| 本地通知 | 无（Web/Electron 都没有） | grep `Notification` 无命中；无 `apps/desktop` |

## 附录 B：§6.2 数据模型逐项对照

| 设计表 | 状态 | 证据 |
|---|---|---|
| `users` | **部分**：无 `type`(human/bot)、无 `avatar` | `schema.prisma:14-27` |
| `conversations` | **部分**：无 `avatar`、无 `announcement` | `schema.prisma:42-60` |
| `conversation_members` | 有 | `schema.prisma:63-74` |
| `messages` | 有（`revokedAt` 在工作区未提交） | `schema.prisma:77-95` |
| `attachments` | 有 | `schema.prisma:97-119` |
| `uploads` | 无 | grep/migration 无 |
| `user_events` | 无 | grep/migration 无 |
| `sticker_packs` | 无 | grep/migration 无 |
| `stickers` | 无 | grep/migration 无 |
| `file_favorites` | 无 | grep/migration 无 |
| `audit_logs` | 无 | grep/migration 无 |

## 附录 C：已经做对、不要重做的部分

1. **`seq` 分配与幂等**：取号、插消息、绑附件同一事务；`P2002` 回滚后按 `clientMsgId` 重查（`repos/prisma.ts:622-691` 的 `appendWithAttachment`）。
2. **越权不泄露存在性**：非成员一律 404，且先判成员再校验 body（`chat/routes.ts` 各 POST）。
3. **WS 安全**：握手校验 Origin（CSWSH）、心跳重校验会话与停用状态、总线故障主动断开（`realtime.ts:142-215`）。
4. **断线退避 + 缺口提示**：1s→30s 退避、`gapInfo` 明确告知缺多少、加载更多保持视口（`stores/chat.ts:652-722` 的 `loadMoreHistory` / `backfillConversation`、`ChatView.vue:501`）。
5. **附件安全**：对象 key 服务端生成、MIME/kind 校验、SVG 强制下载、`nosniff`、非成员 404、孤儿清理先删对象再删行（`chat/attachments.ts:144-224`、`attachments.routes.ts:301-315`）。
6. **目录同步闸门**：空目录拒绝、在职人数骤降 50% 拒绝、进程内串行（`directory/sync.ts:48-79, 124-138`）。
7. **撤回的权限与审计取向**：不删行、`seq` 不变、附件不可再下载、条件更新防并发（工作区实现，方向正确）。

## 附录 D：本次验证记录

**HEAD 84f7934（不含未提交改动）**

| 命令 | 结果 |
|---|---|
| `pnpm --filter @im/server test` | 272 tests / **271 pass / 0 fail / 1 skip**；连续 4 次运行均 `fail 0`（未复现 flake） |
| `pnpm --filter @im/web test` | 10 files / **79 pass** |
| `pnpm -r typecheck` | 通过 |

**工作区快照 19:10:35（含未提交的撤回实现）**

| 命令 | 结果 |
|---|---|
| `pnpm --filter @im/server test` | **282 tests / 281 pass / 0 fail / 1 skip** |
| `pnpm --filter @im/web test` | **11 files / 87 pass** |
| `pnpm -r typecheck` | **失败**：`test/message-recall.test.ts(180,16)` 与 `(184,16)` `TS18046: 'revokedRow.content' / 'normalRow.content' is of type 'unknown'` |
| `TEST_DATABASE_URL` | 未设置 → `chat-repos.integration.test.ts` 整文件 **SKIP**，真实 SQL 未被本次验证覆盖 |

> **结论**：撤回功能"测试绿、类型红"，属于未完成状态的正常中间态；合并前必须修掉这两处类型错误并把门禁做成 CI（批次 0.1 + 0.5）。本文所有"没有"的结论以 HEAD 为准；若并行流继续实现编辑/通知等，请以最新 `git status` 复核后再排期。
