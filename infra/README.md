# 生产部署（infra）

单容器部署：一个 Node 进程监听 `8095`，同一个端口既提供 `/api/*`，也托管前端构建产物
（`apps/web/dist`）。数据库是外部 PostgreSQL（`192.168.31.8`），容器本身不跑数据库。

文件：

- `infra/Dockerfile`：两阶段构建（build + runtime）
- `infra/docker-compose.yml`：单服务编排，端口 `8095:8095`
- `.dockerignore`（仓库根）：把 `node_modules`、`dist`、`.env*`（含 `infra/.env*`）、`.superpowers`、`docs` 等挡在构建上下文外

## 部署命令（实际使用）

镜像已在 `192.168.31.45` 上构建并上线。构建上下文是**仓库根**，compose 文件在 `infra/` 下，
因此要在 `infra/` 目录里执行（这样 `build.context: ..` 才解析到仓库根）：

```bash
cd infra
docker compose --env-file ../.env.prod up -d --build
```

> 不要用 `docker compose --project-directory . -f infra/docker-compose.yml`：`build.context: ..`
> 会按 project-directory 解析到仓库根之外，构建直接失败或用到错误的上下文。

部署前准备仓库根的 `.env.prod`（`.dockerignore` 的 `**/.env*` 会把它挡在构建上下文外），
至少包含三项机密：

```bash
DATABASE_URL='postgresql://im_app:<pw>@192.168.31.8:5432/im?schema=public'
SSO_SCIM_TOKEN='...'
SESSION_SECRET='...'   # ≥ 32 字符
```

> **密钥怎么给 compose：** 首选环境变量。若用文件，注意 compose 默认只读**它自己目录**
> （`infra/`）下的 `.env`；`infra/.env` 与仓库根 `.env.prod` 都要用 `--env-file` 显式指定。
> `.env*` 已被 `.dockerignore` 排除，**不会被 `COPY . .` 复制进镜像层**；即便如此，生产上仍建议
> 只用环境变量或编排系统的 secret 注入，不要把长驻密钥留在部署机文件里。
> 不指定时三个机密变量为空，带 `:?` 的插值会直接报错（不会静默启动成半配置状态）。

必需/关键环境变量（缺 `DATABASE_URL`、`SSO_SCIM_TOKEN`、`SESSION_SECRET` 时 compose 会直接报错）：

| 变量 | 说明 |
| --- | --- |
| `DATABASE_URL` | 生产库连接串：**角色是 `im_app`**（`im` 是开发库 `im_dev` 的角色，不要混用），库名 `im` |
| `SSO_ISSUER` / `SSO_CLIENT_ID` | SSO 的 issuer 与 client_id，`iss` 逐字符校验，不做任何改写 |
| `SSO_REDIRECT_URI` | 必须与 SSO 侧 `clients.json` 里登记的 redirect_uris 完全一致 |
| `SSO_SCIM_BASE` / `SSO_SCIM_TOKEN` | 目录同步所用 SCIM 接口与令牌 |
| `SESSION_SECRET` | 只用于签名一次性登录事务 cookie（`im_oidc`）；< 32 字符会启动失败 |
| `IM_ADMIN_SUBS` | IM 管理员工号白名单（逗号分隔，逐字匹配）。与 SSO `roles` 取并集，是部门数据补全前的临时通道；留空 = 不启用 |
| `SESSION_COOKIE_SECURE` | 内网明文 HTTP 部署必须是 `'false'`，否则 cookie 不回传，表现为「登录完又 401」 |
| `WEB_DIST_DIR` | 前端产物目录；Dockerfile 已设为 `/app/apps/web/dist`，本地才有意义 |

数据库迁移在容器外向生产库执行（`migrate deploy` 不建 shadow database，权限要求更低）：

```bash
DATABASE_URL='postgresql://im_app:<pw>@192.168.31.8:5432/im?schema=public' \
  pnpm --filter @im/server exec prisma migrate deploy
```

## 为什么构建阶段一定要装 devDependencies

`tsc`（服务端）、`vite` + `vue-tsc`（前端）、`prisma` CLI（生成 `@prisma/client`）全都在
`devDependencies` 里，`--prod` 安装拿不到它们，构建阶段无法完成编译和 `prisma generate`。

更具体的坑（Task 2 遗留）：`apps/server/package.json` 的 `postinstall` 就是
`prisma generate`，而 pnpm **会为工作区项目执行 `postinstall`**。所以：

