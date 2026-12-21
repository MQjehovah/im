# IM 文件传输体验升级 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 普通文件上限提升到 1GB，Web/桌面端支持 8MB 分片上传、进度、取消、失败重试与断点续传；附件下载支持 Range；支持 PDF/文本/视频/音频等安全类型在线预览。

**Architecture:** 服务端中转 S3 Multipart：新增 `Upload` 会话表与 `UploadRepo`，`ObjectStore` 扩展 multipart/range 能力；新分片接口完成上传后产出普通 `Attachment`，消息发送链路不变。下载接口增加 Range/预览 MIME 解析与 206/416；Web 端用 XHR 逐片上传，store 维护进度/取消/续传状态，新增预览弹窗与进度 UI。

**Tech Stack:** Fastify + TypeScript + Prisma/PostgreSQL + MinIO SDK + Vue 3 + Pinia + XMLHttpRequest；Node 内置测试运行器。

**Spec:** `im/docs/superpowers/specs/2026-12-21-im-functional-upgrade-design.md` 第 4 节

## Global Constraints

- `im/` 不是 Git 仓库，**不执行 `git commit`**；每个任务以测试/类型检查通过为完成标准。
- 文件上限：`MAX_FILE_BYTES = 1024 * 1024 * 1024`（1GB）；图片 20MB、语音 10MB 不变；旧 `POST /api/attachments` 单请求上限保持 50MB，仅用于图片/语音/旧客户端。
- 分片大小固定 `PART_SIZE = 8 * 1024 * 1024`；会话有效期 24 小时；同一用户最多 10 个 pending 会话、pending 总字节 ≤10GB；初始化限流 10 次/分钟。
- 归属校验：非本人 uploadId 一律 404「上传会话不存在」；文件不存在/非成员附件 404；错误详情只进日志。
- 预览安全：只对白名单 MIME 或安全扩展名映射（仅当 stored MIME 为空/`application/octet-stream` 时）内联；**HTML、SVG、XML、JS 永不内联**；`?preview=1` 命中时用有效 MIME 作为 `Content-Type`。
- 文件名不参与对象 key；分片序号/大小严格校验；大文件流式处理，不整文件读入内存。
- 前端 UI 使用企业风 token；触控目标 ≥36px（按钮尽量 44px）；删除/进度/预览文案中文。
- 命令（在 `E:\workspace_ai` 下）：
  - 服务端定向测试：`pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/<file>.test.ts`
  - 服务端全量/类型：`pnpm --filter @im/server test`、`pnpm --filter @im/server typecheck`
  - 前端测试/构建：`pnpm --filter @im/web test`、`$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`

## Review Focus

- **空文件 / 0 字节**：上传初始化 400；已存在 size=0 附件带 `Range` 返回 416 且带 `Content-Range: bytes */0`，普通下载仍 200。
- **`Range` 畸形/越界**：`bytes=999999-`、`bytes=10-5`、`bytes=0-1,3-4`、非 bytes 单位一律 416（不返回 500/半截流）；`bytes=-0` 视为非法。
- **预览伪装**：上传 `evil.html` 但 MIME 为 `image/png` 或空，或 `x.svg` 即便 `?preview=1` 也必须 `Content-Disposition: attachment`，不得被浏览器内联执行。
- **并发/网络失败**：分片重传/complete 并发、客户端中途取消（abort）后服务端最小化清理；同一 uploadId 被别人的会话访问必须 404 且不产生 S3 调用。
- **续传与配额**：重试时跳过已上传分片而不是从头传；过期/已取消会话再 PUT 返回 410/404；pending 配额只统计 pending，completed/aborted/过期不计入。

---

### Task 1: 预览/Range 纯函数与 ObjectStore 扩展

**Files:**
- Create: `im/apps/server/src/chat/preview.ts`
- Modify: `im/apps/server/src/chat/attachments.ts`
- Modify: `im/apps/server/src/storage/s3.ts`
- Modify: 所有实现 `ObjectStore` 的测试 fake：`im/apps/server/test/attachments-routes.test.ts`、`audit.test.ts`、`forward-attachments.test.ts`、`message-recall.test.ts`、`ratelimit.test.ts` 等（以 `rg "ObjectStore" im/apps/server/test` 实际命中为准）
- Test: `im/apps/server/test/preview.test.ts`

**Interfaces:**
- `preview.ts` 导出：
  - `export type PreviewDisposition = 'inline' | 'attachment'`
  - `export const PREVIEW_MIME_ALLOWLIST: ReadonlySet<string>`（精确 MIME，含 spec 4.3 白名单）
  - `export function resolvePreviewMime(storedMime: string, fileName: string): string | null`（规则见 spec 4.3：先规范化 storedMime 命中白名单；否则当 storedMime 为空或 `application/octet-stream` 时按安全扩展名映射；映射绝不含 html/htm/svg/xml/js）
  - `export function normalizeUploadMime(storedMime: string, fileName: string): string`（storedMime 非空且非 octet-stream 时原样；否则安全映射命中则返回映射，否则回退 `application/octet-stream` 或空值规范化）
  - `export type RangeParseResult = { kind: 'none' } | { kind: 'invalid' } | { kind: 'range'; start: number; end: number }`
  - `export function parseRangeHeader(header: string | undefined, size: number): RangeParseResult`
