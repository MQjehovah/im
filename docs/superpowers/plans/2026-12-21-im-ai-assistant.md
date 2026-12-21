# IM AI 会话助手（@机器人触发，平台联动）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在群聊/机器人单聊中通过 `@AI 助手 <问题>` 触发 Market「IM 会话助手」专家，基于最近会话上下文与被引用消息回复；全员可用并按压问人限流；保留现有单机器人通道兼容。

**Architecture:** IM 侧在现有机器人 webhook 信封增加 `quoted` 引用消息；Market 侧 IM 通道支持 `IM_CHANNEL_BINDINGS` 多机器人绑定（每绑定可覆盖 `appKey`/`webhookSecret`）、按提问人进程内限流、prompt 注入引用消息；新增发布脚本创建/更新「IM 会话助手」Agent 能力；生产创建并绑定「AI 助手」机器人。

**Tech Stack:** TypeScript（IM）+ FastAPI/Pydantic/SQLAlchemy（Market）+ pytest + Node 内置测试运行器。

**Spec:** `im/docs/superpowers/specs/2026-12-21-im-functional-upgrade-design.md` 第 6 节

## Global Constraints

- `im/` 不是 Git 仓库（不 commit）；`market/` 是 Git 仓库，每个 Market 任务结束后按仓库规范 commit（`feat:`/`fix:` 简短英文/中文均可，遵循现有风格）。
- 机器人触发仅走现有 `@机器人`/机器人单聊链路，不新增侧边面板/快捷按钮；AI 回复是机器人发的普通文本消息（可被 `split_text` 分片）。
- 权限与安全：IM 仍要求机器人是会话成员且发送者非机器人（防死循环）；Market webhook 仅接受已绑定 botId；未知 bot 返回 403；签名校验顺序为先解析绑定再决定 secret；无 secret 时保留原行为；prompt/日志不写密钥/完整正文。
- 限流：默认每提问人 10 次 / 300 秒（滑动窗口，进程内，单 worker 生产）；`im_channel_user_rate_limit <= 0` 关闭限流；触发限流不创建 A2A 任务、直接用机器人回写一条中文提示。
- 配置兼容：`im_channel_bindings` 为空时完全沿用旧 `im_channel_bot_id` / `im_channel_agent` / `im_app_key` / `im_channel_webhook_secret`。
- 命令（现有环境）：
  - Market 定向测试：`cd E:\workspace_ai\market\backend; python -m pytest tests/test_im_channel.py -q`（如项目 venv 有特别命令按现有 CI）
  - IM 服务端定向测试：`cd E:\workspace_ai; pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/bots.test.ts`
  - IM 类型检查：`pnpm --filter @im/server typecheck`

## Review Focus

- **签名切换**：启用 bindings 后，旧机器人若没在 bindings 里配置会被 403；新机器人使用独立 `webhookSecret` 时必须按绑定 secret 验签，旧全局 secret 不应误拒/误放。bindings JSON 非法或缺字段时不能静默绕过验签。
- **限流状态隔离与恢复**：不同提问人互不影响；被限流的请求不增加已允许窗口记录、不调用 `send_task`；窗口过后自动恢复；`identity.userId` 缺失时用 conversation 兜底 key，不能所有匿名用户共用一个 key 或 KeyError。
- **引用消息边界**：引用目标跨会话/已撤回/被物理删除时不能把不应展示的内容带进 `quoted`；目标正文超长截断按字符（不劈 emoji）；无 `replyTo` 的信封不出现 `quoted` 字段且旧测试不破。
- **多绑定路由**：同一 webhook 收到多个 bot 的事件时路由到各自 agent、各自 appKey 回写；legacy 单绑定仍按 `IM_CHANNEL_BOT_ID`/`IM_CHANNEL_AGENT` 工作；`im_channel_enabled=False` 仍 503。
- **AI 专家权限/部署**：服务令牌能调用「IM 会话助手」；新机器人 App Key 绑定正确；`@AI助手` 在群聊/单聊可触发；群外/未加机器人不可触发。