1. 构建阶段 `pnpm install --frozen-lockfile`（含 devDependencies）必须成功；
2. `apps/server/prisma` 必须在 `pnpm install` **之前**就拷进镜像，
   否则 `postinstall` 找不到 schema，整个 install 以非 0 退出（实测：pnpm 9.15.9 会因工作区项目的
   postinstall 失败而中断安装）。

## 运行阶段为什么是 `--prod --ignore-scripts`，`.prisma` 产物怎么带

运行阶段只需要运行时依赖，所以用 `pnpm --filter @im/server install --frozen-lockfile --prod
--ignore-scripts`：

- `--prod`：不带 devDependencies（`prisma` CLI、`tsc`、`vite` 都不进运行镜像）；
- `--ignore-scripts`：跳过 `postinstall`。此时镜像里还没有 schema，而且 `postinstall` 依赖的
  `prisma` CLI 是 devDependency，不跳过必然失败。

代价是运行阶段不会自己生成 Prisma Client，必须由构建阶段把产物带过来。而产物位置不能凭直觉写：

- pnpm 的隔离布局下，`prisma generate` 把客户端写进
  `node_modules/.pnpm/@prisma+client@<hash>/node_modules/.prisma`（**带 hash，无法直接写死 COPY**），
  而不是 `apps/server/node_modules/.prisma`；
- `@prisma/client` 内部是 `require('.prisma/client/default')`，按 `node_modules` 逐级向上查找；
- 生成的客户端自己又要 `require('@prisma/client/runtime/*')`。

两边同时满足的位置只有一个：`.pnpm` 里 `@prisma/client` 所在的那层 `node_modules`。所以做法是：

1. 构建阶段 `prisma generate` 后，把 `.pnpm/@prisma+client*/node_modules/.prisma` 收拢到稳定路径
   `/app/prisma-client`（镜像内 COPY 只能从固定路径取）；
2. 运行阶段装完生产依赖后，用通配把 `.prisma` 复制回
   `/app/node_modules/.pnpm/@prisma+client*/node_modules/`（写成循环 + `set -eu`：匹配不到就让构建
   直接失败，而不是产出一个「启动即崩」的镜像）；
3. 再用 `node -e "require('@prisma/client')"` 做一次构建期自检，位置放错会在 build 阶段暴露。

> 自检只覆盖 JS 解析；Prisma 的原生查询引擎是在第一次真正查库时才加载的——这一环在镜像上线后
> 已经通过真实登录验证（见下文「已验证 / 仍未验证」）。

> 曾在本地把 `.prisma` 放到仓库根 `node_modules/.prisma` 试过：`@prisma/client` 能找到生成的
> 客户端，但生成的客户端反过来找不到 `@prisma/client/runtime/*`（pnpm 下根 `node_modules` 里
> 没有 `@prisma`），运行期直接 `MODULE_NOT_FOUND`。所以不能图省事放在根 `node_modules`。

### 已验证 / 仍未验证

镜像已在 `192.168.31.45` 上构建并上线，下面两栏据此划分。

**已验证（真机构建 + 上线）**

1. 两阶段构建在 `node:24-alpine` 上跑通：corepack 拉 pnpm 9.15.9、`pnpm install`（含
   devDependencies、postinstall 找得到 schema）、`prisma generate`、`tsc` 与 `vite build`。
2. 运行阶段 `--prod --ignore-scripts` + `.prisma` 归位可用：容器能加载 Prisma 原生引擎并完成真实查库
   （登录、通讯录接口都正常）。
3. compose 从 `infra/` 目录起容器正常，端口 `8095` 可达，`/healthz`、`/`、`/api/*` 行为符合预期。
4. 构建地址与基础镜像选择（alpine + 系统 OpenSSL 3、HEALTHCHECK 用 busybox `wget`、`node` 用户只读运行）
   在真实环境成立。

**仍未验证 / 已知限制**

1. **本机没有 Docker**：开发机上的 `docker build` 从未执行；本文档里的等价验证（临时目录里只装生产依赖、
   把 `.prisma` 放回、用生产环境变量起 `node apps/server/dist/index.js`）只能覆盖依赖布局与 HTTP 行为。
2. **镜像没有 tag 管理**：`docker compose up -d --build` 只更新本地默认 tag（`infra-im:latest`），
   没有版本号、没有推送仓库。**回滚只能重构建**：把代码切到上一个 release 提交后重新执行
   `cd infra && docker compose --env-file ../.env.prod up -d --build`；回滚耗时 = 一次完整构建时间，
   且构建期间旧容器仍在跑（compose 会先构建再替换）。这是当前编排的已知限制。
