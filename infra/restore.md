# 备份恢复手册（IM）

对应脚本：`infra/backup.sh`。备份产物：

```text
/home/xzrobot/backups/im/<日期>/
  im.dump                        pg_dump -Fc 自定义格式全库备份
  minio/im-attachments.tar.gz    MinIO 附件桶（容器内 /data/im-attachments）的 tar.gz
  manifest.txt                   备份时间、数据主机、大小、TOC/条目数
```

恢复的总原则：**数据库与附件必须是同一时间点的两份**。只恢复其中一份会出现
「消息里的附件 404」或「MinIO 里全是没人引用的孤儿对象」，两种都很难事后对账。

> 2026-12-02 实测环境：PostgreSQL 14.2（容器 `postgres`），MinIO
> `RELEASE.2023-11-20T22-40-07Z`（容器 `minio`），两者都在 `192.168.31.8`；
> IM 应用在 `192.168.31.45`。**宿主机没有 pg_dump / psql / mc**，所有数据库与
> MinIO 操作都在容器里执行，经 `ssh xzrobot@192.168.31.8` 转发。

---

## 0. 前置检查（不要跳过）

1. 确认要恢复哪一天的备份，先读 `manifest.txt`：

   ```bash
   cat /home/xzrobot/backups/im/2026-12-02/manifest.txt
   ```

   记下 `db_name`、`minio_bucket`、`dump_toc_lines`、`minio_tar_entries`。
   部署目录不是 git 仓库时 `git_commit` 会是 `unknown`，以备份日期和镜像 tag 为准。

2. 确认能免密登录数据主机、容器在跑：

   ```bash
   ssh -T -o BatchMode=yes xzrobot@192.168.31.8 'docker ps --format "{{.Names}}"'
   # 输出里必须有 postgres 和 minio
   ```

3. 确认磁盘够用（解压后的库 + tar 包 + 现有备份）：

   ```bash
   df -h /home/xzrobot
   ```

4. **先给“当前”状态做一份紧急备份**（恢复是破坏性操作，出错要能回去）：

   ```bash
   IM_DATA_HOST=xzrobot@192.168.31.8 /home/xzrobot/apps/im/infra/backup.sh
   ```

---

## 1. 停应用（数据库和 MinIO 恢复前都要做）

恢复期间必须停止写入，否则会出现「恢复了一半、应用又写进新数据」的混合状态。

```bash
cd /home/xzrobot/apps/im/infra
docker compose --env-file ../.env.prod stop
docker compose --env-file ../.env.prod ps      # 确认 im 服务已 Exited
```

---

## 2. 恢复数据库（建临时库 → pg_restore → 核对行数 → 切流）

### 2.1 建临时库

在数据主机上执行。临时库的 owner 直接给 `im_app`，恢复后应用角色不需要再补权限：

```bash
ssh -T xzrobot@192.168.31.8 "docker exec postgres psql -U postgres -d postgres \
  -v ON_ERROR_STOP=1 \
  -c 'DROP DATABASE IF EXISTS im_restore_new;' \
  -c 'CREATE DATABASE im_restore_new OWNER im_app;'"
```

### 2.2 把 dump 灌进临时库

`pg_restore` 在 `postgres` 容器里执行，dump 文件仍在备份机（`.45`）上，用 ssh 的
stdin 直接转发，不需要先 scp 到数据主机：

```bash
BACKUP_DIR=/home/xzrobot/backups/im/2026-12-02

ssh -T xzrobot@192.168.31.8 \
  "docker exec -i postgres pg_restore -U im_app -d im_restore_new \
     --no-owner --no-privileges --exit-on-error" \
  < "$BACKUP_DIR/im.dump"
```

说明：

- `docker exec` 走容器内 Unix socket，默认 `pg_hba` 是 `trust`，所以这里不用在宿主机
  暴露密码；若你的实例改成了 `scram-sha-256`，在 `docker exec` 前加
  `-e PGPASSWORD=...`（与 `backup.sh` 的做法一致）。
- `--no-owner --no-privileges` 让对象归属“执行恢复的角色”（这里是 `im_app`），
  避免备份里的 owner 与目标实例角色不一致时整批报错。
- **任何 `ERROR` 都要停下来查**；`--exit-on-error` 会让 pg_restore 以非 0 退出。

### 2.3 核对六张核心表的行数

```bash
for t in User Conversation Message Attachment Session AuditLog; do
  printf '%-14s ' "$t"
  ssh -T xzrobot@192.168.31.8 \
    "docker exec postgres psql -U im_app -d im_restore_new -tAc 'select count(*) from \"$t\";'"
done
```

行数应与生产库同一时刻一致（允许恢复期间应用已停写，数值应完全相等）。量级明显不对
或某张表报 `does not exist`，说明备份不完整，不要切流。

