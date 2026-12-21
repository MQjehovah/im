# IM 功能性提升设计（会话删除 / 文件传输 / 通话记录 / AI 会话助手 / 表情回应与 Emoji）

日期：2026-12-21

## 1. 背景与目标

IM 已完成聊天、群聊、搜索、收藏、群公告/文件/待办、音视频通话、外部机器人等主干能力。本次在现有架构上做一轮功能提升，覆盖 5 个方向：

1. **会话删除**：个人会话列表管理。
2. **文件传输体验升级**：大文件分片续传、上传进度/取消/重试、Range 下载、文件在线预览。
3. **通话记录与未接来电中心**：历史通话列表、未接来电持久提醒与一键回拨。
4. **AI 会话助手（平台联动）**：仅通过 `@机器人` 触发，面向全员开放并限流。
5. **消息表情回应 + 表情 Emoji**：消息 Reaction 与输入框 Emoji 选择器。

已与需求方确认的产品决定：

- 会话删除 = **仅从我的列表隐藏**：保留全部历史，不影响对方/群成员；有新消息时会话重新出现并带完整旧历史；群聊不自动退群。
- AI 会话助手 = **仅通过 `@机器人` 触发**，不做独立侧边面板；**全员可用 + 限流**。

---

## 2. 范围

### 本次包含

- `im/apps/server`：Prisma 迁移、仓储（Prisma + 测试 fake）、路由、业务逻辑、实时事件、对象存储适配。
- `im/apps/web`：会话列表菜单、上传与预览 UI、通话记录页与导航角标、Emoji 选择器与 Reaction UI。
- `market/backend`：IM 通道多机器人绑定、引用消息上下文、按用户限流、IM 会话助手专家发布脚本。
- 部署脚本/配置说明与验证（不提交真实密钥）。

### 本次不包含

- 不做会话物理删除或群解散；不改变聊天历史保留策略。
- 移动端 Flutter 暂不接入新的分片上传接口，保留原有 ≤50MB 单请求上传；Web/桌面端使用新能力。通话记录与表情 UI 也先在 Web/桌面端落地，Flutter 后续复用服务端接口。
- 不做 Office/OFD 在线转换预览；只支持图片、PDF、纯文本类、音频、视频。
- 不做 AI 侧边面板、不做流式回答；AI 助手回复以机器人文本消息形式落在会话中。
- 不做表情包/贴纸商店；只做 Unicode Emoji。

### 通用约束

- 所有接口保持既有权限口径：未登录 401；非会话成员/无权限资源一律 404（不泄露存在性）；参数错误 400；超限 413/429 按语义返回。
- 注释、日志、UI 文案使用中文；标识符/docstring 使用英文。
- 不破坏现有移动端与旧客户端依赖的接口：旧 `POST /api/attachments`、旧消息接口结构保持向后兼容。
- 新增字段/事件保持可选或在客户端有默认值，旧消息、旧数据可正常展示。
- 服务端 TypeScript strict；新增业务逻辑尽量抽纯函数并单测；服务端测试用内存 fake，不连云。
- 部署到生产时必须执行 Prisma 迁移；前端构建需设置 `IM_WEB_BASE=/im/`。

---

## 3. 功能一：会话删除（仅从列表隐藏）

### 3.1 行为口径

- 用户对某个自己参与的会话（单聊或群聊）执行「删除会话」后：
  - 该会话从**当前用户的会话列表**消失。
  - 不影响其他成员：对方/群成员列表、消息、群成员关系不变；群聊不会退群。
  - 全部历史消息保留在服务端；隐藏期间用户不能在会话列表看到，也不出现在消息搜索里。
  - 有新消息（任何成员发出的普通消息、系统消息、机器人/入站消息）落库时，所有隐藏该会话的成员自动取消隐藏；会话重新出现在列表里，且历史消息完整保留。
  - 从通讯录发起单聊（`POST /api/conversations/direct`）时，对当前用户自动取消隐藏，返回原会话。
- 隐藏时顺带清理当前用户在该会话上的「未读堆积」：`hiddenAt = now`、`lastReadSeq = conversation.lastSeq`、`markedAt = null`、`pinnedAt = null`；并尽力删除该用户在该会话的服务端草稿。`mutedUntil` 保留。
- 被隐藏会话的历史消息、附件等仍受原权限保护；其他接口（如收藏快照）照常可用；收藏跳到已隐藏会话时若前端找不到该会话，按现有「跳转失败」提示处理。

### 3.2 数据模型

`ConversationMember` 新增：

- `hiddenAt DateTime?`：NULL 表示未隐藏；非空表示该成员已从列表隐藏该会话。

迁移：`add_conversation_member_hidden_at`。

### 3.3 仓储契约

`ConversationRepo` 新增/调整：

- `hideForUser(conversationId, userId, now): Promise<boolean>`：在成员行上设置 `hiddenAt=now`、`markedAt=null`、`pinnedAt=null`、`lastReadSeq=lastSeq`（只更新自己的成员行；非成员返回 false）。
- `unhideForUser(conversationId, userId): Promise<void>`：设置 `hiddenAt=null`（幂等）。
- `listForUser(userId)`：只返回 `hiddenAt IS NULL` 的成员会话；其余计算逻辑不变（`unread` 仍按 `lastSeq - lastReadSeq`）。
- 消息写入（`messages.append` 与 `messages.appendWithAttachment`，含 Prisma 事务与 fake）在校验/取号/插入后同步执行：`hiddenAt != null` 的同会话成员 `hiddenAt = null`。同时清理草稿的职责仍在草稿接口/发送成功路径，保持不变。
- `messages.search`：join `ConversationMember` 条件增加 `hiddenAt IS NULL`，隐藏会话的旧消息不进入搜索结果。
- `MessageRepo.conversationIdsWithUnreadMention` 等批量查询只使用 `listForUser` 的区间，无需额外改。
- 草稿删除：隐藏接口调用现有 `drafts` 仓储删除当前用户该会话草稿（若仓储没有 delete 方法则补一个幂等 delete）。

### 3.4 HTTP 接口

- `DELETE /api/conversations/:id`
  - 需登录；非成员/会话不存在统一 404「会话不存在」。
  - 成功返回 `{ ok: true }`（幂等：已隐藏再次调用也返回 ok）。
  - 显式按 userId 校验成员身份（`assertMember` 或仓储 `hideForUser` 返回 false）；禁止泄露会话存在性。
  - 成功后向当前用户的其它设备推送 WS 事件（经 `bus.publish(userId, ...)`）：
    `{ type: 'conversation_hidden', conversationId }`。
  - 审计可选：建议写 `conversation.hide`（actorId、conversationId、ip；不写消息内容），失败不影响主流程。
- `POST /api/conversations/direct`
  - 已存在单聊时，返回前对当前用户执行 `unhideForUser`（并刷新返回的会话行）。
- `GET /api/conversations` 自动不返回隐藏会话。
- 隐藏不阻止其他会话成员正常发消息；新消息落库触发 `hiddenAt=null`，下一次列表请求或前端刷新即可看到会话。

### 3.5 前端行为与 UI

- `ConversationList.vue` 会话右键/长按菜单在「标记未读」后增加分隔线与危险项「删除会话」。
  - 点击后弹确认（`ElMessageBox.confirm` 或项目现有对话框风格）：标题「删除会话」，文案「仅从你的会话列表移除，不影响对方和群成员；聊天记录会保留，收到新消息时会话会重新出现。」确认按钮「删除」。
  - 确认后调用 `chat.hideConversation(conversationId)`：`DELETE /api/conversations/:id` 成功后从 `conversations` 移除；若当前正选中/打开该会话则清空当前会话状态并回到空态；清理本地草稿与相关 UI 状态；关闭菜单。
  - 失败提示中文错误，不改变列表。
- `stores/chat.ts`：
  - 新增 `hideConversation(id)`。
  - 处理 WS `conversation_hidden`：从列表移除；若正打开该会话则关闭当前会话（清空 `activeId`、消息缓存、引用等，与收到 `conversation_removed` 的处理一致）。
  - 收到陌生会话（不在 `conversations` 里）的 `message` 事件时，触发一次防抖的会话列表刷新（隐藏会话收到新消息会重新出现）；不要为陌生会话直接写入孤立消息缓存。
- 其它页面：`ChatView` 空态/自动重连逻辑保持兼容；无需新增路由。

### 3.6 测试与验收

服务端测试：

- 隐藏后列表不返回、搜索不返回；其他成员仍能看到会话与历史。
- 隐藏后新消息落库自动清除隐藏；列表重新出现且历史消息完整。
- 隐藏时 `lastReadSeq` 推进、`pinnedAt/markedAt` 清空、草稿删除。
- 非成员 DELETE 返回 404，不泄露会话存在性。
- `POST /api/conversations/direct` 自动取消隐藏。
- `conversation_hidden` 事件通过 bus 推给当前用户。
- 集成/fake 仓储两条实现保持同一语义。

