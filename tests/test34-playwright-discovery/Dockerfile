FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS bun
FROM node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /workspace

# Keep both dependency trees outside the source copied to tmpfs at runtime.
COPY agent-network/package.json agent-network/package-lock.json /deps/agent-network/
RUN cd /deps/agent-network && bun install --frozen-lockfile --ignore-scripts
COPY agent-network/tests/docker-e2e/playwright/package.json tests/test34-playwright-discovery/package-lock.json /deps/playwright/
RUN cd /deps/playwright && bun install --frozen-lockfile --ignore-scripts

COPY contracts ./contracts
COPY server/src/contracts ./server/src/contracts
COPY agent-network ./agent-network
COPY tests/lib ./tests/lib
COPY tests/test34-playwright-discovery ./tests/test34-playwright-discovery

ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT TEST34_SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB

RUN chmod 0755 /workspace/tests/test34-playwright-discovery/run.sh
ENTRYPOINT ["/workspace/tests/test34-playwright-discovery/run.sh"]
