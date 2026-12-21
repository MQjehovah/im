# IM 阶段一（三）：文件 · 图片 · 语音 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在已经能聊文字的基础上，能发图片、文件、语音，并且点开就能看/听/下载。

**Architecture:** 消息模型扩展出 `type: image | file | voice`，每条这类消息绑定一条 `Attachment` 记录。文件**经我们自己的服务端中转**存进 MinIO（不用预签名直传，见 Ruling），下载也走服务端并按会话成员校验。图片在客户端压缩到长边 1600px 后再上传；语音用浏览器 `MediaRecorder` 录 Opus/WebM。

**Tech Stack:** 既有栈 + `@fastify/multipart` + `minio`（官方 Node SDK）

**Spec:** `E:\workspace_im\docs\superpowers\specs\2026-12-01-internal-im-design.md`（§6.2、§6.5）

## Global Constraints

- 附件**必须**按会话成员校验后才能真正拿到内容：拿到 `attachmentId` 不等于能下载。
- 上传有硬限制：单文件 ≤ **50MB**、单次请求 ≤ 1 个文件、图片 ≤ 20MB、语音 ≤ 10MB。超限返回 413。
- 文件名、MIME 一律以服务端收到的为准并**原样保存**，但**下载时禁止**用文件名拼路径；只允许经 `attachmentId` 取。
- 下载响应必须带 `Content-Disposition` 且对非图片/非语音强制 `attachment`（防浏览器内联执行）。
- 对象 key 由服务端生成（`<yyyy>/<mm>/<uuid>`），**不接受客户端指定**。
- 语音/图片消息的 `text` 可以为空；`type=text` 时仍必须非空。
- 现有 182 个服务端测试与 51 个前端测试必须继续全通过。

## Review Focus

1. **越权下载**：非会话成员拿到 `attachmentId` 必须 404（不是 403）；`GET /api/attachments/:id` 不能只校验"登录"。
2. **路径/文件名注入**：文件名带 `../`、`%00`、超长 UTF-8 时不能影响对象 key，也不能让响应头注入。
3. **大文件打爆内存**：50MB 上传不能整个读进内存再写出去；必须流式，且超限要在**流式过程中**中断而不是先收完再判。
4. **孤儿对象**：上传成功但消息发送失败时，对象要有清理路径（至少不能无限增长）。
5. **消息类型混淆**：`type=image` 但没有 `attachmentId`、或 `attachmentId` 属于别人，必须 400/404，不能落一条渲染不出的消息。

---

## File Structure

| 路径 | 职责 |
|---|---|
| `apps/server/prisma/schema.prisma`（改） | `Attachment` 表 + `Message` 关联 |
| `apps/server/src/storage/s3.ts` | MinIO 客户端封装（bucket 自建、put/get/remove 流式） |
| `apps/server/src/chat/attachments.ts` | 上传/下载业务（校验、命名、限制） |
| `apps/server/src/chat/attachments.routes.ts` | `POST /api/attachments`、`GET /api/attachments/:id` |
| `apps/server/src/chat/messages.ts`（改） | 支持 `type` 与 `attachmentId` |
| `apps/web/src/components/MessageAttachment.vue` | 图片/文件/语音的气泡内渲染 |
| `apps/web/src/components/VoiceRecorder.vue` | 录音与上传 |

---

### Task 1: 附件数据模型与存储封装

**Files:**
- Modify: `apps/server/prisma/schema.prisma`
- Create: `apps/server/src/storage/s3.ts`
- Test: `apps/server/test/attachments-repo.test.ts`

**Interfaces:**

