# 公司内部 IM 系统 设计文档

日期：2026-12-01
状态：待批准

---

## 1. 这件事为什么存在

公司目前全部协作跑在钉钉上。钉钉是封闭平台：内部流程塞不进去，AI 只能挂在外面当机器人，知识库里的数据（文档、钉盘文件、聊天记录）取不出来给模型用。结果是——数据都在别人的系统里，AI 能力只能停留在"用别人的对话框问问题"。

所以要做一套自己的 IM。但它的目的不是"做一个更好的聊天工具"，而是：

1. **让数据长在自己的系统里**：消息、文件、文档从产生那一刻就是自己的原生数据，不存在"事后提取"。
2. **让 AI 成为系统里的一等公民**：不是挂在旁边的机器人，而是有身份、能进群、能读上下文、能主动干活的成员。
3. **最终做到全量数据的自动分析**：员工不用问"东西在哪"，系统自己知道，并且主动告诉该知道的人。

IM 是载体，AI 是目的。这是整个设计里最重要的一句话，后面每个取舍都可以拿它来检验。

## 2. 目标

### 2.1 目标（按顺序）

| 阶段 | 交付 | 定义 |
|------|------|------|
| 一 | 能真上班用的 IM | 一个团队能在里面完成日常工作沟通，不切回钉钉 |
| 二 | 完整的沟通能力 | 音视频通话、手机端 |
| 三 | 组织级 AI | 全量数据自动分析、主动提醒、知识问答 |

### 2.2 非目标（明确不做）

- **阶段一不做**音视频通话、Flutter 手机端、全量数据自动分析。
- **不做钉钉数据迁移**（导出/导入历史聊天记录）。业务价值低、法律与隐私边界复杂。阶段一以"新对话在新系统"为原则。
- **不做与 OA / ERP / 财务等外部系统的流程集成**。阶段三是入口，但阶段一只留接口位。
- **不做端到端加密（E2EE）**。这是刻意的决定：系统要能让 AI 读全公司数据，服务端必须可读。见 §8 的补偿措施。
- **不做对外开放**。这是内部系统，不注册外部用户、不做多租户。

### 2.3 反目标（就算"做成"了也是失败）

- 只能演示、没人真用。判断标准见 §11 验收。
- 把公司聊天内容无条件发给外部模型供应商。
- 自己实现 RTC 协议（音视频必须基于成熟 SFU）。
- 一次性追求功能对齐钉钉，导致永远发不出版本。
- 管理员可以随便翻员工私聊（这会毁掉信任，见 §8）。

## 3. 约束

- **代码全部由 AI 编写**，没有人类研发团队。因此：技术选型必须是主流、文档充分的栈；代码结构必须常规、可预测；避免自研协议和非标准方案。
- **已有 SSO**（自研 OIDC Provider，`E:\workspace_ai\sso`），公司已有服务器。IM 只依赖 SSO，不直连目录；SSO 需要的改动由我实现。
- **可以部分先用起来**，不需要全公司一刀切搬迁。这允许我们以一个团队为起点。
- 开发环境为 Windows；部署目标按 Linux 服务器设计。
- 规模假设：**几十人到两千人以内**。超过这个量级需要重新评估消息分库与搜索引擎（见 §12）。

## 4. 已经定下来的选择（由需求方决定）

| 决定 | 内容 |
|------|------|
| 终端 | Web 端为主，Electron 桌面端，Flutter 手机端 |
| 能力 | 聊天、图片、文件、表情包、语音消息、音视频通话 |
| 演进 | 后续嵌入 AI 智能体，最终全量数据自动分析 |
| 部署 | 自有服务器，自有 SSO |
| 身份源 | 只走 SSO（OIDC）；目录读取走 SSO 新增的 SCIM 2.0 只读子集，IM 不直连 LDAP/文件目录 |
| 落地方式 | 部分团队先使用，逐步扩展 |
| 工程承担 | 全部代码由 AI 编写 |

## 5. 我做的实现选择（可以在批准时推翻）

这些是需求方交给我决定的部分。每条都是我的判断，不是已经达成一致的事。

