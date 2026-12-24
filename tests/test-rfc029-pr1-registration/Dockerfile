# Keep the real V1 install out of the default PATH for the missing-pin test.
FROM node:22-bookworm-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392 AS upstream
RUN npm install -g --prefix /opt/v1 opencode-ai@1.18.34 --no-audit --no-fund \
    && test "$(/opt/v1/bin/opencode --version)" = 1.18.34

FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4
RUN apt-get update && apt-get install -y --no-install-recommends git procps \
    && rm -rf /var/lib/apt/lists/* && install -d -m 0755 /run/user
WORKDIR /workspace
COPY contracts ./contracts
COPY server/package.json server/package-lock.json ./server/
RUN cd server && bun install --frozen-lockfile --ignore-scripts
COPY agent-network/package.json agent-network/package-lock.json ./agent-network/
RUN cd agent-network && bun install --frozen-lockfile --ignore-scripts
COPY agent-node/package.json agent-node/package-lock.json ./agent-node/
RUN cd agent-node && bun install --frozen-lockfile --ignore-scripts --omit optional
COPY server ./server
COPY agent-node ./agent-node
# Build the matching local package in a trusted external prefix. No npx fallback.
RUN cd agent-node && bun run build && pkg=/opt/pair/node_modules/@sleep2agi/agent-node \
    && mkdir -p "$pkg" && cp -R package.json dist "$pkg/" && chmod 0755 "$pkg/dist/cli.js" \
    && ln -s "$PWD/node_modules" "$pkg/node_modules"
COPY --from=upstream /usr/local/bin/node /usr/local/bin/node
COPY --from=upstream /opt/v1 /opt/v1
COPY agent-network ./agent-network
COPY tests/lib ./tests/lib
COPY tests/test-rfc029-pr1-registration ./tests/test-rfc029-pr1-registration
ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
ENTRYPOINT ["bash", "/workspace/tests/test-rfc029-pr1-registration/run.sh"]
