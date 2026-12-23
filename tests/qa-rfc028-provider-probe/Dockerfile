# RFC-028 P1 — provider & model registry + connectivity probe e2e (#6482, Refs #1532).
# Mirrors qa-rfc026 / test9-permissions install pattern (pinned oven/bun + node:22
# Bookworm digests, frozen-lockfile --ignore-scripts, LOCAL source via npm pack +
# install -g, offline --network none runtime with SOURCE_COMMIT + RUNSH_BLOB checks).
#
# Scenarios (see run.sh): A vault write+read / B provider CRUD /
# C probe ok (mock vendor, real TLS + SNI) / D probe auth_fail (mock 401) /
# E SSRF redirect block (canary 0-hit) / F + F.deepseek SSRF private-IP block /
# G secret-no-leak guard / M update_provider patch + audit / F2 + F2b lazy-gate upgrade.
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS bun
FROM node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
ENV npm_config_fund=false npm_config_audit=false

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash curl ca-certificates jq procps \
    sqlite3 openssl debianutils \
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
COPY tests/qa-rfc028-provider-probe/run.sh /app/tests/qa-rfc028-provider-probe/run.sh
COPY tests/qa-rfc028-provider-probe/mock-vendor.js /app/tests/qa-rfc028-provider-probe/mock-vendor.js
COPY tests/qa-rfc028-provider-probe/canary.js /app/tests/qa-rfc028-provider-probe/canary.js
RUN chmod +x /app/tests/qa-rfc028-provider-probe/run.sh

RUN cd /app/agent-node && bun run build \
    && npm pack --silent \
    && npm install -g --ignore-scripts ./sleep2agi-agent-node-*.tgz
RUN cd /app/agent-network && bun run build \
    && npm pack --silent \
    && npm install -g --ignore-scripts ./sleep2agi-agent-network-*.tgz

RUN ln -s bun /usr/local/bin/bunx && anet --version && which anet && which agent-node

ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB

CMD ["/app/tests/qa-rfc028-provider-probe/run.sh"]
