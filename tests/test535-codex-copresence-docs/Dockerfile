# Install the locked site toolchain outside the documentation copied at runtime.
FROM node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e
RUN apt-get update && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/site
COPY docs-site/package.json docs-site/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

WORKDIR /workspace
COPY docs-site ./docs-site
COPY README.md README.en.md ./
COPY agent-network/README.md ./agent-network/README.md
COPY agent-node/README.md ./agent-node/README.md
COPY contracts ./contracts
COPY server/src/contracts ./server/src/contracts
COPY docs/rfcs/RFC-030-codex-tui-bridge.md ./docs/rfcs/RFC-030-codex-tui-bridge.md
COPY docs/sop/codex-app-server-jam-restart.md ./docs/sop/codex-app-server-jam-restart.md
COPY tests/lib ./tests/lib
COPY tests/test535-codex-copresence-docs ./tests/test535-codex-copresence-docs
ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
ENTRYPOINT ["bash", "/workspace/tests/test535-codex-copresence-docs/run.sh"]
