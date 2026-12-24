# #6482 (Refs #1532) — Exact tmux session attach & Unicode alias identity gate.
# Pinned oven/bun digest, frozen-lockfile --ignore-scripts, SOURCE_COMMIT + RUNSH_BLOB binding,
# offline --network none runtime verifying exact tmux session resolution, prefix-fallback refusal,
# real CLI bundle attach via opaque session ID, and 2 live mutation kill-proofs.
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4
WORKDIR /workspace
COPY contracts /workspace/contracts
COPY server/src/contracts /workspace/server/src/contracts
COPY agent-network/package.json agent-network/package-lock.json ./agent-network/
RUN cd agent-network && bun install --frozen-lockfile --ignore-scripts
COPY agent-network ./agent-network
COPY tests/lib ./tests/lib
COPY tests/test650-anet-attach ./tests/test650-anet-attach
ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
RUN chmod 0755 tests/test650-anet-attach/run.sh tests/test650-anet-attach/fake-bin/tmux
ENTRYPOINT ["bash", "/workspace/tests/test650-anet-attach/run.sh"]