- `attachments.ts`：
  - `MAX_FILE_BYTES = 1024 * 1024 * 1024`；新增 `LEGACY_SINGLE_UPLOAD_MAX_BYTES = 50 * 1024 * 1024`；`limitForKind('file')` 返回 `MAX_FILE_BYTES`，旧上传路由单独以 legacy 上限校验（见 Task 4）。
  - `buildContentDisposition(kind: AttachmentKind, name: string, override?: 'inline' | 'attachment'): string`；SVG 永远 `attachment`。
- `s3.ts` `ObjectStore` 新增：
  ```ts
  createMultipart(key: string, contentType: string): Promise<{ uploadId: string }>
  uploadPart(key: string, uploadId: string, partNumber: number, body: Buffer, size: number): Promise<{ etag: string }>
  listParts(key: string, uploadId: string): Promise<Array<{ partNumber: number; size: number; etag: string }>>
  completeMultipart(key: string, uploadId: string, parts: ReadonlyArray<{ partNumber: number; etag: string }>): Promise<void>
  abortMultipart(key: string, uploadId: string): Promise<void>
  getRange(key: string, start: number, endInclusive: number): Promise<NodeJS.ReadableStream>
  ```

- [ ] **Step 1: 写 `preview.test.ts` 失败测试**

断言：
- `parseRangeHeader(undefined, 100)` → `{kind:'none'}`；`bytes=0-9` → `{kind:'range',start:0,end:9}`；`bytes=90-` → `{start:90,end:99}`；`bytes=-10` → `{start:90,end:99}`；`bytes=90-200` → `{start:90,end:99}`。
- `parseRangeHeader('bytes=10-5',100)`、`'bytes=0-1,3-4'`、`'bytes=abc'`、`'items=0-1'`、`'bytes=-0'`、`size=0` 任意 Range → `{kind:'invalid'}`。
- `resolvePreviewMime('application/pdf','a.bin') === 'application/pdf'`；`resolvePreviewMime('application/octet-stream','合同.PDF') === 'application/pdf'`；`resolvePreviewMime('', 'notes.md') === 'text/markdown'`；`resolvePreviewMime('text/html','x.html') === null`；`resolvePreviewMime('image/svg+xml','x.svg') === null`；`resolvePreviewMime('application/octet-stream','page.html') === null`；`resolvePreviewMime('application/octet-stream','clip.mp4') === 'video/mp4'`。
- `normalizeUploadMime('', 'a.pdf') === 'application/pdf'`；`normalizeUploadMime('application/octet-stream','b.mp4') === 'video/mp4'`；`normalizeUploadMime('application/pdf','a.pdf') === 'application/pdf'`；`normalizeUploadMime('','evil.html') === 'application/octet-stream'`。
- `buildContentDisposition('file','report.pdf','inline')` 以 `inline;` 开头；`buildContentDisposition('file','x.svg','inline')` 以 `attachment;` 开头；默认行为不变。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/preview.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现纯函数与 ObjectStore**

- 在 `preview.ts` 写明扩展名→安全 MIME 映射表（至少覆盖 spec 4.3 全部类型：pdf、txt/md/log/json/csv、png/jpg/jpeg/gif/webp/bmp、mp4/webm/mov/ogv、mp3/wav/ogg/m4a）。
- `parseRangeHeader` 只接受单一 `bytes=` 范围；注意 `Number.isSafeInteger`、前后空白 trim。`-suffix` 若 suffix >= size → start 0。
- `attachments.ts` 修改常量与 `buildContentDisposition`；搜索现有使用 `MAX_FILE_BYTES` / `limitForKind` 的位置并在 Task 4 处理旧路由上限（本轮先保持类型编译：旧路由可暂用 `LEGACY_SINGLE_UPLOAD_MAX_BYTES` 替换其 `fileSize` 配置和 413 文案）。
- `s3.ts` 的 MinIO 实现：
  - `createMultipart`: `client.initiateNewMultipartUpload(bucket, key, { 'Content-Type': contentType })` 返回 `{ uploadId }`（以实际 `minio` 类型为准）。
  - `uploadPart`: 将 `Buffer` 包装为 `Readable`（如 `Readable.from(body)` 或使用 SDK 接受的重载）并传 `size`，返回 `{ etag }`。
  - `listParts`: 使用 `client.listParts(bucket, key, uploadId)` 映射 `{ partNumber: part.partNumber ?? 0, size: part.size ?? 0, etag: part.etag ?? '' }`。
  - `completeMultipart`: `client.completeMultipartUpload(bucket, key, uploadId, parts.map(p => ({ part: p.partNumber, etag: p.etag })))`。
  - `abortMultipart`: `client.abortMultipartUpload(bucket, key, uploadId)`。
  - `getRange`: `client.getPartialObject(bucket, key, start, endInclusive - start + 1)`。
- 更新每个测试 fake 的 `ObjectStore` 实现：为未测试上传的 fake 补最小方法（抛 `new Error('not implemented')` 或返回空数组/空流），`attachments-routes.test.ts` 的 fake 需要真实内存实现（Task 4 使用）。可选：在 `test/fakes.ts` 导出 `createStubObjectStore(overrides?)` 减少重复，但不要破坏现有测试的 `objects/puts` 断言。