3. **`pnpm --filter @im/server install` 的过滤语义**随 pnpm 版本变化；升级 pnpm 后需要在真机重跑一次构建。
4. **corepack 从 Node 25 起不再随 Node 发布**，所以基础镜像固定 `node:24-alpine`；升 Node 需自己装 pnpm。
5. **`USER node` 只读运行**：应用不写磁盘；以后要写缓存/日志文件，需要先在镜像里 `chown`。

### 回滚步骤（当前唯一可行的方式）

```bash
cd /home/xzrobot/apps/im
git log --oneline -5            # 找到要回退到的 release 提交
git checkout <commit>
cd infra && docker compose --env-file ../.env.prod up -d --build
curl -i http://192.168.31.45:8095/healthz   # 必须 200
```

回滚后记得把仓库切回主分支（`git checkout master`），否则下一次部署会落在游离 HEAD 上。

## 部署后验证清单

```bash
curl -i http://192.168.31.45:8095/healthz          # 200 {"status":"ok"}
curl -i http://192.168.31.45:8095/                 # 200 text/html（index.html）
curl -i http://192.168.31.45:8095/api/auth/me      # 401 {"error":"未登录"}（不能是 200/HTML）
curl -i http://192.168.31.45:8095/api/nope         # 404 {"error":"接口不存在"}
docker compose -f infra/docker-compose.yml ps     # 状态 healthy
docker compose -f infra/docker-compose.yml logs   # 启动期无错误
```

浏览器打开 `http://192.168.31.45:8095` → 登录 → 回到首页显示自己的名字；联系人列表应为全公司
316 人，姓名/工号/部门搜索可用。

## Redis 与实时推送（消息阶段新增）

实时消息走 Redis pub/sub 的**每用户频道**，前缀固定 `im:`。容器启动时若不注入 `REDIS_URL`，`/ws` 不会被注册——**消息仍能落库，但前端收不到实时推送**（表现为"必须刷新才看得到"）。

必需变量（追加到 `.env.prod`）：

```
REDIS_URL=redis://:<password>@192.168.31.8:6379/0
REDIS_PREFIX=im:
```

- 与其他应用**共用同一个 Redis 实例**，所以 `REDIS_PREFIX` 必须保留 `im:`，改了会与别人的频道隔离开（静默失效）。
- 多副本部署时各实例的前缀必须完全一致，否则会拆成两个互不通信的集群。

部署后验证：

```bash
# 实时通道是否注册（带有效 cookie 应返回 101）
curl -i -H "Connection: Upgrade" -H "Upgrade: websocket" \
     -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
     --cookie "im_sid=<有效会话 token>" http://192.168.31.45:8095/ws

# 不带 cookie 时：握手 101 后服务端立即以 1008 关闭（属正常）
```

漏配 `REDIS_URL` 时的现象：页面能登录、能翻历史、**发出去的消息对方要刷新才看得到**。

## 备份与恢复

设计文档 §8 要求「每日备份 + 恢复演练要真实做过一次」。本仓库提供**脚本与说明**，
不安装 cron、不修改任何系统配置——什么时候跑、跑完怎么告警，由运维在部署机上决定。

**零宿主机依赖**：数据库（`postgres`）和 MinIO（`minio`）都跑在容器里，脚本用
`docker exec` 取数据，**备份机不需要安装 `pg_dump` / `psql` / `mc`**。数据库和 MinIO
在 `192.168.31.8`，IM 应用在 `192.168.31.45`，所以通过 `IM_DATA_HOST` 指定数据主机，
由脚本用 `ssh` 把 docker 命令转发过去。

文件：

- `infra/backup.sh`：每日备份（数据库 + 附件桶）
- `infra/restore.md`：恢复步骤与**演练流程**（含校验清单、RTO 记录表）

### 备份脚本做什么

```bash
# 场景 A：脚本就在数据主机上跑（数据库/MinIO 与脚本同机）
/home/xzrobot/apps/im/infra/backup.sh

# 场景 B（生产）：脚本在 .45，数据库/MinIO 在 .8，通过 ssh 转发 docker
IM_DATA_HOST=xzrobot@192.168.31.8 /home/xzrobot/apps/im/infra/backup.sh
```

1. 从 `/home/xzrobot/apps/im/.env.prod` 读取 `DATABASE_URL`（**脚本里没有任何密码**）；
2. `docker exec -e PGPASSWORD=... postgres pg_dump -U im_app -d im -Fc` 输出到
   `/home/xzrobot/backups/im/<日期>/im.dump`；先写临时工作目录，校验通过后才搬进日期目录，
   失败不会留下“看起来正常”的半截备份；