1. **全栈 TypeScript + pnpm monorepo。**
   前端和服务端同一套语言，AI 生成代码时一致性最好，类型能跨端共享消息协议定义。
2. **前端 Vue 3 + Vite + Pinia + Element Plus + Tailwind；服务端 Fastify + Prisma。**
   Fastify 轻、直接、可读，适合消息类高频接口。Prisma 让 schema 变更可预测，对 AI 生成代码友好。不用 NestJS（对单人维护来说抽象层太多）。
3. **实时层用原生 WebSocket（`ws`）+ 自定义 JSON 协议，不用 Socket.IO。**
   IM 的推送需求是自己控制的，Socket.IO 的自动降级与事件抽象反而是黑盒。协议定义会放在共享包里，前后端复用。
4. **广播走 Redis Pub/Sub，进程内不保存任何会话状态。**
   这样阶段一单机部署，阶段二加机器时是水平扩展，不需要重构。这是唯一一处需要提前做对的架构决定。
5. **数据：PostgreSQL 16（主库）+ Redis 7（在线状态/广播/限流）+ MinIO（对象存储）。**
   全部可自托管，符合"数据在自己的服务器上"这个根本诉求。
6. **消息用"每会话单调递增序号（seq）"排序，不用时间戳。**
   时间戳在多机写入时必然错序。详见 §6。
7. **中文检索用 pg_bigm 扩展；装不上就退化为 pg_trgm + ILIKE。**
   Postgres 自带全文索引对中文无效（没有空格分词）。阶段一用 bigram 足够；阶段三再上向量检索和专门的搜索索引。
8. **语音消息不做转码**：浏览器录 Opus/WebM 直接存 MinIO 播放。转文字属于阶段三的 ASR，不在阶段一。
9. **Electron 直接加载 Web 端的构建产物**，不单独维护一套 UI。后续加托盘、开机自启、全局快捷键。
10. **部署用 Docker Compose + Caddy（自动 TLS）单机起步。** 备份用定时 `pg_dump` + MinIO 版本化。
11. **AI 接入统一走 OpenAI 兼容协议的 LLM 网关**，配置里切换"自建模型（vLLM/Ollama）"或"外部 API"。这样模型选型不阻塞架构（选型本身是需求方的决定，见 §10）。
12. **文件上传用 S3 multipart 断点续传，单文件上限 2GB。** §11 的"1GB 不中断"按真正的断点续传来做：8MB 分片、失败只重传单分片、合并后校验。不做秒传（客户端对 1GB 文件做哈希代价太高）。
13. **全局增量同步游标。** 每个用户一条事件流 `user_events`，重连或冷启动时用一次 `GET /sync?after=<cursor>` 拿到所有增量事件，再按需拉具体消息。没有它，用户离线十分钟后客户端不知道该对哪几百个会话发补拉请求。
14. **消息在两种情况下可以更新**：发送者在窗口内编辑文本、bot 流式输出的内容。引入 `message_updated` 事件；**`seq` 只在插入时分配，之后永不改变**。这样顺序永远稳定，流式回答也不会排到提问前面。
15. **新入群成员能看到入群前的历史。** `joined_seq` 只用于系统消息与审计，不用于过滤可见性。与主流企业 IM 一致，也让"翻群历史找结论"这个核心场景成立。
16. **单聊会话懒创建 + 唯一约束。** 两个 user id 排序后建唯一索引，避免并发建出两个单聊。
17. **异步任务用 BullMQ（复用 Redis）+ 同镜像的独立 worker 入口。** 缩略图、会话摘要、后续 OCR 都走队列，不阻塞请求链路。
18. **群规模与未读数。** 阶段一支持到 500 人群；超过阈值（建议 100）时"正在输入/已读"不再扇出。未读数由服务端聚合 `last_seq - last_read_seq` 计算，不做逐条计数。
19. **搜索是"我参与的会话"范围内的全局搜索**，界面上明示"只搜得到你有权查看的内容"。这既是功能，也是信任设计。
20. **阶段一的推送是本地通知**：Electron 常驻托盘，窗口关了也能收；Web 端只做页面内通知。Web Push（Service Worker + VAPID）与手机推送放到阶段二，和 Flutter 一起做。

