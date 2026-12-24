# Real Hub and agent-node, with only the Claude SDK boundary stubbed (#259 Y).
FROM oven/bun:1.3.14@sha256:e10577f0db68676a7024391c6e5cb4b879ebd17188ab750cf10024a6d700e5c4
RUN apt-get update && apt-get install -y --no-install-recommends curl jq procps \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY contracts ./contracts
COPY server/package.json server/package-lock.json ./server/
RUN cd server && bun install --frozen-lockfile --ignore-scripts
COPY agent-node/package.json agent-node/package-lock.json ./agent-node/
RUN cd agent-node && bun install --frozen-lockfile --ignore-scripts
COPY server ./server
COPY agent-node ./agent-node
COPY tests/lib ./tests/lib
COPY tests/test673-claude-image-attachment-block ./tests/test673-claude-image-attachment-block
RUN chmod 0755 tests/test673-claude-image-attachment-block/run.sh
ARG SOURCE_COMMIT=unknown
ARG RUNSH_BLOB=unknown
ENV SOURCE_COMMIT=$SOURCE_COMMIT RUNSH_BLOB=$RUNSH_BLOB
ENTRYPOINT ["bash", "/app/tests/test673-claude-image-attachment-block/run.sh"]