- [ ] **Step 4: 运行测试与类型检查**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/preview.test.ts`
Expected: PASS
Run: `pnpm --filter @im/server typecheck`
Expected: PASS

---

### Task 2: `Upload` 数据模型与仓储

**Files:**
- Modify: `im/apps/server/prisma/schema.prisma`
- Create: `im/apps/server/prisma/migrations/20261221100100_upload_session/migration.sql`
- Modify: `im/apps/server/src/repos/types.ts`
- Modify: `im/apps/server/src/repos/prisma.ts`
- Modify: `im/apps/server/test/fakes.ts`

**Interfaces:**
```ts
export type UploadStatus = 'pending' | 'completed' | 'aborted'
export interface UploadRow {
  id: string
  uploaderId: string
  kind: 'file'
  name: string
  mime: string
  size: number
  width: number | null
  height: number | null
  duration: number | null
  objectKey: string
  s3UploadId: string
  partSize: number
  status: UploadStatus
  attachmentId: string | null
  createdAt: Date
  expiresAt: Date
}
export interface UploadRepo {
  create(input: { id: string; uploaderId: string; kind: 'file'; name: string; mime: string; size: number; width: number | null; height: number | null; duration: number | null; objectKey: string; s3UploadId: string; partSize: number; expiresAt: Date }): Promise<UploadRow>
  findById(id: string): Promise<UploadRow | null>
  updateStatus(id: string, patch: { status: UploadStatus; attachmentId?: string | null }): Promise<UploadRow | null>
  pendingUsage(uploaderId: string): Promise<{ count: number; bytes: number }>
  listExpiredPending(now: Date): Promise<UploadRow[]>
  listFinishedBefore(cutoff: Date): Promise<UploadRow[]>
  deleteById(id: string): Promise<void>
}
```
`Repos` 增加 `uploads: UploadRepo`；`prisma.ts` 与 `fakes.ts` 返回对象均加入。

- [ ] **Step 1: 修改 schema 与迁移**

在 `schema.prisma` 增加：
```prisma
model Upload {
  id           String   @id @default(uuid())
  uploaderId   String
  kind         String   @default("file")
  name         String
  mime         String
  size         Int
  width        Int?
  height       Int?
  duration     Int?
  objectKey    String
  s3UploadId   String
  partSize     Int
  status       String   @default("pending")
  attachmentId String?
  createdAt    DateTime @default(now())
  expiresAt    DateTime

  @@index([uploaderId, status])
  @@index([status, expiresAt])
}
```
迁移 SQL 创建同名表、列与索引（字段类型遵循现有迁移风格：`TEXT`/`INTEGER`/`TIMESTAMP(3)`，可参考 `20261220120000_calls/migration.sql`）。

- [ ] **Step 2: 实现仓储接口与两套实现**

- `types.ts` 增加上述类型；`Repos.uploads`。
- `prisma.ts` 的 `uploads`：
  - `create`、`findById`、`updateStatus`（`updateMany` 后 `findUnique`，不存在返回 null）、`pendingUsage`（`count` + `aggregate _sum size`，where `uploaderId, status:'pending', expiresAt:{ gt: new Date() }` 或全部 pending 按明确口径——按 spec 过期会话不计入配额，使用当前时间过滤；为便于测试，`pendingUsage` 可接受 `now` 参数？保持接口无 now 则使用 `new Date()`，fake 使用同一系统时间，测试用未来过期时间构造）。
  - `listExpiredPending(now)`: where `status:'pending', expiresAt:{ lt: now }`。
  - `listFinishedBefore(cutoff)`: where `status:{ in:['completed','aborted'] }, expiresAt:{ lt: cutoff }`（或 createdAt；统一用 `expiresAt < cutoff`）。
  - `deleteById`: `deleteMany({ where:{ id } })`。
- `fakes.ts` 建立 `uploadRows` Map，同样实现全部方法；返回 `uploads`。

- [ ] **Step 3: 类型检查与现有测试回归**

Run: `pnpm --filter @im/server typecheck`
Expected: PASS（所有 `Repos` 构造处已补 `uploads`）。
Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/preview.test.ts`
Expected: PASS

---

### Task 3: 分片上传接口与过期清理

**Files:**
- Create: `im/apps/server/src/chat/uploads.ts`
- Create: `im/apps/server/src/chat/uploads.routes.ts`
- Modify: `im/apps/server/src/app.ts`（注册路由、注册 `application/octet-stream` parser 或路由级处理）
- Modify: `im/apps/server/src/index.ts`（清理任务调用）
- Test: `im/apps/server/test/uploads-routes.test.ts`

**Interfaces:**
- 常量（`uploads.ts`）：`PART_SIZE = 8 * 1024 * 1024`、`UPLOAD_TTL_MS = 24 * 60 * 60 * 1000`、`MAX_PENDING_UPLOADS_PER_USER = 10`、`MAX_PENDING_BYTES_PER_USER = 10 * 1024 * 1024 * 1024`、`UPLOAD_INIT_RATE_LIMIT = { limit: 10, windowMs: 60_000 }`。
- `uploads.ts` 导出：
  - `expectedPartSize(row: Pick<UploadRow,'size'|'partSize'|'status'>, partNumber: number): number`
  - `partsTotalOf(size: number, partSize?: number): number`
  - `cleanupExpiredUploads(deps: { repos: Pick<Repos,'uploads'>; store: ObjectStore }, options?: { now?: Date }): Promise<{ aborted: number; purged: number; failed: number }>`
- `uploads.routes.ts` 导出 `registerUploadRoutes(app: FastifyInstance, deps: { repos: Repos; store: ObjectStore; rateLimit?: RateLimit }): void`。
- 路由：
  - `POST /api/uploads` (201) → `{ uploadId, partSize, partsTotal, expiresAt }`
  - `GET /api/uploads/:uploadId` → `{ uploadId, status, partSize, partsTotal, size, uploadedParts, attachmentId? }`
  - `PUT /api/uploads/:uploadId/parts/:partNumber` body Buffer → `{ partNumber, etag }`
  - `POST /api/uploads/:uploadId/complete` → `{ attachmentId }`
  - `DELETE /api/uploads/:uploadId` → `{ ok: true }`