## 6. 阶段一：系统设计

### 6.1 架构

```
Web (Vue 3)  /  Electron (包 Web)
        │  HTTPS  REST   ·   WSS  实时
        ▼
   Caddy (TLS, 反向代理)
        │
   ┌────┴─────────────────────────────┐
   │  api 服务 (Fastify)              │  业务接口：会话、消息、文件、组织
   │  gateway 服务 (WebSocket)        │  长连接、推送、在线状态
   └────┬─────────────────────────────┘
        │
   ┌────┴──────┬──────────┬────────────┐
   ▼           ▼          ▼            ▼
 PostgreSQL   Redis     MinIO      AI 服务
 (业务+向量)  (广播/在线) (文件/语音)  (LLM 网关+检索+智能体)
```

api 与 gateway 可以是同一进程的两个端口，也可以分进程。阶段一放在同一个 Docker 镜像里、两个入口，减少运维面。

### 6.2 核心数据模型

```
users            id, type(human|bot), name, avatar, sso_sub, dept, status, synced_at
conversations    id, type(direct|group), name, avatar, owner_id, last_seq, created_at
conversation_members  conversation_id, user_id, role(owner|admin|member), joined_seq, last_read_seq
messages         id(ulid), conversation_id, seq, sender_id, type, content(jsonb), created_at, edited_at, revoked_at
attachments      id, message_id, kind(image|file|voice), object_key, name, size, mime, width, height, duration
uploads          id, user_id, object_key, parts_total, parts_done, size, hash, status
user_events      user_id, seq, type, payload, created_at
sticker_packs    id, name, owner_id, visibility
stickers         id, pack_id, object_key, emoji_hint
file_favorites   user_id, attachment_id, created_at
audit_logs       id, actor_id, action, target, detail, created_at
```

要点：

- `messages.seq` 在**每个会话内**单调递增，由服务端在写库事务里分配（`UPDATE conversations SET last_seq = last_seq + 1 RETURNING last_seq`）。
- 客户端消息 id 用 ULID，并由前端另外生成 `client_msg_id` 用于重发去重（同一会话同一 `client_msg_id` 只落一条）。
- `content` 用 jsonb，按 `type` 解释：`text` / `image` / `file` / `voice` / `sticker` / `system`。
- `last_read_seq` 表示已读位置，而不是逐条已读记录——两千人规模下逐条记录会炸。
- 单聊会话：`type=direct` 时，两个 user id 排序后写入 `direct_key` 并加唯一索引；首次发消息时懒创建。
- `user_events` 是每个用户的增量事件流（`message_new` / `message_updated` / `message_revoked` / `read` / `member_changed` / `conversation_new`），保留 30 天，超出靠全量对账兜底。
- 消息量上来后按 `created_at` 做月度分区，这是为阶段二留的口子。

### 6.3 消息的一致性（最容易翻车的地方）

- **发送**：前端乐观插入（状态 `pending`）→ 服务端分配 seq 落库 → 通过 WS 向会话成员广播 → 前端把 `pending` 替换为 `sent`。超时重发用 `client_msg_id` 去重。
- **排序**：永远按 `seq`，不按客户端时间。不同设备时钟不一致是常态。
- **两段式补拉**：断线重连或冷启动时，先调 `GET /sync?after=<cursor>` 拿增量事件流，客户端据此知道**哪些会话有新消息、哪些群成员变了、未读数是多少**；再对受影响的会话调 `GET /conversations/:id/messages?after_seq=N` 拉消息体。没有第一段，客户端只能把几百个会话全扫一遍。
- **多端同步**：用户所有在线设备都订阅自己的 user channel，任一设备发出/已读，其他设备同步。
- **更新与撤回**：`seq` 永不变。编辑文本与 bot 流式内容走 `message_updated`；撤回不删行，写 `revoked_at` 渲染为"已撤回"，审计需要。
- **对账**：客户端长时间离线（超过 `user_events` 保留期）时走全量对账接口，按会话比对 `last_seq`。这条是兜底，正常情况下不会走到。

### 6.4 权限