前端至少覆盖 store 行为或纯函数，并人工验证桌面右键菜单与移动端长按删除、确认弹窗、多设备隐藏同步。

---

## 4. 功能二：文件传输体验升级

### 4.1 目标与限额

- 普通文件（`kind=file`）单文件上限从 50MB 提升到 **1GB**；图片 20MB、语音 10MB 限额不变。
- Web/桌面端发送普通文件改为**分片上传 + 断点续传**（网络失败可重试缺失分片），带实时上传进度、取消和失败重试。
- 下载支持 `Range`（206 / 416），大文件与视频可拖动；新增安全类型的在线预览。

### 4.2 分片上传方案（服务端中转 S3 Multipart）

不暴露 MinIO 给浏览器，仍由 IM 服务端中转。使用对象存储的 S3 Multipart 能力，不在服务端临时盘落大文件。

参数：

- 分片大小：`PART_SIZE = 8 * 1024 * 1024`（8MB，S3/MinIO 非末尾分片 ≥5MB 要求）。
- 分片数上限：1GB / 8MB = 128，远小于 S3 的 10000 上限。
- 上传会话有效期：24 小时。
- 仅 `kind=file` 走新分片接口；`image`/`voice` 继续走旧 `POST /api/attachments`（保持压缩与现有行为）。

#### 数据模型 `Upload`

Prisma 新增 `Upload`：

- `id String @id @default(uuid())`
- `uploaderId String`
- `kind String`（当前固定 `file`，预留）
- `name String`（原始文件名，仅用于展示/下载头）
- `mime String`
- `size Int`（精确字节数，≤1GB）
- `width Int?` / `height Int?` / `duration Int?`（预留，普通文件为空）
- `objectKey String`（初始化时由服务端 `createObjectKey()` 生成）
- `s3UploadId String`（S3 multipart uploadId）
- `partSize Int`
- `status String @default("pending")`（`pending | completed | aborted`）
- `attachmentId String?`（完成后产出的附件 id）
- `createdAt DateTime @default(now())`
- `expiresAt DateTime`

索引：`[uploaderId, status]`、`[status, expiresAt]`。
迁移：`add_upload_session`。

#### 对象存储扩展 `ObjectStore`

在 `apps/server/src/storage/s3.ts` 增加（同步扩展测试 fake）：

- `createMultipart(key, contentType): Promise<{ uploadId: string }>`
- `uploadPart(key, uploadId, partNumber, body: Buffer, size: number): Promise<{ etag: string }>`
- `listParts(key, uploadId): Promise<Array<{ partNumber: number; size: number; etag: string }>>`
- `completeMultipart(key, uploadId, parts: Array<{ partNumber: number; etag: string }>): Promise<void>`
- `abortMultipart(key, uploadId): Promise<void>`
- `getRange(key, start: number, end: number): Promise<NodeJS.ReadableStream>`（`end` 含端点；MinIO 用 `getPartialObject` 或等效实现）
- `get(key)` 保持原语义。

#### 上传接口

全部需登录；业务错误 `{ error: 中文 }`。

1. `POST /api/uploads`
   - 请求 JSON：`{ kind: 'file', name, size, mime }`
   - 校验：
     - `kind === 'file'`（本接口暂只接受 file）；
     - `name` 非空字符串，沿用现有展示长度限制（仅用于展示/响应头，不参与对象 key）；
     - `size` 为整数且 `0 < size <= MAX_FILE_BYTES`（1GB），否则 400/413；
     - `mime` 规范化：为空/`application/octet-stream` 且文件名扩展名命中安全 MIME 映射时按映射写入（见 4.3 安全预览 MIME 规则）；否则为空回退 `application/octet-stream`；按现有 `assertMimeMatchesKind` 校验；
     - 上传限流与配额（按用户，仅对会话初始化计数；分片上传不逐片计入原限额，避免 128 片无法上传）：
       - 会话初始化限流：每用户 10 次/分钟（复用/新增独立限流 key）；
       - 同时 pending 的上传会话最多 10 个；pending 会话总字节数最多 10GB；超过分别返回 429「待上传文件过多，请先完成或取消已有上传」/ 413「待上传文件总大小超过限制」；仓储新增 `pendingUploadUsage(uploaderId) -> { count, bytes }` 供校验（过期/已完成/已中止不计入）；
       - 过期清理（见下方清理任务）回收会话，防止长期占用配额。
   - 创建 `Upload` 行，调用 `createMultipart`，返回 `201`：
     `{ uploadId, partSize: 8388608, partsTotal: Math.ceil(size/partSize), expiresAt }`
   - 24 小时过期不影响初始化。

2. `GET /api/uploads/:uploadId`
   - 仅上传者本人可访问，否则 404「上传会话不存在」。
   - 已过期且 pending：返回 410「上传会话已过期，请重新上传」。
   - 返回 `{ uploadId, status, partSize, partsTotal, size, uploadedParts: [{ partNumber, size }] }`；仅返回 S3 `listParts` 中在 1..partsTotal 范围内的分片，用于断点续传。
   - completed 返回 `{ ..., attachmentId }`。

3. `PUT /api/uploads/:uploadId/parts/:partNumber`
   - 请求体为原始二进制（`Content-Type: application/octet-stream`），需要为 Fastify 注册该 content-type 的 buffer 解析器并设置足够 `bodyLimit`（≥ partSize + 余量）。
   - 校验：本人、pending、未过期、`partNumber` 为 `1..partsTotal` 的整数；请求体长度必须精确等于该分片期望长度（`min(partSize, size - (partNumber-1)*partSize)`），否则 400「分片大小不正确」；超出 bodyLimit 返回 413。
   - 调用 `uploadPart`，返回 `{ partNumber, etag }`。允许对同一分片重传（幂等覆盖）。

4. `POST /api/uploads/:uploadId/complete`
   - 校验：本人、pending、未过期。
   - 调用 `listParts`，确认 1..partsTotal 每个分片都存在且尺寸与期望一致；缺少分片返回 409 `{ error: '仍有分片未上传完成', missingParts: number[] }`。
   - 调用 `completeMultipart`（按 partNumber 升序传 partNumber+etag），创建 `Attachment` 行（字段取 `Upload` 元数据：uploaderId、kind、name、mime、size、objectKey 等；复用现有附件创建校验/仓储），更新 `Upload` 为 `completed` + `attachmentId`，返回 `{ attachmentId }`。
   - 后续发送消息仍走现有 `POST /api/conversations/:id/messages`，传 `type: 'file', attachmentId`，无需改消息链路。

5. `DELETE /api/uploads/:uploadId`
   - 本人、pending：调用 `abortMultipart`（失败只记录/吞掉），置 `aborted`；返回 `{ ok: true }`。幂等（已完成/已中止/不存在返回 ok 或 404 按约定统一；建议本人且已结束返回 `{ ok: true }`）。

6. 清理任务
   - 在现有孤儿附件清理定时任务中增加 `cleanupExpiredUploads`：`expiresAt < now` 且 `status='pending'` 的会话调用 `abortMultipart` 后置 `aborted`；`completed`/`aborted` 且超过保留期（如 24 小时）可删除行。单条失败保留重试，不阻塞主流程。

7. 兼容旧接口
   - `POST /api/attachments` 保留，继续支持 ≤50MB 的 multipart 单请求（移动端/旧客户端/图片语音）。文件大小上限常量区分：`MAX_FILE_BYTES = 1GB`（分片与错误文案口径）、`LEGACY_SINGLE_UPLOAD_MAX_BYTES = 50MB`。
   - 旧接口超过 50MB 返回 413 并提示「请使用新版客户端或分片上传」。

### 4.3 Range 下载与在线预览

#### `GET /api/attachments/:id`

- 鉴权逻辑不变（`loadDownloadableAttachment`，非成员/撤回/不存在 404）。
- 请求头解析：
  - 支持单段 `Range: bytes=start-end` / `bytes=start-` / `bytes=-suffix`；多段（含逗号）或非法格式返回 `416` 并带 `Content-Range: bytes */<size>`；`start >= size` 返回 416；`end` 超过 size-1 时截断到 size-1；`start > end` 返回 416。
  - 合法 Range：调用 `getRange(objectKey, start, end)`，返回 `206`，头：
    - `Content-Range: bytes <start>-<end>/<size>`
    - `Content-Length: <end-start+1>`
    - `Accept-Ranges: bytes`
  - 无 Range：`200` 完整流，头 `Accept-Ranges: bytes`、`Content-Length: <size>`。
  - 始终保留 `Content-Type`、`Content-Disposition`、`X-Content-Type-Options: nosniff`、`Cache-Control: private, no-store`。