3. `docker exec minio tar -czf - -C /data im-attachments`（或等价的临时容器 tar）输出到
   `/home/xzrobot/backups/im/<日期>/minio/im-attachments.tar.gz`，**不再使用 `mc`**；
4. 校验：dump 大小 > 0 且容器内 `pg_restore -l` 能列出 TOC；tar 包能 `tar -tzf` 列出条目；
   任一失败即以非 0 退出；
5. 写 `manifest.txt`（备份时间、数据主机、大小、TOC 行数、tar 条目数）——恢复时先看它；
6. 清理 `IM_BACKUP_RETENTION_DAYS`（默认 14）天前的日期目录。

前置依赖只有 `bash`、`ssh`、`docker` 客户端；脚本启动时会检查到数据主机的免密 ssh
（`ssh -o BatchMode=yes "$IM_DATA_HOST" true`），失败会明确报错退出。

可用环境变量覆盖：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `IM_DATA_HOST` | 空（本机） | 数据主机，如 `xzrobot@192.168.31.8` |
| `IM_ENV_FILE` | `/home/xzrobot/apps/im/.env.prod` | 只用来取 `DATABASE_URL` |
| `IM_BACKUP_DIR` | `/home/xzrobot/backups/im` | 备份根目录 |
| `IM_BACKUP_RETENTION_DAYS` | `14` | 保留天数 |
| `IM_DB_CONTAINER` / `IM_MINIO_CONTAINER` | `postgres` / `minio` | 容器名 |
| `IM_DB_NAME` / `IM_DB_USER` | 从 URL 解析（生产 `im` / `im_app`） | 库名/角色 |
| `IM_MINIO_BUCKET` | `im-attachments` | 容器 `/data` 下的桶目录 |

> 密码通过 `docker exec -e PGPASSWORD=...` 传给容器，**不写进脚本/日志/manifest**；
> 但备份机的 ssh 命令行和数据主机的 docker 进程参数里会短暂出现它（分别对同机普通
> `ps` 和 root/docker `ps` 可见）——这是脚本明确接受的取舍，更严格可用临时
> `--env-file`（见脚本头部注释）。

> 生产 MinIO 镜像 `RELEASE.2023-11-20` 里**没有 tar**，脚本会自动退回到
> “复用本地 postgres 镜像的 tar + `--volumes-from minio`”的一次性容器；
> 不拉新镜像、不装宿主机工具。日志里会显示 `minio_tar_mode=helper-container`。

### cron 怎么配

在部署机上（`192.168.31.45`）由运维执行，本仓库不代劳。先确保 `xzrobot@192.168.31.8`
免密 ssh 可用（只需一次）：

```bash
ssh-keygen -t ed25519 -N '' -f ~/.ssh/id_ed25519   # 已有可跳过
ssh-copy-id xzrobot@192.168.31.8
ssh -o BatchMode=yes xzrobot@192.168.31.8 true     # 必须无交互成功
```

```cron
# 每天 03:00 备份 IM（数据库 + 附件），日志追加到 /var/log/im-backup.log
0 3 * * * IM_DATA_HOST=xzrobot@192.168.31.8 /home/xzrobot/apps/im/infra/backup.sh >> /var/log/im-backup.log 2>&1
```

- 用 `crontab -e` 加到执行 `docker compose` 的那个账号下（通常是 `xzrobot`），
  避免 root 与普通账号混用导致的文件属主问题；
- 脚本失败是非 0 退出，可在同一行后面接告警（例如 `|| curl -fsS <告警 webhook>`），
  **没有告警的定时备份等于没有备份**；
- 备份目录只保留 14 天，整机容量按「单份大小 × 14」预留（附件多时 MinIO tar 包是主要占用）；
- 恢复步骤、验证清单与演练方法见 `infra/restore.md`——**每季度演练一次**并记录 RTO。

## 发送卡片消息

结构化卡片（审批、告警、日报等）本期**没有前端编辑入口**，由业务系统直接调发消息接口发送，
前端只负责渲染。卡片内容全部由前端转义显示（不走 HTML），业务系统不需要关心样式。

接口与普通消息相同：`POST /api/conversations/:id/messages`，`type` 用 `card`，
卡片结构放在顶层的 `card` 字段里（**不是** 嵌在 `content` 里）：