```ts
export interface AttachmentRow {
  id: string; messageId: string | null; uploaderId: string
  kind: 'image' | 'file' | 'voice'; objectKey: string
  name: string; size: number; mime: string
  width: number | null; height: number | null; duration: number | null
  createdAt: Date
}
export interface AttachmentRepo {
  create(input: Omit<AttachmentRow, 'id' | 'createdAt'>): Promise<AttachmentRow>
  findById(id: string): Promise<AttachmentRow | null>
  attachToMessage(ids: string[], messageId: string, uploaderId: string): Promise<number>   // 只绑本人的、未绑定的
  listByMessage(messageId: string): Promise<AttachmentRow[]>
  removeOlderThanUnbound(cutoff: Date): Promise<AttachmentRow[]>   // 清理孤儿用
}
export interface ObjectStore {
  ensureBucket(): Promise<void>
  put(key: string, body: NodeJS.ReadableStream, opts: { size: number; contentType: string }): Promise<void>
  get(key: string): Promise<NodeJS.ReadableStream>
  remove(key: string): Promise<void>
}
export function createObjectStore(p: { endPoint: string; port: number; useSSL: boolean; accessKey: string; secretKey: string; bucket: string }): ObjectStore
```

- [ ] **Step 1: 写失败测试**（fake 侧 + 纯逻辑；不连云）
  - `create` 后 `findById` 能取到
  - `attachToMessage` 只绑 `uploaderId` 匹配且 `messageId` 为空的记录，返回受影响条数
  - `attachToMessage` 对已绑定的记录不重复绑
  - `listByMessage` 返回该消息的全部附件
- [ ] **Step 2: 跑测试确认失败** → FAIL
- [ ] **Step 3: 实现**
  - schema：`Attachment{id, messageId?, uploaderId, kind, objectKey @unique, name, size, mime, width?, height?, duration?, createdAt}` + `@@index([messageId])` + `@@index([uploaderId, messageId])`
  - 迁移：`prisma migrate dev --name attachments`
  - `s3.ts` 用 `minio` SDK；`ensureBucket` 里 `bucketExists` → 不存在则 `makeBucket`（幂等）
  - fake 实现加进 `test/fakes.ts`
- [ ] **Step 4: 跑测试确认通过** → PASS
- [ ] **Step 5: 提交**

---

### Task 2: 上传与下载接口

**Files:**
- Create: `apps/server/src/chat/attachments.ts`、`apps/server/src/chat/attachments.routes.ts`
- Modify: `apps/server/src/app.ts`、`apps/server/src/config.ts`（MinIO 配置）
- Test: `apps/server/test/attachments-routes.test.ts`

**Interfaces:**
- `POST /api/attachments`（multipart，字段 `file`，附带 `kind`、可选 `duration`/`width`/`height`）→ `{ attachmentId }`
- `GET /api/attachments/:id` → 流式内容，`Content-Type`、`Content-Length`、`Content-Disposition` 按 kind 设置
- **下载必须先校验**：附件已绑定消息 → 校验调用者是该会话成员；未绑定（刚上传）→ 只允许上传者本人取。

- [ ] **Step 1: 写失败测试**
  - 未登录上传 → 401
  - 超过 50MB → 413（用 `@fastify/multipart` 的 `limits.fileSize`，断言不落对象）
  - `kind=image` 但 MIME 不是 `image/*` → 400
  - 上传成功返回 `attachmentId`，且对象的 key 是服务端生成的（不含原文件名）
  - 上传者本人能下载刚上传的附件；**别人拿到 id → 404**
  - 附件绑定到消息后：会话成员能下载，**非成员 → 404**
  - 响应头：`content-disposition` 对 `file` 是 `attachment`；文件名里的中文走 RFC 5987 编码；含引号/换行的文件名不得破坏响应头
- [ ] **Step 2-4: TDD 循环**
- [ ] **Step 5: 提交**

---

### Task 3: 消息支持附件类型

**Files:**
- Modify: `apps/server/src/chat/messages.ts`、`apps/server/src/chat/routes.ts`、`apps/server/src/repos/prisma.ts`（消息列表带上附件）
- Test: `apps/server/test/chat-attachments-message.test.ts`

**Interfaces:**
- `POST /api/conversations/:id/messages` body 扩展为 `{ clientMsgId, type?: 'text'|'image'|'file'|'voice', text?, attachmentId? }`
- `GET .../messages` 每条消息多一个 `attachment?: AttachmentRow`

