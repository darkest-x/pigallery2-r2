#!/bin/sh
set -u

# Bootstrap config on a fresh volume (never overwrite an existing one)
if [ ! -f /app/data/config/config.json ]; then
  mkdir -p /app/data/config
  cp /opt/pigallery2-default-config.json /app/data/config/config.json
fi
mkdir -p /app/data/images /app/data/db /app/data/tmp

# Restore from R2 when R2_* env vars are present.
if [ -n "${R2_ENDPOINT:-}" ] && [ -n "${R2_ACCESS_KEY_ID:-}" ] && [ -n "${R2_SECRET_ACCESS_KEY:-}" ]; then
  cat > /app/data/rclone.conf <<EOF
[r2]
type = s3
provider = Cloudflare
access_key_id = ${R2_ACCESS_KEY_ID}
secret_access_key = ${R2_SECRET_ACCESS_KEY}
endpoint = ${R2_ENDPOINT}
EOF
  echo "[pg-entrypoint] restoring images from R2"
  rclone copy r2:pigallery2/images /app/data/images \
    --config /app/data/rclone.conf --ignore-existing --transfers 16 || \
    echo "[pg-entrypoint] image restore failed (continuing with local data)"
  rclone copy r2:pigallery2/db /app/data/db \
    --config /app/data/rclone.conf || true
  echo "[pg-entrypoint] restore done"
fi

exec node --expose-gc ./src/backend/index --config-path=/app/data/config/config.json