---

### Task 1: Market 多机器人绑定解析与按绑定验签/回写

**Files:**
- Modify: `market/backend/app/config.py`
- Modify: `market/backend/app/services/im_channel.py`
- Modify: `market/backend/app/routers/im_channel.py`
- Modify: `market/docker-compose.yml`（透传新 env，若存在环境列表）
- Test: `market/backend/tests/test_im_channel.py`

**Interfaces:**
- `config.py` `Settings` 新增：
  - `im_channel_bindings: str = ""`
  - `im_channel_user_rate_limit: int = 10`
  - `im_channel_user_window_seconds: int = 300`
- `im_channel.py` 新增：
  ```python
  @dataclass(frozen=True)
  class ImChannelBinding:
      bot_id: str
      agent: str
      app_key: str = ""
      webhook_secret: str = ""

  def parse_im_channel_bindings(raw: str) -> list[ImChannelBinding]:
      """空串返回 []; JSON 数组解析失败/缺 botId 或 agent/重复 botId 抛 ValueError（中文消息）。"""

  def resolve_channel_target(envelope: ImEnvelope, settings: Any) -> ImChannelTarget | None:
      """bindings 非空按 envelope.bot_id() 匹配并返回目标（app_key/webhook_secret 缺省回退全局）；
      否则走 legacy（bot_id == im_channel_bot_id 且 agent 非空）。未知 bot 返回 None。"""
  ```
- `ImChannelTarget` 增加字段 `app_key: str = ""`（现有 `webhook_secret: str = ""` 保留）。
- `process_envelope` 回写默认 sender 使用 target 的 appKey：`send_im_text(conversation_id, bot_id, text, app_key=(target.app_key or None))`。
- 路由 `im_webhook`：解析配置后 `target = resolve_channel_target(envelope, settings)`；`target is None` → 403「机器人未配置 IM 通道」；`secret = (target.webhook_secret or "").strip()`；`if secret:` 用现有 `verify_im_signature` 校验（失败 401）；`schedule(envelope, target)`。`parse` 的 `ValueError` 返回 503/500 明确错误并记日志（测试断言不 500 裸栈即可，建议 503 `IM 通道配置有误`）。

- [ ] **Step 1: 写失败测试（pytest）**

在 `test_im_channel.py` 增加（使用 `_configure(monkeypatch, ...)`）：
- `test_im_bindings_routes_second_bot`：`im_channel_bindings` 为 JSON 含两个 bot（`bot-a`→`agent-a`、secret `sa`、appKey `ka`；`bot-b`→`agent-b`、secret `sb`、appKey `kb`），monkeypatch `im_channel.schedule` 捕获 `(env, target)`；对 `bot-b` 用 `sb` 签名 POST → 202，target.agent == `agent-b`、target.bot_user_id == `bot-b`、target.app_key == `kb`；用 `sa` 给 `bot-b` 签名 → 401；未知 bot → 403；`im_channel_enabled=False` → 503。
- `test_im_bindings_invalid_json_and_missing_fields`：`parse_im_channel_bindings` 对 `'{'`, `'[{"botId":"x"}]'`, 重复 botId 抛 `ValueError`；路由在非法配置下不回 202。
- `test_im_bindings_fallback_to_global_secret_and_app_key`：绑定项只给 `botId`/`agent` 时，验签使用全局 `im_channel_webhook_secret`，target.app_key == 全局 `im_app_key`。
- `test_im_legacy_single_bot_still_works`：`im_channel_bindings=""` 时现有 `BOT_ID` 路由测试仍通过（现有用例覆盖，确认不被改坏）。

- [ ] **Step 2: 运行确认失败**

Run: `cd E:\workspace_ai\market\backend; python -m pytest tests/test_im_channel.py -q`
Expected: FAIL（bindings 字段/函数不存在）。

- [ ] **Step 3: 实现 config、binding resolver、router 与 process_envelope appKey**