```bash
# 会话 id 从 GET /api/conversations 取；cookie 用登录后的 im_sid
curl -X POST 'http://192.168.31.45:8095/api/conversations/<会话ID>/messages' \
  -H 'Content-Type: application/json' \
  --cookie 'im_sid=<有效会话 token>' \
  -d '{
    "clientMsgId": "approval-BX-20261201-08",
    "type": "card",
    "card": {
      "title": "报销审批 · ¥1,280.00",
      "text": "员工甲提交的差旅报销，等待你处理。",
      "fields": [
        { "label": "单号", "value": "BX-20261201-08" },
        { "label": "申请人", "value": "员工甲" },
        { "label": "部门", "value": "研发中心" },
        { "label": "金额", "value": "¥1,280.00" }
      ],
      "actions": [
        { "label": "同意", "kind": "approve" },
        { "label": "拒绝", "kind": "reject" }
      ]
    }
  }'
```

字段上限（超出直接 400，错误信息里会说明是哪一个）：

| 字段 | 限制 |
| --- | --- |
| `card.title` | 必填，1–200 字 |
| `card.text` | 可选，≤ 4000 字（气泡里最多显示 3 行） |
| `card.fields` | 最多 8 条；每条 `label` 1–20 字、`value` ≤ 200 字 |
| `card.actions` | 最多 3 个；每个 `label` 与 `kind` 都不能为空 |

注意事项：

- `clientMsgId` 是幂等键：同一会话重复提交同一个值只会落一条消息，重试可以直接复用。
- `actions` 本期**只渲染、不执行**：按钮显示为禁用态（`title="下一阶段支持"`），
  `kind` 先存下来，等下一阶段接入回调再解释。
- `title` 固定为 `聊天记录` 的卡片被当作合并转发的快照（最多 20 条，点击整卡展开），
  业务系统不要用这个标题发普通卡片。
- 卡片不带附件：`type=card` 时忽略 `attachmentId`；需要图表请把图片地址写进 `text`。

## 对接智能体平台

IM 本身**不实现智能体、不调用模型**。机器人只做两件事：把会话里的 @ 事件投递出去、接收回复。
模型、提示词、工具调用全部由独立的智能体平台负责，通过 `Bot.webhookUrl` 对接。

### 1. Bot 的模式

| mode | 行为 |
| --- | --- |
| `external`（默认） | 用户 @ 机器人（单聊时对方是机器人）后，把 `mention` 事件 POST 到 `webhookUrl` |
| `builtin` | 已下线。历史数据仍可读，但不再产生任何回复 |

一个 Bot 仍然是 `User(type='bot')`，可以正常被拉进群、被 @、显示消息气泡。
卡片动作、入站接口、App Key 鉴权都不变。

### 2. 配置白名单

服务端用 `BOT_WEBHOOK_ALLOWED_HOSTS` 限制机器人能请求的地址（逗号分隔的 `host:port`，
按 `URL.host` 精确匹配，不支持通配）：

```bash
# 只允许智能体平台这一个地址
BOT_WEBHOOK_ALLOWED_HOSTS=agent.example.com:443
```

- **为空 = 外部机器人功能关闭**：创建 `mode=external` 的机器人返回 400，已有机器人也不会投递；
- 不在白名单内的 `webhookUrl` 在创建时直接 400，运行期即使数据被改也不会发出请求（防 SSRF）；
- 生产环境请用 HTTPS，并在网络层再限制一次出口。

### 3. 创建机器人

```bash
curl -sS -X POST 'http://127.0.0.1:8095/api/admin/bots' \
  -H 'content-type: application/json' \
  -b 'im_sid=<管理员会话 cookie>' \
  -d '{
    "name": "小智",
    "webhookUrl": "https://agent.example.com/hooks/im/mention",
    "webhookSecret": "和智能体平台约定的一把密钥"
  }'
```

- `webhookUrl` 必须是 `http(s)://`，≤ 500 字；`webhookSecret` 可选，配置后请求会带签名；
- 不传 `appId` 时会自动创建一个同名 App，响应里的 `appKey` **只返回这一次**，
  请立刻配置到智能体平台；也可以先创建 App，再用 `appId` 绑定已有应用；
- 响应里的 `app` 只含 `id` / `name` / `keyPrefix`，**永远不返回明文 key 或 keyHash**。

机器人的 `userId`（创建响应里的 `bot.userId`）就是回复时的 `senderBotId`。

### 4. 智能体平台需要实现什么