- 错误：非本人/不存在 404「上传会话不存在」；过期 pending 410「上传会话已过期，请重新上传」；completed/aborted 上 PUT/complete 返回 409「上传会话已结束」；大小不合法 413/400；配额超限 429/413（文案见 spec 4.2）；缺片 409 `{ error:'仍有分片未上传完成', missingParts }`。

- [ ] **Step 1: 写 `uploads-routes.test.ts` 失败测试**

harness 参考 `attachments-routes.test.ts`（`buildApp({ config, repos, objectStore: store })` + `createFakeRepos()`），给 fake ObjectStore 实现内存 multipart/range（可用对象 map 保存 parts 与 completed 内容）。测试至少覆盖：
1. 未登录 401；`kind` 非 file / 空文件名 / 空文件 / 超 1GB → 400 或 413；初始化成功返回 `partSize=8388608`、`partsTotal=Math.ceil(size/partSize)`。
2. 初始化配额：第 11 个 pending 会话返回 429；pending 字节超过 10GB（可用大 `size` 但未实际上传，构造 10 个接近 1GB 会话）返回 413；限制注入 `rateLimit` 时第 11 次/分钟返回 429（可用 `createRateLimiter` + fake store，参考 `ratelimit.test.ts`）。
3. 分片上传：A 上传 3 片（用 8MB+小文件或注入更小 `PART_SIZE`？常量固定 8MB，测试可使用 `size = 20` 但 partSize 是 8MB 会导致只有 1 片；为测试多片可构造 `size = 2 * PART_SIZE + 5` 的 Buffer 会占 ~16MB 内存可接受，或让 `uploads.ts` 的 partSize 可注入？保持固定 8MB，测试构造 16MB Buffer 可接受；若担心慢可用 `Buffer.alloc` 与 `size`；必须实际发送与 expected 等长的 body 才通过校验）。至少验证：分片号 0/超出范围 400；分片长度不等 400；非本人 404（且 fake store 无调用）；成功返回 etag；GET 状态返回 uploadedParts；重复 PUT 同片幂等；缺片 complete 返回 409 与 missingParts；补齐后 complete 成功产出 attachmentId，随后通过 `POST /api/conversations/:id/messages` 发 type=file 成功并可在历史中看到该附件。
4. 取消：DELETE 后状态 aborted，再次 PUT/complete 409；重复 DELETE 返回 200 `{ ok: true }`；他人 DELETE 404。
5. 过期：把 Upload 行 `expiresAt` 置为过去（fake 修改或构造），GET/PUT/complete 返回 410；`cleanupExpiredUploads` 调用 abortMultipart 并置 aborted，已结束且过期的行被删除。
6. MIME 规范化：`POST /api/uploads` 传 `mime:''` + `name:'合同.pdf'`，完成后 attachment.mime === `application/pdf`；`name:'x.html'` + 空 mime → `application/octet-stream`。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/uploads-routes.test.ts`
Expected: FAIL（路由/模块不存在）。

- [ ] **Step 3: 实现 `uploads.ts` 与 `uploads.routes.ts`**

- `uploads.ts`：
  - `createUploadSession(repos, store, input)`：校验/归一化 MIME、生成 `objectKey = createObjectKey()`、`store.createMultipart(objectKey, mime)`、`repos.uploads.create(...)`；返回 row。
  - `getUploadForOwner(repos, uploadId, userId)`：不存在/非本人统一 `ChatError('上传会话不存在', 404)`。
  - `requirePending(row, now = new Date())`：status 非 pending → 409「上传会话已结束」；`row.expiresAt <= now` → 410「上传会话已过期，请重新上传」。
  - `completeUpload`：校验缺片与尺寸后 `completeMultipart` + `repos.attachments.create(...)` + `repos.uploads.updateStatus(id,{status:'completed', attachmentId})`；若 `attachments.create` 失败，尽力 `abortMultipart`? 已完成 multipart 无法 abort；记录日志即可（可删除对象重试？保持最小实现：抛错并请求日志记录）。
  - `abortUpload`：pending 时 `abortMultipart`（异常吞掉/日志）后更新 aborted；已结束返回 ok。
  - `cleanupExpiredUploads`：遍历 `listExpiredPending(now)`：try abort+update aborted；再 `listFinishedBefore(new Date(now.getTime() - 24h))` deleteById；统计并返回。
- `uploads.routes.ts`：
  - 路由全部 `preHandler: auth`；`POST /api/uploads` 额外 `limitUploadInit`（`deps.rateLimit({ key: 'upload-init:'+user.id, ...UPLOAD_INIT_RATE_LIMIT })`，未注入不限流）。
  - 解析 JSON 用 zod：`z.object({ kind: z.literal('file'), name: z.string().min(1), size: z.number().int().positive(), mime: z.string().max(200).optional() })`；`size > MAX_FILE_BYTES` 手动 413。
  - 配额检查：先 `pendingUsage`；count >= 10 → 429「待上传文件过多，请先完成或取消已有上传」；bytes + size > 10GB → 413「待上传文件总大小超出限制」。
  - `PUT` 路由：注册 octet-stream parser（在 `registerUploadRoutes` 内 `app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: PART_SIZE + 1024 }, ...)`；注意 Fastify 插件作用域：`registerUploadRoutes` 若直接注册在根 app 上 parser 全局生效即可；如重名 parser 已存在需避免重复注册——可在 `app.ts` 统一注册一次或用 `hasContentTypeParser` 判断）。校验 `request.body` 为 Buffer；`partNumber` 用 `/^\d+$/` 校验并转整数；expected size 精确相等，否则 400「分片大小不正确」；`Content-Length` 缺失仍以实际 buffer 长度为准（Fastify 已按 bodyLimit 限制）；调用 `store.uploadPart(row.objectKey, row.s3UploadId, partNumber, buffer, buffer.length)`。
  - `GET`：`store.listParts(row.objectKey, row.s3UploadId)` 转 `uploadedParts`，映射 `{ partNumber, size }`，只保留 `1..partsTotal` 且 size>0；如果 status completed 附加 attachmentId；如果 listParts 失败：若已过期且 pending 返回 410 或按 500 处理；简单处理列表失败抛 500。
  - `complete`：`listParts`，构建 map；对 1..partsTotal 检查存在且 `size === expectedPartSize`；收集 missingParts（尺寸不符也计入 missing 或单独 409 文案？统一 409 `{ error:'仍有分片未上传完成', missingParts }`）；否则 `store.completeMultipart` 后创建附件。
  - `DELETE`：`abortUpload`；返回 `{ ok: true }`。
  - 错误映射：`ChatError` → `reply.code(error.status).send({ error: error.message })`；其它 → 记录 `request.log.error` 并 500 `{ error:'服务器内部错误，请稍后重试' }`。
- `app.ts` 注册 `registerUploadRoutes(app, { repos: resolvedRepos, store: objectStore, ...(rateLimit ? { rateLimit } : {}) })`，并确保 `ObjectStore` 新增方法在测试 fakes 可用。
- `index.ts`：在 `runAttachmentCleanup` 或新增 `runUploadCleanup` 中调用 `cleanupExpiredUploads({ repos: app.imRepos, store: app.imObjectStore })`，结果记日志；启动和定时（复用 6 小时间隔）都执行。

- [ ] **Step 4: 运行定向测试与类型检查**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/uploads-routes.test.ts`
Expected: PASS
Run: `pnpm --filter @im/server typecheck`
Expected: PASS

