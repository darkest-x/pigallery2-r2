FROM bpatrik/pigallery2:3.8.0

USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates wget \
 && wget -qO /tmp/rclone.deb https://downloads.rclone.org/rclone-current-linux-amd64.deb \
 && dpkg -i /tmp/rclone.deb \
 && rm -f /tmp/rclone.deb \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/*

COPY entrypoint.sh /usr/local/bin/pg-entrypoint
COPY config.json /opt/pigallery2-default-config.json
RUN chmod 755 /usr/local/bin/pg-entrypoint

USER node
WORKDIR /app
ENTRYPOINT ["/usr/local/bin/pg-entrypoint"]
