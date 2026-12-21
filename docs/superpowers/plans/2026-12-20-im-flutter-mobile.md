# IM Flutter 手机端（Android + iOS）实施计划

**Goal:** 新增 `im/apps/mobile` Flutter 工程，复用 IM 现有 REST + WebSocket 协议，支持 Android/iOS 登录、会话、聊天、通讯录、我的、实时消息与本地通知。

## 范围（MVP）

- **登录**：SSO OIDC 授权码 + PKCE（RFC 8252 公共客户端 `im`），回调 `xzrobot-im://auth/callback`；用 `/api/auth/desktop-exchange` 换 `im_sid` 会话并安全存储；
- **会话列表**：单聊/群聊、最后一条摘要、未读数、置顶/免打扰展示、下拉刷新；
- **聊天**：历史消息（最近 30 条 + 加载更早）、文本/图片/文件/卡片消息展示、发送文本、相册图片、文件上传、已读上报、WS 实时收发、断线重连、输入中状态；
- **通讯录**：同事搜索、部门/工号展示、点击发起单聊；
- **我的**：个人资料、WS 状态、退出登录；
- **通知**：`flutter_local_notifications` 本地通知（非当前会话新消息提醒）；厂商推送后续再接；
- **原生**：Android 深链 IntentFilter + MethodChannel 回调；iOS URL Scheme + AppDelegate 回调。

## 关键文件

- `lib/core/`：`config.dart`（dart-define 配置）、`models.dart`、`api_client.dart`、`auth_service.dart`、`ws_client.dart`、`session_store.dart`、`notification_service.dart`
- `lib/state/app_state.dart`：登录态、会话/消息缓存、WS 事件归并、发送/上传/已读
- `lib/features/`：`login`、`home`、`chat`、`contacts`、`me`
- `android/.../MainActivity.kt`、`AndroidManifest.xml`；`ios/Runner/AppDelegate.swift`、`Info.plist`

## 配置说明

- 默认 API：`https://ai.xzrobot.com/im`；WS Origin：`https://ai.xzrobot.com`
- 可用 `--dart-define` 覆盖：`IM_API_BASE`、`IM_SSO_ISSUER`、`IM_SSO_CLIENT_ID`、`IM_OIDC_REDIRECT_URI`、`IM_WS_ORIGIN`
- SSO 的 `im` 客户端需登记 `xzrobot-im://auth/callback`
