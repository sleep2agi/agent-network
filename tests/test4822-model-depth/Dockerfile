FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS bun
FROM node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e AS runtime
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
ENV OPENCODE_V2_VERSION=2.0.22
RUN apt-get update && apt-get install -y --no-install-recommends python3 ca-certificates \
    && rm -rf /var/lib/apt/lists/*

FROM runtime AS install
RUN npm install -g @opencode/cli@${OPENCODE_V2_VERSION} --no-audit --no-fund \
    && mkdir /tool && ln -s "$(npm root -g)/@opencode/cli/bin/opencode.exe" /tool/opencode \
    && test "$(/tool/opencode --version)" = "opencode v${OPENCODE_V2_VERSION}"

# Only the pinned native CLI is needed by the loopback probe. Leave npm's
# cache and extra platform packages in the build stage.
FROM runtime
COPY --from=install /usr/local/lib/node_modules/@opencode/cli/bin/opencode.exe /tool/opencode
COPY agent-node/src /repo/agent-node/src
COPY scripts/opencode-v2-model-depth.ts /repo/scripts/opencode-v2-model-depth.ts
COPY tests/lib/verify-l1-source.sh /repo/tests/lib/
COPY tests/test4822-model-depth /repo/tests/test4822-model-depth
WORKDIR /repo
ARG SOURCE_COMMIT
ARG RUNSH_BLOB
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
CMD ["bash", "tests/test4822-model-depth/run.sh"]
