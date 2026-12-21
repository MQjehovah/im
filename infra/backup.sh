#!/usr/bin/env bash
#
# IM 每日备份：PostgreSQL 全库 + MinIO 附件桶
#
# 设计目标：**备份机上不需要安装 pg_dump / psql / mc**。
# 数据库与 MinIO 都跑在容器里，脚本一律通过 `docker exec`（必要时经由 ssh 到
# 数据主机）取数据。宿主机只要求 bash、ssh、docker 客户端。
#
# 用法：
#   # 场景 A：backup.sh 与数据库/MinIO 在同一台机器上
#   /home/xzrobot/apps/im/infra/backup.sh
#
#   # 场景 B：IM 应用在 .45，数据库/MinIO 在 .8（需先配置 xzrobot@.8 免密 ssh）
#   IM_DATA_HOST=xzrobot@192.168.31.8 /home/xzrobot/apps/im/infra/backup.sh
#
# 输出目录（可用 IM_BACKUP_DIR 覆盖）：
#   /home/xzrobot/backups/im/<日期>/
#     im.dump                        pg_dump -Fc 自定义格式全库备份
#     minio/im-attachments.tar.gz    /data/im-attachments 的 gzip tar 包
#     manifest.txt                   本次备份的元信息（时间、大小、目录条目数）
#
# 环境变量：
#   IM_DATA_HOST              数据主机，空 = 本机；非空如 xzrobot@192.168.31.8
#   IM_ENV_FILE               默认 /home/xzrobot/apps/im/.env.prod
#   IM_BACKUP_DIR             默认 /home/xzrobot/backups/im
#   IM_BACKUP_RETENTION_DAYS  默认 14
#   IM_DB_CONTAINER           默认 postgres
#   IM_MINIO_CONTAINER        默认 minio
#   IM_DB_NAME / IM_DB_USER   默认 im / im_app（也可从 DATABASE_URL 解析）
#   IM_MINIO_BUCKET           默认 im-attachments（容器内 /data 下的目录名）
#
# 机密处理：
#   DATABASE_URL 从 IM_ENV_FILE 读取，密码不写进脚本、不写进日志、不写进 manifest。
#   但 `docker exec -e PGPASSWORD=...` 会把密码放进：
#     - 备份机上 ssh 的命令行参数（同机普通用户的 `ps` 可见）；
#     - 数据主机上 docker 进程参数（拥有 docker/root 权限的人 `ps` 可见）。
#   这是本脚本明确接受的取舍。更严格的做法是在数据主机生成临时 env 文件
#   （umask 077）后 `docker exec --env-file`，并在命令结束后立即删除；本脚本选择
#   可读性更好的 -e，并在此说明风险。
#
set -euo pipefail

ENV_FILE="${IM_ENV_FILE:-/home/xzrobot/apps/im/.env.prod}"
BACKUP_BASE="${IM_BACKUP_DIR:-/home/xzrobot/backups/im}"
RETENTION_DAYS="${IM_BACKUP_RETENTION_DAYS:-14}"
REPO_DIR="${IM_REPO_DIR:-/home/xzrobot/apps/im}"
DATA_HOST="${IM_DATA_HOST:-}"
DB_CONTAINER="${IM_DB_CONTAINER:-postgres}"
MINIO_CONTAINER="${IM_MINIO_CONTAINER:-minio}"
DB_NAME="${IM_DB_NAME:-im}"
DB_USER="${IM_DB_USER:-im_app}"
MINIO_BUCKET="${IM_MINIO_BUCKET:-im-attachments}"
MINIO_DATA_DIR="${IM_MINIO_DATA_DIR:-/data}"

# 备份里有全量聊天数据：默认只有属主可读写
umask 077

log() {
  printf '[%s] %s\n' "$(date '+%F %T')" "$*"
}

fail() {
  printf '[%s] 备份失败：%s\n' "$(date '+%F %T')" "$*" >&2
  exit 1
}

# 安全地把一个值变成可放进 shell 命令行的单引号/转义形式
shq() {
  printf '%q' "$1"
}

