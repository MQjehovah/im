# @im/desktop —— IM 桌面客户端

现有 IM 的 Electron 外壳，**不重写前端**，直接加载 web 构建。生产加载
`https://ai.xzrobot.com/im/`（HTTPS + `/im/` 子路径），开发加载 Vite dev server。

## 能力

- 托盘常驻：关闭窗口只是隐藏，进程不退出
- 托盘菜单：`显示主窗口` / `未读：N` / `开机自启`（勾选开关）/ `在浏览器中打开登录页（排查）` / `退出`
- 任务栏未读：托盘 tooltip + 窗口标题 `(N) IM`
- 原生通知：点击通知唤起窗口并跳到对应会话
- 单实例：第二次启动只唤起已有窗口
- 全局快捷键 `Ctrl+Shift+M` 唤起窗口（注册失败只 warn）
- 开机自启：首次启动即写入 `openAtLogin: true`，可在托盘菜单关闭
- 浏览器登录：系统浏览器 + `127.0.0.1:8095` 回环回调 + PKCE，主进程换 `im_sid` 会话
- 外链（非本站 http/https、`mailto:`）一律交给系统浏览器，应用内不开新窗口
- 安全基线：`nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`，
  渲染进程只能看到 preload 白名单里的 `window.imDesktop`

## 服务器地址与子路径

默认地址写死在 `src/main.ts` 的 `DEFAULT_URL`：

```
https://ai.xzrobot.com/im/
```

生产由 nginx 挂在 `/im/` 下，并把 `/im` 前缀剥掉再转发（服务端仍只认 `/api/*`、`/ws`）。
因此桌面端**发给浏览器的地址必须自己带 `/im`**：

- 页面加载：`loadURL('https://ai.xzrobot.com/im/')`
- 接口地址：`apiUrl('api/auth/desktop-exchange')`
  → `https://ai.xzrobot.com/im/api/auth/desktop-exchange`

`apiUrl` 是字符串拼接，**不要**改成 `new URL('/api/...', APP_URL)`：绝对路径会丢掉
base 里的 `/im`，变成 `https://ai.xzrobot.com/api/...`，直接打到别的服务上。
base 由 `normalizeAppUrl` 规整，保证结尾一定有 `/`。

登录相关：

- 授权页跳转：`shell.openExternal(apiUrl('api/auth/login'))`（仅托盘里的排查入口；
  桌面端主流程是下面的 loopback 直连 SSO，不经过这个页面）
- loopback 回调固定为 `http://127.0.0.1:8095/api/auth/oidc/callback`，**与本应用 base 无关**：
  它是 SSO 端登记的回调地址，不能跟着 base 走
- WebSocket 由 web 端自己按页面同源计算（`withBase` / `wsUrl`），页面在
  `https://ai.xzrobot.com/im/` 时自动得到 `wss://ai.xzrobot.com/im/ws`，桌面端不拼 WS 地址

## 为什么必须是 HTTPS

服务端下发的 `im_sid` 会话 Cookie 带 **`Secure`**（生产 `COOKIE_SECURE=true`）。
在 `http://` 地址下，Chromium（Electron 内核）会**静默丢弃** Secure Cookie：
页面看起来登录成功，实际上没有会话，随后跳回登录页或白屏。

所以：

- 生产地址必须是 `https://ai.xzrobot.com/im/`，不要退回 `http://192.168.31.45:8095`
- 桌面端登录成功后会自检 `session.defaultSession.cookies.get({ name: 'im_sid' })`；
  取不到时弹窗明确提示
  「登录未生效：请确认使用 HTTPS 地址（当前 <base>）」，
  不再让人对着白屏猜
- 启动时若 base 是 `http:`，主进程会先打一条 warn（服务端 Cookie 若带 Secure 将无法保存）

本地开发例外：Vite dev server 与本地服务端都不带 Secure，`http://127.0.0.1:...` 正常工作。

## 开发

需要先有 web 页面可加载。两种方式任选：

```powershell
# 1) 起 Vite dev server，再让 Electron 指过去
#    本地 dev server 不带 /im 前缀，base 结尾斜杠可带可不带（会自动补）
pnpm --filter @im/web dev
$env:IM_DESKTOP_URL = 'http://127.0.0.1:5174/'
pnpm desktop:dev
```

```powershell
# 2) 直接用生产服务器（IM_DESKTOP_URL 不设，走默认值）
pnpm desktop:dev
```

端口以 dev server 实际输出为准（仓库里 `vite.config.ts` 默认 5173，示例用 5174）。

`pnpm desktop:dev` = `pnpm --filter @im/desktop dev` = 先 `tsc` 编译主进程，再 `electron .`。

**开发模式下会关闭托盘、开机自启**（`NODE_ENV !== 'production'` 且未打包），
避免往开发机注册表/启动项里写东西；此时关闭窗口会直接退出应用。
单实例保持开启：重复启动只唤起已有窗口。全局快捷键仍会注册（占用了只 warn）。

> 注意：如果本机正在跑 `pnpm dev`（服务端占用 8095），桌面端登录会因回环端口
> 8095 被占用而失败；请先停掉本机服务端再试。生产用户电脑上的 8095 通常空闲，
> 与服务器上的 8095 不是同一个进程。