1. 提供一个 HTTP 接口接收 `mention` 事件（就是创建机器人时填的 `webhookUrl`）；
   收到后返回 **2xx** 即视为成功，IM 不关心响应体；
2. 可选：用 `webhookSecret` 验证 `X-IM-Signature`（见下）；
3. 用**自己的 App Key** 调 `POST /api/inbound/messages` 回复，请求体模板在事件的
   `reply.body` 里，把 `text` 换成回答内容即可；
4. 回复失败可以自行重试；同一条消息的重复事件带有相同的 `Idempotency-Key`。

回复示例（`<App Key>` 是第 3 步拿到的 `im_...`）：

```bash
curl -sS -X POST 'https://ai.xzrobot.com/api/inbound/messages' \
  -H 'content-type: application/json' \
  -H 'authorization: Bearer <App Key>' \
  -d '{
    "target": { "conversationId": "<payload.conversation.id>" },
    "senderBotId": "<payload.reply.senderBotId>",
    "type": "text",
    "text": "这是智能体生成的回答"
  }'
```

### 5. `mention` 事件长什么样

```json
{
  "type": "mention",
  "botId": "机器人记录 id",
  "botName": "小智",
  "appId": "回复所用 App 的 id",
  "keyPrefix": "im_Xy7pQ2mN",
  "conversation": {
    "id": "会话 id",
    "type": "group",
    "name": "AI 体验群"
  },
  "requester": {
    "userId": "发消息的人",
    "name": "张三",
    "ssoSub": "202202100024"
  },
  "message": {
    "id": "消息 id",
    "seq": 128,
    "text": "@小智 总结一下今天的讨论",
    "createdAt": "2026-12-02T05:26:40.000Z",
    "mentions": ["机器人 userId"]
  },
  "context": [
    {
      "senderName": "张三",
      "text": "第一条",
      "createdAt": "2026-12-02T05:25:10.000Z"
    },
    {
      "senderName": "张三",
      "text": "@小智 总结一下今天的讨论",
      "createdAt": "2026-12-02T05:26:40.000Z"
    }
  ],
  "reply": {
    "endpoint": "https://ai.xzrobot.com/api/inbound/messages",
    "method": "POST",
    "senderBotId": "机器人 userId",
    "body": {
      "target": { "conversationId": "会话 id" },
      "senderBotId": "机器人 userId",
      "type": "text",
      "text": "<回答内容>"
    }
  }
}
```

`reply.endpoint` 由服务端配置的 `PUBLIC_ORIGIN` + `/api/inbound/messages` 生成；
未配置 `PUBLIC_ORIGIN` 时回落到 `http://127.0.0.1:<PORT>`。智能体平台必须能访问这个地址。

请求头：

| 头 | 说明 |
| --- | --- |
| `Content-Type` | 固定 `application/json` |
| `X-IM-Event` | 固定 `mention` |
| `X-IM-Timestamp` | 秒级 Unix 时间戳 |
| `X-IM-Signature` | 配置了 `webhookSecret` 时才有：`sha256=<hex>` |
| `Idempotency-Key` | `<messageId>:<botId>`，同一事件重复投递时不变 |

超时 10 秒，最多 4 个投递并发。失败只记服务端 `warn` 日志，**不会给用户发错误消息**。

### 6. 验签

签名内容是 `timestamp + "." + 原始请求体`，算法 HMAC-SHA256，密钥是创建机器人时的
`webhookSecret`。比较时请用定长比较，并拒绝时间戳偏差过大（例如 ±5 分钟）的请求。

Node.js：

```js
import { createHmac, timingSafeEqual } from 'node:crypto'

function verify(rawBody, timestamp, signature, secret) {
  const expected = createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex')
  const got = (signature || '').replace(/^sha256=/, '')
  if (got.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(got, 'hex'), Buffer.from(expected, 'hex'))
}
```

Python：

```python
import hashlib, hmac

def verify(raw_body: bytes, timestamp: str, signature: str, secret: str) -> bool:
    expected = hmac.new(
        secret.encode(), timestamp.encode() + b"." + raw_body, hashlib.sha256
    ).hexdigest()
    got = signature.removeprefix("sha256=")
    return hmac.compare_digest(got, expected)
```

注意：签名用的是**原始字节**，不要先解析 JSON 再重新序列化。

### 7. 上下文里有什么、没有什么

