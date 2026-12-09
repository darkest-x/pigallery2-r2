#!/bin/sh
set -u
# Railway 版：容器以 root 进入，配好 R2 凭据与权限后 su-exec 降权到 node 运行 PiGallery2。
#
# 本版本把图片源换成 R2 远端存储（extensions/r2driver 扩展接管扫描/元数据/渲染），
# 本地卷只放 sqlite 索引与缩略图缓存；索引本体（pg2meta/）和图片一起放在 R2，
# 换环境时恢复 sqlite 即可，不必重建。

PORT="${PORT:-8080}"
DATA=/app/data

# ---- FUSE 探测（PG_PROBE=1 时只探测然后退出）----
# 实测结论：Railway 容器 /dev/fuse 缺失、无 CAP_SYS_ADMIN，rclone mount 不可用。
if [ "${PG_PROBE:-0}" = "1" ]; then
  echo "[probe] ==== FUSE capability probe ===="
  echo "[probe] kernel: $(uname -a)"
  echo "[probe] id: $(id)"
  if [ -e /dev/fuse ]; then echo "[probe] /dev/fuse: EXISTS $(ls -l /dev/fuse)"; else echo "[probe] /dev/fuse: MISSING"; fi
  echo "[probe] fusermount: $(command -v fusermount || command -v fusermount3 || echo none)"
  echo "[probe] caps: $(grep -E 'CapEff|CapBnd' /proc/self/status | tr '\n' ' ')"
  echo "[probe] seccomp: $(grep Seccomp /proc/self/status)"
  mkdir -p /tmp/fusetest
  cat > /tmp/rclone-probe.conf <<'EOF'
[local]
type = alias
remote = /tmp
EOF
  echo "[probe] trying rclone mount ..."
  timeout 20 rclone mount local: /tmp/fusetest --daemon --allow-non-empty --vfs-cache-mode off 2>&1 | head -20
  sleep 2
  if mountpoint -q /tmp/fusetest 2>/dev/null || mount | grep -q /tmp/fusetest; then
    echo "[probe] MOUNT=OK"
    rclone unmount /tmp/fusetest 2>/dev/null || umount /tmp/fusetest 2>/dev/null || true
  else
    echo "[probe] MOUNT=FAILED"
  fi
  echo "[probe] ==== end ===="
  exit 0
fi

mkdir -p "$DATA/config" "$DATA/images" "$DATA/db" "$DATA/tmp" "$DATA/config/extensions"

