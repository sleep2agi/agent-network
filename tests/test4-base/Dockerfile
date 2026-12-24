# #6482 (Refs #1532) — test4-base CommHub REST + MCP Lifecycle, CLI Node & Auth Gate.
# Dual-stage sha256-pinned oven/bun + node:22 Bookworm digests, frozen-lockfile --ignore-scripts,
# self-contained local builds of agent-network + agent-node via npm pack + install -g,
# offline --network none runtime with real utok_/ntok_ auth, SOURCE_COMMIT + RUNSH_BLOB binding,
# and 2 live mutation kill-proofs against server/src/tools.ts and server/src/server.ts.
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS bun
FROM node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
ENV npm_config_audit=false npm_config_fund=false

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash curl ca-certificates python3 procps \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY server/package.json server/package-lock.json /app/server/
COPY agent-node/package.json agent-node/package-lock.json /app/agent-node/
COPY agent-network/package.json agent-network/package-lock.json /app/agent-network/

RUN cd /app/server && bun install --frozen-lockfile --ignore-scripts \
 && cd /app/agent-node && bun install --frozen-lockfile --ignore-scripts \
 && cd /app/agent-network && bun install --frozen-lockfile --ignore-scripts

COPY contracts /app/contracts
COPY server /app/server
COPY agent-node /app/agent-node
COPY agent-network /app/agent-network
COPY tests/lib /app/tests/lib
COPY tests/test4-base/run.sh /app/tests/test4-base/run.sh
RUN chmod +x /app/tests/test4-base/run.sh

RUN cd /app/agent-node && bun run build \
    && npm pack --silent \
    && npm install -g --ignore-scripts ./sleep2agi-agent-node-*.tgz \
    && rm -f ./sleep2agi-agent-node-*.tgz
RUN cd /app/agent-network && bun run build \
    && npm pack --silent \
    && npm install -g --ignore-scripts ./sleep2agi-agent-network-*.tgz \
    && rm -f ./sleep2agi-agent-network-*.tgz

RUN anet -v && which anet && which agent-node

ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB

ENTRYPOINT ["bash", "/app/tests/test4-base/run.sh"]
