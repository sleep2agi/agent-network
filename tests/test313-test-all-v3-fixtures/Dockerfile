FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS bun
FROM node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && apt-get install -y --no-install-recommends bash ca-certificates curl python3 procps \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY server/package.json server/package-lock.json ./server/
RUN cd server && bun install --frozen-lockfile --ignore-scripts
COPY agent-node/package.json agent-node/package-lock.json ./agent-node/
RUN cd agent-node && bun install --frozen-lockfile --ignore-scripts
COPY agent-network/package.json agent-network/package-lock.json ./agent-network/
RUN cd agent-network && bun install --frozen-lockfile --ignore-scripts

COPY contracts ./contracts
COPY server ./server
COPY agent-node ./agent-node
COPY agent-network ./agent-network
# Use the same Node entry points as the installed CLIs without a second dependency resolution.
ENV npm_config_offline=true npm_config_audit=false npm_config_fund=false
RUN cd agent-node && bun run build && cd ../agent-network && bun run build \
    && chmod 0755 /app/agent-node/dist/cli.js /app/agent-network/dist/bin/anet.cjs \
    && ln -s /app/agent-node/dist/cli.js /usr/local/bin/agent-node \
    && ln -s /app/agent-network/dist/bin/anet.cjs /usr/local/bin/anet \
    && anet --version

COPY tests/lib ./tests/lib
COPY tests/docker-e2e-networks.sh tests/docker-config-priority.sh ./tests/
COPY tests/test313-test-all-v3-fixtures ./tests/test313-test-all-v3-fixtures
ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
ENTRYPOINT ["bash", "/app/tests/test313-test-all-v3-fixtures/run.sh"]