## 浏览器登录（RFC 8252 loopback）

1. 桌面端未登录时点「使用系统浏览器登录」→ 主进程起
   `127.0.0.1:8095/api/auth/oidc/callback` 回环服务，并
   `shell.openExternal(<issuer>/authorize?...)`
2. 主进程生成 `code_verifier`（只存内存）和 S256 challenge；浏览器里完成企业 SSO
   （密码管理器 / MFA / 客户端证书都在浏览器里）
3. SSO 回调到本机 8095，校验 `state` 后交付授权码 → 主进程 `POST <issuer>/token`
   换 `id_token`（公共客户端，不带 `client_secret`）
4. 主进程调 `<服务器 base>/api/auth/desktop-exchange { idToken }`；服务端用 JWKS 验签
   （iss / aud / exp / sub），复用 `users.upsertBySsoSub` + `sessions.create`，
   返回 `Set-Cookie: im_sid=...`
5. 主进程把 cookie 写进 `session.defaultSession.cookies`，再 `loadURL(base)`；写入后
   会自检 cookie 是否真的落库，失败则提示检查 HTTPS（见上一节）
6. 60 秒内没收到回调：弹窗提示检查本地 8095 端口是否被占用/被防火墙拦截，登录页
   同时显示排查提示，按钮可再次发起；**不做内嵌登录兜底**（浏览器与 Electron 的
   cookie 是两套，内嵌登录拿不到桌面会话）

**回调地址必须与 SSO 登记完全一致**：SSO 的 `im` 客户端已登记
`http://127.0.0.1:8095/api/auth/oidc/callback`，所以端口固定 8095；
改成未登记的其他端口会被 SSO 直接拒绝。

SSO issuer / client_id 默认 `https://auth.xzrobot.com` / `im`，可用
`IM_SSO_ISSUER`、`IM_SSO_CLIENT_ID` 覆盖（一般不需要）。

## 改服务器地址

主进程只认环境变量 `IM_DESKTOP_URL`，默认 `https://ai.xzrobot.com/im/`：

```powershell
$env:IM_DESKTOP_URL = 'https://im.example.com/im/'
pnpm desktop:dev
```

只接受 `http/https`，非法值会静默退回默认地址。**结尾斜杠会由 `normalizeAppUrl`
自动补齐**，但要保留子路径（例如 `/im/`），否则 API 会打到错误位置。
打包后的安装包也读同一变量；需要长期换地址时改 `src/main.ts` 的 `DEFAULT_URL` 后重新打包。

## 打包（仅本地，不发布）

```powershell
pnpm desktop:build
```

产物在 `apps/desktop/release/`：

- `IM-0.1.0-x64.exe` —— NSIS 安装包（可选安装目录，创建桌面/开始菜单快捷方式）
- `IM-0.1.0-portable.exe` —— 免安装单文件版

配置见 `electron-builder.yml`（`appId: com.xzrobot.im`）。
安装包未做代码签名，首次运行可能被 SmartScreen 拦一下。

## 图标

`build/icon.ico` 是脚本生成的占位图（256×256 紫色圆点）。需要替换正式图标时，
直接覆盖该文件即可；也可以重新生成：

```powershell
node apps/desktop/scripts/generate-icon.mjs
```

托盘图标优先读 `build/icon.ico`，读不到时退回主进程内嵌的 32×32 PNG，不会因缺图标启动失败。

## 目录

```
apps/desktop/
  src/main.ts           主进程：窗口/托盘/通知/角标/单实例/快捷键/自启/登录接线
  src/base-url.ts       base 规整 + apiUrl 拼接（纯函数，可单测）
  src/sso-flow.ts       OIDC + PKCE 纯逻辑（可单测，不 import electron）
  src/loopback.ts       127.0.0.1:8095 回环回调（state 校验、超时、端口占用）
  src/preload.ts        contextBridge 白名单 API
  test/sso-flow.test.mjs   纯逻辑 + 回环回调测试
  test/base-url.test.mjs   子路径 / 结尾斜杠 / apiUrl 拼接测试
  scripts/generate-icon.mjs  占位图标生成（无第三方依赖）
  build/icon.ico        安装包 & 窗口图标
  electron-builder.yml  Windows nsis + portable
```

前端适配层在 `apps/web/src/lib/desktop.ts`，类型声明在 `apps/web/src/types/desktop.d.ts`。
桌面端测试用 Node 内置 test runner 跑编译产物（`pnpm --filter @im/desktop test`），
不引入额外测试依赖。

## 依赖安装（重要）

桌面端**不在 pnpm workspace 里**（`pnpm-workspace.yaml` 只含 `apps/server` 与 `apps/web`）。
原因是它的 `electron` / `electron-builder` 依赖体积大，且会让服务端镜像的
`pnpm install --frozen-lockfile` 因 lockfile importer 与构建上下文不一致而失败。

所以：

```bash
# 在仓库根目录装完 server/web 之后
cd apps/desktop
pnpm install        # 单独安装桌面端依赖（首次会拉 electron，约 100MB）
pnpm dev            # 开发
pnpm build          # 打包
```

**不要在仓库根目录用 `pnpm -r` 期望它被一起装/构建**——它不在 workspace 内。