- 会话成员是权限的唯一来源：**不在会话里就看不到会话的任何东西**。
- 群角色：owner / admin / member。成员管理、群公告需要 admin 以上。
- **管理员默认不能读员工私聊**。全公司数据的分析权限（阶段三）走单独的"数据使用政策 + 审计"，由制度而非管理员权限决定。这条必须写进设计，否则信任崩了系统就死了。
- `audit_logs` 记录：群成员变更、文件导出/下载、bot 入群、管理员操作。

### 6.5 文件、图片、语音

- 统一走"申请上传会话 → 分片直传 MinIO → 合并校验 → 回填消息"四步，避免大文件过 Node 进程。单文件上限 2GB。
- 分片 8MB，失败只重传该分片；`uploads` 表记录进度，刷新页面后可续传。
- 图片客户端先压到长边 1600px，服务端生成缩略图（`sharp`，走异步队列）。
- 文件保留原文件名与 MIME，下载走带签名时效的 URL。
- 语音消息：MediaRecorder 录 Opus/WebM，存原文件，播放器按 `duration` 展示波形占位。

### 6.6 推送与在线状态

- 在线状态按**用户 × 设备**记录（`presence:{user_id}` 是一个设备集合，带 TTL）。
- 阶段一：Electron 常驻托盘进程，窗口关闭后仍能收到通知并唤起；Web 端只做页面内通知。
- 页面关闭时的消息不会丢——重新打开后由 §6.3 的两段式补拉补齐。
- Web Push 与手机推送不在阶段一，抽象一层推送通道接口（`push/sender`），阶段二接 Flutter 时补实现。

### 6.7 异步任务

- BullMQ（复用 Redis）+ 同镜像的独立 worker 入口，`docker compose` 里作为一个服务跑。
- 阶段一的队列任务：图片缩略图、会话滚动摘要、消息索引写入、过期上传会话清理。
- 摘要的触发：会话静默 10 分钟或累计满 50 条新消息时增量更新，不在每条消息后重算。

### 6.8 体验细节（阶段一就要有的）

已读位置、正在输入、@ 提醒、未读红点与数字、消息搜索、置顶与免打扰、引用回复、**消息转发（单条 + 合并转发）**、**群文件列表与收藏**、链接预览（可延后）、本地通知。

这些不是"nice to have"。缺了它们，团队第一周就会切回钉钉。

两个实现要点：

- **转发用内容快照，不用消息引用。** 转发时把原消息内容复制进新消息，附带 `forwarded_from`（原会话名、原发送者）仅用于展示。原因：跨会话引用会造成权限穿透——被转发到的人原本无权查看原消息，却能顺着引用读到它。合并转发生成一条 `forward_bundle` 类型消息，内容是若干条快照。
- **群文件列表不需要新表**，就是按 `conversation_id` 聚合 `attachments`；补一个 `(conversation_id, created_at)` 索引即可。收藏是独立的 `file_favorites(user_id, attachment_id)`。

### 6.9 SSO 接入（已核对现有代码）

**现状**（`E:\workspace_ai\sso`，自研 OIDC Provider）：

- 授权码模式 + PKCE S256，RS256 密钥环，JWKS 实时发布，refresh token 一次性轮换。
- 登录通道两条：钉钉扫码、账号密码（LDAP 或文件目录）。
- 当前部署**未配置 LDAP**，走 `FILE_USERS_PATH` 指向的文件目录。
- claims：`sub`（工号）、`name`、`dept`、`roles`、`email`、`mobile`、`dingtalk`。
- 无 introspection 端点、无 SCIM、无目录查询 API；access_token 默认 10 分钟，吊销是分钟级收敛。
- `roles` 按每个客户端的 `dept_role_map` 展开。

**接入方式：**

1. IM 在 `clients.json` 注册**一个公共客户端** `im`（`public: true`），填多个 redirect_uri：Web 的 `https://<im域名>/api/auth/oidc/callback`、Electron 的 `http://127.0.0.1:<随机端口>/api/auth/oidc/callback`。走 PKCE。理由：Web 是 SPA、Electron 随安装包分发，都保不住 client_secret——和现有 `dashboard-gateway` 是同一套做法。
2. IM 服务端用 JWKS 离线验签（缓存 5–10 分钟），不每个请求回调 SSO。
3. IM 自己签发会话（12 小时，与 refresh 绝对上限对齐），后台静默刷新；刷新失败或用户登出即要求重新登录。
4. 管理员权限走 `roles` claim（在 `dept_role_map` 里配），IM 内部不再维护第二套管理员名单。
5. `users` 表存 `sso_sub`（工号）做唯一映射，IM 自己的 `user_id` 独立——将来换身份源不影响消息归属。

