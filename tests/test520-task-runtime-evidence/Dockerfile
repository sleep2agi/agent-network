# #6482 (Refs #1532) — Task runtime submission/consumption evidence & 13-mutation gate.
# Pinned oven/bun digest, frozen-lockfile --ignore-scripts, SOURCE_COMMIT + RUNSH_BLOB binding,
# offline --network none runtime verifying exact runtime evidence across 6 runtimes + 13 live mutations.
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4

WORKDIR /workspace
COPY contracts /workspace/contracts
# contracts/*.ts re-export ../server/src/contracts/*
COPY server/src/contracts /workspace/server/src/contracts
COPY agent-node/package.json agent-node/package-lock.json ./agent-node/
RUN cd agent-node && bun install --frozen-lockfile --ignore-scripts
COPY agent-node ./agent-node
COPY agent-network/src/grok-attach-client.ts ./agent-network/src/grok-attach-client.ts
COPY tests/lib ./tests/lib
COPY tests/test520-task-runtime-evidence ./tests/test520-task-runtime-evidence

ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
RUN chmod 0755 tests/test520-task-runtime-evidence/run.sh

ENTRYPOINT ["bash", "/workspace/tests/test520-task-runtime-evidence/run.sh"]
