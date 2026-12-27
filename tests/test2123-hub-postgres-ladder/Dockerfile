FROM oven/bun:1.3.14

# Postgres runs inside this same container (one Dockerfile per suite, no
# compose). The Hub talks to it with Bun's built-in SQL client — no node, no
# pg package — so a missing driver cannot hide behind the image.
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /work/server
COPY contracts /work/contracts
# contracts/*.ts re-export ../server/src/contracts/*
COPY server/src/contracts /work/server/src/contracts
COPY server/package.json server/package-lock.json ./
RUN bun install --frozen-lockfile
COPY server/src ./src
COPY server/bin ./bin
# The peer-reply suite uses the real node fallback and reply helpers.
COPY agent-node/src/peer-reply-send.ts agent-node/src/reply-reliability.ts agent-node/src/credential-redaction.ts /work/agent-node/src/
COPY agent-node/src/shared/windows-rename-retry.ts /work/agent-node/src/shared/
COPY tests/test601-hub-scheduled-tasks/race-worker.ts /work/tests/test601-hub-scheduled-tasks/race-worker.ts
COPY tests/test2123-hub-postgres-ladder /work/tests/test2123-hub-postgres-ladder
RUN chmod +x /work/tests/test2123-hub-postgres-ladder/run.sh

ARG SOURCE_COMMIT=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT
CMD ["bash", "/work/tests/test2123-hub-postgres-ladder/run.sh"]
