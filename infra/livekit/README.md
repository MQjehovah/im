# LiveKit（音视频 SFU）部署说明

IM 的音视频通话/会议使用开源 LiveKit 作为 RTC 提供方（`CALLS_PROVIDER=livekit`，服务端实现见
`apps/server/src/calls/livekit.ts`）。IM 服务端只负责通话记录、信令与 token 签发，媒体流全部经 LiveKit 转发。

## 部署步骤（当前：45，内网可用）

1. 复制 `livekit.yaml.example` 为 `/home/xzrobot/apps/livekit/livekit.yaml`，用 `generate-keys` 生成密钥对填入 `keys`，确认 `rtc.node_ip` 为 45 的内网地址（`192.168.31.45`）。
2. 以 host 网络启动容器（见示例文件头部命令）。LiveKit 会监听：
   - `7880/tcp`：HTTP 信令（由 nginx `/livekit/` 反代）
   - `7881/tcp`：ICE/TCP 回退
   - `10000-10100/udp`：ICE/UDP 媒体端口段
3. nginx（45 的 `/home/xzrobot/docker/nginx/conf.d/ai-services.conf`，443 server 块）增加：

   ```nginx
   location /livekit/ {
       proxy_pass http://127.0.0.1:7880/;
       proxy_http_version 1.1;
       proxy_set_header Host              $host;
       proxy_set_header X-Real-IP         $remote_addr;
       proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
       proxy_set_header X-Forwarded-Proto $scheme;
       proxy_set_header Upgrade           $http_upgrade;
       proxy_set_header Connection        $connection_upgrade;
       proxy_buffering off;
       proxy_cache off;
       proxy_read_timeout 3600s;
       proxy_send_timeout 3600s;
       proxy_connect_timeout 10s;
   }
   ```

4. IM 服务端（31.8 `/home/xzrobot/apps/im/.env.prod` 或 `infra/docker-compose.yml` 环境变量）：

   ```env
   CALLS_PROVIDER=livekit
   LIVEKIT_URL=wss://ai.xzrobot.com/livekit
   LIVEKIT_API_URL=http://192.168.31.45:7880
   LIVEKIT_API_KEY=<与 livekit.yaml keys 一致>
   LIVEKIT_API_SECRET=<与 livekit.yaml keys 一致>
   ```

5. 验证：`curl https://ai.xzrobot.com/livekit/` 返回 `OK`；`POST https://ai.xzrobot.com/livekit/rtc/v1/validate` 返回 401（说明已到 LiveKit）；再发起一通 1 对 1 通话验证媒体。

## 外网使用（后续待办）

当前只通告内网地址且 10000-10100 UDP 尚未确认外网转发，外网客户端信令可达但媒体连不上，需要：

- 把公网 `36.154.118.170` 的 UDP `10000-10100`（建议扩到 10200 给 100 人会议留余量）1:1 转发到 45，并把 `rtc.use_external_ip` 改为 `true`（或 `node_ip` 填公网 IP）；或
- 部署 TURN over TLS（443，独立子域名如 `turn.xzrobot.com`）作为外网兜底中继，并配置 `turn` 段。

## 已知边界

- 单节点单房间：100 人以内、少发言人（全员静音 + 少数人开摄像头）场景适用；房间内约 100 个参会者占满 101 个媒体端口。
- 不支持录制、等候室、预定会议；手机端只观看屏幕共享。
