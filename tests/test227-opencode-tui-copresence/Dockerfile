FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS bun
FROM node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

ARG OPENCODE_VERSION=1.18.34
RUN apt-get update && apt-get install -y --no-install-recommends \
      bash ca-certificates git procps tmux util-linux && \
    rm -rf /var/lib/apt/lists/* && \
    npm install -g "opencode-ai@${OPENCODE_VERSION}" --no-audit --no-fund && \
    test "$(opencode --version)" = "$OPENCODE_VERSION" && \
    install -d -m 0755 /run/user && \
    install -d -m 0700 -o 1001 -g 1001 /run/user/1001

WORKDIR /workspace
COPY agent-node/package.json agent-node/package-lock.json ./agent-node/
RUN cd agent-node && npm ci --omit=optional --ignore-scripts --no-audit --no-fund
COPY contracts ./contracts
COPY server/src/contracts ./server/src/contracts
COPY agent-node/src ./agent-node/src
COPY agent-network/src ./agent-network/src
COPY agent-network/bin ./agent-network/bin
COPY tests/lib ./tests/lib
COPY tests/test227-opencode-tui-copresence ./tests/test227-opencode-tui-copresence

ENV OPENCODE_VERSION_UNDER_TEST=${OPENCODE_VERSION}
ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
ENTRYPOINT ["bash", "/workspace/tests/test227-opencode-tui-copresence/run.sh"]
