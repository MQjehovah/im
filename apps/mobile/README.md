# 公司 IM Flutter 手机端（Android / iOS）

复用公司 IM 现有 REST + WebSocket 协议，支持 Android 与 iOS。

## 已实现

- 企业 SSO 登录：OIDC 授权码 + PKCE，公共客户端 `im`，回调 `xzrobot-im://auth/callback`（Web 端为当前 origin）；调用 `/api/auth/desktop-exchange` 换取 IM 会话 `im_sid`，原生端使用 `flutter_secure_storage` 保存；
- 统一企业蓝白设计系统（`lib/theme/app_theme.dart`），覆盖登录、消息、聊天、通话、通讯录、工作台、我的、设置、笔记、日程、云盘与群信息页面；
- 底部导航：消息 / 工作台 / 通讯录 / 我的；通话记录与消息合并：通话过程以系统消息/会议卡片出现在会话中，消息页右上角电话按钮进入完整通话记录与未接来电；
- 会话列表：搜索入口、全部/未读/@我筛选、在线状态点、未读数、置顶/免打扰/未读标记、长按操作（置顶、免打扰、标记未读、删除会话）、下拉刷新与骨架屏；
- 聊天：最近 30 条历史与日期分隔、加载更早消息、文本/图片/文件/卡片消息、Emoji 选择器、表情回应（长按或点击回应条切换）、消息编辑（5 分钟内）、消息撤回、发送中状态、草稿跨端同步、会话内搜索、公告条与已读确认、WebSocket 实时收发/断线重连/输入中状态；
- 文件：图片 ≤20MB / 文件 ≤1GB；超过 50MB 自动走 8MB 分片上传（断点续传信息由服务端管理，单分片失败自动重试）并展示上传进度；
- 搜索：全局与当前会话消息搜索（正文/附件名，高亮、历史记录、分页加载），点击结果定位到目标消息；
- 通讯录：姓名/工号搜索、部门筛选、在线状态点、AI 机器人标识、一键发起单聊；
- 通话：与「消息」合并，不再单独占用底部导航或子 Tab；通话系统消息/会议邀请卡片随会话展示，消息页右上角电话按钮（带未接角标）进入完整通话记录，支持全部/未接筛选、回拨、快捷回复预填草稿、来电提醒、通话质量提示与重连横幅；
- 工作台：插件化（见下文），内置概览、零号员工、常用工具、笔记（复用 RAG 现有笔记接口）、日程（IM 后端插件）、云盘（IM 后端插件）、智能助手、我的待办与平台入口；
- 群信息：群公告（历史/定时/置顶/已读确认）、群待办（创建/勾选/删除）、群文件列表；
- 我的与设置：个人资料与自定义状态、在线/忙碌/离开/勿扰切换与有效期、通知/免打扰设置（声音、仅 @ 与单聊、消息预览、免打扰时段与 @ 穿透），与 Web/桌面端同步；
- 通知：本地通知（当前会话之外的新消息提醒）。

## 配置（--dart-define）

默认值：

| 变量 | 默认值 |
|---|---|
| `IM_API_BASE` | `https://ai.xzrobot.com/im` |
| `IM_SSO_ISSUER` | `https://auth.xzrobot.com` |
| `IM_SSO_CLIENT_ID` | `im` |
| `IM_OIDC_REDIRECT_URI` | `xzrobot-im://auth/callback` |
| `IM_WS_ORIGIN` | `https://ai.xzrobot.com` |
| `IM_RAG_BASE` | Web 端 `${当前页面 origin}/rag`，原生端 `https://ai.xzrobot.com/rag` |

示例：

```bash
flutter run --dart-define=IM_API_BASE=https://ai.xzrobot.com/im
```

## SSO / 服务端前置条件

- SSO 的 `im` 客户端 `redirect_uris` 需要包含 `xzrobot-im://auth/callback`（已加入 `sso/clients.example.json`，线上 SSO 每 30 秒热加载客户端配置）；
- 笔记复用 RAG 现有接口：SSO 的 `im` 客户端需配置 `allowed_audiences: ["gateway"]`（线上已配置），登录后用 `id_token` 走 RFC 8693 token-exchange 换 `gateway` 受众 token（1 小时有效，使用 refresh_token 续期），**不修改 RAG 代码**；RAG 生产 `SSO_AUDIENCE=gateway,dashboard-gateway`；
- IM 服务端 `PUBLIC_ORIGIN` 必须包含 App 连接 WS 时使用的 Origin（默认 `https://ai.xzrobot.com`）。

## 常用命令

```bash
flutter pub get
flutter analyze
flutter test
flutter run
flutter build apk --debug
flutter build ipa   # 需要 macOS + Xcode + 签名配置
```

## 工作台插件扩展

底部导航「工作台」由插件注册表驱动，壳层 `WorkbenchPage` 不硬编码业务入口：