- 只有**本会话最近 30 条**（按时间升序，含触发消息）；超过 12000 字符时从最旧开始丢弃；
- **不含**别的会话、别的群、用户资料等任何跨会话内容；
- 图片 / 语音写成 `[图片]` / `[语音]`；文件写成 `[文件] 文件名`（**只有文件名，没有下载地址**）；
- 卡片只给 `title`，不给卡片正文与动作；
- 已撤回的消息不进入上下文。

### 8. 安全提示

- 白名单是 SSRF 的唯一防线，不要填成任意地址或使用通配；
- 生产必须用 HTTPS；`webhookSecret` 建议必填并定期轮换；
- App Key 只在创建 / 轮换时返回一次，泄露后立即在 `/api/admin/apps/:id` 轮换；
- 智能体平台只应信任验签通过的请求，并自行做幂等与限流。

## 接入业务流程（App Key + 入站卡片）

业务系统（OA / ERP / 监控）**不需要用户登录**，用一把应用密钥（App Key）就能以机器人身份
往会话里推文本或卡片；用户在卡片上点按钮时，服务端按既有 HMAC 约定回调业务系统。

### 1. 创建应用并拿到 key

用管理员账号（已登录，持有 `im_sid` cookie）创建应用：

```bash
curl -sS -X POST 'http://127.0.0.1:8095/api/admin/apps' \
  -H 'content-type: application/json' \
  -b 'im_sid=<管理员会话 cookie>' \
  -d '{"name":"OA 系统"}'
```

响应（`key` **只在这里返回一次**，请立刻存进业务系统的密钥管理）：

```json
{
  "app": {
    "id": "8f0c...",
    "name": "OA 系统",
    "keyPrefix": "im_Xy7pQ2mN",
    "enabled": true,
    "createdBy": "3a1b...",
    "createdAt": "2026-12-02T05:26:40.000Z",
    "lastUsedAt": null
  },
  "key": "im_Xy7pQ2mN................................................"
}
```

- `GET /api/admin/apps` 只返回列表（含 `keyPrefix`），**永远不含 key / keyHash**；
- `PATCH /api/admin/apps/:id` 可改名、启停；`{"rotateKey": true}` 轮换，
  旧 key **立即失效**，响应里带新的 `key`；
- `DELETE /api/admin/apps/:id` 是软删（`enabled=false`），历史审计仍可追溯。

### 2. 准备一个推送机器人

`senderBotId` 是机器人的 `userId`（管理接口创建机器人时返回的 `bot.userId`；为兼容也接受 `Bot.id`）。
机器人必须 **enabled**，并且**已经是目标会话成员**——这是权限边界，业务系统不能往机器人不在的会话里推消息。

```bash
curl -sS -X POST 'http://127.0.0.1:8095/api/admin/bots' \
  -H 'content-type: application/json' \
  -b 'im_sid=<管理员会话 cookie>' \
  -d '{"name":"OA 通知","systemPrompt":"仅用于业务推送"}'
```

### 3. 推一条文本或自定义卡片

```bash
curl -sS -X POST 'http://127.0.0.1:8095/api/inbound/messages' \
  -H 'content-type: application/json' \
  -H 'Authorization: Bearer im_Xy7pQ2mN...' \
  -d '{
    "target": { "conversationId": "<会话 id>" },
    "senderBotId": "<bot.userId>",
    "type": "text",
    "text": "今天 18:00 发布，请提前提交代码"
  }'
```

响应：

```json
{ "messageIds": ["1c2d..."] }
```

- `target` 二选一：`{"conversationId":"..."}` 直接发到该会话；
  `{"userIds":["u1","u2"]}` 对每个人**取或建单聊**后逐个发送（同一用户重复调用复用同一个单聊）。
- `type: "card"` 时改为传 `card` 对象（结构与用户端发卡片一致，`validateCard` 全量校验）；
  卡片上的 `source` 由服务端自动填成应用名，前端在右上角显示 `from <appName>`。
- 每次调用都会刷新应用的 `lastUsedAt`，并写一条 `inbound.message` 审计（只记 appId / conversationId / messageId，**不记正文**）。
- 限流：每个 App **每分钟 120 条**，超限返回 `429` 与 `Retry-After`。

### 4. 用内置模板推卡片

业务系统只传业务字段，卡片结构由服务端拼装；产物仍会过一遍统一卡片校验（≤8 字段、≤3 动作、字段长度限制）。

#### 4.1 日报 `daily_report`

