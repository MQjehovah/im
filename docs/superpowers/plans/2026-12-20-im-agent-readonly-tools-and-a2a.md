# 研发审计助手接入 IM（只读工具 + A2A 通道）实施计划

**Goal:** IM 机器人通过 Market A2A 运行「研发审计助手」，并能以机器人身份只读检索本群/所在群的历史消息、文件与上下文。

**Architecture:** IM 提供 App Key 鉴权、以机器人为边界的只读工具 API；Market 把它包装成 MCP 能力 `im-agent-tools` 挂到专家依赖；Market 新增 IM 通道适配 `/api/channels/im/webhook`，接收 IM 的通用信封，后台调用 A2A 专家，再用机器人 App Key 回写 IM。

**Tech Stack:** Fastify + TypeScript（IM）、FastAPI + SQLAlchemy + MCP SDK（Market）。

## Tasks

- [x] **T1 IM 只读工具 API**：`/api/agent/me`、`/api/agent/conversations`、`/api/agent/conversations/:id/messages`、`/api/agent/search/messages`（可选 `conversationId`）、`/api/agent/conversations/:id/files`。App Key 鉴权 + 应用绑定机器人；权限边界沿用机器人 userId 的会话成员关系。新增 `BotRepo.findByAppId` 与搜索 `conversationId` 过滤；新增 `test/agent-tools.test.ts`。
- [x] **T2 Market IM MCP 能力**：`market/backend/scripts/capabilities/im_agent_tools/server.py` 提供 4 个只读工具；`publish_im_agent_tools.py` 打包 4 文件 MCP 能力（stdio、平台密钥 `IM_BASE_URL` / `IM_APP_KEY`）并发布。
- [x] **T3 Market IM 通道适配**：`POST /api/channels/im/webhook`；HMAC 校验（可选）、幂等、202 快速响应、后台 A2A `send_task`、按 `IM_BASE_URL` + App Key 回写、消息按 3500 字分片；配置走 `IM_CHANNEL_*` 环境变量；新增 `test_im_channel.py`。
- [x] **T4 平台接线**：更新 `研发审计助手` 新版本依赖 `im-agent-tools`；写入平台密钥；创建服务令牌；更新 `docker-compose.yml` env 清单。
- [x] **T5 部署与联调（部分）**：Market 与 IM 已更新部署；创建 IM 机器人 `研发审计助手`（external，webhook 指向 Market `/market/api/channels/im/webhook`）；已跑通单聊端到端：发消息 → IM webhook → Market A2A → IM 只读 MCP 工具读取消息 → 回写 IM。
- [ ] **T6 试点群验证**：把机器人拉入研发治理试点群，验证群上下文/群文件检索与真实审计自查提示词，并确定正式审计控制点清单与试点项目。