- 空文件（size=0）对 Range 请求返回 416。
- 流错误处理、客户端断开 destroy、首块前错误映射 404 的逻辑沿用。审计 `attachment.download` 保持记录（detail 不含正文）。
- `disposition` 规则：
  - 默认沿用现有：`kind=file` → `attachment`；`image`/`voice` → `inline`；SVG 强制 `attachment`。
  - 查询参数 `?preview=1` 时，仅当**有效预览 MIME** 属于安全预览白名单才允许 `inline`；其它类型仍 `attachment`。
  - 安全预览白名单（按小写 MIME 前缀/精确值）：
    - `application/pdf`
    - `text/plain`, `text/markdown`, `text/csv`（以及 `application/json`）
    - `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/bmp`（`image/svg+xml` 永不内联）
    - `video/mp4`, `video/webm`, `video/quicktime`, `video/ogg`
    - `audio/mpeg`, `audio/mp3`, `audio/wav`, `audio/ogg`, `audio/webm`, `audio/mp4`
  - 有效预览 MIME 解析（服务端统一函数 `resolvePreviewMime(storedMime, fileName)`；前端 `attachmentPreview.ts` 使用同一规则，确保前后端判断一致）：
    1. `storedMime` 规范化后命中安全白名单 → 直接使用；
    2. 否则若 `storedMime` 为空或 `application/octet-stream`，按文件名扩展名查安全映射（如 `.pdf`→`application/pdf`、`.txt/.md/.log/.json/.csv`→对应文本 MIME、`.mp4/.webm/.mov/.ogv`→对应 video、`.mp3/.wav/.ogg/.m4a`→对应 audio、`.png/.jpg/.jpeg/.gif/.webp/.bmp`→对应 image）；命中则用映射 MIME；
    3. 否则无有效预览 MIME（不内联）。**映射表绝不包含 `.html/.htm/.svg/.xml/.js` 等可执行/可脚本类型**。
  - 当 `?preview=1` 命中安全类型时：响应 `Content-Type` 使用有效预览 MIME（替换 `application/octet-stream` 等），`Content-Disposition: inline`；`?preview=1` 未命中时仍 `attachment`、原 MIME。默认（无 `preview`）行为不变。
  - 新上传初始化（分片与旧 `POST /api/attachments`）也按同一规则规范化落库 `mime`：原 MIME 为空/octet-stream 且扩展名命中安全映射时写入映射 MIME，否则保持原值/octet-stream，保证历史与新增数据一致。
  - `buildContentDisposition` 增加显式 disposition 参数/重载以支持 `inline`；不得允许 `image/svg+xml` 或 `text/html` 内联。

#### 前端预览组件

- 新增 `lib/attachmentPreview.ts` 纯函数：`previewKind(attachment) -> 'image' | 'pdf' | 'text' | 'video' | 'audio' | 'none'`（与服务端 `resolvePreviewMime` 同一规则：先看 MIME 是否命中安全白名单，再按安全扩展名映射兜底，如 `.pdf`、`.mp4`、`.txt/.md/.log/.json/.csv` 等；SVG/HTML/未知类型不进入预览）。文本预览限制大小：≤512KB（可配置常量）；超过则只提供下载。
- `MessageAttachment.vue`：
  - 文件气泡（`kind=file`）：
    - 可预览类型：点击文件名/气泡打开 `FilePreviewDialog`；气泡右侧保留下载按钮（`<a download>` 阻止冒泡）或预览弹窗内提供下载按钮。
    - 不可预览类型：保持点击直接下载。
  - 图片气泡保持现有 lightbox；语音保持原生 `<audio>`。
  - 上传中的文件气泡显示进度条与百分比（来自 store 的进度状态），提供取消按钮（`取消` 或 `×`，`aria-label` 明确），失败状态沿用「发送失败 · 点击重试」。
- 新增 `components/FilePreviewDialog.vue`（全屏/居中浮层，复用现有 lightbox 风格，支持 ESC 与关闭按钮，移动端全屏）：
  - 顶部：文件名 + 下载按钮 + 关闭按钮（带 `aria-label`）。
  - 内容：
    - PDF：`<iframe :src="previewUrl" title="文件预览">`（`previewUrl = withBase('/api/attachments/:id?preview=1')`）；加载失败时提示「无法预览，请下载查看」。
    - 文本：`fetch(previewUrl, { credentials:'include' })` 读取文本并在 `<pre>` 中展示（用 `{{ }}` 插值，绝不 `v-html`）；加载/失败/空内容状态。
    - 视频/音频：原生 `<video controls>` / `<audio controls>`，`src=previewUrl`，依赖 Range 实现拖动；`preload="metadata"`。
    - 图片（file 类型的图片）：`<img>` 展示。
  - 文本预览受 `attachment.size <= 512KB` 限制；大文本文件直接显示「文件较大，请下载查看」。
- 前端上传流程（`stores/chat.ts` + 新 `lib/chunkUpload.ts`）：
  - 新增 `lib/chunkUpload.ts`：
    - 纯函数：`planUpload(size, partSize)` 计算分片列表与期望大小；`computeProgress(size, uploadedSizes, currentPartLoaded)`；`parseUploadedParts` 处理续传。
    - 传输函数：`putPart(url, blob, { onProgress, signal })` 使用 `XMLHttpRequest`（带 `withCredentials = true`，`upload.onprogress` 计算当前分片进度，支持 `AbortSignal`），非 2xx 解析 `{ error }` 抛 `ApiError`。
    - 封装 `uploadFileChunked(file, { onProgress, onSession, signal })`：`POST /api/uploads` → 逐片 `PUT`（每片失败自动重试 1 次；404/410/413 等不重试）→ `POST /complete` 返回 `attachmentId`；支持传入已有 `uploadId` 续传（先 `GET /api/uploads/:id` 获取 `uploadedParts` 跳过已完成分片）。
  - `stores/chat.ts`：
    - `PendingAttachment` 增加 `upload?: { uploadId?: string; partSize?: number; partsTotal?: number }`；上传进度使用响应式 ref/map（按 `clientMsgId` 索引），暴露给 ChatView。
    - `sendFile(file)`：上限改为 1GB（空文件仍拒绝）；`deliverAttachment` 对 `kind === 'file'` 走 `uploadFileChunked`，图片/语音仍走旧 `uploadAttachment`。失败保留待发送条目与已有 `uploadId`，重试时先查询/续传缺失分片；成功释放本地状态。
    - 新增 `cancelUpload(clientMsgId)`：abort 当前 XHR、调用 `DELETE /api/uploads/:id`（有 uploadId 时，失败忽略）、移除乐观气泡与本地状态、停止进度更新。
    - `retry` 对文件同样走续传路径。
  - UI 进度条/取消按钮样式复用 IM 主题 token；移动端触控目标 ≥36px。

### 4.4 安全与边界

- 上传会话严格按 `uploaderId` 归属；任何他人访问/篡改 `uploadId` 一律 404，不泄露存在性。
- 分片大小必须精确校验；`complete` 再次校验所有分片与总大小，不能只信客户端。
- 文件名不参与对象 key；`PartNumber` 做整数范围校验；`Content-Length` / bodyLimit 防大包打内存。
- 预览白名单防止 HTML/SVG 同源脚本执行；预览不改变原下载鉴权；不缓存内容（`private, no-store`）。
- 1GB 文件走流式读取（`getRange`/`get` 返回流），不把整个对象读入内存；分片请求体仅 8MB。

### 4.5 测试与验收

服务端测试：

- 分片上传：初始化校验（大小、空文件、>1GB 413、非法 kind/mime、限流）；分片 PUT 大小/分片号/归属校验；GET 状态返回已上传分片；complete 缺片 409；complete 成功后生成 Attachment 并可随消息发送/下载；DELETE 中止；过期 410 与清理任务。
- Range：完整请求 200 + `Accept-Ranges`；合法 Range 206 + 正确 `Content-Range/Content-Length` 与内容切片；后缀 Range；越界/多段/非法 416；空文件。
- 预览：`?preview=1` 对 PDF/TXT/MP4 返回 inline；对 HTML/SVG/未知类型仍 attachment；默认行为不变。
- 旧 `POST /api/attachments` 回归测试通过；fake object store 新方法实现与生产适配器一致。
- Prisma 迁移可执行（`prisma migrate deploy`），fake 仓储/存储同步。

前端测试：

- `lib/chunkUpload.ts` 分片计划、进度计算、续传过滤、重试逻辑单测（注入假传输）。
- `lib/attachmentPreview.ts` 类型识别，包含 SVG/HTML 不预览、扩展名兜底、文本大小边界。
- 人工验证：>50MB 文件上传显示进度、断网/失败重试续传、取消、1GB 上限提示；PDF/文本/视频预览与 Range 拖动；图片/语音不受影响。