- `config.py` 加字段（放在 IM 通道配置区，附中文注释）。
- `im_channel.py` 实现 `ImChannelBinding`、`parse_im_channel_bindings`、`resolve_channel_target`、`ImChannelTarget.app_key`；`process_envelope` 的 `_send` 传 `app_key`。注意 `resolve_channel_target` 对 `im_channel_bindings` 空白串使用 legacy；对 JSON 里 botId/agent 字段名按 spec 为 `botId`/`agent`/`appKey`/`webhookSecret`；允许缺少可选字段；检测重复 botId 抛 ValueError。
- `routers/im_channel.py` 的 `im_webhook` 改为使用 `resolve_channel_target`，签名校验用 target secret；注意 `ImEnvelope` 校验先做；未知 bot 仍是 403；把 `parse_im_channel_bindings` 的 ValueError 捕获并返回 503（或 500 中文错误）且 logger.error。
- `market/docker-compose.yml` 确认环境变量已透传（现有 `IM_CHANNEL_*` 追加 `IM_CHANNEL_BINDINGS`、`IM_CHANNEL_USER_RATE_LIMIT`、`IM_CHANNEL_USER_WINDOW_SECONDS`；若 compose 是 `env_file` 直接读 `.env` 则无需改，按实际文件决定并在提交说明）。

- [ ] **Step 4: 运行测试并 commit**

Run: `python -m pytest tests/test_im_channel.py -q`
Expected: PASS
Commit（在 `market/` 下）：`git add backend/app/config.py backend/app/services/im_channel.py backend/app/routers/im_channel.py docker-compose.yml`；`git commit -m "feat(im-channel): support multi-bot bindings with per-binding secrets"`

---

### Task 2: Market 引用消息 prompt 与按压问人限流

**Files:**
- Modify: `market/backend/app/services/im_channel.py`
- Test: `market/backend/tests/test_im_channel.py`

**Interfaces:**
- `ImEnvelope` 增加：
  ```python
  class ImQuotedMessage(BaseModel):
      model_config = ConfigDict(extra="ignore", populate_by_name=True)
      message_id: str = Field(default="", alias="messageId")
      seq: int = 0
      sender_name: str = Field(default="", alias="senderName")
      text: str = ""

  # ImEnvelope 字段:
  quoted: ImQuotedMessage | None = None
  ```
- `build_prompt(envelope, conversation_id)`：当 `envelope.quoted` 存在且 `text` 非空（或 senderName 非空）时，在「最近消息」之前追加：
  ```
  提问人引用的消息：
  [<senderName> #<seq>] <text>
  请结合这条被引用的消息理解提问人所说的「这条/上面这条」。
  ```
  （具体文案固定；无 quoted 时输出与现有完全一致，旧测试断言保持通过。）
- 限流常量/函数（模块级）：
  - `RATE_LIMITED_TEXT = "AI 助手请求过于频繁，请约 {seconds} 秒后再试。"`
  - `reset_user_rate_limit() -> None`（清空限流状态，测试用）
  - `check_user_rate_limit(key: str, *, limit: int, window_seconds: float, now: float | None = None) -> tuple[bool, int]`：滑动窗口；`limit <= 0` 或 `window_seconds <= 0` 返回 `(True, 0)`；未超限记录本次并返回 `(True, 0)`；超限返回 `(False, retry_seconds)`（最小的等待秒数向上取整至少 1，基于最早可释放记录；超限请求不写入记录）。
  - 在 `process_envelope`：在拿到 `conversation_id` 后、执行任务前解析 `requester = (envelope.identity.user_id or "").strip() or f"anon:{conversation_id}"`；读 settings 的 `im_channel_user_rate_limit` / `im_channel_user_window_seconds` 调用 `check_user_rate_limit`；不允许时 `await _send(RATE_LIMITED_TEXT.format(seconds=retry))` 并 return（不调用 send_task、不进入 A2A）。注意默认测试中 `ImChannelTarget` 构造不影响限流；测试间调用 `reset_user_rate_limit()` 或 monkeypatch 窗口。