```bash
curl -sS -X POST 'http://127.0.0.1:8095/api/inbound/cards' \
  -H 'content-type: application/json' \
  -H 'Authorization: Bearer im_Xy7pQ2mN...' \
  -d '{
    "target": { "userIds": ["<userId>"] },
    "senderBotId": "<bot.userId>",
    "template": "daily_report",
    "data": {
      "author": "张三",
      "date": "2026-12-02",
      "summary": "完成流程入口接入",
      "items": ["打通 App Key 鉴权", "补齐模板与测试"],
      "link": "https://oa.example.com/reports/2026-12-02"
    }
  }'
```

响应 `{"messageIds":["..."]}`；卡片为：
标题 `日报 · 2026-12-02`，字段 `作者 / 摘要 / 条目`（条目自动编号），
有 `link` 时带一个 `查看详情` 的 url 动作。

#### 4.2 审批 `approval`

```bash
curl -sS -X POST 'http://127.0.0.1:8095/api/inbound/cards' \
  -H 'content-type: application/json' \
  -H 'Authorization: Bearer im_Xy7pQ2mN...' \
  -d '{
    "target": { "conversationId": "<审批群 id>" },
    "senderBotId": "<bot.userId>",
    "template": "approval",
    "data": {
      "title": "报销审批 · ¥1,280.00",
      "applicant": "张三",
      "reason": "出差差旅",
      "amount": "¥1,280.00",
      "callbackUrl": "https://oa.example.com/im/approval",
      "approvePayload": { "ticketId": "BX-20261202-01", "decision": "approve" },
      "rejectPayload": { "ticketId": "BX-20261202-01", "decision": "reject" }
    }
  }'
```

- 两个动作：`同意` / `拒绝`，都是 `kind=callback`，点击时 payload 原样透传给业务系统；
- `callbackUrl` **必须命中 `CARD_CALLBACK_ALLOWED_HOSTS` 白名单**（host:port 精确匹配），
  否则入站时直接 `400`，不会等到用户点击才失败。

#### 4.3 告警 `alert`

```bash
curl -sS -X POST 'http://127.0.0.1:8095/api/inbound/cards' \
  -H 'content-type: application/json' \
  -H 'Authorization: Bearer im_Xy7pQ2mN...' \
  -d '{
    "target": { "conversationId": "<运维群 id>" },
    "senderBotId": "<bot.userId>",
    "template": "alert",
    "data": {
      "level": "critical",
      "title": "数据库连接数过高",
      "detail": "当前使用率 92%，请立即处理",
      "link": "https://monitor.example.com/alerts/1"
    }
  }'
```

`level` 映射成标题前缀：`info → [提示]`、`warning → [警告]`、`critical → [严重]`；
正文为 `detail`，有 `link` 时带一个 `查看` 的 url 动作。

### 5. 回调验签

用户点击 `kind=callback` 的动作时，服务端向卡片的 `callbackUrl` 发 `POST`：

| Header | 含义 |
| --- | --- |
| `x-im-timestamp` | 秒级时间戳 |
| `x-im-signature` | `sha256=<hex>`，即 HMAC-SHA256(secret, `${timestamp}.${body}`) |
| `idempotency-key` | `<messageId>:<actionId>:<userId>`，重复点击可直接幂等 |

`secret` 是服务端的 `CARD_CALLBACK_SECRET`（与 App Key 是两把不同的密钥）。业务系统验签：

```js
// Node.js 示例：body 必须是收到的原始字符串，不能重新序列化
const expected = createHmac('sha256', CARD_CALLBACK_SECRET)
  .update(`${timestamp}.${rawBody}`)
  .digest('hex')
const received = signature.replace(/^sha256=/, '')
if (received.length !== expected.length ||
    !timingSafeEqual(Buffer.from(received, 'hex'), Buffer.from(expected, 'hex'))) {
  return res.status(401).end()
}
```

body 字段：`messageId / actionId / actionLabel / conversationId / userId / ssoSub / userName / payload / clickedAt`。
同一用户 30 秒内重复点同一个按钮不会重复回调（服务端去重）。

### 6. 安全提示

- **App Key 等于「能以机器人身份往机器人所在的会话里发消息」**：把它当密码管理，
  不要写进前端、日志、代码仓库或错误提示；
- 怀疑泄漏时立刻 `PATCH /api/admin/apps/:id {"rotateKey": true}` 轮换，旧 key 当场失效；
  不再使用时 `DELETE` 软删；
- 服务端只存 `sha256(key)`，**无法找回明文**；列表里的 `keyPrefix` 只用于辨认，不是凭证；
- 审计与日志里不会出现 key / keyHash / 消息正文，排障时请用 `keyPrefix` 与 `appId` 定位。
