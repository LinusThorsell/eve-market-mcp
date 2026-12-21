FROM ghcr.io/openai/tunnel-client:v0.0.23@sha256:6142bf2ce43d806076f2feaeb1517c526117febd68a6b458b7b9dc9d3225a1b7 AS tunnel

FROM node:24-bookworm-slim
WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY --from=tunnel /usr/bin/tunnel-client /usr/local/bin/tunnel-client
RUN tunnel-client help quickstart > /dev/null
COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/eve-market
COPY src ./src

# Populate a child directory so Docker copies its ownership into a new volume.
RUN install -d -m 0700 -o node -g node /var/lib/eve-market/state
ARG EVE_MCP_REVISION
ENV EVE_STATE_DIR=/var/lib/eve-market/state EVE_MCP_REVISION=${EVE_MCP_REVISION}
VOLUME ["/var/lib/eve-market"]
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/readyz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

ENTRYPOINT ["/usr/local/bin/eve-market"]
CMD ["tunnel"]