- 为测试可注入时间：`check_user_rate_limit` 接受可选 `now` 参数（默认 `time.monotonic()`），单元测试直接传时间序列。

- [ ] **Step 1: 写失败测试**

在 `test_im_channel.py` 增加：
- `test_build_prompt_includes_quoted_message`：payload 加 `quoted: {messageId:'m-9', seq:9, senderName:'李四', text:'周五前给灰度名单'}` → prompt 包含 `提问人引用的消息`、`[李四 #9] 周五前给灰度名单` 与引导句；无 quoted 时不含该段（现有 `test_im_prompt_and_split_text` 保持通过）。
- `test_user_rate_limit_sliding_window`：直接调用 `check_user_rate_limit('u1', limit=2, window_seconds=60, now=...)`：t=0、t=1 允许，t=2 拒绝且 retry 在 58..60；t=61 允许（t=0 记录过期）；不同 key 互不影响；limit=0 始终允许。
- `test_process_envelope_rate_limited_does_not_run_agent`：`_configure(monkeypatch, im_channel_user_rate_limit=1, im_channel_user_window_seconds=60)`，`reset_user_rate_limit()`；monkeypatch `send_task` 计数；同一 envelope 调用 `process_envelope` 两次，使用 fake sender 收集回复：第一次正常运行（send_task 被调用 1 次，sender 收到专家回复），第二次不调用 send_task，sender 收到 `AI 助手请求过于频繁，请约` 提示；不同身份用户不受影响。注意 `process_envelope` 正常路径需要 fake service token/agent 的现有测试设置，可参考 `test_process_envelope_runs_agent_and_sends_reply` 的 fixture 或直接让第二次限流分支不依赖 db（第二次会在执行前返回）。实现后在测试 teardown/下一测试调用 `reset_user_rate_limit()` 防止串状态（可在 `_configure` 中不自动 reset，测试自己调用）。

- [ ] **Step 2: 运行确认失败**

Run: `python -m pytest tests/test_im_channel.py -q`
Expected: FAIL（quoted/限流未实现）。

- [ ] **Step 3: 实现 quoted prompt 与限流**

- 实现 `ImQuotedMessage` 与 `ImEnvelope.quoted`；更新 `build_prompt`。
- 实现滑动窗口（使用 `collections.deque` 或 list + 清理过期；模块级 dict 需加锁？单 worker asyncio 同步函数无需线程锁，但保持简单）。
- `process_envelope` 接入限流并回写提示；注意 `_send` 里的 `bot_id` 使用 `target.bot_user_id or envelope.bot_id()`；`_send` 的 sender 在限流分支需可用（sender 参数或默认 `send_im_text` 传入 target.app_key）。
- 在 `test_im_channel.py` 的 async fixture（`client` 等）之间可能复用模块状态：在相关测试开头调用 `reset_user_rate_limit()`。

- [ ] **Step 4: 运行测试并 commit**

Run: `python -m pytest tests/test_im_channel.py -q`
Expected: PASS
Commit（`market/`）：`git add backend/app/services/im_channel.py backend/tests/test_im_channel.py`；`git commit -m "feat(im-channel): support quoted context and per-user rate limit"`

---

### Task 3: 发布 Market 专家「IM 会话助手」

**Files:**
- Create: `market/backend/scripts/publish_im_assistant.py`
- Test: `market/backend/tests/test_publish_im_assistant.py`（简单包校验，不需要 DB）

**Interfaces:**
- 脚本常量：`CAPABILITY_NAME = "IM 会话助手"`、`CAPABILITY_TITLE = "IM 会话助手"`、`VERSION = "1.0.0"`、`PROMPT_PATH` 或内嵌 `PROMPT.md` 内容。
- `build_assistant_files() -> dict[str, bytes]`：返回包内文件：
  - `plugin.json`：`{"name":"IM 会话助手","description":"公司 IM 会话助手：总结会话、回答上下文问题、提取行动项、起草回复。","version":"1.0.0","role":"IM 会话助手","skills":[],"dependencies":[]}`（ensure_ascii=False, indent=2）
  - `agents/IM 会话助手.md`：含 frontmatter `---\nname: IM 会话助手\ndescription: ...\n---` 及系统提示词。
  - `README.md`：简短使用说明。