### 2.4 切流（把 `im` 换成新库）

应用停写后，把旧库改名留作回退，再把临时库改成 `im`：

```bash
# 1) 确认没有残留连接（应用已 stop；有其它连接时先 pg_terminate_backend）
ssh -T xzrobot@192.168.31.8 "docker exec postgres psql -U postgres -d postgres \
  -c \"select pid, usename, datname from pg_stat_activity where datname='im';\""

# 2) 旧库改名（保留，不删）
ssh -T xzrobot@192.168.31.8 "docker exec postgres psql -U postgres -d postgres \
  -c 'ALTER DATABASE im RENAME TO im_broken_20261202;'"

# 3) 新库改名成 im
ssh -T xzrobot@192.168.31.8 "docker exec postgres psql -U postgres -d postgres \
  -c 'ALTER DATABASE im_restore_new RENAME TO im;'"
```

> 也可以不改库名，直接把 `.env.prod` 的 `DATABASE_URL` 指向 `im_restore_new` 再启动；
> 但当前 compose 与文档都以库名 `im` 为准，改名更不容易漏配。

### 2.5 迁移版本对齐（仅在结构与代码不一致时）

```bash
cd /home/xzrobot/apps/im
DATABASE_URL='postgresql://im_app:<pw>@192.168.31.8:5432/im?schema=public' \
  pnpm --filter @im/server exec prisma migrate deploy
```

`migrate deploy` 只补缺失迁移，不会删数据。若备份日期与当前代码差距较大，优先把代码
切到同一提交再启动，避免结构不匹配。

---

## 3. 恢复 MinIO 附件

方向与备份相反：把 `minio/im-attachments.tar.gz` 解回容器内 `/data`。**先停应用**
（第 1 步已经做了），更稳妥的做法是连 `minio` 容器一起停，解压后再启动，避免对象
存储进程在解压过程中读到半截文件：

```bash
BACKUP_DIR=/home/xzrobot/backups/im/2026-12-02

# 1) 停 minio（可选但推荐）
ssh -T xzrobot@192.168.31.8 'docker stop minio'

# 2) 解压到 /data。生产镜像是 minio/minio:RELEASE.2023-11-20，里面没有 tar，
#    所以复用本地 postgres 镜像里的 tar，通过 --volumes-from 挂载 minio 的 /data。
#    如果 minio 镜像自带 tar，可直接用：
#      docker exec -i minio tar -xzf - -C /data
PG_IMG=$(ssh -T xzrobot@192.168.31.8 "docker inspect -f '{{.Image}}' postgres")
ssh -T xzrobot@192.168.31.8 \
  "docker run --rm -i --volumes-from minio --entrypoint tar $PG_IMG -xzf - -C /data" \
  < "$BACKUP_DIR/minio/im-attachments.tar.gz"

# 3) 启动 minio
ssh -T xzrobot@192.168.31.8 'docker start minio'
```

tar 包内路径是 `im-attachments/...`，`-C /data` 会还原成 `/data/im-attachments/...`，
与备份前一致。

> 这是“覆盖式”恢复：同名对象以 tar 包为准，但**备份之后新增、而 tar 包里没有的对象
> 不会被删除**。要严格回到备份时点，先（在 minio 停止后）把
> `/home/jmq/docker/minio/data/im-attachments` 改名留档，再解压。

核对条目数（应与 `manifest.txt` 的 `minio_tar_entries` 一致）：

```bash
PG_IMG=$(ssh -T xzrobot@192.168.31.8 "docker inspect -f '{{.Image}}' postgres")
ssh -T xzrobot@192.168.31.8 \
  "docker run --rm -i --volumes-from minio --entrypoint tar $PG_IMG -tzf -" \
  < "$BACKUP_DIR/minio/im-attachments.tar.gz" | wc -l
```

---

## 4. 启动应用

```bash
cd /home/xzrobot/apps/im/infra
docker compose --env-file ../.env.prod up -d
docker compose --env-file ../.env.prod logs --tail=100 im    # 启动期不能有 ERROR
```

---

## 5. 验证（逐条做完再宣布恢复完成）

```bash
# 1) 进程活着
curl -i http://192.168.31.45:8095/healthz            # 200 {"status":"ok"}
# 2) 前端产物在
curl -i http://192.168.31.45:8095/                    # 200 text/html
# 3) 鉴权链路正常（未登录必须 401，不能是 200/HTML）
curl -i http://192.168.31.45:8095/api/auth/me         # 401 {"error":"未登录"}
```

浏览器里逐项确认：

1. SSO 登录成功，右上角显示自己的姓名与部门；
2. 会话列表能打开，**最后一条消息摘要**与备份时间点一致；
3. 打开任一历史会话能翻到更早的消息（分页正常）；
4. **下载一条备份时间点之前的附件**（这是数据库与对象存储是否配套的关键验证）；
5. 发一条新消息，能落库；另一个账号能实时收到（Redis 正常）；
6. 管理端 `GET /api/admin/audit?limit=5` 能返回恢复前的审计记录。