**组织架构：通过 SSO 获取，IM 不直连目录（需求方决定）**

- IM 只消费 SSO，不碰 LDAP / 文件目录。目录能力缺什么，就在 SSO 里补什么。
- SSO 新增 **SCIM 2.0 只读子集**（RFC 7643/7644），而不是自研一个 `/directory/users`：

  | 端点 | 用途 |
  |---|---|
  | `GET /scim/v2/Users?startIndex=1&count=100` | 人员列表，返回 `id / userName / name / active / externalId / emails / phoneNumbers` 与 enterprise 扩展里的 `employeeNumber / department` |
  | `GET /scim/v2/Users/{id}` | 单人查询（IM 一般用不到，为完整性保留） |
  | `GET /scim/v2/ServiceProviderConfig` | 声明只读能力，标准客户端会先探它 |

  映射关系：`userName` = 工号，`id` = 工号，`active` = `status !== 'disabled'`，`department` = 现有 `dept` 字符串。
- **只做读**：不支持 POST/PATCH/DELETE，不支持完整 SCIM 过滤语法（仅支持 `filter=userName eq "..."` 这类最基本子句，并在 `ServiceProviderConfig` 里如实声明）。写回目录不在需求内，少一条攻击面。
- `GET /scim/v2/Groups` 阶段一不做——部门是扁平字符串，人员记录里已带 `department` 字段。将来目录有层级时补 Groups，IM 的同步逻辑不用改。
- 鉴权用专用服务令牌（`SSO_SCIM_TOKEN`，timing-safe 比较），只允许内网访问。**不新增 OAuth 授权类型**——在认证服务上多开一条签发路径，收益远小于风险。
- 每次调用写 `audit`，与 SSO 现有审计一致。
- 实现上，SSO 的 `DirectoryProvider` 要新增 `list()`：文件目录直接返回数组；LDAP 需要 paged subtree search（现有实现只有按标识查单人）。这会动到现有的单元测试与烟测，所以**在 SSO 仓库里单独走一次小的实施流程**，不混在 IM 的代码里。
- 接口做成**读透传**：现在读文件目录，将来接 HR 系统只换底层实现，IM 与协议都不动。SSO 只负责"登录 + 目录透传"，不当组织架构的主人。
- **离职处理**：IM 每天同步一次 `status`，发现 `disabled` 立即断开其 WS 连接并吊销 IM 会话。SSO 本身不会因账号被禁用而吊销已发出的 refresh token，所以这一步必须由 IM 自己做。
- **SSO 故障不影响已登录用户**：IM 用 JWKS 离线验签 + 自己的会话，SSO 挂了只是在登录、续期、目录同步时受影响。

**客户端注册**：在 SSO 的 `clients.json` 新增 `im` 客户端（`public: true` + PKCE，redirect_uri 覆盖 Web 域名与 Electron 的 `127.0.0.1` 回环），改完重启 SSO。SSO 运维权限已确认可用。

## 7. AI 设计（阶段一就落地最小闭环）

阶段一的 AI 不是全量分析，而是**验证"AI 是系统成员"这件事成立**：

- `users.type = bot` 的机器人账号，有头像，可被邀请进群、可被私聊。
- 触发方式：群里 @ 它、私聊它、或显式命令。
- 上下文构建：该会话最近 N 条消息 + 该会话的历史滚动摘要 + 按需调用工具检索。
- 工具（function calling），全部带权限过滤——**bot 只能检索它作为成员能看到的会话**：
  - `search_messages`：会话内/权限内消息检索
  - `get_conversation_summary`：滚动摘要
  - `search_files`：权限内文件检索
  - `lookup_org`：组织架构查询
