# 公司 IM Flutter 手机端（Android / iOS）

复用公司 IM 现有 REST + WebSocket 协议，支持 Android 与 iOS。

## 已实现（MVP）

- 企业 SSO 登录：OIDC 授权码 + PKCE，公共客户端 `im`，回调 `xzrobot-im://auth/callback`；调用 `/api/auth/desktop-exchange` 换取 IM 会话 `im_sid`，使用 `flutter_secure_storage` 保存；
- 会话列表：单聊/群聊、最后一条消息摘要、未读数、置顶/免打扰展示、下拉刷新；
- 聊天：最近 30 条历史、加载更早消息、文本/图片/文件/卡片消息展示、发送文本、上传并发送图片/文件、已读上报、WebSocket 实时收发、断线重连、输入中状态；
- 通讯录：同事搜索、部门/工号展示、点击发起单聊；
- 我的：个人资料、实时连接状态、退出登录；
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
