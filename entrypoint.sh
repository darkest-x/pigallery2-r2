#!/bin/sh
set -u
# Railway 版：容器以 root 进入，配好 R2 同步与权限后 su-exec 降权到 node 运行 PiGallery2。

PORT="${PORT:-8080}"
DATA=/app/data

# ---- FUSE 探测（PG_PROBE=1 时只探测然后退出，用于判断能否 rclone mount）----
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

mkdir -p "$DATA/config" "$DATA/images" "$DATA/db" "$DATA/tmp" "$DATA/extensions"

# 首次启动写 config（永不覆盖已有）
if [ ! -f "$DATA/config/config.json" ]; then
  cp /opt/pigallery2-default-config.json "$DATA/config/config.json"
fi

# 端口跟随 Railway 注入的 PORT（config 默认 80，非 root 绑不上）；顺手压资源占用
node -e 'const fs=require("fs");const p=process.env.PG_CONFIG||"/app/data/config/config.json";const c=JSON.parse(fs.readFileSync(p,"utf8"));c.Server=c.Server||{};c.Server.port=Number(process.env.PORT||8080);c.Server.host=c.Server.host||"0.0.0.0";c.Server.trustProxy="loopback";c.Media=c.Media||{};c.Media.Video=c.Media.Video||{};c.Media.Video.enabled=false;c.Media.Photo=c.Media.Photo||{};c.Media.Photo.thumbnailSizes=[Number(process.env.PG_THUMB_SIZE||240)];c.Media.Photo.quality=Number(process.env.PG_THUMB_QUALITY||70);c.Indexing=c.Indexing||{};c.Indexing.reIndexingSensitivity=c.Indexing.reIndexingSensitivity||"low";fs.writeFileSync(p,JSON.stringify(c,null,2));' || echo "[pg] config patch failed"

# 凭据：优先从 RCLONE_CONF_URL 拉现成的 rclone.conf（密钥不进 Railway 变量）
if [ -n "${RCLONE_CONF_URL:-}" ] && [ ! -s "$DATA/rclone.conf" ]; then
  wget -q -O "$DATA/rclone.conf" "$RCLONE_CONF_URL" \
    && chmod 600 "$DATA/rclone.conf" \
    && echo "[pg] fetched rclone.conf" \
    || echo "[pg] rclone.conf fetch failed"
fi

# 或由 R2_* 变量现场拼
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

# 拉图（增量，可限制总量，适配 Railway 小卷）
if [ -s "$DATA/rclone.conf" ]; then
  REMOTE="r2:${R2_BUCKET:-pigallery2}/${R2_PREFIX:-images}"
  echo "[pg] syncing ${REMOTE} -> $DATA/images (max-transfer=${PG_MAX_TRANSFER:-280M}, max-age=${PG_MAX_AGE:-none})"
  set -- --config "$DATA/rclone.conf" --ignore-existing --transfers 8 --checkers 16 --exclude "*.csv" --exclude "*.pg2conf"
  [ -n "${PG_MAX_TRANSFER:-}" ] && set -- "$@" --max-transfer "$PG_MAX_TRANSFER" --cutoff-mode soft
  [ -n "${PG_MAX_AGE:-}" ] && set -- "$@" --max-age "$PG_MAX_AGE"
  rclone copy "$REMOTE" "$DATA/images" "$@" || echo "[pg] rclone copy exited non-zero (continuing)"
  echo "[pg] sync done: $(du -sh "$DATA/images" 2>/dev/null | cut -f1), free: $(df -h "$DATA" 2>/dev/null | tail -1 | awk '{print $4}')"
fi

chown -R node:node "$DATA" 2>/dev/null || true

cd /app
exec su-exec node:node node --expose-gc ./src/backend/index \
  --config-path="$DATA/config/config.json" \
  --Server-port="$PORT"
