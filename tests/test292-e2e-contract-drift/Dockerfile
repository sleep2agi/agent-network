# #6482 (Refs #1532) — test292 E2E contract-drift & structured error predicate gate.
# Pinned oven/bun digest, frozen-lockfile --ignore-scripts, offline --network none
# runtime with SOURCE_COMMIT + RUNSH_BLOB verification, anonymous /health redaction,
# removed tmux WS 404, legacy master-token MCP 401, ghost-reply exact error, and
# 2 live mutation kill-proofs against tests/lib/response-json.sh.
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash curl jq python3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /repo

COPY server/package.json server/package-lock.json /repo/server/
RUN cd /repo/server && bun install --frozen-lockfile --ignore-scripts

COPY contracts /repo/contracts
COPY server/src /repo/server/src
COPY tests/lib /repo/tests/lib
COPY tests/docker-e2e.sh /repo/tests/docker-e2e.sh
COPY tests/test292-e2e-contract-drift/run.sh /repo/tests/test292-e2e-contract-drift/run.sh
RUN chmod +x /repo/tests/test292-e2e-contract-drift/run.sh

ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB TEST292_CONTRACT_SOURCE_COMMIT=$SOURCE_COMMIT

ENTRYPOINT ["bash", "/repo/tests/test292-e2e-contract-drift/run.sh"]
