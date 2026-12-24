# #6482 (Refs #1532) — test292 residual fixtures e2e (networks, npm-pack, self-mgmt, loop-runtime + 4 mutations).
# Pinned oven/bun + node:22 Bookworm digests, frozen-lockfile --ignore-scripts, pre-warmed
# offline npm cache so docker-e2e-loop-npm-pack.sh runs 100% offline under --network none,
# and SOURCE_COMMIT + RUNSH_BLOB verification.
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS bun
FROM node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
ENV npm_config_audit=false npm_config_fund=false npm_config_cache=/var/cache/npm-offline

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash curl ca-certificates jq python3 procps \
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

# Build local packages and pre-warm /var/cache/npm-offline so runtime `npm install -g <tgz>`
# in docker-e2e-loop-npm-pack.sh succeeds 100% offline under `--network none`.
RUN cd /app/agent-node && bun run build && node scripts/write-build-info.mjs && npm pack --silent \
 && cd /app/agent-network && bun run build && node scripts/write-build-info.mjs && npm pack --silent \
 && cd /app/server && node scripts/write-build-info.mjs && npm pack --silent \
 && npm install -g --ignore-scripts /app/agent-node/*.tgz /app/agent-network/*.tgz /app/server/*.tgz \
 && rm -f /app/agent-node/*.tgz /app/agent-network/*.tgz /app/server/*.tgz

RUN anet --version && which anet && which agent-node && which commhub-server

# Enforce offline + no-lifecycle-scripts npm installs at container runtime (--network none).
ENV npm_config_offline=true npm_config_ignore_scripts=true

COPY tests/lib/ /app/lib/
COPY tests/docker-e2e-networks.sh /app/test-networks.sh
COPY tests/docker-e2e-loop-runtime.sh /app/test-loop-runtime.sh
COPY tests/docker-e2e-loop-npm-pack.sh /app/test-loop-npm-pack.sh
COPY tests/docker-e2e-loop-self-mgmt.sh /app/test-loop-self-mgmt.sh
COPY tests/test292-e2e-residual-fixtures/run.sh /app/tests/test292-e2e-residual-fixtures/run.sh
RUN chmod +x /app/test-networks.sh /app/test-loop-runtime.sh \
  /app/test-loop-npm-pack.sh /app/test-loop-self-mgmt.sh \
  /app/tests/test292-e2e-residual-fixtures/run.sh

ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB TEST292_RESIDUAL_SOURCE_COMMIT=$SOURCE_COMMIT

ENTRYPOINT ["bash", "/app/tests/test292-e2e-residual-fixtures/run.sh"]
