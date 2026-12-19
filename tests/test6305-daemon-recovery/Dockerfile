FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS bun
FROM node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e AS preflight
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && apt-get install -y --no-install-recommends tmux procps debianutils && rm -rf /var/lib/apt/lists/* \
 && install -d -o node -g node -m 0700 /run/anet-recovery
ENV ANET_OPENCODE_SAFE_BASE=/run/anet-recovery
WORKDIR /work
COPY agent-network/package.json agent-network/package-lock.json ./agent-network/
RUN cd agent-network && npm ci --ignore-scripts --no-audit --no-fund
COPY agent-network ./agent-network
COPY contracts ./contracts
COPY server/src/contracts ./server/src/contracts
COPY agent-node/src ./agent-node/src
COPY tests/lib/verify-l1-source.sh ./tests/lib/
COPY tests/test6305-daemon-recovery ./tests/test6305-daemon-recovery
USER node
WORKDIR /work/agent-network
ARG SOURCE_COMMIT
ARG RUNSH_BLOB
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
CMD ["sh", "../tests/test6305-daemon-recovery/run.sh"]

FROM preflight AS reconnect
USER root
WORKDIR /work
COPY server/package.json server/package-lock.json ./server/
COPY agent-node/package.json agent-node/package-lock.json ./agent-node/
RUN npm --prefix server ci --ignore-scripts --no-audit --no-fund && npm --prefix agent-node ci --ignore-scripts --no-audit --no-fund
COPY server/src ./server/src
USER node
WORKDIR /work/agent-network
CMD ["sh", "../tests/test6305-daemon-recovery/reconnect.sh"]

FROM preflight AS final
