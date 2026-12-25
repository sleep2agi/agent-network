# Real Codex app-server and remote TUI. Build the exact local bridge once.
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS bun
FROM node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && apt-get install -y --no-install-recommends \
      bash ca-certificates curl jq procps python3 tmux util-linux && \
    rm -rf /var/lib/apt/lists/* && \
    ln -s /usr/local/bin/bun /usr/local/bin/bunx && \
    npm install -g --no-audit --no-fund @openai/codex@0.147.0 && \
    test "$(codex --version)" = "codex-cli 0.147.0"

WORKDIR /workspace
COPY server/package.json server/package-lock.json ./server/
RUN cd server && bun install --frozen-lockfile --ignore-scripts
COPY agent-network/package.json agent-network/package-lock.json ./agent-network/
RUN cd agent-network && bun install --frozen-lockfile --ignore-scripts
COPY agent-node/package.json agent-node/package-lock.json ./agent-node/
RUN cd agent-node && bun install --frozen-lockfile --ignore-scripts
COPY contracts ./contracts
COPY server/src ./server/src
COPY agent-node/tsconfig.json ./agent-node/
COPY agent-node/src ./agent-node/src
# The package identity gate checks the path, version, executable and ancestors.
ENV ANET_AGENT_NODE_BIN=/opt/test466/node_modules/@sleep2agi/agent-node/dist/cli.js
RUN cd agent-node && bun run build && \
    pkg=/opt/test466/node_modules/@sleep2agi/agent-node && \
    mkdir -p "$pkg" && cp -R package.json dist "$pkg/" && \
    ln -s /workspace/agent-node/node_modules "$pkg/node_modules" && \
    chmod 755 "$ANET_AGENT_NODE_BIN" && ln -s "$ANET_AGENT_NODE_BIN" /usr/local/bin/agent-node

COPY agent-network/tsconfig.json ./agent-network/
COPY agent-network/bin ./agent-network/bin
COPY agent-network/src ./agent-network/src
COPY tests/lib ./tests/lib
COPY tests/test466-codex-copresence-p3 ./tests/test466-codex-copresence-p3
RUN install -m 0755 tests/test466-codex-copresence-p3/anet-local /usr/local/bin/anet && \
    chmod 755 tests/test466-codex-copresence-p3/codex-marker-wrapper

ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
ENTRYPOINT ["bash", "/workspace/tests/test466-codex-copresence-p3/run.sh"]