---

## 5. 功能三：通话记录与未接来电中心

### 5.1 目标

- 提供「通话」页面：展示当前用户相关通话记录（1 对 1 语音/视频通话与会议），支持「全部 / 未接」筛选。
- 未接来电持久化提醒：通话超时/被主叫取消未接听时生成未接记录；未查看的未接来电显示角标；进入通话页后清零。
- 支持从通话记录一键回拨（1 对 1 直接回拨原单聊会话，沿用该条记录的模式：语音/视频）。

### 5.2 未接来电与过期振铃

- 现有状态：`ringing | active | ended | cancelled | rejected | missed`。
- **未接来电（missedForMe）定义**：`kind='direct'` 且 `calleeId === 当前用户` 且 `status in ('missed', 'cancelled')`（主叫取消时被叫未接听也算未接来电；被叫主动拒接 `rejected` 不算）。
- **过期振铃自动收口**：新增 `sweepExpiredRingingCalls(deps)`：
  - 找出 `status='ringing'` 且 `createdAt < now - RING_TIMEOUT_MS` 的通话；
  - 对每条执行条件更新 `ringing -> missed`（仅当仍为 ringing；防并发重复处理），设置 `endedAt = now`；
  - 成功转换的调用写系统消息 `logCallSystemMessage(deps, call, 'missed')`，并向主叫与被叫推送 `{ type: 'call:ended', call }`；失败只记日志。
  - 调用时机：
    - `index.ts` 启动一个 15 秒间隔的后台定时器（`.unref()`，关闭时清理），调用 sweeper；
    - `GET /api/calls/history` 与 `GET /api/calls/incoming` 查询前也调用一次 sweeper，保证即时准确（sweeper 幂等且开销低）。
  - **历史数据与首次部署**：迁移脚本（见 5.3）会先处理存量数据——所有已存在的 `missed`/`cancelled` 被叫通话写入 `missedSeenAt = now`（历史未接不弹角标），所有已存在且超过 60 秒的 `ringing` 行直接置为 `missed`、`endedAt = createdAt + 60 秒`、`missedSeenAt = now`（不写系统消息、不推送）。因此运行时 sweeper 只会处理部署后新产生、且超过 60 秒仍振铃的通话；对每通仍只处理一次。
  - 现有 `startDirectCall`/`acceptCall` 内已有的“过期转 missed”逻辑可复用同一 helper，避免重复实现。
- 现有 `cancelCall` 保持状态 `cancelled` 并发 `call:cancelled`；前端将其对被叫计入未接。

### 5.3 数据模型

`Call` 新增：

- `missedSeenAt DateTime?`：被叫已查看该未接来电的时间；NULL 表示未查看。仅对 `missedForMe` 有意义。

迁移：`add_call_missed_seen_at`，并在同一迁移 SQL 中回填存量数据：

1. 所有已存在且状态不是 `ringing` 的行设置 `missedSeenAt = CURRENT_TIMESTAMP`（历史未接视为已读，不产生未读角标）。
2. 存量 `status='ringing' AND createdAt < CURRENT_TIMESTAMP - interval '60 seconds'` 的行：`status='missed'`、`endedAt = createdAt + interval '60 seconds'`、`missedSeenAt = CURRENT_TIMESTAMP`（静默收口，不写系统消息/不推送）。
3. 存量 `ringing` 且未满 60 秒的行保持 `ringing` 且 `missedSeenAt = NULL`，由后续 sweeper 正常处理；不能提前回填 `missedSeenAt`，否则它们转 missed 时不会产生未接提醒。

### 5.4 仓储契约

`CallRepo` 新增：

- `listExpiredRinging(cutoff: Date): Promise<CallRow[]>`：`status='ringing' && createdAt < cutoff`，按 createdAt 升序。
- `markMissedIfRinging(id: string, endedAt: Date): Promise<CallRow | null>`：条件更新 `where id AND status='ringing'` -> `status='missed', endedAt`；返回更新后的行；未命中返回 null。
- `listHistoryForUser(input: { userId: string; filter?: 'all' | 'missed'; before?: CallHistoryCursor; limit: number }): Promise<CallRow[]>`：
  - 仅返回用户可见的通话：`kind='direct' AND (creatorId=userId OR calleeId=userId)` 或 `kind='meeting' AND (creatorId=userId OR participant 包含 userId)`。
  - `filter='missed'` 时再限定 `kind='direct' AND calleeId=userId AND status IN ('missed','cancelled')`。
  - 排序 `createdAt DESC, id DESC`；keyset 游标 `(createdAt, id)` 严格小于；`limit` 控制在 1..50。
- `countUnseenMissed(userId: string): Promise<number>`：`kind='direct' AND calleeId=userId AND status IN ('missed','cancelled') AND missedSeenAt IS NULL`。
- `markMissedSeen(userId: string, now: Date): Promise<number>`：条件更新上述行 `missedSeenAt = now`（仅 `missedSeenAt IS NULL`），返回更新数量。
- `CallHistoryCursor` 类型、游标编解码（`<ISO>|<id>`，与收藏/审计游标一致）放业务层或仓储层均可，但要单测非法游标按未提供处理。

### 5.5 HTTP 接口

- `GET /api/calls/history?filter=all|missed&limit=20&before=<cursor>`
  - 需登录；先执行 sweeper。
  - 返回：
    ```ts
    {
      items: Array<{
        id: string
        kind: 'direct' | 'meeting'
        mode: 'voice' | 'video'
        status: CallStatus
        title: string
        conversationId: string | null
        direction: 'outgoing' | 'incoming' | null // direct 相对当前用户；meeting 为 null
        peer: { id: string; name: string; dept: string } | null // direct 对方；缺失用户为 null
        creatorId: string
        creatorName: string
        calleeId: string | null
        calleeName: string | null
        createdAt: string // ISO
        acceptedAt: string | null
        endedAt: string | null
        durationSeconds: number | null // 见下方时长口径
        missed: boolean // 当前用户视角的未接来电
        unseenMissed: boolean // missed 且 missedSeenAt 为空
      }>
      nextCursor: string | null
      unseenMissedCount: number
    }
    ```
  - 用户姓名一次 `findByIds` 批量补齐（不逐条查）。
  - **durationSeconds 口径**：
    - `kind='direct'`：仅当 `acceptedAt` 与 `endedAt` 均存在时为 `max(0, round((endedAt - acceptedAt)/1000))`，否则 `null`；
    - `kind='meeting'`：`endedAt` 存在时以 `acceptedAt ?? createdAt` 为起点计算整秒时长（会议创建即开始，不要求 `acceptedAt`；不修改会议创建/加入写入逻辑），否则 `null`（进行中的会议不显示时长）；
    - 前端对 `null` 显示状态文案而非时长。
  - `limit` 默认 20、上限 50；非法 `filter` 回退 `all`；非法 cursor 忽略（第一页）；非法 limit 按默认。
  - 权限：历史只包含当前用户参与的 direct 通话或创建/参加过的 meeting；不泄露他人通话。
- `POST /api/calls/missed/read`
  - 需登录；`markMissedSeen(user.id, now)`；返回 `{ unseenMissedCount: 0 }`（或 `{ ok: true, unseenMissedCount: 0 }`）。
- `GET /api/calls/incoming`（扩展）
  - 查询前 sweeper；响应保留 `{ calls }`，新增 `unseenMissedCount: number`（向后兼容）；用于登录/重连后同步角标。
- 现有 `/api/calls/*` 其它接口不变；`toPublicCall` 不包含 `missedSeenAt`（无需暴露）。

### 5.6 前端

#### 导航与角标

- `App.vue`：`view` 联合类型增加 `'calls'`；桌面左侧 rail 在「消息」与「通讯录」之间增加「通话」项（`AppIcon name="phone"`，`title="通话"`，选中态/aria-current 与现有一致）；移动底部 tab 增加「通话」（顺序：消息 / 通讯录 / 通话 / 收藏 / 我的，共 5 项，图标 `phone`）。
- 未读未接角标：在 rail 通话项与移动 tab 通话项右上角显示 `unseenMissed > 0` 的数字徽标（>99 显示 `99+`，视觉复用会话未读徽标色，danger/强调色）。数据来自新 store。
- 桌面/移动切换逻辑沿用现有 `chatPane`、`view` watcher；从通话页点「回拨」不切换页面，直接进入通话界面（来电/呼出浮层由现有 `CallOverlay` 渲染）。

#### `stores/callHistory.ts`（新 Pinia store）

状态：

- `items: CallHistoryItem[]`
- `nextCursor: string | null`
- `filter: 'all' | 'missed'`
- `loading: boolean`
- `loadingMore: boolean`
- `loaded: boolean`
- `error: string`
- `unseenMissedCount: number`