# 在数据主机上执行一条命令；DATA_HOST 为空时就是本机。
# 注意：调用方用重定向把二进制输出接到本地文件时，ssh 会原样转发 stdin/stdout，
# 因此 `remote_exec 'docker exec -i ... pg_dump' > im.dump` 不需要落地到远端磁盘。
remote_exec() {
  local cmd="$1"
  if [ -n "$DATA_HOST" ]; then
    ssh -T -o BatchMode=yes -o ConnectTimeout=10 "$DATA_HOST" "$cmd"
  else
    bash -c "$cmd"
  fi
}

[ -r "$ENV_FILE" ] || fail "读不到环境文件 $ENV_FILE（脚本不猜密码，必须由该文件提供）"

# ---------------------------------------------------------------------------
# 从 .env.prod 读取单个变量
#
# 不 source：值里可能有 ! @ # 等字符，直接 source 会被 shell 当语法执行。
# 只按行取值并剥掉一层引号，其余原样保留。
# ---------------------------------------------------------------------------
read_env() {
  local key="$1" line value
  line="$(grep -E "^[[:space:]]*${key}=" "$ENV_FILE" | tail -n 1 || true)"
  [ -n "$line" ] || fail "环境文件里缺少 $key"
  value="${line#*=}"
  value="${value%\"}"
  value="${value#\"}"
  value="${value%\'}"
  value="${value#\'}"
  printf '%s' "$value"
}

DATABASE_URL="$(read_env DATABASE_URL)"

# PostgreSQL 连接串解析：postgresql://user:pass@host:port/db?schema=public
# pg_dump 不认 Prisma 的 ?schema=public，先去掉查询串。
DB_URL="${DATABASE_URL%%\?*}"
DB_URL="${DB_URL#*://}"
DB_USERINFO="${DB_URL%%@*}"
DB_REMAINDER="${DB_URL#*@}"
DB_HOSTPORT="${DB_REMAINDER%%/*}"
DB_NAME_FROM_URL="${DB_REMAINDER##*/}"

# 允许环境变量覆盖角色/库名；生产实际是 im_app / im
if [ -z "${IM_DB_USER:-}" ] && [ "$DB_USERINFO" != "$DB_URL" ]; then
  DB_USER="${DB_USERINFO%%:*}"
fi
if [ -z "${IM_DB_NAME:-}" ] && [ -n "$DB_NAME_FROM_URL" ]; then
  DB_NAME="$DB_NAME_FROM_URL"
fi

if [ "$DB_USERINFO" != "$DB_URL" ] && [ "${DB_USERINFO#*:}" != "$DB_USERINFO" ]; then
  DB_PASSWORD="${DB_USERINFO#*:}"
else
  # 连接串里没有密码：交给容器的 .pgpass / trust 认证，PGPASSWORD 用空值
  DB_PASSWORD=""
fi

[ -n "$DB_NAME" ] || fail "无法确定数据库名（可用 IM_DB_NAME 指定）"
[ -n "$DB_USER" ] || fail "无法确定数据库角色（可用 IM_DB_USER 指定）"

# ---------------------------------------------------------------------------
# 0) 前置检查：只检查“本机没有的东西”也能工作
# ---------------------------------------------------------------------------
if [ -n "$DATA_HOST" ]; then
  log "数据主机：$DATA_HOST（所有 docker 命令通过 ssh 执行）"
  ssh -T -o BatchMode=yes -o ConnectTimeout=5 "$DATA_HOST" true 2>/dev/null \
    || fail "无法免密登录数据主机 $DATA_HOST。请先配置 ssh 公钥（BatchMode=yes 必须成功），例如：
    ssh-keygen -t ed25519 -N '' -f ~/.ssh/id_ed25519
    ssh-copy-id $DATA_HOST"
else
  log "数据主机：本机（IM_DATA_HOST 为空）"
fi

remote_exec "docker version >/dev/null 2>&1" \
  || fail "数据主机上的 docker 不可用（或当前账号不在 docker 组）"

log "数据库容器：$DB_CONTAINER，库：$DB_NAME，角色：$DB_USER"
log "MinIO 容器：$MINIO_CONTAINER，目录：$MINIO_DATA_DIR/$MINIO_BUCKET"