- 契约：`lib/features/workbench/workbench_plugin.dart`
  - `WorkbenchPlugin`：区块级插件（自定义整个区块，如概览、智能助手、待办）；
  - `WorkbenchActionPlugin`：动作级插件（`slot: tools` 渲染为宫格，`slot: platform` 渲染为列表）；
  - `WorkbenchContext`：壳层注入 `AppState`、切 Tab 回调、刷新序号、平台外链打开能力。
- 注册：`lib/features/workbench/workbench_registry.dart` 的 `createDefaultWorkbenchRegistry()`；
  内置插件位于 `lib/features/workbench/plugins/`（`overview`、`zero_employee`、`quick_tools`、`notes`、`schedule`、`drive`、`assistants`、`todos`、`platform_links`、`builtin_actions`）。
- 新增工作台功能：
  1. 实现 `WorkbenchActionPlugin`（工具/平台入口）或 `WorkbenchPlugin`（自定义区块）；
  2. 在 `createDefaultWorkbenchRegistry()` 中注册；
  3. 需要权限控制的插件重写 `isVisible(ctx)`（例如管理后台仅 `me.isAdmin` 可见）；
  4. 工作台支持 `WorkbenchPage(registry: customRegistry)` 注入自定义注册表，便于测试或按环境裁剪。
- 已内置插件：
  - 概览（未读消息 / 未接来电 / 待办统计，点击未接来电打开通话记录页）；
  - 零号员工（品牌卡片 + 智能对话 `/agent/`、知识库 `/rag/`、能力市场 `/market/`）；
  - 常用工具（笔记、日程、云盘、零号员工、发起会议、搜索消息、通话记录、通知设置、群公告、群待办、群文件、通讯录）；
  - 笔记（RAG 笔记列表、语义搜索、Markdown 新建/编辑/删除，数据与 RAG 网页端互通）；
  - 日程（按周/天查看，新建/编辑/删除个人日程，支持全天与提醒）；
  - 云盘（文件夹、上传 ≤200MB、下载、重命名、删除与回收站恢复/彻底删除）；
  - 智能助手（读取通讯录 bot 账号）、我的待办（聚合群待办）、平台入口（AI 专家市场、零号员工、知识库、模型网关、管理员可见的管理后台）。

## 后端功能插件

IM 服务端（`apps/server/src/plugins/`）与 Flutter 工作台采用同一套插件化思路：

- 契约：`src/plugins/types.ts`
  - `ImPlugin`：`id` / `name` / `description` / `register(app, ctx)`；
  - `ImPluginContext`：壳层注入 `config`、`repos`、`objectStore`、可选 `rateLimit` 与日志函数。
- 注册表：`src/plugins/registry.ts` 的 `createDefaultPluginRegistry()` 返回内置插件 `[calendarPlugin, drivePlugin]`；`app.ts` 只负责装配上下文并按 `IM_PLUGINS`（逗号分隔插件 id，留空 = 全部启用）过滤后注册，`GET /api/plugins` 可查看当前启用的插件列表。
- 内置插件：
  - `plugins/calendar/plugin.ts` 日程：`/api/calendar/events`（GET/POST/PATCH/DELETE），按 `ownerId` 隔离；
  - `plugins/drive/plugin.ts` 云盘：`/api/drive/items`、`/api/drive/folders`、`/api/drive/files`（multipart，≤200MB，复用 MinIO 对象存储）、下载/重命名/移动/软删除/回收站恢复/彻底删除；按 `ownerId` 隔离。
- 数据库：Prisma 模型 `CalendarEvent`、`DriveItem`；对应迁移 `20261223090000_calendar_drive`。
- 新增后端功能插件：实现 `ImPlugin` → 加入 `createDefaultPluginRegistry()`（需要开关时配置 `IM_PLUGINS`），核心 `app.ts` 无需改动。

## 外网访问（Flutter Web）

外网地址：**`https://ai.xzrobot.com/im/m/`**（原 `/im/` Vue 版保持不变）。

- 构建：

```powershell
powershell -ExecutionPolicy Bypass -File E:\workspace_ai\im\apps\mobile\tool\build_web_external.ps1
```

脚本等价于：

```bash
flutter build web \
  --base-href /im/m/ \
  --dart-define=IM_API_BASE=https://ai.xzrobot.com/im \
  --dart-define=IM_RAG_BASE=https://ai.xzrobot.com/rag \
  --dart-define=IM_OIDC_REDIRECT_URI=https://ai.xzrobot.com/im/m/ \
  --dart-define=IM_SSO_TOKEN_URL=https://ai.xzrobot.com/im/m/sso-token
```

- 托管：将 `build/web` 内容放到 45 `/home/xzrobot/docker/nginx/html/im/m/`（nginx 容器挂载到 `/usr/share/nginx/html`），由 nginx `location /im/m/` 静态托管并支持 SPA 回退；
- 同源 token 代理：nginx `location = /im/m/sso-token` 反代到 `http://127.0.0.1:8091/token`，避免浏览器跨域访问 SSO；
- SSO：`im` 客户端 `redirect_uris` 已加入 `https://ai.xzrobot.com/im/m/`，`allowed_audiences` 含 `gateway`（笔记 token-exchange 使用）。