---

### Task 4: 附件下载 Range、预览 disposition 与旧上传兼容

**Files:**
- Modify: `im/apps/server/src/chat/attachments.routes.ts`
- Modify: `im/apps/server/src/chat/attachments.ts`（如旧路由上限/错误文案需调整）
- Test: `im/apps/server/test/attachments-routes.test.ts`（扩展）

**Interfaces:**
- `GET /api/attachments/:id` 行为见 spec 4.3：
  - `Range` 合法 → 206 + `Content-Range`/`Content-Length`/`Accept-Ranges: bytes`；
  - `Range` 非法/多段/越界/空文件 → 416 + `Content-Range: bytes */<size>` + `Accept-Ranges: bytes`；
  - 无 Range → 200 + `Accept-Ranges: bytes`；
  - `?preview=1` → `resolvePreviewMime(attachment.mime, attachment.name)` 命中则 `Content-Type` 用有效 MIME 且 `Content-Disposition` 覆盖为 `inline`；不命中保留默认（kind→file 为 attachment / image|voice 为 inline / SVG 强制 attachment）。
- 旧 `POST /api/attachments`：busboy `fileSize: LEGACY_SINGLE_UPLOAD_MAX_BYTES`；超出时 413 文案提示「单文件最大 50MB（大文件请使用新版客户端分片上传）」；`limitForKind` 校验仍用 kind 限额（file 1GB 不会在 50MB 前触发，所以需要旧路由自己的 50MB 限制与文案）。

- [ ] **Step 1: 扩展现有 `attachments-routes.test.ts` 失败测试**