动作：

- `load({ reset?: boolean } = {})`：按当前 filter 请求 `/api/calls/history?limit=20&filter=...`；`reset=true` 时清空 items 并替换；结果写入 `unseenMissedCount`。
- `loadMore()`：带 `nextCursor` 加载下一页并追加（按 id 去重）。
- `setFilter(filter)`：切换并 `load({ reset: true })`。
- `refreshUnseen()`：请求 `/api/calls/incoming`（或轻量方式）更新 `unseenMissedCount`；失败静默。
- `markSeen()`：`POST /api/calls/missed/read`，成功后 `unseenMissedCount = 0` 并把当前 items 中 `unseenMissed` 置 false（失败静默/保留角标）。
- `reloadIfLoaded()`：若 `loaded` 则重新加载第一页（用于 WS 新通话事件且用户在通话页时）。
- `reset()`：登出时清空状态。

`stores/call.ts` 联动：

- `syncIncoming()` 成功后顺带设置 `unseenMissedCount`（从 `incoming` 响应的新字段）；登录/重连时调用 `callHistoryStore.refreshUnseen()` 或使用该字段。
- `handleRealtimeEvent` 中：
  - `call:ended` 且 `call.kind==='direct' && call.calleeId===self` 且 `call.status==='missed'`（或 `call:cancelled` 且被叫是自己）时，`callHistory.refreshUnseen()`；若当前通话页已加载则 `reloadIfLoaded()`。
  - `call:invited`/其它事件保持现有行为。
- 登出时 `callHistory.reset()`。

#### `views/CallsView.vue`（新）

- 布局沿用企业风：顶部 header（标题「通话」+ 刷新按钮），筛选 tabs「全部 / 未接」（未接可带数量角标/文案），列表区域 `im-scroll`，骨架屏（复用 `SkeletonList`）与空态（复用 `AppEmptyArt` 或新建 variant）。
- 列表项：
  - 头像/图标：1 对 1 用对方头像首字（复用 `avatar.ts` tone）+ 方向/类型小图标（语音/视频、呼出/呼入）；会议用会议图标。
  - 标题：direct 显示对方姓名（缺失时「未知用户」）；meeting 显示 `title || '会议'`。
  - 副标题/状态：
    - direct：按当前用户视角显示「未接来电」「已取消」「已拒绝」「对方已拒绝」「通话时长 mm:ss / h:mm:ss」「已结束」等；时间用 `formatMessageTime` 或新 `formatCallTime`。
    - meeting：显示「语音会议/视频会议」+ 状态/时间/时长（已结束用 `durationSeconds`；进行中无时长）。
    - 未接项用 danger 色强调；`unseenMissed` 时可有小圆点。
  - 右侧操作：direct 且有 `conversationId` 时显示回拨按钮（语音/视频图标按钮，`aria-label="回拨"` / title；点击调用 `useCallStore().startDirectCall(row.conversationId, row.mode)`，失败由现有 call store 提示）；meeting 暂不显示回拨（可点击无操作/展示详情）。
  - 点击行：direct 可打开对应会话（emit `open-chat` 或直接调用 chat store `openConversation` 并切回消息页）——需在 `App.vue` 传事件；如果不做可留空，但建议 direct 行点击进入会话。
- 加载流程：
  - `onMounted`：`callHistory.setFilter('all')`/`load({ reset: true })`，成功后 `markSeen()` 清除角标（失败不影响列表）。切换到「未接」时同样加载并按需 `markSeen`。
  - 滚动/「加载更多」按钮触发 `loadMore`。
  - 监听/响应 `callHistory.items` 与 loading 状态。
- 错误态：加载失败显示提示 + 重试按钮；权限 401 交由现有 session 处理（沿用其它 view 做法）。
- 移动端：列表占满屏，行高/触控目标 ≥44px；tabs 可横向滚动。

#### 纯函数与测试

- `lib/callHistory.ts`：`formatCallDurationSeconds(seconds)`、`callHistoryStatusText(item)`、`callHistoryTitle(item)`、`isMissedItem(item)` 等纯函数 + 单测。
- store 行为可用现有方式测试或由服务端接口测试 + 人工验证覆盖；至少覆盖格式化与列表 API 形状。

### 5.7 测试与验收

服务端测试（扩展 `calls-routes.test.ts` 或新增 `calls-history.test.ts`）：

- 发起→接听→挂断后：双方 history 都有记录，direction/peer/durationSeconds 正确；会议创建者/参与者可见，路人不可见。
- 主叫取消：被叫视角 `missed=true`、`unseenMissed=true`；主叫视角 `missed=false`、状态 cancelled。
- 振铃超时：sweeper 将 ringing → missed，只处理一次、写系统消息、推 `call:ended`；`GET /api/calls/incoming` / `history` 前自动收口；被叫未接数正确。
- `POST /api/calls/missed/read` 后 `unseenMissedCount=0`，历史仍显示未接但不 unseen。
- filter=missed 只返回当前用户作为被叫的 missed/cancelled 通话；limit/cursor 分页正确；非法参数宽松处理。
- 权限：非参与者调用 `GET /api/calls/:id` 不变（404）；history 不泄露他人记录。
- Web/人工验证：桌面 rail、移动底部 5 tab 显示通话入口与角标；进入通话页角标清零；回拨发起现有通话流程。

---

## 6. 功能四：AI 会话助手（仅 @机器人 触发，平台联动）

### 6.1 目标与产品口径

- 用户通过 **`@AI助手 <问题/指令>`**（群聊）或**单聊直接给机器人发消息**触发；不做独立面板/快捷按钮。
- 全员可用：任何登录用户只要所在群/单聊里有绑定的 AI 助手机器人即可使用；服务端按**提问人**限流，防刷与保护模型成本。
- 助手擅长：
  - 总结当前会话最近讨论、结论与待决事项；
  - 根据上下文回答问题；
  - 提取行动项/待办（文本形式，用户可自行复制/转待办）；
  - 起草回复（给出可直接复制发送的中文草稿）。
- 上下文来源：IM 在 webhook 信封中提供的最近 30 条消息（现有）+ **被引用消息（replyTo）完整内容**；助手不编造未提供的消息；不足时说明需要更多上下文。引用原消息时用「发送者 时间」标注。
- 复用现有通用通道信封、回调令牌/App Key 回写、实时消息链路；AI 回复就是机器人发的一条普通文本消息（可能被 `split_text` 分片为多条）。

### 6.2 IM 侧改动

#### 6.2.1 机器人信封补充引用消息

`apps/server/src/chat/bots.ts`：

- `BotChannelEnvelope` 增加可选字段：

  ```ts
  quoted?: {
    messageId: string
    seq: number
    senderName: string
    text: string
  }
  ```

- `buildMentionPayload`：
  - 若触发消息 `message.content.replyTo` 存在（用户引用了某条消息后 @ 机器人）：
    - 优先按 `replyTo.messageId` 查询目标消息（`repos.messages.findById`），确认目标属于同一会话且未撤回；取目标消息正文（文本取全文，附件用现有 `renderMessageBody` 占位符，卡片取标题），并取目标发送者姓名。
    - 目标不存在/已撤回/跨会话时回退使用 `replyTo.senderName` + `replyTo.preview`，`messageId/seq` 可用于展示；若都无法取得则不传 `quoted`。
  - 文本截断到合理上限（如 2000 字符，按字符计，保留开头/或截断加省略号），避免信封过大；同时保持整体信封体量受控。
- 触发文本 `text` 保持现有行为（含 `@机器人名` 文本原样；由 Market 侧 prompt 处理）。可选：若文本里包含 `@机器人名` 前缀且容易干扰，可在 Market prompt 里保留原样并说明；不在 IM 做模糊解析。
- 更新/新增测试：`bots.test.ts`（或相关测试）断言引用普通消息时 `quoted` 字段、撤回/缺失回退/不传、截断；现有 `mention` 信封结构不破坏旧字段。

#### 6.2.2 上下文与频率参数

- 现有 `BOT_CONTEXT_MESSAGE_LIMIT = 30`、`BOT_CONTEXT_MAX_CHARS = 12000` 保持不变（避免影响存量机器人）。
- IM 侧不做额外限流（保持通用通道能力）；AI 助手限流在 Market 通道按提问人实现（见 6.3）。
- 可选：在 `BotContextEntry` 增加 `seq`？不强制；为避免破坏旧消费者，v1 不改 context 条目形状，仅新增 `quoted` 可选字段。

#### 6.2.3 生产机器人配置（部署时）

