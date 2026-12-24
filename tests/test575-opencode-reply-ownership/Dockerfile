# #6482 (Refs #1532) — OpenCode Shared-Turn Reply Ownership & Chronological Message ID Gate.
# Exercises ownership-chain refusal of human-owned replies, mid-turn compaction parent-chain
# verification (#1910), ascending OpenCode message ID ordering, abort ownership decisions
# (board #651/#1219), and live mutation kill-proofs offline (--network none).
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4 AS bun
FROM node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun

WORKDIR /workspace
COPY contracts /workspace/contracts
# contracts/*.ts re-export ../server/src/contracts/*
COPY server/src/contracts /workspace/server/src/contracts
COPY agent-node/package.json agent-node/package-lock.json ./agent-node/
RUN cd agent-node && bun install --frozen-lockfile --ignore-scripts

COPY agent-node/src ./agent-node/src
COPY tests/lib ./tests/lib
COPY tests/test575-opencode-reply-ownership ./tests/test575-opencode-reply-ownership
RUN chmod 0755 ./tests/test575-opencode-reply-ownership/run.sh \
  ./tests/test575-opencode-reply-ownership/run-mutation.sh

ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB TEST575_SOURCE_COMMIT=$SOURCE_COMMIT
ENTRYPOINT ["bash", "tests/test575-opencode-reply-ownership/run.sh"]
