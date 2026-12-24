# #6482 (Refs #1532) — Multi-User Network Collaboration, Invite/Role & Isolation Gate.
# Pinned oven/bun digest, frozen-lockfile --ignore-scripts, offline --network none runtime,
# real V3 utok_/ntok_ auth, SOURCE_COMMIT + RUNSH_BLOB verification, and 2 live mutation
# kill-proofs against server/src/auth.ts (invite exhaustion + non-member token creation).
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends bash curl python3 \
    && rm -rf /var/lib/apt/lists/*
COPY contracts /app/contracts
# contracts/*.ts re-export ../server/src/contracts/*
COPY server/src/contracts /app/server/src/contracts
COPY server/package.json server/package-lock.json /app/server/
RUN cd /app/server && bun install --frozen-lockfile --ignore-scripts
COPY server/src /app/server/src
COPY tests/lib /app/tests/lib
COPY tests/test2-collab/run.sh /app/tests/test2-collab/run.sh
RUN chmod +x /app/tests/test2-collab/run.sh
ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
ENTRYPOINT ["bash", "/app/tests/test2-collab/run.sh"]