- 输出：流式。插入消息时就分配 `seq`（回答固定在提问之后），内容先空、状态为 `streaming`，通过 WS 推 `message_updated` delta，结束时改写为最终内容。客户端对同一条消息的 `updated` 事件做原位替换。
- LLM 网关：OpenAI 兼容协议，支持自建与外部两种后端；记录每次调用的 token 用量与延迟，便于成本控制。

**为阶段三留的两个位**（现在不实现，但模型不能挡路）：
- 每个会话的滚动摘要表（阶段三的"全量理解"建立在摘要之上，而不是每次重读原消息）。
- 向量索引表 `message_embeddings`（pgvector），带 ACL 字段，保证检索时按人过滤。

## 8. 安全与合规

- 不做 E2EE 的补偿：**明确的数据使用政策**（谁在什么情况下能看什么）、**全量审计日志**、**管理员不得默认读私聊**、**导出行为必须留痕**。
- 所有传输强制 TLS；文件下载用短期签名 URL。
- SSO 登录 + 会话 token 短期有效 + 刷新机制。
- 限流：登录、发消息、上传分别限流（Redis 计数）。
- 备份：每日 `pg_dump` + MinIO 版本化；恢复演练要真实做过一次。
- 数据保留期与删除策略待定（见 §10）。

## 9. 阶段二与阶段三（概要，不细化）

**阶段二**
- 音视频：自建 LiveKit（SFU），客户端用官方 SDK。1 对 1 与群通话，屏幕共享。
  - **已落地 MVP（2026-12-20）**：
    - 服务端部署：LiveKit `1.14.1`（开源版，Docker，45，host 网络）：信令 `7880` / ICE-TCP `7881` / 媒体 UDP `10000-10100`，`rtc.node_ip=192.168.31.45`（先内网）；nginx 在 `ai-services.conf` 增加 `location /livekit/` 剥前缀反代到 `127.0.0.1:7880`，客户端填 `wss://ai.xzrobot.com/livekit`。
    - IM 服务端：`apps/server/src/calls/` 是独立 Fastify 插件；RTC 能力通过 `RtcProvider` 提供方插件注入（`CALLS_PROVIDER`，缺省 `livekit`，实现集中在 `calls/livekit.ts`，唯一直接依赖 `livekit-server-sdk` 的文件），`Call.provider` 记录创建时提供方，便于以后替换/新增其它 SFU。接口 `/api/calls/*` 覆盖 1 对 1 发起/接听/拒接/取消/挂断（60 秒振铃超时）、会议创建/加入/离开/结束（上限 100 人）、主持人全员静音/静音成员/移出；WS 推送 `call:invited/accepted/rejected/cancelled/ended/removed`；会议邀请以卡片消息落在会话里（按钮链接 `?call=<id>`）；1 对 1 结束在单聊补一条系统通话记录。
    - 客户端：Web/桌面用 `livekit-client`，通过 `lib/callEngine.ts` 引擎契约 + `lib/livekitEngine.ts` 实现隔离 SDK（`CallOverlay`/`IncomingCallDialog`/`MeetingDialog`）；Flutter 用 `livekit_client`，通过 `CallSession` 契约 + `LiveKitCallSession` 隔离，`CallController` 状态机与 Web 对齐，`CallPage`/`IncomingCallOverlay` 由 app.dart 根据通话状态自动压栈/弹栈，卡片按钮在应用内入会。会议默认全员静音、不开摄像头（少发言人模式），宫格在 Web 分页（桌面 4×4 / 手机 2×3）、手机端滚动两列；屏幕共享由 Web/桌面发起，手机端只观看。
    - 已知待办：外网媒体需把 UDP `10000-10100`（最好扩到 10200）1:1 转发到 45，或补 TURN over TLS（443）与 `livekit.xzrobot.com` 解析；在此之前外网客户端信令可达但媒体候选是内网 `192.168.31.45`，只能内网使用。会议不支持云录制/等候室/预定；手机端不支持发起屏幕共享。
- Flutter 手机端：复用同一套 REST/WS 协议，消息模型不变。此时才需要抽共享协议包给 Dart。
- 消息表按月分区；搜索迁移到专门索引（Meilisearch 或 OpenSearch，视中文效果而定）。

