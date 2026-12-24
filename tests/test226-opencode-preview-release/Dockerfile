# RFC-029 release matrix. Use --build-arg OPENCODE_VERSION=<exact pin>.
# Default: offline ACP gate. Pass --live on a connected release runner
# for the original free-model check (mount /report for its transcript).
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS bun
FROM node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

ARG OPENCODE_VERSION=1.18.34
RUN printf '%s\n' "$OPENCODE_VERSION" | grep -Ex '[0-9]+\.[0-9]+\.[0-9]+' && \
    apt-get update && apt-get install -y --no-install-recommends \
      bash ca-certificates jq procps && \
    rm -rf /var/lib/apt/lists/* && \
    npm install -g "opencode-ai@${OPENCODE_VERSION}" --no-audit --no-fund && \
    test "$(opencode --version)" = "$OPENCODE_VERSION" && \
    opencode acp --help >/dev/null 2>&1 && \
    install -d -m 0755 /run/user && \
    install -d -m 0700 -o 1001 -g 1001 /run/user/1001

WORKDIR /workspace
COPY agent-node/package.json agent-node/package-lock.json ./agent-node/
RUN cd agent-node && npm ci --omit=optional --ignore-scripts --no-audit --no-fund
COPY contracts ./contracts
COPY server/src/contracts ./server/src/contracts
COPY agent-node/src ./agent-node/src
COPY tests/lib ./tests/lib
# The live runner uses absolute imports and pgrep -af opencode. Keep its
# original layout and keep "opencode" out of the supervisor command line.
RUN ln -s /workspace/agent-node /agent-node-src
COPY tests/test-rfc029-pr4-kernel-live/harness.ts /harness/harness.ts
COPY tests/test-rfc029-pr4-kernel-live/run.sh /harness/kernel-live.sh
COPY tests/test226-opencode-preview-release ./tests/preview

ENV OPENCODE_VERSION_UNDER_TEST=${OPENCODE_VERSION}
ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
ENTRYPOINT ["bash", "/workspace/tests/preview/run.sh"]
