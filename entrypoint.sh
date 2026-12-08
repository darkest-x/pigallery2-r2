#!/bin/sh
set -u
# Railway 版：容器以 root 进入，配好 R2 同步与权限后 su-exec 降权到 node 运行 PiGallery2。

PORT="${PORT:-8080}"
DATA=/app/data

mkdir -p "$DATA/config" "$DATA/images" "$DATA/db" "$DATA/tmp" "$DATA/extensions"

# 首次启动写 config（永不覆盖已有）
if [ ! -f "$DATA/config/config.json" ]; then
  cp /opt/pigallery2-default-config.json "$DATA/config/config.json"
fi

# 端口跟随 Railway 注入的 PORT（config 默认 80，非 root 绑不上）
node -e 'const fs=require("fs");const p=process.env.PG_CONFIG||"/app/data/config/config.json";const c=JSON.parse(fs.readFileSync(p,"utf8"));c.Server=c.Server||{};c.Server.port=Number(process.env.PORT||8080);c.Server.host=c.Server.host||"0.0.0.0";fs.writeFileSync(p,JSON.stringify(c,null,2));' || echo "[pg] config port patch failed"

# R2 -> 本地卷（增量，可限制总量，适配 Railway 小卷）
if [ -n "${R2_ENDPOINT:-}" ] && [ -n "${R2_ACCESS_KEY_ID:-}" ] && [ -n "${R2_SECRET_ACCESS_KEY:-}" ]; then
  cat > "$DATA/rclone.conf" <<EOF
[r2]
type = s3
provider = Cloudflare
access_key_id = ${R2_ACCESS_KEY_ID}
secret_access_key = ${R2_SECRET_ACCESS_KEY}
endpoint = ${R2_ENDPOINT}
EOF
  chmod 600 "$DATA/rclone.conf"

  # 卷太小就先别拉库：只拉指定前缀/最近文件，总量上限走 PG_MAX_TRANSFER
  REMOTE="r2:${R2_BUCKET:-pigallery2}/${R2_PREFIX:-images}"
  echo "[pg] syncing ${REMOTE} -> $DATA/images (max-transfer=${PG_MAX_TRANSFER:-350M}, max-age=${PG_MAX_AGE:-none})"
  set -- --config "$DATA/rclone.conf" --ignore-existing --transfers 8 --checkers 16 --exclude "*.csv" --exclude "*.pg2conf"
  [ -n "${PG_MAX_TRANSFER:-}" ] && set -- "$@" --max-transfer "$PG_MAX_TRANSFER" --cutoff-mode soft
  [ -n "${PG_MAX_AGE:-}" ] && set -- "$@" --max-age "$PG_MAX_AGE"
  rclone copy "$REMOTE" "$DATA/images" "$@" || echo "[pg] rclone copy exited non-zero (continuing)"
  echo "[pg] sync done: $(du -sh "$DATA/images" 2>/dev/null | cut -f1)"
fi

chown -R node:node "$DATA" 2>/dev/null || true

cd /app
exec su-exec node:node node --expose-gc ./src/backend/index \
  --config-path="$DATA/config/config.json" \
  --Server-port="$PORT"