- `build_assistant_package() -> bytes`：zip 上述文件。
- 提示词要求（写入 md）：角色是公司 IM 会话助手；只基于 IM 提供的当前会话最近消息、被引用消息与对话上下文回答；能力：总结要点/结论/待决事项、回答关于会话内容的问题、提取行动项（内容/负责人/时间线索）、起草回复草稿；引用原消息用 `（发送者 时间）` 或 `[发送者 时间]`；不编造未提供的事实/链接/人员；上下文不足时明确说明需要更多上下文；只读、不泄露无关信息/密钥；中文简洁输出。
- 脚本 `main()`（幂等）：
  - 查询 `Capability.name == CAPABILITY_NAME, type == "agent"`（需 `selectinload(Capability.artifacts)`）；获取/创建：
    - 存在同版本等：取最新记录作为 base；
    - 不存在：找 `User` 管理员（`username == "admin"` 或 `role == "admin"`），新增 Capability（name, display_name, description, type="agent", version=VERSION, status="published", category="协同办公" 或现有合理分类, tags=["im","会话助手","总结","待办"], visibility="internal", distribution="both", binding="service", risk_default="read", access_policy="open", author_id=author.id, organization=author.organization），flush 后用 `apply_package(db, author, cap, content, filename=f"IM 会话助手-{VERSION}.zip")`；
    - 若已存在同版本：用 `apply_package` 覆盖更新包（与 `publish_im_agent_tools.py` 一致做法；若 API 需要已有 cap 的 artifact 处理，参考其代码）；把其他 published 状态的旧版本置为 `deprecated`；commit；打印结果。
  - 注意 `apply_package` 可能对已有能力版本追加 artifact；按现有脚本模式写并实际跑测试/生产脚本验证。
- `.env`/部署文档：在 Market 部署 compose 的 env 注释或 `README`/部署说明中补充新绑定示例（不写真实密钥）：
  - `IM_CHANNEL_BINDINGS=[{"botId":"<AI助手 bot userId>","agent":"IM 会话助手","appKey":"<im app key>","webhookSecret":"<secret>"}, ...]`

- [ ] **Step 1: 写包校验测试**

`test_publish_im_assistant.py`：导入 `build_assistant_files` / `build_assistant_package`；断言文件名包含 `plugin.json`、`agents/IM 会话助手.md`、`README.md`；解析 `plugin.json` 字段 `name/role/version/dependencies/skills`；断言 md 含关键约束词（如「不要编造」「行动项」「回复草稿」「被引用」）；用 `zipfile.ZipFile(io.BytesIO(pkg))` 校验可读且成员与 files 一致。注意测试导入 scripts 路径：参考现有测试如何导入 scripts（可用 `sys.path` 或 `importlib` 按项目现有方式；确保无 DB 连接依赖——脚本顶部不要创建 DB 连接，只在 `main()` 内创建 SessionLocal）。

- [ ] **Step 2: 运行确认失败**

Run: `python -m pytest tests/test_publish_im_assistant.py -q`
Expected: FAIL（脚本不存在）。

- [ ] **Step 3: 实现脚本并本地验证**

按 Interfaces 实现；如环境有 Python 依赖可运行 `python -c "from scripts.publish_im_assistant import build_assistant_package; print(len(build_assistant_package()))"`（在 `market/backend` 下）验证可执行；不要连接生产库。

- [ ] **Step 4: 运行测试并 commit**

Run: `python -m pytest tests/test_publish_im_assistant.py tests/test_im_channel.py -q`
Expected: PASS
Commit（`market/`）：`git add backend/scripts/publish_im_assistant.py backend/tests/test_publish_im_assistant.py`；`git commit -m "feat(market): add IM conversation assistant expert package"`

---

### Task 4: IM 机器人信封补充引用消息