# ---------------------------------------------------------------------------
# 准备写入位置
#
# 先写到 .partial-<日期>.<pid>/，全部校验通过后再搬进正式日期目录：
# 中途失败不会留下一个“看起来正常”的半截备份，也不会覆盖当天已有的好备份。
# ---------------------------------------------------------------------------
DAY="$(date '+%F')"
FINAL_DIR="$BACKUP_BASE/$DAY"
WORK_DIR="$BACKUP_BASE/.partial-$DAY.$$"
DUMP_FILE="$WORK_DIR/im.dump"
TAR_FILE="$WORK_DIR/minio/$MINIO_BUCKET.tar.gz"
TOC_TMP="$WORK_DIR/.im.toc"
TAR_LIST_TMP="$WORK_DIR/.minio.list"

cleanup() {
  rm -rf "$WORK_DIR" 2>/dev/null || true
}
trap cleanup EXIT

mkdir -p "$WORK_DIR/minio"
log "工作目录：$WORK_DIR"

# ---------------------------------------------------------------------------
# 1) 数据库：docker exec pg_dump -Fc，stdout 直接落到备份文件
# ---------------------------------------------------------------------------
log "开始导出数据库（docker exec $DB_CONTAINER pg_dump -Fc）"
DUMP_CMD="docker exec -e PGPASSWORD=$(shq "$DB_PASSWORD") $(shq "$DB_CONTAINER") \
  pg_dump -U $(shq "$DB_USER") -d $(shq "$DB_NAME") -Fc"
if ! remote_exec "$DUMP_CMD" > "$DUMP_FILE"; then
  fail "pg_dump 执行失败（容器 $DB_CONTAINER，库 $DB_NAME）"
fi

DUMP_BYTES="$(wc -c < "$DUMP_FILE" | tr -d ' ')"
[ "$DUMP_BYTES" -gt 0 ] || fail "dump 文件大小为 0"
log "数据库导出完成：$(du -h "$DUMP_FILE" | cut -f1)（$DUMP_BYTES 字节）"

# 校验：让容器里的 pg_restore 从 stdin 读取归档目录。
# 等价于 `docker exec postgres pg_restore -l /path/im.dump`，但不需要把
# dump 再复制进容器，也不会在容器 /tmp 留临时文件；文件被截断时这里会报错。
log "校验 dump：docker exec -i $DB_CONTAINER pg_restore -l"
if ! remote_exec "docker exec -i $(shq "$DB_CONTAINER") pg_restore -l" \
      < "$DUMP_FILE" > "$TOC_TMP"; then
  fail "pg_restore -l 无法读取 dump（文件可能被截断）"
fi
TOC_LINES="$(wc -l < "$TOC_TMP" | tr -d ' ')"
[ "$TOC_LINES" -gt 0 ] || fail "pg_restore -l 没有列出任何目录条目"
grep -q 'TOC Entries' "$TOC_TMP" || fail "pg_restore -l 输出缺少 TOC Entries，dump 头可能损坏"
log "dump 校验通过：TOC 条目行数 $TOC_LINES"

# ---------------------------------------------------------------------------
# 2) MinIO：直接打包容器内 /data/<桶>，不依赖 mc
#
# 优先 `docker exec minio tar`（任务要求的形态）。但生产镜像是
# minio/minio:RELEASE.2023-11-20，里面**没有 tar**（只有 minio 和极简 sh），
# 此时退回到“借用数据库镜像里的 tar + --volumes-from”的一次性容器：
#   docker run --rm --volumes-from minio --entrypoint tar <pg_image> -czf - ...
# 它复用本地已有镜像，不拉新镜像、不装宿主机工具，效果与 docker exec 相同。
# ---------------------------------------------------------------------------
if remote_exec "docker exec $(shq "$MINIO_CONTAINER") sh -c 'command -v tar >/dev/null 2>&1'"; then
  MINIO_TAR_MODE="docker-exec"
  MINIO_TAR_CMD="docker exec $(shq "$MINIO_CONTAINER") tar -czf - -C $(shq "$MINIO_DATA_DIR") $(shq "$MINIO_BUCKET")"
  MINIO_LIST_CMD="docker exec -i $(shq "$MINIO_CONTAINER") tar -tzf -"
