# Taskmaster zero-dependency Node gateway image (server/ + web/ only; never bake secrets into layers).
# Official ECR Public mirror of Docker Official Images `library/node`: cuteboi's containerd
# snapshotter fails Docker Hub metadata lookups through its socks5 daemon proxy, while ECR Public is direct.
FROM public.ecr.aws/docker/library/node:22-slim

ENV NODE_ENV=production

# libnss-mdns lets glibc resolve LAN mDNS names (8G.local) from inside the container.
# With network_mode: host, mdns4_minimal falls back to direct mDNS multicast when no
# avahi socket is mounted, and follows host DNS via Docker's resolv.conf.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libnss-mdns \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY server/ ./server/
COPY web/ ./web/

USER 1000:1000

CMD ["node", "server/index.js"]