**Files:**
- Modify: `im/apps/server/src/chat/bots.ts`
- Test: `im/apps/server/test/bots.test.ts`

**Interfaces:**
- `BotChannelEnvelope` 新增可选字段：
  ```ts
  quoted?: {
    messageId: string
    seq: number
    senderName: string
    text: string
  }
  ```
- 常量 `BOT_QUOTED_TEXT_MAX_CHARS = 2000`；
- `buildMentionPayload` 读取触发消息 `content.replyTo`（形状参照 `MessageContent.replyTo`：`{ messageId, seq, senderName, preview }`）：
  1. 解析 `replyTo` 为对象且 `messageId` 非空字符串；
  2. 查询目标消息 `await repos.messages.findById(replyTo.messageId)`；若存在且 `conversationId` 与当前会话一致且 `revokedAt === null`：用 `repos.users.findById(target.senderId)` 取姓名（缺省 `'未知用户'`）；用 `renderMessageBody(target, attachmentName)` 生成正文（附件名可经 `repos.attachments.listByMessage(target.id)` 取第一条，或 `listByMessageIds([target.id])`）；正文为空回退 `replyTo.preview`；生成 `{ messageId: target.id, seq: target.seq, senderName, text: clipChars(body, 2000) }`；
  3. 目标缺失/撤回/跨会话时回退快照：`senderName = replyTo.senderName`、`text = clipChars(replyTo.preview, 2000)`、`seq = Number.isInteger(replyTo.seq) ? replyTo.seq : 0`、`messageId = replyTo.messageId`；若 senderName 与 text 都为空则不附加 `quoted`；
  4. 无有效 `replyTo` 时不设置 `quoted` 属性（或 `undefined` → JSON.stringify 省略属性）。
- `clipChars(text, max)`：按 `Array.from` 截断并在截断时加 `…`（可参考 messages.ts 的 `truncatePreview` 或 attachments.ts 的截断实现，若可复用则 import，避免重复）。

- [ ] **Step 1: 写失败测试（`bots.test.ts`）**

在现有 `bots.test.ts` 的 harness（`createBotRunner` / `handle`、fake fetch 捕获 `parseBody`）中增加：
- 用户在单聊/群聊发送引用消息（构造消息 `content: { text:'@AI助手 解释一下这条', mentions:[botUserId], replyTo: { messageId: oldMsg.id, seq: oldMsg.seq, senderName:'李四', preview:'旧摘要' } }`）触发 webhook：捕获 payload 的 `quoted` 等于 `{ messageId: oldMsg.id, seq: oldMsg.seq, senderName:'李四', text: '完整旧消息正文' }`（若旧消息是附件则 text 为 `[文件] 文件名` 之类；至少测文本完整正文覆盖 preview）。
- 引用目标已撤回：`quoted.text` 回退为 `preview`，不含撤回前正文。
- 引用目标不存在/跨会话：回退快照 `preview`；`preview` 与 `senderName` 均为空时不发送 `quoted` 字段（`assert.equal('quoted' in payload, false)`）。
- 超长引用正文（>2000 字）：截断至 ≤2000 字符（不含省略号或含都按实现，断言 `Array.from(quoted.text).length <= 2000` 且以 `…` 结尾可选明确）。
- 无引用消息触发：payload 不含 `quoted`；现有测试全部保持通过。

- [ ] **Step 2: 运行确认失败**

Run: `cd E:\workspace_ai; pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/bots.test.ts`
Expected: FAIL（quoted 为 undefined）。

- [ ] **Step 3: 实现 `quoted` 构建**

- 在 `bots.ts` 类型与 `buildMentionPayload` 中按上述逻辑实现；注意 `message.content` 是 `unknown`，用现有 `isRecord` helper 安全读取字段并校验类型；`replyTo.messageId` 需要是字符串；调用 `repos.users.findById`、`repos.attachments.listByMessage`（确认 repo 方法存在；若用 `listByMessageIds` 一次也可）。
- 截断函数按字符（`Array.from`）；若正文为空且 preview 为空但 senderName 非空？按接口规则：最终若 `text === ''` 且 `senderName === ''` 不附加；否则附加。
- 保持信封其余字段不变。