- [ ] **Step 1: 写失败测试**
  - `type=text` 仍要求 `text` 非空
  - `type=image` 且 `attachmentId` 属于本人、未绑定 → 发送成功，附件被绑定，返回的消息带 `attachment`
  - `type=image` 但 `attachmentId` 属于**别人** → 404
  - `type=image` 但 `attachmentId` 不存在 → 404
  - `type=image` 且 `attachmentId` **已绑定到别的消息** → 400（不能一物多绑）
  - `type=file` 的消息 `text` 可为空
  - 未知 `type` → 400
- [ ] **Step 2-4: TDD 循环**
- [ ] **Step 5: 提交**

---

### Task 4: 前端发送与渲染（图片 / 文件）

**Files:**
- Create: `apps/web/src/components/MessageAttachment.vue`、`apps/web/src/lib/compressImage.ts`
- Modify: `apps/web/src/stores/chat.ts`、`apps/web/src/views/ChatView.vue`
- Test: `apps/web/src/lib/compressImage.test.ts`（纯逻辑：目标尺寸计算、长边 1600、小图不放大）

- [ ] **Step 1: 写失败测试**（`targetSize({width,height,max})` 的纯函数部分）
- [ ] **Step 2-4: TDD 循环**
- [ ] **Step 5: 交互**
  - 输入框旁加图片/文件按钮；支持粘贴图片（`paste` 事件取 `clipboardData.files`）
  - 图片：客户端压缩到长边 1600 → 上传 → 发 `type=image`
  - 文件：显示文件名与大小（KB/MB 格式化），点击下载
  - 上传中显示进度/“发送中”，失败可重试
  - 图片气泡点击放大（lightbox），限制最大高度
- [ ] **Step 6: 手动验证**：发一张图、一个 PDF；对方不刷新收到并能看/下载
- [ ] **Step 7: 提交**

---

### Task 5: 语音消息

**Files:**
- Create: `apps/web/src/components/VoiceRecorder.vue`、`apps/web/src/lib/formatDuration.ts`
- Modify: `apps/web/src/views/ChatView.vue`、`apps/web/src/components/MessageAttachment.vue`
- Test: `apps/web/src/lib/formatDuration.test.ts`

**Interfaces:**
- 按住录音（`MediaRecorder`，`audio/webm;codecs=opus`），松手结束；最长 60 秒自动停
- 上传 `kind=voice` + `duration`（秒，四舍五入）→ 发 `type=voice`
- 气泡内 `<audio controls>` + 时长；不自动播放

- [ ] **Step 1: 写失败测试**（`formatDuration(0) => '0:00'`、`65 => '1:05'`）
- [ ] **Step 2-4: TDD 循环**
- [ ] **Step 5: 手动验证**：录 3 秒发出去，对方能播放、时长正确；拒绝麦克风权限时给出中文提示而不是静默失败
- [ ] **Step 6: 提交**

---

### Task 6: 部署与验证

- [ ] **Step 1: compose 注入 MinIO 配置**（`MINIO_ENDPOINT`/`MINIO_PORT`/`MINIO_USE_SSL`/`MINIO_ACCESS_KEY`/`MINIO_SECRET_KEY`/`MINIO_BUCKET`），`infra/README.md` 同步
- [ ] **Step 2: 迁移生产库** `prisma migrate deploy`
- [ ] **Step 3: 重建上线**
- [ ] **Step 4: 验证**（写进报告）
  - 发图片/PDF/语音，对方实时收到并能打开
  - 未登录 `GET /api/attachments/:id` → 401；非成员 → 404
  - 上传 60MB 文件 → 413，且 MinIO 里没有残留对象
  - 容器日志无错误

- [ ] **Step 5: 提交**

---

## 完成标准

- `pnpm -r test`、`pnpm -r typecheck`、`pnpm -r build` 全绿。
- 两个账号能互发图片、文件、语音，实时到达且能正常查看/播放/下载。
- 非成员用 `attachmentId` 取不到内容（404）。
- 超限文件被拒且不留垃圾对象。
