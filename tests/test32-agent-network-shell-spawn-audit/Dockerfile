# #6482 (Refs #1532) — agent-network CLI shell-spawn & command-injection audit gate.
# Pinned oven/bun digest, build-time frozen-lockfile --ignore-scripts install so runtime runs
# 100% offline (--network none), SOURCE_COMMIT + RUNSH_BLOB binding, TypeScript typecheck +
# AST-level multi-line child_process shell-option audit + live shellQuote command-injection
# verification + 2 live mutation kill-proofs against agent-network/bin/cli.ts.
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends bash \
    && rm -rf /var/lib/apt/lists/*
COPY contracts /app/contracts
COPY server/src/contracts /app/server/src/contracts
COPY agent-network/package.json agent-network/package-lock.json /app/agent-network/
RUN cd /app/agent-network && bun install --frozen-lockfile --ignore-scripts
COPY agent-network/bin /app/agent-network/bin
COPY agent-network/src /app/agent-network/src
COPY agent-network/tsconfig.json /app/agent-network/tsconfig.json
COPY tests/lib /app/tests/lib
COPY tests/test32-agent-network-shell-spawn-audit/run.sh /app/tests/test32-agent-network-shell-spawn-audit/run.sh
RUN chmod +x /app/tests/test32-agent-network-shell-spawn-audit/run.sh
ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
ENTRYPOINT ["bash", "/app/tests/test32-agent-network-shell-spawn-audit/run.sh"]