- [ ] **Step 4: 运行测试与类型检查**

Run: `cd E:\workspace_ai; pnpm --filter @im/server exec node --env-file-if-exists=../../.env --import tsx --test test/bots.test.ts test/agent-tools.test.ts`
Expected: PASS
Run: `pnpm --filter @im/server typecheck`
Expected: PASS

---

### Task 5: 部署配置与联调验收（操作任务）

**Files:**
- 部署操作（生产服务器 45/8）；可能修改 `market/docker-compose.yml`、`/home/xzrobot/market/.env`（不提交真实密钥）；`im` 侧通过管理接口创建机器人；更新 `im/docs/superpowers/specs/2026-12-21-im-functional-upgrade-design.md` 无代码改动（除非验收发现口径偏差）
- 可选：`market/backend/app/routers/im_channel.py` / `im_channel.py` 修正联调问题

**步骤（待前四个任务完成后执行；属于部署/联调验收，不产生未测试代码）：**

- [ ] **Step 1: 部署 Market 代码与发布专家**
  - 按现有 Market 部署方式（git pull/rsync 到 `/home/xzrobot/market`，容器重建/重启，保留 `.env`；参考 `/home/xzrobot/market/deploy.py` 或现有 deploy 流程）。
  - 在 `market` 容器内执行 `python scripts/publish_im_assistant.py`，确认输出 published「IM 会话助手」v1.0.0；Market 日志无错误。
- [ ] **Step 2: 配置绑定与创建机器人**
  - IM 管理接口/DB 创建「AI 助手」bot（external，webhookUrl `http://192.168.31.45:8093/api/channels/im/webhook`，绑定新 App / App Key，webhookSecret 可为随机值并配置同一值到 Market 绑定）；启动/更新 Market 环境变量：
    - `IM_CHANNEL_BINDINGS` 包含旧研发审计助手（如保留）+ 新 AI 助手（botId、agent `"IM 会话助手"`、appKey、webhookSecret）；
    - `IM_CHANNEL_USER_RATE_LIMIT=10`、`IM_CHANNEL_USER_WINDOW_SECONDS=300`（如需调整）；
    - 重启 Market 使配置生效（确认容器 env 已注入）。
  - 验证旧「研发审计助手」机器人仍可正常 @ 触发（回归）。
- [ ] **Step 3: 联调验收**
  - 将「AI 助手」拉入测试群，普通员工账号 `@AI 助手 总结一下最近讨论` → 收到基于上下文的中文回复（Market 日志显示任务完成）；单聊机器人发送问题同样回复。
  - 引用一条消息后 `@AI 助手 根据这条写个回复` → 回复正确体现引用内容。
  - 同一用户 5 分钟内连续发送超过 10 次 @ → 收到「AI 助手请求过于频繁，请约 … 秒后再试。」且 Market 未创建新 A2A 任务；换另一个用户可正常使用。
  - 观察生产日志无 500/堆栈泄露；不打印输入正文。

---

## 自检记录

- Spec 覆盖：6.1 目标（Task 1-5）、6.2 IM 引用消息/机器人配置（Task 4-5）、6.3 Market 多绑定/限流/prompt/专家发布（Task 1-3, 5）、6.4 安全（Task 1-2 tests + Task 5 验收）、6.5 测试（各 Task）均有任务。
- 类型一致性：`ImChannelTarget` 字段（agent, bot_user_id, webhook_secret, app_key）在 resolver、router、process_envelope、send_im_text 调用处一致；`ImQuotedMessage` 别名与 IM 信封 camelCase 对齐（messageId/senderName/seq/text）；`BotChannelEnvelope.quoted` 与 Python 模型字段对应。
- Review Focus 对应测试：签名切换（Task 1）、限流隔离/恢复（Task 2）、引用边界/截断（Task 2 prompt + Task 4）、多绑定路由（Task 1）、权限/部署（Task 3/5）均有覆盖。
