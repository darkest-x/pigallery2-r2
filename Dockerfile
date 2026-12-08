FROM bpatrik/pigallery2:3.8.0-alpine

USER root
RUN apk add --no-cache ca-certificates rclone su-exec

COPY entrypoint.sh /usr/local/bin/pg-entrypoint
COPY config.json /opt/pigallery2-default-config.json
RUN chmod 755 /usr/local/bin/pg-entrypoint

WORKDIR /app
ENTRYPOINT ["/usr/local/bin/pg-entrypoint"]