任何一项不通过，先看日志再决定是回滚（把 `im_broken_<日期>` 改回 `im`）还是修补。

---

## 6. 恢复演练（每季度一次，不演练等于没有备份）

演练**绝不能在生产库/生产桶上做**：恢复步骤会覆盖同名对象。演练用独立库
`im_restore_test`，结束后立即删除。

### 6.1 演练步骤

```bash
BACKUP_DIR=/home/xzrobot/backups/im/2026-12-02

# 1) 建演练库（owner=im_app，和真实恢复一致）
ssh -T xzrobot@192.168.31.8 "docker exec postgres psql -U postgres -d postgres \
  -v ON_ERROR_STOP=1 \
  -c 'DROP DATABASE IF EXISTS im_restore_test;' \
  -c 'CREATE DATABASE im_restore_test OWNER im_app;'"

# 2) 恢复（记录开始/结束时间，RTO = 结束 - 开始）
ssh -T xzrobot@192.168.31.8 \
  "docker exec -i postgres pg_restore -U im_app -d im_restore_test \
     --no-owner --no-privileges --exit-on-error" \
  < "$BACKUP_DIR/im.dump"

# 3) 六表行数对照
for t in User Conversation Message Attachment Session AuditLog; do
  printf '%-14s ' "$t"
  ssh -T xzrobot@192.168.31.8 \
    "docker exec postgres psql -U im_app -d im_restore_test -tAc 'select count(*) from \"$t\";'"
done

# 4) 删除演练库（务必执行，否则占空间且可能被误用）
ssh -T xzrobot@192.168.31.8 "docker exec postgres psql -U postgres -d postgres \
  -c 'DROP DATABASE im_restore_test;'"
```

### 6.2 实测证据格式（2026-12-02 真跑）

`backup.sh` 产出的 `im.dump` 恢复到 `im_restore_test` 后，与生产库 `im` 对照：

```text
User           prod=316    restored=316    OK
Conversation   prod=3      restored=3      OK
Message        prod=11     restored=11     OK
Attachment     prod=2      restored=2      OK
Session        prod=3      restored=3      OK
AuditLog       prod=6      restored=6      OK
```

同一次演练的关键数字：

```text
im.dump                     40,343 字节（40K），pg_restore -l 目录 78 行
im-attachments.tar.gz       1,034,291 字节（1012K），tar -tzf 条目 27 个
pg_restore --exit-on-error  退出码 0
临时库                      im_restore_test 已 DROP
```

### 6.3 演练记录

| 日期 | 备份日期 | 库恢复 | 附件校验 | 六表行数 | RTO | 结论/问题 |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-12-02 | 2026-12-02 | `pg_restore` 到 `im_restore_test`，退出码 0 | tar 27 条目（未做真实解压覆盖生产桶） | User 316 / Conversation 3 / Message 11 / Attachment 2 / Session 3 / AuditLog 6，全部一致 | 约 1 分钟（数据量 40K + 1MB） | 通过；演练后已删除临时库 |

**重要说明：改造前的 `backup.sh` 从未真正运行过。** 它依赖宿主机的 `pg_dump` 和 `mc`，
而部署机两者都没装，按原脚本第一天就会失败；2026-12-02 的演练是改造后脚本的
**第一次真跑**（`docker exec` + ssh 到数据主机）。因此“曾备份成功”在 2026-12-02
之前不成立，不能把更早的日期当作可恢复备份。

### 6.4 演练后的清理

```bash
ssh -T xzrobot@192.168.31.8 "docker exec postgres psql -U postgres -d postgres \
  -c 'DROP DATABASE IF EXISTS im_restore_test;'"
# 演练若解压到独立目录/桶，一并删除；不要动生产 /data/im-attachments
```

---

## 7. 已知限制

1. **备份是逻辑备份**（`pg_dump -Fc`），不是 WAL 归档：RPO 约等于「上一次备份到故障
   发生」的时长，最坏丢一天（cron 每日 03:00 跑）。RPO 要求更短时需要上
   `pgBackRest`/WAL 归档，属于下一阶段。
2. **备份与生产不在同一台机器，但仍在同一内网**：`.45` 整机损坏时备份还在；`.8`
   整机损坏时数据库、MinIO 和备份源一起没了。异地副本需要运维另配，脚本不负责。
3. `tar` 包是**覆盖式**恢复：备份后新增、包内不存在的对象不会被删除；要严格回滚到
   备份时点，先停 MinIO 并把 `/data/im-attachments` 改名留档。
4. 脚本不安装 cron、不改系统配置：调度与告警由运维在部署机上配置
   （见 `infra/README.md`）。