# ---- 远端驱动模式下，本地 images 只是历史残留（老方案 rclone copy 下来的），
#      清一次腾出卷空间；图片本来就在 R2，随时可再取。只做一次。----
if [ -n "${R2_ENDPOINT:-}" ] && [ "${PG_LEGACY_COPY:-0}" != "1" ] && [ ! -f "$DATA/.driver-purged" ]; then
  echo "[pg] driver mode: purging stale local media copies under $DATA/images"
  rm -rf "$DATA/images"/* 2>/dev/null || true
  touch "$DATA/.driver-purged"
fi

# ---- 需要重建索引时置 PG_RESET_DB=1（删本地 sqlite，重启后从 R2 的 pg2meta sidecar 重扫）----
if [ "${PG_RESET_DB:-0}" = "1" ]; then
  echo "[pg] PG_RESET_DB=1: wiping local sqlite index"
  rm -f "$DATA/db/sqlite.db" "$DATA/db/sqlite.db-wal" "$DATA/db/sqlite.db-shm" 2>/dev/null || true
fi

# ---- 清空本地缩略图缓存（缩略图本身在 R2 的 pg2thumb/，这里删了会按需拉回）----
if [ "${PG_RESET_THUMBS:-0}" = "1" ]; then
  echo "[pg] PG_RESET_THUMBS=1: wiping local thumbnail cache (served from R2 on demand)"
  rm -rf "$DATA/tmp/tc" 2>/dev/null || true
fi

# ---- 本地图片目录必须“非空”：IndexingManager 用 readdirSync 长度判断磁盘是否掉载，
#      为空会直接拒绝索引。放一个说明文件占位，实际媒体来自 R2。----
if [ ! -f "$DATA/images/.keep" ]; then
  echo "media is served from R2 by the r2driver extension; this local folder is intentionally empty" > "$DATA/images/.keep"
fi

# ---- 默认 config（首次启动写，永不覆盖已有）----
if [ ! -f "$DATA/config/config.json" ]; then
  cp /opt/pigallery2-default-config.json "$DATA/config/config.json"
fi

# ---- 每次启动都铺一遍扩展代码，升级扩展只需重建镜像 ----
if [ -d /opt/pg2ext/r2driver ]; then
  rm -rf "$DATA/config/extensions/r2driver"
  cp -r /opt/pg2ext/r2driver "$DATA/config/extensions/r2driver"
  echo "[pg] extension r2driver deployed ($(wc -l < "$DATA/config/extensions/r2driver/server.js") lines)"
fi

# ---- 运行期改写 config：端口 / 缩略图规格 / 扩展登记 ----
node -e '
const fs=require("fs");
const p=process.env.PG_CONFIG||"/app/data/config/config.json";
const c=JSON.parse(fs.readFileSync(p,"utf8"));
c.Server=c.Server||{};
c.Server.port=Number(process.env.PORT||8080);
c.Server.host="0.0.0.0";
c.Server.trustProxy="loopback";
c.Media=c.Media||{};
c.Media.folder=process.env.PG_IMAGE_FOLDER||"/app/data/images";
c.Media.tempFolder="/app/data/tmp";
c.Media.Video=c.Media.Video||{};
c.Media.Video.enabled=String(process.env.PG_VIDEO||"0")==="1";
c.Media.Photo=c.Media.Photo||{};
c.Media.Photo.thumbnailSizes=[Number(process.env.PG_THUMB_SIZE||240)];
c.Media.Photo.quality=Number(process.env.PG_THUMB_QUALITY||70);
c.Indexing=c.Indexing||{};
c.Indexing.reIndexingSensitivity=process.env.PG_REINDEX_SENSITIVITY||"never";
c.Database=c.Database||{};
c.Database.dbFolder="/app/data/db";
c.Extensions=c.Extensions||{};
c.Extensions.enabled=true;
c.Extensions.folder="/app/data/config/extensions";
c.Extensions.extensions=c.Extensions.extensions||{};
c.Extensions.extensions.r2driver={enabled:true,ignoreAppVersion:true,path:"r2driver",configs:{}};
fs.writeFileSync(p,JSON.stringify(c,null,2));
console.log("[pg] config patched: port="+c.Server.port+" media="+c.Media.folder+" ext="+Object.keys(c.Extensions.extensions));
' || echo "[pg] config patch failed"

# ---- 凭据：优先 RCLONE_CONF_URL，其次 R2_* 变量 ----
if [ -n "${RCLONE_CONF_URL:-}" ] && [ ! -s "$DATA/rclone.conf" ]; then
  wget -q -O "$DATA/rclone.conf" "$RCLONE_CONF_URL" \
    && chmod 600 "$DATA/rclone.conf" \
    && echo "[pg] fetched rclone.conf" \
    || echo "[pg] rclone.conf fetch failed"
fi
if [ ! -s "$DATA/rclone.conf" ] && [ -n "${R2_ENDPOINT:-}" ] && [ -n "${R2_ACCESS_KEY_ID:-}" ] && [ -n "${R2_SECRET_ACCESS_KEY:-}" ]; then
  cat > "$DATA/rclone.conf" <<EOF
[r2]
type = s3
provider = Cloudflare
access_key_id = ${R2_ACCESS_KEY_ID}
secret_access_key = ${R2_SECRET_ACCESS_KEY}
endpoint = ${R2_ENDPOINT}
EOF
  chmod 600 "$DATA/rclone.conf"
fi

REMOTE_BASE="r2:${R2_BUCKET:-pigallery2}"
DB_KEY="${R2_DB_PREFIX:-pg2db}/sqlite.db"

# ---- 索引恢复：卷里没有 db 时从 R2 拉回来，省掉重建 ----
if [ -s "$DATA/rclone.conf" ] && [ ! -f "$DATA/db/sqlite.db" ]; then
  if rclone copyto --config "$DATA/rclone.conf" "$REMOTE_BASE/$DB_KEY" "$DATA/db/sqlite.db" 2>/dev/null && [ -s "$DATA/db/sqlite.db" ]; then
    echo "[pg] sqlite restored from $REMOTE_BASE/$DB_KEY ($(du -h "$DATA/db/sqlite.db" | cut -f1))"
  else
    rm -f "$DATA/db/sqlite.db"
    echo "[pg] no usable sqlite backup on remote, will index from R2 sidecars"
  fi
fi

# ---- 可选：老方案（把原图拉到本地卷），默认关闭 ----
if [ "${PG_LEGACY_COPY:-0}" = "1" ] && [ -s "$DATA/rclone.conf" ]; then
  REMOTE="r2:${R2_BUCKET:-pigallery2}/${R2_PREFIX:-images}"
  echo "[pg] legacy local copy ${REMOTE} -> $DATA/images"
  set -- --config "$DATA/rclone.conf" --ignore-existing --transfers 8 --checkers 16 --exclude "*.csv" --exclude "*.pg2conf"
  [ -n "${PG_MAX_TRANSFER:-}" ] && set -- "$@" --max-transfer "$PG_MAX_TRANSFER" --cutoff-mode soft
  rclone copy "$REMOTE" "$DATA/images" "$@" || echo "[pg] legacy copy exited non-zero (continuing)"
fi

chown -R node:node "$DATA" 2>/dev/null || true

# ---- 索引回写：先 WAL checkpoint 再上传，避免半截 db ----
if [ -s "$DATA/rclone.conf" ]; then
  (
    while :; do
      sleep "${PG_DB_BACKUP_INTERVAL:-300}"
      node -e 'try{const D=require("/app/node_modules/better-sqlite3");const d=new D("/app/data/db/sqlite.db");d.pragma("wal_checkpoint(TRUNCATE)");d.close();}catch(e){}' >/dev/null 2>&1
      if rclone copyto --config "$DATA/rclone.conf" "$DATA/db/sqlite.db" "$REMOTE_BASE/$DB_KEY" >/dev/null 2>&1; then
        echo "[pg] sqlite backed up ($(du -h "$DATA/db/sqlite.db" | cut -f1)), free: $(df -h "$DATA" | tail -1 | awk '{print $4}')"
      fi
    done
  ) &
fi

cd /app
# 记录容器内存上限，OOM 排查时一眼看到天花板
MEM_MAX=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo unknown)
MEM_CUR=$(cat /sys/fs/cgroup/memory.current 2>/dev/null || echo unknown)
echo "[pg] cgroup memory.max=$MEM_MAX current=$MEM_CUR"

# 堆上限按容器内存给：容器 1G 以上给 640M，否则留一半给原生内存
HEAP_MB="${PG_HEAP_MB:-0}"
if [ "$HEAP_MB" = "0" ]; then
  case "$MEM_MAX" in
    ''|*[!0-9]*) HEAP_MB=448 ;;
    *)
      HEAP_MB=$((MEM_MAX / 1024 / 1024 / 2))
      [ "$HEAP_MB" -gt 640 ] && HEAP_MB=640
      [ "$HEAP_MB" -lt 320 ] && HEAP_MB=320
      ;;
  esac
fi
export NODE_OPTIONS="${NODE_OPTIONS:-} --max-old-space-size=$HEAP_MB"
echo "[pg] node heap limit: ${HEAP_MB}M"

exec su-exec node:node node --expose-gc ./src/backend/index \
  --config-path="$DATA/config/config.json" \
  --Server-port="$PORT"