- 在 IM 通过管理接口/管理脚本创建或确认一个外部机器人（名称建议「AI 助手」）：
  - `mode = external`
  - `webhookUrl = http://192.168.31.45:8093/api/channels/im/webhook`（生产内网 Market 地址，需在 `BOT_WEBHOOK_ALLOWED_HOSTS` 中，现有已包含 `192.168.31.45:8093`）
  - 绑定独立 App（如果有，用于入站回写身份；若沿用现有 App Key，需确保 Market 绑定配置 `appKey` 可用）
  - `enabled = true`
- 该机器人 `User` 行会出现在通讯录/建群成员选择中（带 AI 标记），全员可将它拉进群或直接单聊；无需把机器人预置进所有群。
- 无需改 `.env` 中的 `BOT_WEBHOOK_ALLOWED_HOSTS`（除非新地址不同）。

### 6.3 Market 侧改动（平台联动）

#### 6.3.1 多机器人绑定（兼容现有单机器人配置）

`market/backend/app/config.py` 新增可选配置：

- `im_channel_bindings: str = ""`：JSON 字符串数组，每项：
  ```json
  {
    "botId": "<IM Bot 的 userId>",
    "agent": "<Market 专家能力名或 id>",
    "appKey": "<im App Key，可选；为空回退全局 IM_APP_KEY>",
    "webhookSecret": "<该机器人 webhookSecret，可选；为空回退全局 IM_CHANNEL_WEBHOOK_SECRET>"
  }
  ```
  统一要求 JSON 字符串；解析放在模块函数中并单测：空串返回 `[]`，JSON 非法或缺少 `botId`/`agent` 时记录明确错误并按“通道未配置/500”处理（不能静默放行）。`webhookSecret` 支持按绑定覆盖，是为匹配 IM 侧每个机器人用自己的 `webhookSecret` 签名的行为；若新机器人没有独立 secret，可将其 `webhookSecret` 设为与全局 `IM_CHANNEL_WEBHOOK_SECRET` 相同。
- 保留现有 `im_channel_enabled`、`im_channel_bot_id`、`im_channel_agent`、`im_channel_webhook_secret`、`im_app_key`、`im_channel_service_token` 等。
- 绑定解析优先级：
  1. `im_channel_bindings` 非空：按 `botId` 匹配；匹配不到 403「机器人未配置 IM 通道」；目标里的 `agent`、`bot_user_id=botId`（或配置值）、`app_key`、`webhook_secret` 取自该绑定（缺省回退全局值）；
  2. 否则走旧逻辑（`bot_id == im_channel_bot_id` -> `im_channel_agent`，`appKey = im_app_key`，`webhookSecret = im_channel_webhook_secret`）。
- 签名校验顺序：先解析出绑定/目标，再决定用 `target.webhook_secret or settings.im_channel_webhook_secret` 验签；若最终 secret 为空则沿用现有“仅限内网/不验签”的行为（保持与原逻辑一致）。绑定级 secret 存在时，错误 secret 返回 401。
- `ImChannelTarget` 扩展：`agent`、`bot_user_id`、`webhook_secret`、`app_key: str = ""`（为空时使用全局 `im_app_key`）。
- `process_envelope` 回写时用 target 的 appKey（若空回退 settings.im_app_key）。
- Webhook 幂等键保持 `Idempotency-Key`（IM 侧为 `${messageId}:${botId}`），不同机器人天然隔离。
- 单测：legacy 单绑定兼容；bindings 数组命中第二个机器人并路由到对应 agent/appKey/webhookSecret；按绑定 secret 验签成功/失败 401；未绑定 bot 403；非法 JSON 行为明确。

#### 6.3.2 按提问人限流

- 在 `im_channel.py` 增加进程内按 `requesterId`（`envelope.identity.user_id`；缺失时用 `anonymous:<conversationId>`）限流：
  - 配置：`im_channel_user_rate_limit: int = 10`（默认每窗口最多 10 次），`im_channel_user_window_seconds: int = 300`（默认 5 分钟）。
  - 实现：滑动窗口/时间戳队列（或固定窗口计数），模块级状态，测试可重置；多 worker 部署时说明为进程内限流（当前生产 workers=1）。
  - 触发限流时不调用专家/不创建 A2A 任务，直接用对应机器人 App Key 回写一条友好提示：
    `AI 助手请求过于频繁，请约 {seconds} 秒后再试。`
  - 记录日志（不含正文）；正常请求不额外增加 IM webhook 幂等/并发限制；保留现有全局并发 `im_channel_max_concurrency` 信号量。
- 测试：窗口内超过限额的请求不调用 `send_task` 且回写限流提示；窗口过后恢复；不同用户互不影响；设置 `limit=0` 或未配置时是否限流要明确（建议默认启用；`limit <= 0` 表示关闭，便于测试/兼容）。

#### 6.3.3 提示词与引用消息

`build_prompt(envelope, conversation_id)`：

- `ImEnvelope` 增加可选 `quoted` 字段模型（同 IM 侧结构，`extra="ignore"` 保持兼容）。
- Prompt 中在「最近消息」前/后补充：
  - 当前提问人、会话名称/类型、机器人名（已有）。
  - 若存在 `quoted`：
    ```
    提问人引用的消息：
    [发送者名 seq #seq] 内容
    请结合这条被引用的消息理解提问人所说的「这条/上面这条」。
    ```
  - 明确说明上下文时间顺序、最近消息条数有限；若需要更多历史，可按现有提示调用 IM 只读工具（若该专家绑定了 `im-agent-tools`；新 AI 助手专家可不依赖它，以信封上下文为准）。
  - 输出要求（可写在专家系统提示词里；`build_prompt` 也可补充一句）：
    - 用简洁中文直接回答/给结论；总结用要点；行动项可用编号列表；回复草稿用清晰可复制的段落；
    - 引用原消息时用 `（发送者 时间）` 或 `[发送者 时间]` 标注，不编造未提供的事实/链接/人员；不确定时直说。
- 现有测试需兼容新增字段（旧 payload 无 `quoted` 时不出现该段）；新增引用消息 prompt 测试。

#### 6.3.4 新增专家能力「IM 会话助手」

- 新增发布脚本 `market/backend/scripts/publish_im_assistant.py`（参考 `publish_im_agent_tools.py` / `seed_agent_capabilities.py`）：
  - 能力：`name = "IM 会话助手"`（或确定的英文 name 与中文 display_name；需与绑定配置一致），`type = "agent"`，`version = "1.0.0"`，`status = "published"`，`visibility = "internal"`，`binding = "service"` 或 `"user&service"`（供平台服务令牌调用；参考现有专家 binding），`access_policy = "open"`，`category = "协同办公"`（或现有可用分类），`tags = ["im", "会话助手", "总结", "待办"]`。
  - 包文件（新格式）：`plugin.json` + `agents/IM 会话助手.md`（+ `README.md` 可选）。
    - `plugin.json`: `{ "name": "IM 会话助手", "description": "...", "version": "1.0.0", "role": "IM 会话助手", "skills": [], "dependencies": [] }`
    - `agents/IM 会话助手.md`：系统提示词，定义角色、四类能力（总结/问答/提取待办/回复草稿）、引用标注、禁止编造、隐私最小化（只基于给定上下文和当前会话，不主动索取无关权限/密钥）、输出简洁中文。不依赖 `im-agent-tools`（初版只用信封上下文，避免 App Key 与工具会话归属问题）。
  - 脚本幂等：同名 capability 已存在同版本则更新包/描述或幂等退出；若存在旧 published 版本则 deprecate（与其他脚本一致的策略）；使用管理员/作者用户。
  - 单测/或发布脚本 dry-run 验证包结构合法（遵循现有测试方式）。
- 部署配置：
  - Market `.env` / docker-compose 增加 `IM_CHANNEL_BINDINGS`（JSON）包含：
    - 现有研发审计助手绑定（可选保留，也可用旧配置继续）；
    - 新「AI 助手」botId 对应 `"IM 会话助手"`，以及其 `appKey` 与 `webhookSecret`（新建 App Key / 独立 webhookSecret 时；或沿用旧 `IM_APP_KEY`、把 bot 的 webhookSecret 设为与全局一致，确保验签与回复可发）。
  - 需要创建 IM bot + App（若新建 App Key / webhookSecret），并在生产验证 `@AI助手 总结一下` 能回复。
  - 注意：Market 容器内 `docker-compose.yml` 环境变量透传需补 `IM_CHANNEL_BINDINGS`、限流配置；同步 `.env.example` 说明（如果有）。

### 6.4 安全与成本

- 只有会话成员能 @ 到机器人触发（IM `resolveTargets` 已有校验，机器人必须是会话成员且自己是发送者）；Market 通道仍校验 webhook 签名（可选）与机器人绑定；回写只能回原会话（回调令牌）或通过 App Key 且机器人必须在目标会话。
- 限流按提问人；日志不记录完整聊天正文/问题内容（现有日志只记状态；限流日志只记 requesterId hash/ID 与 botId，不放正文）。
- 不在 Market prompt/日志中写入密钥；`IM_CHANNEL_SERVICE_TOKEN`、App Key 仅环境变量。