在现有 harness 的 fake store 补齐 multipart/range 内存实现，增加：
- 上传/直接插入附件数据（可上传小文件后测试），`GET` 带 `Range: bytes=0-3` 返回 206、`content-range: bytes 0-3/<size>`、`content-length: 4`、body 为前 4 字节；`Range: bytes=5-` 返回剩余；`Range: bytes=-3` 返回最后 3 字节；无 Range 返回 200 + `accept-ranges: bytes`。
- `Range: bytes=999-`、`bytes=5-2`、`bytes=0-1,3-4`、`items=0-1` 返回 416 + `content-range: bytes */<size>`；空文件附件带 `Range: bytes=0-0` 返回 416；`Range` 请求非成员仍 404（先鉴权再处理 Range）。
- 预览：上传 `report.pdf`（MIME `application/pdf`）→ `GET ?preview=1` 返回 `content-disposition` 以 `inline` 开头、`content-type: application/pdf`；无 preview 时仍 `attachment`；上传 `evil.html`（MIME `text/html`）与 `x.svg`（`image/svg+xml`）→ `?preview=1` 仍 `attachment`；上传 `application/octet-stream` + 文件名 `合同.pdf` → `?preview=1` 返回 `content-type: application/pdf` 且 `inline`。
- 旧接口上传 >50MB 的模拟：不实际发送 50MB+，可验证常量与错误映射，或构造 `size` 逻辑单元测试（保持现有测试可运行；如现有测试使用 `MAX_FILE_BYTES` 断言超限，改为导入 `LEGACY_SINGLE_UPLOAD_MAX_BYTES`）。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/attachments-routes.test.ts`
Expected: FAIL（Range/preview 相关断言失败）。

- [ ] **Step 3: 实现下载增强与旧接口限制**

- `attachments.routes.ts` 下载处理：
  - 在 `loadDownloadableAttachment` 后读取 `const rangeHeader = typeof request.headers.range === 'string' ? request.headers.range : undefined`，调用 `parseRangeHeader(rangeHeader, attachment.size)`。
  - `invalid`：返回 416，头 `Content-Range: bytes */${attachment.size}`、`Accept-Ranges: bytes`，不打开流不记下载审计。
  - `range`：`const stream = await deps.store.getRange(attachment.objectKey, start, end)`；`partial = true`；`contentLength = end - start + 1`；调用现有 `waitForReadable`/destroy 逻辑（抽取/复用同一段，注意 `getRange` 返回后同样注册 `reply.raw.once('close', destroy)` 与错误处理）。
  - `none`：`deps.store.get(objectKey)`，`contentLength = attachment.size`。
  - 审计保留：仅对 `range.kind === 'none'` 记录下载审计？spec 未强制；按现有每请求记录；可省略避免视频 Range 刷审计：**实现选择：对所有 GET 保持记录（与现有一致）**，detail 不变。
  - 计算 disposition：`const previewMime = previewParam === '1' ? resolvePreviewMime(attachment.mime, attachment.name) : null`；`let disposition = attachment.mime.toLowerCase().startsWith('image/svg') ? 'attachment' : attachment.kind === 'file' ? 'attachment' : 'inline'`；若 `previewMime !== null` 则 `disposition = 'inline'`；`contentType = previewMime ?? attachment.mime`；用 `buildContentDisposition(attachment.kind, attachment.name, disposition)`。
  - 响应头：`Accept-Ranges: bytes`，`Content-Type`, `Content-Length: contentLength`, `Content-Disposition`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`；`reply.code(partial ? 206 : 200)`，有 range 时加 `Content-Range`。
- 旧 `POST /api/attachments`：将 `saveRequestFiles` 的 `fileSize` 改为 `LEGACY_SINGLE_UPLOAD_MAX_BYTES`；413 文案改为「上传内容超出限制：单文件最大 50MB（图片/语音与旧客户端）；大文件请使用新版客户端分片上传」；保留 `limitForKind` 检查（图片/语音限额旧逻辑不变）。
- 现有 `attachments-routes.test.ts` 若导入 `MAX_FILE_BYTES` 做旧接口超限测试，改用 `LEGACY_SINGLE_UPLOAD_MAX_BYTES` 或调整断言。

- [ ] **Step 4: 运行定向测试、旧附件/转发测试与类型检查**

Run: `pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/attachments-routes.test.ts test/forward-attachments.test.ts test/chat-attachments-message.test.ts`
Expected: PASS
Run: `pnpm --filter @im/server typecheck`
Expected: PASS

---

### Task 5: Web 分片上传库与 store 进度/取消/续传

**Files:**
- Create: `im/apps/web/src/lib/chunkUpload.ts`
- Create: `im/apps/web/src/lib/chunkUpload.test.ts`
- Modify: `im/apps/web/src/stores/chat.ts`
- Modify: `im/apps/web/src/views/ChatView.vue`（仅把 `sendFile` 上限提示/常量联动与进度接口接上，UI 在 Task 6）

**Interfaces:**
```ts
export interface UploadPartPlan { partNumber: number; start: number; end: number; size: number } // end exclusive
export function planUpload(size: number, partSize: number): UploadPartPlan[]
export function computeUploadProgress(size: number, completedBytes: number, currentLoaded: number): number
export function missingPartNumbers(partsTotal: number, uploadedParts: ReadonlyArray<{ partNumber: number }>): number[]
export function isRetryableUploadError(error: unknown): boolean

export interface ChunkUploadTransport {
  requestJson<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T>
  putPart(urlPath: string, blob: Blob, onProgress: (loaded: number) => void, signal?: AbortSignal): Promise<{ partNumber: number; etag: string }>
}
export interface ChunkUploadOptions {
  file: Blob
  name: string
  mime: string
  existingUploadId?: string
  signal?: AbortSignal
  onProgress?: (percent: number) => void
  onSession?: (session: { uploadId: string; partSize: number; partsTotal: number }) => void
  transport?: ChunkUploadTransport
}
export async function uploadFileChunked(options: ChunkUploadOptions): Promise<{ attachmentId: string }>
```
- 默认 transport 使用现有 `api` 做 JSON 请求，用 XHR 实现 `putPart`（`withCredentials=true`、`Content-Type: application/octet-stream`、`upload.onprogress`、`signal` abort、非 2xx 解析 `{error}` 抛 `ApiError`；URL 经 `withBase`）。
- 测试 `chunkUpload.test.ts`：
  - `planUpload(20*1024*1024, 8*1024*1024)` 3 片：8MB、8MB、4MB；`size=0` 返回 `[]`；总 size 等于原大小。
  - `computeUploadProgress(100, 40, 20)` → 60；clamp 0..100；size ≤0 返回 0。
  - `missingPartNumbers(3, [{partNumber:1},{partNumber:3}])` → `[2]`。
  - `uploadFileChunked` 注入 fake transport：
    - 新会话 3 片：按顺序 PUT 1..3，onProgress 递增并在最后 100，complete 返回 attachmentId；
    - 传 `existingUploadId` 时 GET 返回 `uploadedParts:[{partNumber:1}]` → 只 PUT 2、3；
    - 某片第一次抛 500/网络错误自动重试一次成功；4xx（400/404/410）不重试直接抛错；
    - `AbortController.abort()` 时 reject `AbortError`；
    - 没传 `existingUploadId` 但收到 410 会话过期？GET 过期处理：若 GET 返回 410/404，则自动开始新会话（POST）再上传（测试覆盖）。