else
  MINIO_TAR_MODE="helper-container"
  PG_IMAGE="$(remote_exec "docker inspect -f '{{.Image}}' $(shq "$DB_CONTAINER")")"
  [ -n "$PG_IMAGE" ] || fail "无法取得数据库镜像 ID，不能创建打包用临时容器"
  log "MinIO 镜像内没有 tar，改用临时容器（镜像 $PG_IMAGE，--volumes-from $MINIO_CONTAINER）"
  MINIO_TAR_CMD="docker run --rm --volumes-from $(shq "$MINIO_CONTAINER") --entrypoint tar $(shq "$PG_IMAGE") -czf - -C $(shq "$MINIO_DATA_DIR") $(shq "$MINIO_BUCKET")"
  MINIO_LIST_CMD="docker run --rm -i --volumes-from $(shq "$MINIO_CONTAINER") --entrypoint tar $(shq "$PG_IMAGE") -tzf -"
fi

log "开始打包附件：$MINIO_DATA_DIR/$MINIO_BUCKET"
if ! remote_exec "$MINIO_TAR_CMD" > "$TAR_FILE"; then
  fail "附件打包失败（$MINIO_TAR_MODE）"
fi

TAR_BYTES="$(wc -c < "$TAR_FILE" | tr -d ' ')"
[ "$TAR_BYTES" -gt 0 ] || fail "附件 tar 包大小为 0"
log "附件打包完成：$(du -h "$TAR_FILE" | cut -f1)（$TAR_BYTES 字节）"

log "校验附件包：$MINIO_LIST_CMD"
if ! remote_exec "$MINIO_LIST_CMD" < "$TAR_FILE" > "$TAR_LIST_TMP"; then
  fail "tar -tzf 无法读取附件包（文件可能被截断）"
fi
TAR_ENTRIES="$(wc -l < "$TAR_LIST_TMP" | tr -d ' ')"
[ "$TAR_ENTRIES" -gt 0 ] || fail "附件包内没有任何条目"
log "附件包校验通过：$TAR_ENTRIES 个条目"

# ---------------------------------------------------------------------------
# 3) 原子落盘 + manifest
# ---------------------------------------------------------------------------
mkdir -p "$FINAL_DIR/minio"
mv -f "$DUMP_FILE" "$FINAL_DIR/im.dump"
mv -f "$TAR_FILE" "$FINAL_DIR/minio/$MINIO_BUCKET.tar.gz"

GIT_COMMIT="$(git -C "$REPO_DIR" rev-parse --short HEAD 2>/dev/null || echo 'unknown（部署目录不是 git 仓库）')"
{
  echo "backup_time=$(date '+%F %T %z')"
  echo "data_host=${DATA_HOST:-local}"
  echo "git_commit=$GIT_COMMIT"
  echo "db_container=$DB_CONTAINER"
  echo "db_name=$DB_NAME"
  echo "db_user=$DB_USER"
  echo "db_hostport=$DB_HOSTPORT"
  echo "dump_file=im.dump"
  echo "dump_size_bytes=$DUMP_BYTES"
  echo "dump_size_human=$(du -h "$FINAL_DIR/im.dump" | cut -f1)"
  echo "dump_toc_lines=$TOC_LINES"
  echo "minio_container=$MINIO_CONTAINER"
  echo "minio_bucket=$MINIO_BUCKET"
  echo "minio_tar_mode=$MINIO_TAR_MODE"
  echo "minio_tar_file=minio/$MINIO_BUCKET.tar.gz"
  echo "minio_tar_size_bytes=$TAR_BYTES"
  echo "minio_tar_size_human=$(du -h "$FINAL_DIR/minio/$MINIO_BUCKET.tar.gz" | cut -f1)"
  echo "minio_tar_entries=$TAR_ENTRIES"
} > "$FINAL_DIR/manifest.txt"
log "已写入 manifest.txt（提交 $GIT_COMMIT）"

# ---------------------------------------------------------------------------
# 4) 保留策略：只留最近 RETENTION_DAYS 天
#
# 目录名是日期；-mtime +13 表示“14 天前更早的”，配合当天目录正好保留 14 个自然日。
# 只匹配 20* 目录，.partial-* 不会被误删（失败时由 trap 清理）。
# ---------------------------------------------------------------------------
if [ -d "$BACKUP_BASE" ]; then
  PRUNE_DAYS=$((RETENTION_DAYS - 1))
  while IFS= read -r old; do
    rm -rf -- "$old"
    log "清理过期备份：$old"
  done < <(find "$BACKUP_BASE" -mindepth 1 -maxdepth 1 -type d -name '20*' -mtime "+$PRUNE_DAYS" -print)
fi

log "备份完成：$FINAL_DIR"
