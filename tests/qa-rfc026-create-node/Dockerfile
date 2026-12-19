# RFC-026 P1 — create-node + host-daemon Docker e2e. Spawns a real
# hub + a real "daemon-role" agent-node + drives MCP `create_node` as
# a mock dashboard, then asserts the daemon forks a real child node
# that registers + reports. 6 scenarios: A real create / B role gate
# / C cross-tenant / D secret no-leak / E injection rejected /
# F max-children.
#
# Build the CLI and node from this checkout, then install the local tarballs inside Docker.
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS bun
FROM node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
ENV npm_config_fund=false npm_config_audit=false
RUN apt-get update && apt-get install -y --no-install-recommends bash curl ca-certificates jq procps sqlite3 debianutils \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY server/package.json server/package-lock.json ./server/
COPY agent-node/package.json agent-node/package-lock.json ./agent-node/
COPY agent-network/package.json agent-network/package-lock.json ./agent-network/
RUN npm --prefix server ci --ignore-scripts && npm --prefix agent-node ci --ignore-scripts && npm --prefix agent-network ci --ignore-scripts

COPY contracts /app/contracts
COPY server /app/server
COPY agent-node /app/agent-node
COPY agent-network /app/agent-network
RUN cd agent-node && bun run build && npm pack --silent && npm install -g ./sleep2agi-agent-node-*.tgz
RUN cd agent-network && bun run build && npm pack --silent && npm install -g ./sleep2agi-agent-network-*.tgz
RUN ln -s bun /usr/local/bin/bunx && anet --version && which anet && which agent-node
COPY tests/lib /app/tests/lib
COPY tests/qa-rfc026-create-node /app/tests/qa-rfc026-create-node
RUN chmod +x /app/tests/qa-rfc026-create-node/*.sh
ARG SOURCE_COMMIT
ARG RUNSH_BLOB
ARG NVM_BLOB
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB NVM_BLOB=$NVM_BLOB
CMD ["/app/tests/qa-rfc026-create-node/test-all.sh"]
