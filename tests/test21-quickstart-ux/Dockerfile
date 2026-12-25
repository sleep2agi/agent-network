# Offline quickstart migration, hub start/stop lifecycle, V3 bootstrap and #513 hub-switch security suite.
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS bun
FROM node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash ca-certificates curl procps python3 && \
    rm -rf /var/lib/apt/lists/* && \
    ln -s /usr/local/bin/bun /usr/local/bin/bunx

WORKDIR /workspace
COPY server/package.json server/package-lock.json ./server/
RUN cd server && bun install --frozen-lockfile --ignore-scripts
COPY agent-network/package.json agent-network/package-lock.json ./agent-network/
RUN cd agent-network && bun install --frozen-lockfile --ignore-scripts

COPY contracts ./contracts
COPY server/src ./server/src
COPY server/bin ./server/bin
COPY agent-network/tsconfig.json ./agent-network/
COPY agent-network/bin ./agent-network/bin
COPY agent-network/src ./agent-network/src
COPY tests/lib ./tests/lib
COPY tests/test21-quickstart-ux ./tests/test21-quickstart-ux

RUN install -m 0755 tests/test21-quickstart-ux/anet-local /usr/local/bin/anet && \
    chmod 0755 tests/test21-quickstart-ux/run.sh tests/test21-quickstart-ux/ux.sh tests/test21-quickstart-ux/mutations.sh

ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB

ENTRYPOINT ["bash", "/workspace/tests/test21-quickstart-ux/run.sh"]