**阶段三**
- 全量索引管道：会话消息、文件正文（Office/PDF 解析）、图片 OCR，切分 + embedding 入 pgvector，带 ACL。
- 主动分析：项目风险、承诺未兑现、人员负荷、跨部门信息错配，产出"每日简报"推给相关人。
- 智能体框架升级：多步任务、定时任务、可主动发起对话。这一步才真正兑现"AI 时代 IM"的说法。

## 10. 需要需求方决定的事

**影响架构但不阻塞开工的：**

1. **模型用哪个？** 自建（需要 GPU 服务器，聊天数据不出内网）还是外部 API（便宜省事，但全公司聊天内容出内网）。这是合规决定，不是技术决定。架构上已按可切换设计（§5.11）。
2. **规模与服务器**：实际人数、并发在线峰值、服务器 CPU/内存/磁盘、有没有 GPU。目前按"两千人以内"设计，超出需重新评估分区与搜索。
3. **过渡期是否与钉钉双开**？并行多久，哪些场景先迁。
4. **数据保留与合规要求**：聊天记录保留多久？有没有行业监管或内部审计要求？

**已经定下来的（不再问）：**

- 阶段一功能范围包含**消息转发**与**群文件列表**；表情回应（reaction）不进阶段一。
- SSO 为 OIDC 公共客户端 + PKCE 接入；**IM 只依赖 SSO，不直连 LDAP/文件目录**。
- 目录读取能力由 SSO 新增 **SCIM 2.0 只读子集** 提供，由我实现，包含在 SSO 仓库的一次独立小改动里。
- 新入群成员可见历史消息。
- 前端用 Vue 3。

## 11. 阶段一的验收标准

- 选定团队（建议 20–50 人）连续使用两周，日常沟通不再切回钉钉。
- 消息不乱序、不丢失；断网 10 分钟后重连，历史完整补齐。
- 图片/文件/语音消息双向可用；1GB 文件上传不中断、不撑爆服务端内存。
- AI 在群里被 @ 后，能回答"上周关于 X 的结论是什么"，并给出可点击引用的原消息。
- 服务端单机故障重启后，客户端自动重连，用户无感。
- 有可用的审计日志，能回答"谁在什么时候下载了哪个文件"。

## 12. 已知风险

| 风险 | 影响 | 应对 |
|------|------|------|
| 中文检索质量差 | 搜索难用，AI 检索不准 | 阶段一用 pg_bigm，阶段三上向量检索；准备降级方案 |
| 单机部署扛不住峰值 | 全员在线时卡顿 | 架构已按无状态设计，加机器即可；早期监控连接数与库耗时 |
| 全员使用习惯难改 | 系统做出来没人用 | 部分团队先跑，把体验细节（§6.8）当硬指标 |
| AI 读全量数据的合规压力 | 员工抵触、法律风险 | §8 的政策与审计；模型选型权交给需求方 |
| 没有人类研发团队 | 长期演进风险 | 代码常规化、文档齐全、避免自研协议；每阶段结束补文档 |
| SSO 成为单点依赖 | 登录、续期、目录同步受阻 | 已登录用户不受影响（JWKS 离线验签 + IM 自身会话）；目录本地缓存，SSO 挂了仍可找人、聊天 |
| 数据规模增长 | 存储与查询变慢 | 分区表、对象存储分层、附件生命周期策略 |

## 13. 下一步

批准本文档后，进入实施计划（`superpowers:writing-plans`），把阶段一拆成可执行的开发任务序列。

计划分两条独立的线，按顺序做：

1. **SSO 侧的小改动**（在 `E:\workspace_ai\sso` 仓库，独立提交）：新增 SCIM 2.0 只读子集（`/scim/v2/Users`、`/scim/v2/ServiceProviderConfig`）、`DirectoryProvider.list()`、服务令牌鉴权与审计、`clients.json` 增加 `im` 客户端。这块要跟上它现有的单元测试与烟测。
2. **IM 主体**（新仓库，即本目录）：从登录、组织同步、单聊/群聊、消息收发一路做到文件与 AI 最小闭环。

先做 1、再做 2，因为 IM 的登录和"找人"都依赖它。