- [ ] **Step 1: 写 `chunkUpload.test.ts` 失败测试**

按上述断言实现测试（代码中定义 mock transport；`requestJson` 记录调用路径与请求体，`putPart` 可模拟失败）。Run 确认 FAIL。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/web test -- src/lib/chunkUpload.test.ts`（或 `pnpm --filter @im/web exec vitest run src/lib/chunkUpload.test.ts`）
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `chunkUpload.ts` 与 `stores/chat.ts` 集成**

- `chunkUpload.ts` 按上述接口实现，默认 transport：`requestJson` 调 `api.get/post/delete`；`putPart` 用 XHR。错误解析：403/401 等按 `ApiError(status, message)`；abort 抛 `new DOMException('上传已取消','AbortError')`。`uploadFileChunked` 逻辑：GET 续传/session；若 GET 404/410 重新 POST；否则按 `missingPartNumbers` 顺序上传；每片 `onProgress(computeUploadProgress(file.size, completedBytes, loaded))`；失败可重试一次（仅当 `isRetryableUploadError` 且非 AbortError）；成功后续传 `completedBytes += part.size`；全部完成 POST complete。
- `stores/chat.ts`：
  - `PendingAttachment` 增加 `uploadId?: string; partSize?: number; partsTotal?: number`（或 `upload?: { uploadId: string; partSize: number; partsTotal: number }`，全文件统一一个字段名）；`MAX_FILE_UPLOAD_BYTES = 1024 * 1024 * 1024`（检查现有常量位置并更新提示）。`sendFile` 校验：`file.size === 0` 仍拒绝；`> 1GB` 提示 `文件不能超过 1GB`。
  - 新增 `const uploadProgress = ref<Record<string, number>>({})`、`const uploadControllers = new Map<string, AbortController>()`；`export function uploadProgressOf(message: Message): number | null`（clientMsgId 查 map，没有返回 null）。
  - `uploadAttachment` 保留给 image/voice（单请求 ≤限额）；新增 `uploadFileAttachment(pending, clientMsgId)`：创建 AbortController 存入 map；调用 `uploadFileChunked({ file: pending.blob, name: pending.name, mime: pending.mime, existingUploadId: pending.upload?.uploadId, signal, onProgress: p => uploadProgress.value = { ..., [clientMsgId]: p }, onSession: s => outgoing 中对应条目写 upload 字段 })`；返回 attachmentId；finally 清理 controller（但失败保留 progress 供显示失败？可保留进度或清零；设计：失败时保留 outgoing 条目与 upload 信息供 retry，progress 不再变化；可在重试时更新）。
  - `deliverAttachment`：`pending.kind === 'file'` 调 `uploadFileAttachment`，否则沿用旧 `uploadAttachment`；成功 `replaceMessage` / `touchConversation` / `releaseOutgoing`（releaseOutgoing 同时 delete progress 与 controller）；失败 `setStatus('failed')`、`handleError(err, '附件发送失败，请重试')`。
  - `retry(message)`：对附件消息（含 file）调用现有 `deliverAttachment`（在 `setStatus pending` 后），file 会利用 `outgoing.get(clientMsgId)?.upload?.uploadId` 续传；注意重试前重新创建 AbortController。
  - 新增 `async function cancelUpload(clientMsgId: string): Promise<void>`：取 controller abort；取 outgoing 条目；若含 uploadId 调 `api.delete('/api/uploads/'+encodeURIComponent(uploadId)).catch(()=>{})`；从当前会话消息缓存移除 `clientMsgId` 对应乐观消息（找到 activeId 或遍历 messagesByConversation 删除）；`releaseOutgoing(clientMsgId)`；delete progress；清理 controller；不弹错误。
  - 导出 `cancelUpload`、`uploadProgress`/`uploadProgressOf`。
- 确保 `PendingAttachment` 类型修改后所有引用编译通过。

- [ ] **Step 4: 运行前端单测与类型检查**

Run: `pnpm --filter @im/web exec vitest run src/lib/chunkUpload.test.ts`
Expected: PASS
Run: `pnpm --filter @im/web typecheck`
Expected: PASS

---

### Task 6: 文件预览弹窗与上传进度 UI

**Files:**
- Create: `im/apps/web/src/lib/attachmentPreview.ts`
- Create: `im/apps/web/src/lib/attachmentPreview.test.ts`
- Create: `im/apps/web/src/components/FilePreviewDialog.vue`
- Modify: `im/apps/web/src/components/MessageAttachment.vue`
- Modify: `im/apps/web/src/views/ChatView.vue`

**Interfaces:**
- `attachmentPreview.ts`：
  - `export const TEXT_PREVIEW_MAX_BYTES = 512 * 1024`
  - `export type PreviewKind = 'image' | 'pdf' | 'text' | 'video' | 'audio' | 'none'`
  - `export function resolvePreviewMime(mime: string, fileName: string): string | null`（与服务端同一安全白名单/扩展名规则）
  - `export function previewKind(input: { mime: string; name: string }): PreviewKind`（mime/image or pdf/text/video/audio；none 用于 html/svg/未知）
  - `export function canTextPreview(size: number): boolean`
- `FilePreviewDialog.vue` props `{ attachment: MessageAttachmentInfo }`；emits `{ close: [] }`；内部根据 `previewKind` 渲染；下载链接 `withBase('/api/attachments/' + encodeURIComponent(id))`，预览链接加 `?preview=1`；文本 fetch 限制 `canTextPreview(attachment.size)`，加载/错误中文提示；`Teleport` 到 body（或 fixed 顶层）并 `role="dialog" aria-modal="true"`，Esc 关闭，点击遮罩关闭，关闭/下载按钮可聚焦。
- `MessageAttachment.vue` 新 props `{ message: Message; mine: boolean; progress?: number | null }`；新 emits `preview-file: [message: Message]`、`cancel-upload: [clientMsgId: string]`。
  - 文件消息可预览（`previewKind(attachment) !== 'none'`）：主体为 `<button>` 打开预览；右侧独立下载链接（不嵌套交互元素）；不可预览：整块为 `<a download>`（保持现有行为）。
  - pending 且 `progress !== null`：显示进度条（宽度百分比）+ `上传中 N%` +「取消」按钮（`aria-label="取消上传"` 或明确文本），点击 emit `cancel-upload`（`@click.stop`）；已发送/失败时不显示取消；失败已有 ChatView 失败状态点击重试。
  - 样式沿用 `.att-file` 体系，新增 `.att-file__main`、`.att-file__download`、`.att-file__progress` 等 token 化样式；文件气泡内按钮/链接满足可访问性。
- `ChatView.vue`：
  - 新增 `const filePreview = ref<MessageAttachmentInfo | null>(null)`；
  - `<MessageAttachment ... :progress="chat.uploadProgressOf(item.message)" @preview-file="filePreview = $event.attachment ?? null" @cancel-upload="chat.cancelUpload" />`（找到现有组件引用位置，按实际 prop 名 `message` 传递）；
  - 在 lightbox 附近渲染 `<FilePreviewDialog v-if="filePreview !== null" :attachment="filePreview" @close="filePreview = null" />`；
  - 打开预览时若 lightbox/菜单/选择器已开则关闭其它浮层（避免层叠冲突）；移动端预览满屏。

- [ ] **Step 1: 写 `attachmentPreview.test.ts` 失败测试**

断言：
- `previewKind({mime:'application/pdf', name:'a.pdf'}) === 'pdf'`；`previewKind({mime:'application/octet-stream', name:'合同.PDF'}) === 'pdf'`；`previewKind({mime:'', name:'notes.txt'}) === 'text'`；`previewKind({mime:'video/mp4', name:'x'}) === 'video'`；`previewKind({mime:'audio/mpeg', name:'a.mp3'}) === 'audio'`；`previewKind({mime:'image/png', name:'a.png'}) === 'image'`；`previewKind({mime:'text/html', name:'x.html'}) === 'none'`；`previewKind({mime:'image/svg+xml', name:'x.svg'}) === 'none'`；`previewKind({mime:'', name:'photo.svg'}) === 'none'`。
- `canTextPreview(512*1024) === true`，`canTextPreview(512*1024+1) === false`。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm --filter @im/web exec vitest run src/lib/attachmentPreview.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现组件与接线**

按上述接口实现 `attachmentPreview.ts`、`FilePreviewDialog.vue`、`MessageAttachment.vue` 改造与 `ChatView.vue` 接线。注意：
- 文本预览使用 `fetch(previewUrl, { credentials: 'include' })`；`response.ok` 检查；`await response.text()`；用 `<pre class="preview__text">{{ text }}</pre>` 渲染（禁止 v-html）。
- PDF iframe 加 `title`，允许 `loading="lazy"`；视频/音频 `<video controls preload="metadata">`/`<audio controls>`；图片 `alt` 使用文件名。
- `MessageAttachment` 的 `previewKind` 导入使用；对 `attachment === null` 占位分支保持不变。
- 桌面 hover 下载按钮常显或轻显；移动端确保可见且触控 ≥36px。

- [ ] **Step 4: 前端测试与构建验证**

Run: `pnpm --filter @im/web exec vitest run src/lib/attachmentPreview.test.ts`
Expected: PASS
Run: `pnpm --filter @im/web test`
Expected: 全部通过
Run: `$env:IM_WEB_BASE='/im/'; pnpm --filter @im/web build`
Expected: PASS
人工/接口联调验证：
- 选择 >50MB 文件发送：乐观气泡显示上传进度与取消；取消后气泡消失且服务端 DELETE 被调用；失败后点击重试从缺失分片续传。
- 发送 PDF/文本/视频后点击文件气泡打开预览：PDF 内嵌显示、文本显示内容、视频可拖动进度条（确认服务端收到 Range 并 206）；下载按钮仍触发附件下载；HTML/SVG 文件不走预览且直接下载。

---

## 自检记录

- Spec 覆盖：4.1 限额（Task 1/3/5）、4.2 数据模型/对象存储/接口/清理（Task 1-3）、4.3 Range/预览/前端（Task 1/4/6）、4.4 安全（Task 1/3/4/6 测试断言）、4.5 测试（各 Task）均覆盖。
- 类型一致性：`ObjectStore` 6 个新方法签名、`UploadRepo` 方法、`preview.ts` 函数在调用处一致；`uploadFileChunked` 选项/返回值与 store 使用一致；`MessageAttachment` props/emits 与 ChatView 接线一致。
- Review Focus：空文件（Task 4 测试）、畸形 Range（Task 1/4 测试）、伪装 MIME/SVG/HTML（Task 1/4/6 测试）、并发/取消/越权（Task 3 测试）、续传与配额（Task 3/5 测试）均已指派到具体任务。
