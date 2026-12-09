FROM bpatrik/pigallery2:3.8.0-alpine

USER root
# rclone 只用于 sqlite 索引的恢复/回写（图片源走 r2driver 扩展，直接读 R2）
RUN apk add --no-cache ca-certificates rclone su-exec

COPY entrypoint.sh /usr/local/bin/pg-entrypoint
COPY config.json /opt/pigallery2-default-config.json
# R2 远端存储驱动扩展（启动时复制进 /app/data/config/extensions/r2driver）
COPY extensions/r2driver /opt/pg2ext/r2driver
RUN chmod 755 /usr/local/bin/pg-entrypoint && test -f /opt/pg2ext/r2driver/server.js

WORKDIR /app
ENTRYPOINT ["/usr/local/bin/pg-entrypoint"]
