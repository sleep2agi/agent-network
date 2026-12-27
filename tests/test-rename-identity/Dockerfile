FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS bun
FROM node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && apt-get install -y --no-install-recommends bash jq sqlite3 procps ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY server/package*.json server/
COPY agent-network/package*.json agent-network/
COPY agent-node/package*.json agent-node/
RUN for p in server agent-network agent-node; do (cd "$p" && bun install --frozen-lockfile --ignore-scripts) || exit 1; done
COPY contracts contracts
COPY server server
COPY agent-network agent-network
COPY agent-node agent-node
RUN cd agent-node && bun run build && chmod +x dist/cli.js && ln -s /app/agent-node/dist/cli.js /usr/local/bin/agent-node
RUN printf '#!/bin/sh\nexec bun /app/agent-network/bin/cli.ts "$@"\n' >/usr/local/bin/anet && chmod +x /usr/local/bin/anet
RUN apt-get update && apt-get install -y --no-install-recommends tmux \
    && rm -rf /var/lib/apt/lists/* && useradd -M -u 1001 -U qa \
    && printf '#!/bin/sh\nexec env -u TMUX -u TMUX_PANE /usr/bin/tmux -L "rename-${HOME##*/}" "$@"\n' > /usr/local/bin/tmux \
    && chmod +x /usr/local/bin/tmux
COPY tests/lib tests/lib
COPY tests/test-rename-identity tests/test-rename-identity
RUN ln -s /app/tests/test-rename-identity /harness && ln -s /tmp/work /work && ln -s /tmp/artifacts /artifacts \
    && chmod +x /harness/lib/fake-grok && ln -s /harness/lib/fake-grok /usr/local/bin/grok
ARG SOURCE_COMMIT
ARG RUNSH_BLOB
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
USER 1001:1001
ENTRYPOINT ["bash", "/app/tests/test-rename-identity/run.sh"]
