# The fixture exercises the real Hub and the agent-side resolver directly.
# No packaged agent, global CLI or external model is used.
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends bash curl jq \
    && rm -rf /var/lib/apt/lists/*
COPY contracts ./contracts
COPY server/package.json server/package-lock.json ./server/
RUN cd server && bun install --frozen-lockfile --ignore-scripts
COPY server/src ./server/src
COPY agent-node/src ./agent-node/src
COPY tests/lib/safe-rm.sh ./tests/lib/
COPY tests/qa-222-cross-host-attachments/run.sh tests/qa-222-cross-host-attachments/isolated.ts ./tests/qa-222-cross-host-attachments/
ARG SOURCE_COMMIT
ARG RUNSH_BLOB
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
CMD ["bash", "/app/tests/qa-222-cross-host-attachments/run.sh"]
