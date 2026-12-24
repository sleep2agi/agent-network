# #6482 (Refs #1532) — test292 canonical node rename & identity lifecycle e2e.
# Pinned oven/bun digest, frozen-lockfile --ignore-scripts, offline --network none
# runtime with SOURCE_COMMIT + RUNSH_BLOB verification, fail-closed rename/ghost
# checks, Telegram mode-0600 migration, and 2 live mutation kill-proofs.
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash curl jq procps \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /repo

COPY agent-network/package.json agent-network/package-lock.json /repo/agent-network/
COPY server/package.json server/package-lock.json /repo/server/
RUN cd /repo/agent-network && bun install --frozen-lockfile --ignore-scripts \
 && cd /repo/server && bun install --frozen-lockfile --ignore-scripts

COPY contracts /repo/contracts
COPY server/src /repo/server/src
COPY agent-network /repo/agent-network
COPY tests/lib /repo/tests/lib
COPY tests/docker-e2e.sh /repo/tests/docker-e2e.sh
COPY tests/Dockerfile /repo/tests/Dockerfile
COPY tests/test4-base/run.sh /repo/tests/test4-base/run.sh
COPY tests/test4-base/Dockerfile /repo/tests/test4-base/Dockerfile
COPY tests/test292-e2e-rename-command/run.sh /repo/tests/test292-e2e-rename-command/run.sh
RUN chmod +x /repo/tests/test292-e2e-rename-command/run.sh

ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB TEST292_RENAME_SOURCE_COMMIT=$SOURCE_COMMIT

ENTRYPOINT ["bash", "/repo/tests/test292-e2e-rename-command/run.sh"]
