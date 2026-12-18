# computerd plus the libfuse it links. Replace this image or extend it with
# whatever tools a task needs; nothing else, such as Node.js or Git, is here.
FROM ghcr.io/cloudflare/computer-computerd-linux-x64:0.11.6 AS computerd

FROM debian:trixie-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      fuse3 ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY --from=computerd /usr/local/bin/computerd /usr/local/bin/computerd

ENV PORT=8080
ENV MOUNT_POINT=/workspace
ENV FUSE_MOUNT=auto
EXPOSE 8080

ENTRYPOINT ["/usr/local/bin/computerd"]
