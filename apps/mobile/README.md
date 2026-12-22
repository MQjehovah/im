# 公司 IM Flutter 手机端（Android / iOS）

复用公司 IM 现有 REST + WebSocket 协议，支持 Android 与 iOS。

## 已实现

- 企业 SSO 登录：OIDC 授权码 + PKCE，公共客户端 `im`，回调 `xzrobot-im://auth/callback`（Web 端为当前 origin）；调用 `/api/auth/desktop-exchange` 换取 IM 会话 `im_sid`，原生端使用 `flutter_secure_storage` 保存；
- 统一企业蓝白设计系统（`lib/theme/app_theme.dart`），覆盖登录、消息、聊天、通话、通讯录、我的、设置与群信息页面；
- 会话列表：搜索入口、全部/未读/@我筛选、在线状态点、未读数、置顶/免打扰/未读标记、长按操作（置顶、免打扰、标记未读、删除会话）、下拉刷新与骨架屏；
- 聊天：最近 30 条历史与日期分隔、加载更早消息、文本/图片/文件/卡片消息、Emoji 选择器、表情回应（长按或点击回应条切换）、消息编辑（5 分钟内）、消息撤回、发送中状态、草稿跨端同步、会话内搜索、公告条与已读确认、WebSocket 实时收发/断线重连/输入中状态；
- 文件：图片 ≤20MB / 文件 ≤1GB；超过 50MB 自动走 8MB 分片上传（断点续传信息由服务端管理，单分片失败自动重试）并展示上传进度；
- 搜索：全局与当前会话消息搜索（正文/附件名，高亮、历史记录、分页加载），点击结果定位到目标消息；
- 通讯录：姓名/工号搜索、部门筛选、在线状态点、AI 机器人标识、一键发起单聊；
- 通话：通话记录页（全部/未接筛选、未接角标、回拨、快捷回复预填草稿）、来电提醒、通话质量提示与重连横幅；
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

示例：

```bash
flutter run --dart-define=IM_API_BASE=https://ai.xzrobot.com/im
```

## SSO / 服务端前置条件

- SSO 的 `im` 客户端 `redirect_uris` 需要包含 `xzrobot-im://auth/callback`（已加入 `sso/clients.example.json`，线上 SSO 每 30 秒热加载客户端配置）；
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
  内置插件位于 `lib/features/workbench/plugins/`（`overview`、`quick_tools`、`assistants`、`todos`、`platform_links`、`builtin_actions`）。
- 新增工作台功能：
  1. 实现 `WorkbenchActionPlugin`（工具/平台入口）或 `WorkbenchPlugin`（自定义区块）；
  2. 在 `createDefaultWorkbenchRegistry()` 中注册；
  3. 需要权限控制的插件重写 `isVisible(ctx)`（例如管理后台仅 `me.isAdmin` 可见）；
  4. 工作台支持 `WorkbenchPage(registry: customRegistry)` 注入自定义注册表，便于测试或按环境裁剪。
- 已内置插件：工作台概览（未读消息/未接来电/待办统计）、常用工具（发起会议、搜索消息、通话记录、通知设置、群公告、群待办、群文件、通讯录）、智能助手（读取通讯录 bot 账号）、我的待办（聚合群待办）、零号员工平台（AI 专家市场、智能体、知识库、模型网关、管理员可见的管理后台）。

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
- `/sso/token` 转发到 `https://auth.xzrobot.com/token`，避免浏览器跨域。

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
- 语音录制/播放、表情包、转发、@ 提及与群待办；
- 会话搜索、全局消息搜索、草稿多端同步；
- 手机端发起屏幕共享、后台音视频通话前台服务常驻。