## Web / Edge 调试

Web 端除 UI 预览外，已支持同源代理下的 SSO 登录、REST 与 WebSocket（浏览器 Cookie 会话）。
首次运行会自动生成 `web/` 目录（已随仓库提交）。

```powershell
# 一键构建 + 启动本地代理 + 打开 Edge
powershell -ExecutionPolicy Bypass -File E:\workspace_ai\im\apps\mobile\tool\run_web_edge.ps1

# 或手动分步执行
cd E:\workspace_ai\im\apps\mobile
flutter pub get
flutter build web --dart-define=IM_SSO_TOKEN_URL=http://127.0.0.1:5273/sso/token
node tool\web_dev_proxy.mjs 5273   # 终端 A
# 浏览器打开 http://127.0.0.1:5273/（或直接使用 flutter run -d edge 调试纯 UI）
```

本地代理 `tool/web_dev_proxy.mjs` 负责：

- 托管 `build/web`；
- `/im/*` 转发到 `https://ai.xzrobot.com/im/*`，并去掉响应 Cookie 的 `Secure` 属性；
- `/im/ws` 转发到线上 WebSocket，并把 `Origin` 改写为 `https://ai.xzrobot.com`；
- `/sso/token` 转发到 `https://auth.xzrobot.com/token`，避免浏览器跨域（OIDC 换码、RAG token 交换与 refresh 续期共用）；
- `/rag/*` 转发到 `https://ai.xzrobot.com/rag/*`，供工作台「笔记」插件访问 RAG 现有接口。
- 调试时若需跳过真实 RAG 登录，可在浏览器控制台写入 mock 凭证（`flutter.rag_gateway_access_token` / `flutter.rag_gateway_expires_at` / `flutter.rag_sso_refresh_token`，值为 JSON 编码）。

SSO 的 `im` 客户端 `redirect_uris` 需要包含 `http://127.0.0.1:5273/`（以及可选的
`http://localhost:5273/`），否则 SSO 会拒绝回调。Web 端默认配置：

- `IM_API_BASE`：`${当前页面 origin}/im`（可通过 `--dart-define` 覆盖）；
- `IM_OIDC_REDIRECT_URI`：`${当前页面 origin}/`；
- `IM_SSO_TOKEN_URL`：默认仍为 `${IM_SSO_ISSUER}/token`，本地代理模式下通过构建参数指向
  `http://127.0.0.1:5273/sso/token`；
- 浏览器禁止手动设置 `Cookie` 头，Web 端会自动改用同源 Cookie（`BrowserClient.withCredentials`）。
- 文件选择/图片上传在 Web 端读取字节后上传；通知在 Web 端降级为静默跳过。
- 如果只想快速用 `flutter run -d edge` 调试页面结构，请保持 `IM_API_BASE` 指向同源代理地址，
  否则浏览器会因跨域与 WS Origin 校验无法连接线上接口。

## 音视频通话与会议（LiveKit）

- 入口：单聊页顶部「语音通话 / 视频通话」按钮；群聊页顶部「发起会议」；消息页顶部「发起会议」（可选通知群聊或仅生成会议链接）；会议邀请卡片上的「加入会议」按钮（卡片带 `?call=<id>` 的链接在应用内直接入会）。
- 来电：全局来电弹层（接听 / 拒绝），振铃 60 秒超时；通话激活时自动进入全屏通话页，结束 / 离开后自动返回。
- 会议：上限 100 人；默认全员静音、不开摄像头（少发言人模式），需要发言时手动开麦/开摄像头；两列可滚动宫格；主持人（创建者）在成员面板里可「全员静音 / 静音成员 / 移出」；顶部可复制会议链接。屏幕共享手机端只观看、不发起。
- 实现：`lib/features/call/`：`CallSession` 引擎契约 + `LiveKitCallSession`（唯一直接依赖 `livekit_client` 的文件），`CallController` 状态机（REST `/api/calls/*` + WS `call:*`），`CallPage` / `IncomingCallOverlay`。
- 权限：Android 已声明相机、麦克风、音频设置、蓝牙、网络状态与唤醒锁；iOS 已补充相机/麦克风用途描述与后台音频模式（`UIBackgroundModes: audio`）。iOS 真机运行需在 macOS 上用 Xcode 配置签名；首次开麦/开摄像头时由系统弹出权限授权。

## 后续建议

- 厂商推送（Android FCM/厂商通道、iOS APNs）与后台离线消息提醒（含后台来电通知 / 推送唤起通话）；
- 云盘分享链接 / 移动文件 UI / 分片上传（当前单文件 ≤200MB，客户端一次性读取字节）；
- 日程参与人邀请、重复日程与提醒推送；
- 手机端发起屏幕共享、后台音视频通话前台服务常驻。