### 6.5 测试与验收

- IM：`buildMentionPayload` 引用消息（目标存在/撤回/缺失/跨会话）与截断测试；信封 JSON 向后兼容；现有机器人测试通过。
- Market：pytest `test_im_channel.py` 新增多绑定、限流、引用消息 prompt、新专家包发布/校验（若测试环境支持）；确认不破坏现有用例。定向运行测试，避免全量卡在无关测试。
- 联调验收：
  - 单聊/群聊 `@AI 助手` 提问 → 机器人回复；引用一条较早消息后 `@AI助手 解释一下这条` → 回复基于引用内容；
  - 同一用户连续超限触发 → 收到限流提示，过窗口恢复；另一用户正常；
  - 现有「研发审计助手」机器人仍可通过原绑定工作。

---

## 7. 功能五：消息表情回应 + 表情 Emoji

### 7.1 目标

- 消息支持 Emoji 回应（Reaction）：可添加/取消，多个用户聚合计数，实时同步；桌面悬停操作与移动端长按菜单均可使用。
- 输入框支持 Emoji 选择器：分类浏览、最近使用、点击插入到光标位置。
- 不引入第三方 emoji 依赖，使用 Unicode Emoji 静态清单。

### 7.2 数据模型

新增 Prisma 模型：

```prisma
model MessageReaction {
  id        String   @id @default(uuid())
  messageId String
  userId    String
  emoji     String
  createdAt DateTime @default(now())
  message   Message  @relation(fields: [messageId], references: [id], onDelete: Cascade)

  @@unique([messageId, userId, emoji])
  @@index([messageId])
}
```

`Message` 增加 `reactions MessageReaction[]`。
迁移：`add_message_reactions`。

校验规则（服务端，集中在一个纯函数模块/服务中）：

- `emoji` 必须为字符串，trim 后非空，按 Unicode 码点 `Array.from(emoji).length <= 16`（兼容 ZWJ/肤色/旗帜/键帽），UTF-8 字节数 ≤64；不允许控制字符/换行/空白。
- 单条消息不同 emoji 种类上限例如 20；总回应数上限例如 200（超过返回 400「表情回应过多」）。
- 同一用户对同一条消息同一 emoji 唯一（幂等：重复 add/remove 不报错）。
- 只能对当前用户为成员会话内、未撤回的消息操作；非成员/不存在 404；已撤回 400「已撤回的消息不能添加表情回应」。
- 消息被撤回后：不清除已有 Reaction 行（可保留数据），但消息读取视图对已撤回消息不返回 reactions；`add` 拒绝（或撤回后前端不显示）。

### 7.3 仓储契约

`MessageRepo` 或新增 `ReactionRepo`（加入 `Repos`）：

- `addReaction({ messageId, userId, emoji }): Promise<void>`（Prisma `create` 捕获 P2002 视为成功 / upsert）
- `removeReaction({ messageId, userId, emoji }): Promise<void>`（deleteMany 幂等）
- `listByMessageIds(ids: string[]): Promise<Map<string, MessageReactionSummary[]>>`，其中 `MessageReactionSummary = { emoji: string; userIds: string[] }`（按 emoji 分组，userIds 排序或按 createdAt 稳定排序；每消息最多 20 组，一次 in 查询无 N+1）
- `countReactions(messageId): Promise<{ distinct: number; total: number }>` 或在 add 时由 list 判断上限（需要在业务层检查，使用 `listByMessageIds([id])` 即可）。
- 内存 fake 同步实现，保持同一契约。

消息返回形状扩展：

- `Message` / `MessageWithAttachment` 增加可选字段 `reactions?: Array<{ emoji: string; userIds: string[] }>`；消息列表/详情接口始终带 `reactions`（无回应时 `[]`），旧客户端忽略未知字段。已撤回消息返回 `reactions: []`。
- 单条消息实时事件 `message` 可带 `reactions: []`（新消息没有回应）；历史列表补齐。

### 7.4 HTTP 接口与实时事件

- `POST /api/messages/:messageId/reactions`
  - 需登录；请求体 `{ emoji: string, op: 'add' | 'remove' }`（Zod 校验；`op` 缺省？要求必传）。
  - 业务层：消息存在/成员校验（未通过 404「消息不存在」）、撤回校验、emoji 校验、上限校验；幂等执行 add/remove。
  - 返回 `{ messageId, conversationId, reactions: Array<{ emoji, userIds }> }`（最新聚合）。
  - 成功后向该会话成员广播 WS 事件：
    `{ type: 'message_reactions', conversationId, messageId, reactions }`
    （经 `ChatRouteHooks` 新增可选 `onMessageReactionsUpdated` / 在 app 中 `publishToMembers`；与 `message_revoked` 类似，不发给非成员）。
  - 限流：可选按用户 120 次/分钟；至少用现有 `rateLimit` 机制做轻量限制，避免刷接口（`reaction:<userId>`，60 次/10 秒或类似，Redis 故障降级放行）。若实现成本高可省略，但需在文档中明确。这里决定：加轻量限流，复用 `createRateLimiter`，仅在注入了 rateLimit 时生效。
- 现有 `GET /api/conversations/:id/messages` 等消息读取接口附带 `reactions`（已撤回消息为空）。
- 服务端测试：
  - add/remove 聚合与幂等、多人多 emoji、userIds 正确；
  - 非成员 404、撤回消息 400、emoji 空/超长/控制字符 400、超上限 400；
  - 消息列表返回 reactions、撤回后列表不返回；
  - WS `message_reactions` 事件广播给成员、不广播给非成员；
  - 权限/状态组合顺序正确。

### 7.5 前端 Emoji 与 Reaction

#### Emoji 数据与选择器

- 新增 `lib/emoji.ts`：
  - `EMOJI_QUICK_REACTIONS`：`['👍', '❤️', '😂', '😮', '😢', '🙏']`（或类似 6 个）。
  - `EMOJI_CATEGORIES`：静态分类（常用 / 表情 / 手势 / 符号等），每类约 24–40 个 Unicode Emoji，总计约 120–160 个；每项含 `emoji` 与中文 `label/keywords`（用于 aria-label/title；不做复杂搜索，或支持本地关键词过滤作为增强）。
  - 纯函数：`insertEmojiAtSelection(text, emoji, selectionStart, selectionEnd) -> { text, caret }`（UTF-16 下标切片安全）；`filterEmoji(query, category)` 等；`readRecentEmojis()/rememberEmoji(emoji)` 读写 localStorage（key `im:recent-emojis`，最多 16 个，数据损坏安全回退）。
- 新增 `components/EmojiPicker.vue`：
  - Props：`open` 或由父级条件渲染（建议父级 `v-if` 渲染 + `@close`），`title` 可选，`initialCategory` 可选；Emits：`select(emoji)`、`close`。
  - UI：分类 tabs（常用/表情/手势/符号）、最近使用行（有记录时）、网格按钮（每格 32–36px，移动端 ≥40px），`aria-label` 使用 emoji 名称；点击外部/Esc 关闭；支持键盘 Tab/Enter 基础可达性；样式使用 IM 主题 token，轻边框/轻阴影，不做花哨装饰。
  - 供输入框和 Reaction 选择复用。
- 输入框 Emoji：
  - `ChatView.vue` 的 composer actions 增加 Emoji 按钮（`AppIcon` 需新增 `smile` 图标）——位于文本输入区下方/左侧动作区；点击打开 `EmojiPicker` 浮层（桌面定位在输入区上方；移动端可底部面板/全屏 sheet）。
  - 选择 Emoji 时按当前 textarea 的选区插入到 `composer` 文本中（并保留焦点/恢复光标），触发草稿同步逻辑（`onDraftInput` 或等价）；选择后关闭选择器（或保持打开？建议点击后关闭，保持简洁；若想连续选可保持，实现时统一，设计按点击即插入并关闭）。
  - 打开选择器前记录 textarea selection；点击选择器按钮不应吞掉原选区（需处理 blur/焦点，可在 `mousedown.prevent` 或保存选区）。

#### 消息 Reaction UI

- 消息数据模型（前端 `lib/messageGroup.ts` 的 `Message` 类型 / store normalize）：增加 `reactions?: MessageReaction[]`（`{ emoji, userIds }`），`normalizeMessage` 安全补齐 `reactions: []`，脏数据过滤。
- `stores/chat.ts`：
  - `toggleReaction(messageId, emoji)`：找到当前会话消息（或任意已加载会话？消息操作只在当前会话；如需可传 conversationId）；调用 `POST /api/messages/:messageId/reactions`（根据 `userIds.includes(selfId)` 选 `remove`/`add`）；成功后写回该消息的 `reactions`（服务端返回为准）；失败显示中文错误提示（handleError）。操作中可防重复点击（按 `messageId+emoji` pending 集）。
  - 处理 WS `message_reactions` 事件：按 `conversationId` + `messageId` 更新已加载消息的 `reactions`；若无该消息则忽略。
  - `normalizeMessage` 补齐。
- `ChatView.vue`：
  - 消息气泡下方（在时间/已读回执之前或之后）渲染 reaction 聚合行：仅当消息未撤回且 `reactions.length > 0`；每个聚合项为按钮 `emoji + count`，自己的回应加 `is-mine` 高亮；`title` 包含用户名字（能取到就取，取不到显示「N 人」）/`aria-pressed` 标明自己是否已回应；点击调用 `toggleReaction`。
  - 悬停操作条 `.msg-actions` 增加「表情回应」按钮（smiley 图标，`title="添加表情回应"`，`aria-label`）；点击打开 `EmojiPicker`（含快捷 reaction 行/或选择后调用 toggle）；对发送中/失败/撤回消息隐藏或禁用。
  - 触屏长按菜单：在操作面板顶部加入快捷表情行（👍 ❤️ 😂 😮 😢 🙏）和「更多表情」入口；选择后调用 `toggleReaction` 并关闭菜单；已回应的高亮。
  - 选择器/长按菜单打开时避免互相冲突（关闭其他浮层）；`Escape` 关闭。
  - 给 `AppIcon.vue` 增加 `smile`（以及需要的话 `heart` 等仅用 emoji 字符即可，不用图标）。
- `MessageAttachment` / 图片/文件消息同样可添加 Reaction（气泡外的聚合行统一渲染，不区分消息类型）；卡片/聊天记录同样。

#### 样式与移动端

- Reaction 聚合行紧凑，放在气泡下方/外侧，轻边框圆角，`is-mine` 使用 `--im-accent-soft` + `--im-accent`；不改变现有气泡布局宽度；移动端换行不溢出（`flex-wrap: wrap`）。
- Emoji 选择器桌面为浮层，移动端为底部 sheet 或全屏面板（与现有移动端 dialog 风格一致）；高度不超过视口且内部滚动。
- 保持现有设计 token（企业靛蓝、纯色表面、无花哨渐变/光晕）。

### 7.6 测试与验收

- 服务端：reaction 服务/路由/仓储/fake 测试（见 7.4）；消息接口回归测试更新（新字段可选、旧断言兼容）。
- 前端：
  - `lib/emoji.test.ts`：分类/快捷表情结构、最近使用读写与损坏回退、插入光标计算（含选区/emoji 代理对）、过滤函数。
  - `lib/messageGroup.test.ts` / `content.test.ts` 如涉及 normalize 增加 reactions 补齐测试。
  - `ChatView` 相关现有测试若断言消息形状需同步。
- 人工验证：桌面悬停添加/取消/多人计数/高亮；WS 另一端实时同步；撤回消息不显示；长按菜单快捷表情；输入框 Emoji 插入到光标且草稿保存正常；移动端触控目标与滚动正常。

---

## 8. 跨功能改动汇总

### 8.1 Prisma 迁移（按顺序）

1. `add_conversation_member_hidden_at`：`ConversationMember.hiddenAt DateTime?`
2. `add_upload_session`：`Upload` 表及索引
3. `add_call_missed_seen_at`：`Call.missedSeenAt DateTime?`（含 5.3 描述的存量回填 SQL）
4. `add_message_reactions`：`MessageReaction` 表及唯一/普通索引

> 注意：迁移必须在部署前对生产库执行（`prisma migrate deploy`）；容器重建前确保 `prisma generate` 使用新 schema。

### 8.2 服务端主要文件

- `apps/server/prisma/schema.prisma`、`prisma/migrations/*`
- `apps/server/src/repos/types.ts`、`prisma.ts`、测试 `test/fakes.ts`
- `apps/server/src/chat/conversations.ts`、`chat/routes.ts`、`chat/messages.ts`、`chat/search.ts`、`chat/bots.ts`
- `apps/server/src/chat/attachments.ts`、`chat/attachments.routes.ts`、新 `chat/uploads.routes.ts`（或合并到 attachments 路由）、`storage/s3.ts`、`index.ts`
- `apps/server/src/calls/service.ts`、`calls/routes.ts`、`index.ts`
- 新 `chat/reactions.ts`（或功能放 `messages.ts`）
- `apps/server/src/app.ts` 注册新路由/hooks、`config.ts`（如新增上传限额常量不必 env）
- 测试：新增/扩展 `attachments*`、`uploads*`、`calls*`、`chat-reactions*`、`bots*`、`chat-conversation*` 等

### 8.3 前端主要文件

- `apps/web/src/stores/chat.ts`（hide、upload progress/chunked、reactions、新事件）
- `apps/web/src/stores/callHistory.ts`（新）、`stores/call.ts`
- `apps/web/src/views/ChatView.vue`、`ConversationList.vue`、`CallsView.vue`（新）、`App.vue`
- `apps/web/src/components/MessageAttachment.vue`、`FilePreviewDialog.vue`（新）、`EmojiPicker.vue`（新）、`AppIcon.vue`
- `apps/web/src/lib/emoji.ts`（新）、`chunkUpload.ts`（新）、`attachmentPreview.ts`（新）、`callHistory.ts`（新）、`messageGroup.ts`、`api.ts`（XHR 上传/响应处理）
- 样式优先复用 `style.css` 的设计 token；新增必要样式局部 scoped。

### 8.4 Market 侧主要文件

- `market/backend/app/services/im_channel.py`（多绑定解析、限流、quoted prompt、target appKey）
- `market/backend/app/routers/im_channel.py`（配置校验/绑定解析接入）
- `market/backend/app/config.py`（`im_channel_bindings`、限流参数）
- `market/backend/scripts/publish_im_assistant.py`（新，发布「IM 会话助手」专家）
- `market/backend/tests/test_im_channel.py`（新增用例）
- 部署 compose/env 示例（`im_channel_bindings`、限流参数；不提交真实密钥）

### 8.5 部署与验收步骤（概要）

1. 本地完成测试/类型检查/构建；前端设置 `IM_WEB_BASE=/im/`。
2. 备份生产 IM 数据库/源码与 Market 配置（沿用现有备份习惯）。
3. 构建并发布 Market（含新通道代码与 `IM 会话助手` 专家发布脚本）；更新 Market 环境变量：`IM_CHANNEL_BINDINGS`、限流参数、保留原有 IM 配置。
4. 部署 IM 服务端镜像或同步源码 + `prisma migrate deploy`；部署前端 dist（`/im/` 基路径），验证 `/im/healthz` 与静态资源 hash 更新。
5. 生产创建/确认「AI 助手」机器人（绑定 webhook 与 App Key），按需创建/绑定新 App；验证 `@AI助手` 正常回复、限流生效、旧研发审计助手仍可用。
6. 冒烟验收五项功能并记录。

---

## 9. 设计决定（交由实现者按此执行）

- 上传采用服务端中转的 S3 Multipart（8MB 分片），不暴露 MinIO 预签名直传；旧单请求接口保留 50MB 兼容。
- 会话隐藏时同时清空置顶/标记未读、推进已读、删草稿；不清除消息与附件，不退出群。
- 未接来电包含 `missed` 与被叫视角的 `cancelled`（主叫取消）；`rejected` 不算未接；进入通话页加载成功后清零未读角标。
- AI 助手只通过 `@机器人`/机器人单聊触发；新建 Market 专家「IM 会话助手」并绑定新机器人，不新增侧边面板；限流按提问人进程内滑动窗口（默认 10 次 / 300 秒，可配置）。
- Emoji 使用内置 Unicode 清单，不引第三方库；Reaction 每人每条消息同一 emoji 唯一，消息聚合返回 `userIds`；单条消息最多 20 种 emoji、200 个回应。
- Flutter 移动端不在本次接入分片上传/通话记录/表情 UI 范围（服务端接口保持可复用）。
- 多机器人 Market 绑定支持每绑定可选 `webhookSecret` 与 `appKey`（缺省回退全局值），兼容旧单机器人配置。
- 未接来电存量数据在迁移中回填为已查看，超过 60 秒的存量 ringing 静默收口为 missed，避免上线后历史数据产生角标/系统消息；会议时长按 `endedAt - (acceptedAt ?? createdAt)` 计算。
- 分片上传增加按用户配额：最多 10 个 pending 会话、pending 总字节 ≤10GB、初始化 10 次/分钟；清理任务回收过期会话。
- 预览 MIME 统一按“安全白名单 + 扩展名安全映射（仅用于空/octet-stream）”解析，前后端同一规则；服务端预览响应使用有效 MIME，绝不为 HTML/SVG 等内联。
